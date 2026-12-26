// =============================================================================
//  HyperProx — restoring a backup over the guest it was made of
//
//    check (over-checks.ts) → protect that backup → stop → back up what is there now → restore → start
//
//  The guest is off from the stop to the end. Three rules hold it together:
//    * how far it got is written down before each step (JobRec.over), so after a restart of HyperProx the job goes on
//      (resumeOverJob): it waits for the Proxmox task that runs, and then finishes or brings the guest back;
//    * when something fails, the guest is started again only when it is PROVED to be untouched: Proxmox says the task
//      ended, the config is the same as before, nothing is locked and every disk is there. Else nothing is touched and
//      the person is told what is there and which backup to restore;
//    * the backup being restored, and the safety backup, are protected from every clean-up while this runs.
// =============================================================================

import { GuestBusy } from '../../guest-lock'
import { saysGone } from '../../pve-task'
import { form, seg, sidOf, type Loaded } from './context'
import { type JobCtx, type JobRec } from './jobstore'
import { backupsOf, checkOver, disksIn, holdGuest, missingDisks, runningFor, unlockWords, type OverParams, type Row } from './over-checks'
import { iso, nameOf, sleepOf, TaskFailed, waitTask, type Env } from './restore'

export const OVER_STEPS = ['Check the backup and the guest', 'Stop it', 'Keep the current state', 'Restore', 'Bring it back']

/** What a restart needs to go on, or to put the guest back. */
export interface OverState {
  cluster: string; node: string; type: 'lxc' | 'qemu'; vmid: number; name: string
  phase: 'stop' | 'backup' | 'restore' | 'start'
  /** The Proxmox task of this phase, once it has one. */
  upid: string | null
  /** The guest's tasks from before this phase: a new one is this phase's, also when its name never arrived. */
  seenTasks: string[]
  /** Disks of a VM that this backup does not have (Proxmox keeps them, unused), and where the new disks go. */
  keptDisks: string[]; storage?: string
  wasRunning: boolean; startAfter: boolean
  /** The HA state it had; null: not run by HA. */
  ha: string | null
  /** The config before anything was changed, and its disks: the proof that a guest is untouched. */
  before: string; disks: string[]
  source: { storage: string; volid: string; time: number; wasProtected: boolean }
  safety: { storage: string; seen: string[]; volid: string | null } | null
}

type Conf = Record<string, unknown>
/** A config as text, without what Proxmox changes by itself. */
export const confKey = (c: Conf): string => JSON.stringify(Object.entries(c).filter(([k]) => k !== 'digest' && k !== 'lock').map(([k, v]) => [k, v] as const).sort((a, b) => a[0].localeCompare(b[0])))
const baseOf = (s: OverState) => `/nodes/${seg(s.node)}/${s.type}/${s.vmid}`
const haPath = (s: OverState) => `/cluster/ha/resources/${seg(sidOf(s))}`
const haRuns = (s: OverState) => s.ha !== null && s.ha !== 'stopped' && s.ha !== 'disabled'
/** Proxmox can be away for a long time (a reboot, a locked HyperProx). While a guest is off, this does not give up for a day. */
const PATIENCE = 43_200
const TASK = { stop: ['vzshutdown', 'qmshutdown', 'vzstop', 'qmstop'], start: ['vzstart', 'qmstart'], backup: ['vzdump'], restore: ['vzrestore', 'qmrestore', 'vzcreate', 'qmcreate'] }

/** A read that is asked again until Proxmox answers: an answer with an error in it is an answer. */
async function patient<T>(env: Env, read: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await read() } catch (e) {
      if (i >= PATIENCE || saysGone(e) || /HTTP (4\d\d|500)\b/.test(String((e as Error)?.message))) throw e
      await sleepOf(env)(env.pollMs ?? 2000)
    }
  }
}

/** Where the guest is now, anywhere in the cluster; null when it is nowhere. */
async function locate(env: Env, vmid: number): Promise<{ node: string; status: string } | null> {
  const rows = await patient(env, () => env.pve.fetchStrict<Row[]>('/cluster/resources?type=vm'))
  if (!Array.isArray(rows)) throw new Error('Proxmox did not say where the guest is.')
  const g = rows.find(r => Number(r?.vmid) === vmid)
  return g ? { node: String(g.node), status: String(g.status) } : null
}
async function waitFor(env: Env, vmid: number, want: string, tries: number): Promise<{ node: string; status: string } | null> {
  let at: { node: string; status: string } | null = null
  for (let i = 0; i < tries; i++) {
    at = await locate(env, vmid)
    if (at?.status === want) return at
    await sleepOf(env)(env.pollMs ?? 2000)
  }
  return at
}

/** The guest's latest tasks on its node, ended or not. */
async function tasksOf(env: Env, s: OverState): Promise<Row[]> {
  const rows = await patient(env, () => env.pve.fetchStrict<Row[]>(`/nodes/${seg(s.node)}/tasks?vmid=${s.vmid}&limit=200&source=all`))
  if (!Array.isArray(rows)) throw new Error('Proxmox did not say which tasks ran.')
  return rows
}

/** Starts a phase: on record first, or not at all (but a guest that is restored is started whatever the record says). */
async function phase(env: Env, c: JobCtx, s: OverState, name: OverState['phase']): Promise<void> {
  if (name !== 'start') s.seenTasks = (await tasksOf(env, s)).map(t => String(t.upid))
  Object.assign(s, { phase: name, upid: null })
  c.rec.over = s
  if (name === 'start') return c.flush()
  await c.record().catch(e => { throw new TaskFailed(`HyperProx could not write down how far it was (${String((e as Error)?.message ?? e).slice(0, 160)}), so it went no further.`) })
}

/** The task of this phase that Proxmox has but HyperProx never heard the name of (a lost answer, a restart at that moment). */
async function findTask(env: Env, s: OverState, types: string[], looks = 15): Promise<string | null> {
  for (let i = 0; i < looks; i++) {
    const t = (await tasksOf(env, s)).find(x => types.includes(String(x?.type)) && !s.seenTasks.includes(String(x?.upid)))
    if (t) return String(t.upid)
    await sleepOf(env)(env.pollMs ?? 2000)
  }
  return null
}

/** Asks for the task of this phase and waits for it, as long as Proxmox says it runs. */
async function runPhaseTask(env: Env, c: JobCtx, s: OverState, what: string, types: string[], ask: () => Promise<string>): Promise<void> {
  try { s.upid = await ask() } catch (e) {
    // An error is an answer. No answer is not: the task may be running.
    const m = String((e as Error)?.message ?? e)
    s.upid = /HTTP (4\d\d|500)\b/.test(m) ? null : await findTask(env, s, types)
    if (!s.upid) throw new TaskFailed(`Proxmox did not start ${what[0].toLowerCase()}${what.slice(1)}: ${m.slice(0, 300)}`)
  }
  await c.flush()
  await waitTask(env, c, s.node, s.upid, { what, blindPolls: PATIENCE })
}

export async function restoreOver(env: Env, c: JobCtx, l: Loaded, p: OverParams): Promise<Record<string, unknown>> {
  const release = holdGuest(env, p.vmid)
  try {
    await c.step(OVER_STEPS[0])
    const plan = await checkOver(env, l, p), { name, type, fate } = plan
    const s: OverState = {
      cluster: env.cluster ?? 'home', node: p.node, type, vmid: p.vmid, name, phase: 'stop', upid: null, seenTasks: [], keptDisks: fate.kept, storage: plan.storage, wasRunning: plan.running, startAfter: p.startAfter, ha: plan.ha,
      before: confKey(plan.conf), disks: Object.values(disksIn(type, plan.conf)),
      source: { storage: p.source.storage, volid: plan.volid, time: p.source.time, wasProtected: plan.sourceProtected },
      safety: plan.safetyStorage ? { storage: plan.safetyStorage, seen: (await backupsOf(env, p.node, plan.safetyStorage, p.vmid)).map(r => String(r.volid)), volid: null } : null,
    }
    await protect(env, s, true).catch(e => { throw new Error(`The backup to restore could not be protected from clean-ups (${String(e?.message ?? e).slice(0, 200)}). Protect it yourself on its storage, then try again. Nothing was changed.`) })
    await c.done(OVER_STEPS[0], `${plan.volid} is listed and protected. The restore will delete ${fate.deleted.join(', ')} of ${name}${fate.kept.length ? ` and keep ${fate.kept.join(', ')}, which that backup does not have` : ''}.`)
    try { return await carryOut(env, c, s) } catch (e) { return await settle(env, c, s, e) }
  } finally { release() }
}

async function carryOut(env: Env, c: JobCtx, s: OverState): Promise<Record<string, unknown>> {
  const { name, type } = s
  await phase(env, c, s, 'stop')
  await c.step(OVER_STEPS[1], haRuns(s) ? `HA runs it, so HA is told to stop it.` : undefined)
  if (haRuns(s)) await env.pve.fetchStrict(haPath(s), 'PUT', form({ state: 'stopped' }))
  else if (s.wasRunning) await runPhaseTask(env, c, s, 'The shutdown', TASK.stop, () => env.pve.fetchStrict<string>(`${baseOf(s)}/status/shutdown`, 'POST', form({ timeout: 60, forceStop: true })))
  const at = await waitFor(env, s.vmid, 'stopped', 150)
  if (at?.status !== 'stopped' || at.node !== s.node) throw new Error(at && at.node !== s.node ? `${name} is on ${at.node} now, not on ${s.node}.` : `${name} did not stop in time.`)
  await c.done(OVER_STEPS[1], `${name} is stopped.`)

  await phase(env, c, s, 'backup')
  if (s.safety) {
    const keep = s.safety
    await c.step(OVER_STEPS[2])
    // Protected and remove=0: no keep rule deletes an old backup to make room for it, and none deletes it. stdexcludes=0: /tmp and /var/tmp too.
    await runPhaseTask(env, c, s, 'The safety backup', TASK.backup, () => env.pve.fetchStrict<string>(`/nodes/${seg(s.node)}/vzdump`, 'POST', form({ vmid: s.vmid, storage: keep.storage, mode: 'stop', remove: false, protected: true, stdexcludes: false, 'notes-template': 'Before a restore by HyperProx ({{guestname}})' })))
    keep.volid = await safetyMade(env, s, keep)
    if (!keep.volid) throw new Error(`Proxmox says the safety backup is done, but it is not on ${keep.storage}.`)
    await c.done(OVER_STEPS[2], `${keep.volid} (protected)`)
  } else await c.done(OVER_STEPS[2], 'Nothing of the current state is kept (acknowledged).', 'skipped')

  // The backup took a while: is it still the guest that was backed up?
  const now = await patient(env, () => env.pve.fetchStrict<Conf>(`${baseOf(s)}/config`))
  if (now.lock || confKey(now) !== s.before || (await locate(env, s.vmid))?.status !== 'stopped') throw new Error(`Someone started or changed ${name} while it was being backed up.`)

  await phase(env, c, s, 'restore')
  await c.step(OVER_STEPS[3])
  await runPhaseTask(env, c, s, 'The restore', TASK.restore, () => env.pve.fetchStrict<string>(`/nodes/${seg(s.node)}/${type}`, 'POST',
    form(type === 'lxc' ? { vmid: s.vmid, ostemplate: s.source.volid, restore: true, force: true, storage: s.storage, start: false } : { vmid: s.vmid, archive: s.source.volid, force: true, start: false, storage: s.storage })))
  return finish(env, c, s)
}

/** The safety backup this restore made, looked up on its storage and protected; null when there is none. */
async function safetyMade(env: Env, s: OverState, keep: NonNullable<OverState['safety']>): Promise<string | null> {
  const made = (await patient(env, () => backupsOf(env, s.node, keep.storage, s.vmid))).filter(r => !keep.seen.includes(String(r.volid))).sort((a, b) => Number(b.ctime) - Number(a.ctime))[0]
  if (made && Number(made.protected) !== 1) await setProtected(env, s.node, keep.storage, String(made.volid), true)
  return made ? String(made.volid) : null
}

/** The restore is done: start the guest as it was. */
async function finish(env: Env, c: JobCtx, s: OverState): Promise<Record<string, unknown>> {
  const { keptDisks } = s
  await c.done(OVER_STEPS[3], `${s.name} was restored from ${iso(s.source.time)}.${keptDisks.length ? ` That backup has no ${keptDisks.join(', ')}, so Proxmox kept ${keptDisks.length > 1 ? 'those disks' : 'that disk'} but no longer uses ${keptDisks.length > 1 ? 'them' : 'it'}: attach ${keptDisks.length > 1 ? 'them' : 'it'} again in Proxmox (an unused disk).` : ''}`)
  await phase(env, c, s, 'start')
  await c.step(OVER_STEPS[4])
  const after = await patient(env, () => env.pve.fetchStrict<Conf>(`${baseOf(s)}/config`))
  const renamed = nameOf(after, s.vmid) !== s.name ? ` In that backup it was called ${nameOf(after, s.vmid)}, and it is again.` : ''
  const up = await bringUp(env, c, s, s.startAfter)
  await unprotectSource(env, c, s)
  const kept = s.safety?.volid ? `the state before the restore is in ${s.safety.volid}. It is protected: delete it in Backups when you no longer need it` : 'nothing of the state before the restore'
  await c.done(OVER_STEPS[4], `${s.name} is ${up ? 'running again' : 'stopped'}.${renamed}`)
  return { vmid: s.vmid, node: s.node, type: s.type, running: up, kept }
}

/** HA back in the state it had, or the guest started when it ran. Never starts one that was off. */
async function bringUp(env: Env, c: JobCtx, s: OverState, start: boolean): Promise<boolean> {
  if (!start || (!haRuns(s) && !s.wasRunning)) return false
  if (haRuns(s)) await env.pve.fetchStrict(haPath(s), 'PUT', form({ state: s.ha! }))
  let failed: unknown = null
  if (!haRuns(s) && (await locate(env, s.vmid))?.status !== 'running')
    await runPhaseTask(env, c, s, 'The start', TASK.start, () => env.pve.fetchStrict<string>(`${baseOf(s)}/status/start`, 'POST')).catch(e => { failed = e })
  const at = await waitFor(env, s.vmid, 'running', failed ? 15 : 150)   // on whichever node HA starts it; a start from before a restart may still be going on
  if (at?.status !== 'running') throw failed ?? new Error(`${s.name} was asked to start but is not running.`)
  return true
}

const setProtected = (env: Env, node: string, storage: string, volid: string, on: boolean) => env.pve.fetchStrict(`/nodes/${seg(node)}/storage/${seg(storage)}/content/${seg(volid)}`, 'PUT', form({ protected: on }))
const protect = async (env: Env, s: OverState, on: boolean) => { if (!s.source.wasProtected) await setProtected(env, s.node, s.source.storage, s.source.volid, on) }
const unprotectSource = (env: Env, c: JobCtx, s: OverState) => protect(env, s, false).catch(e => { c.log(`${s.source.volid} is still protected: ${String((e as Error)?.message ?? e)}`) })

/** Proof that the guest is as it was, or why there is none. */
async function untouched(env: Env, s: OverState): Promise<string | null> {
  const at = await locate(env, s.vmid)
  if (!at) return 'it is no longer in the cluster: Proxmox deleted it and did not finish restoring it'
  let conf: Conf
  try { conf = await patient(env, () => env.pve.fetchStrict<Conf>(`/nodes/${seg(at.node)}/${s.type}/${s.vmid}/config`)) } catch { return 'its configuration cannot be read' }
  if (conf.lock) return (await runningFor(env, at.node, s.vmid)).length ? `a task is still working on it (lock "${conf.lock}")` : confKey(conf) === s.before ? unlockWords(s.type, s.vmid, at.node, String(conf.lock)) : `the restore was cut off half-way (lock "${conf.lock}")`
  if (confKey(conf) !== s.before) return 'its configuration is not what it was before'
  const gone = await patient(env, () => missingDisks(env, at.node, s.vmid, s.disks)).catch(() => null)
  if (gone === null) return 'its disks cannot be read'
  if (gone.length) return `its disk ${gone.join(', ')} is gone`
  return null
}

/** Something failed after the first change. Bring an untouched guest back; else say what is there and what to do. Always throws. */
async function settle(env: Env, c: JobCtx, s: OverState, err: unknown): Promise<never> {
  const why = String((err as Error)?.message ?? err), safety = s.safety?.volid
  const both = `${safety ? `Its state from before is in ${safety}; the backup you chose is ${s.source.volid}.` : `The backup you chose is ${s.source.volid}.`} ${safety ? 'Both stay' : 'It stays'} protected.`
  const tell = async (title: string, m: string): Promise<never> => { await env.alert?.(s.vmid, title, [m]).catch(() => undefined); throw new Error(m) }
  if (s.phase === 'start') {
    const at = await locate(env, s.vmid).catch(() => null)
    if (at?.status === 'running') { await unprotectSource(env, c, s); throw new Error(`${s.name} was restored and is running on ${at.node}, but: ${why}`) }
    return tell(`${s.name} was restored but is not running`, `The restore of ${s.name} worked, but it is not running: ${why} Do not restore it again; start it in Proxmox and look at the start's task log.${safety ? ` Its state from before the restore is in ${safety}.` : ''}`)
  }
  let doubt: string | null
  try { doubt = s.phase === 'restore' && !(err instanceof TaskFailed) ? 'HyperProx could not see how the restore ended' : await untouched(env, s) } catch (e) { doubt = `Proxmox does not answer (${String((e as Error)?.message ?? e).slice(0, 160)})` }
  const at = await locate(env, s.vmid).catch(() => null)
  if (doubt === null) {
    let up: boolean
    try { up = (at?.status === 'running' && !haRuns(s)) || await bringUp(env, c, s, true) } catch (e) {
      return tell(`${s.name} is stopped`, `${why} Nothing was restored and its disks are untouched, but it could not be started again: ${String((e as Error).message)} Start it in Proxmox${haRuns(s) ? ` by setting its HA state back to "${s.ha}"` : ''}. Do not restore over it.`)
    }
    await unprotectSource(env, c, s)
    throw new Error(`${why} Nothing was restored and ${s.name} is as it was before, ${up ? 'running again' : 'still stopped'}.${safety ? ` The safety backup ${safety} is kept.` : ''}`)
  }
  if (at?.status === 'running') throw new Error(`${why} ${s.name} is running on ${at.node}, so leave it as it is and check it: ${doubt}. ${both}`)
  return tell(`${s.name} may be stopped after a restore that failed`, `${why} HyperProx changed nothing more, because ${doubt}. ${s.phase === 'restore' ? `Look at ${s.vmid} in Proxmox first. Only if its disks are gone, restore it on ${s.node} as root: ${byHand(s, !!at)} ` : ''}${both}`)
}

/** The command that puts the guest back from its latest state, or from the chosen backup when none was kept. */
const byHand = (s: OverState, there: boolean): string => {
  const volid = s.safety?.volid ?? s.source.volid, to = s.storage ? ` --storage ${s.storage}` : '', tool = s.type === 'lxc' ? 'pct' : 'qm'
  return `${there ? `${tool} unlock ${s.vmid}; ` : ''}${s.type === 'lxc' ? `pct restore ${s.vmid} ${volid}` : `qmrestore ${volid} ${s.vmid}`}${there ? ' --force 1' : ''}${to}.`
}

/** After a restart of HyperProx: go on from what was written down. */
export async function resumeOverJob(env: Env, c: JobCtx, rec: JobRec): Promise<Record<string, unknown>> {
  const s = rec.over!
  let release: () => void
  try { release = holdGuest(env, s.vmid) } catch (e) { if (e instanceof GuestBusy) throw new Error(`HyperProx restarted during this restore, and ${(e as Error).message}`); throw e }
  try {
    c.log(`HyperProx was restarted. Going on from: ${s.phase}.`)
    try {
      if (s.phase === 'start') return await finish(env, c, s)
      const [what, asked] = s.phase === 'restore' ? ['The restore', true] : s.phase === 'backup' ? ['The safety backup', !!s.safety] : ['The shutdown', !haRuns(s) && s.wasRunning]
      if (asked) s.upid ??= await findTask(env, s, TASK[s.phase])
      if (s.upid) await waitTask(env, c, s.node, s.upid, { what, blindPolls: PATIENCE })
      if (s.phase === 'backup' && s.safety) s.safety.volid = await safetyMade(env, s, s.safety)
      if (s.phase === 'restore' && !s.upid) throw new TaskFailed('HyperProx was restarted before the restore began.')
      if (s.phase === 'restore') return await finish(env, c, s)
      throw new Error('HyperProx was restarted before the restore began.')
    } catch (e) { return await settle(env, c, s, e) }
  } finally { release() }
}
