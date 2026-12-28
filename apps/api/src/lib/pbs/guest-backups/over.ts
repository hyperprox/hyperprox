// =============================================================================
//  HyperProx — restoring a backup over the guest it was made of
//
//    check (over-checks.ts) → back up what is there now, protected → restore
//
//  The guest must be off already, and stays off: the person starts it after a look. So nothing is stopped or started
//  here, and until the restore is asked for nothing about the guest has changed. That leaves one thing to remember:
//  the restore itself. It is written down (JobRec.over) before Proxmox is asked, so that after a restart of HyperProx
//  it can wait for that one task and say how it ended. After a failure nothing is touched: the person hears what is
//  there and which backup holds the state from before.
// =============================================================================

import { lockGuest } from '../../guest-lock'
import { saysGone } from '../../pve-task'
import { form, seg, type Loaded } from './context'
import { type JobCtx, type JobRec } from './jobstore'
import { backupsOf, checkOver, disksIn, missingDisks, runningOn, SAFETY_NOTE, unlockWords, type Conf, type OverParams, type Row } from './over-checks'
import { checkSource, iso, nameOf, nowOf, silence, sleepOf, statusOf, TaskFailed, waitTask, type Env } from './restore'

export const OVER_STEPS = ['Check the backup and the guest', 'Keep the current state', 'Restore']

/** The restore Proxmox was, or was about to be, asked for: all a restart needs. */
export interface OverState {
  cluster: string; node: string; type: 'lxc' | 'qemu'; vmid: number; name: string
  /** The config from before and its disks: the proof that a guest is untouched. */
  before: string; disks: string[]; kept: string[]
  source: { volid: string; time: number }; safety: string; storage?: string
  /** The restore's task, once Proxmox has named it. Without a name: who asks, and the guest's tasks from before. */
  upid: string | null; user: string; seen: string[]
}

/** A config as text, without what Proxmox changes by itself: its lock, and its own notes on the guest (meta: uid, rtime). */
export const confKey = (c: Conf): string => JSON.stringify(Object.entries(c).filter(([k]) => !['digest', 'lock', 'meta'].includes(k)).sort((a, b) => a[0].localeCompare(b[0])))
const DAY = 24 * 3600_000
const answered = (e: unknown) => saysGone(e) || /HTTP (4\d\d|500)\b/.test(String((e as Error)?.message))
const short = (e: unknown, max = 300) => String((e as Error)?.message ?? e).slice(0, max)
const dot = (t: string) => t.replace(/\.?$/, '.')
const userOf = (upid: string) => upid.split(':')[7] ?? ''

/** A read that is asked again for a day, until Proxmox answers: an answer with an error in it is an answer. */
async function patient<T>(env: Env, c: JobCtx, s: OverState, read: () => Promise<T>): Promise<T> {
  const start = nowOf(env), quiet = silence(c, s.node, 'the restore', m => raise(env, s, m))
  for (;;) {
    try { return await read() } catch (e) {
      const ms = nowOf(env) - start
      if (answered(e) || c.stopped || ms >= DAY) throw e
      await quiet(ms)
      await sleepOf(env)(env.pollMs ?? 2000)
    }
  }
}
const raise = (env: Env, s: OverState, m: string) => env.alert?.(s.vmid, `The restore of ${s.name} needs a look`, [m]).catch(() => undefined)

export async function restoreOver(env: Env, c: JobCtx, l: Loaded, p: OverParams): Promise<Record<string, unknown>> {
  const release = lockGuest(p.vmid, 'a restore', env.cluster)
  try {
    await c.step(OVER_STEPS[0])
    const { name, type, volid, conf, fate, storage, safetyStorage } = await checkOver(env, l, p)
    await c.done(OVER_STEPS[0], `${volid} is listed. The restore will delete ${fate.deleted.join(', ')} of ${name}${fate.kept.length ? ` and keep ${fate.kept.join(', ')}, which that backup does not have` : ''}.`)
    const base = `/nodes/${seg(p.node)}/${type}/${p.vmid}`
    const { safety, user } = await keep(env, c, l, p, safetyStorage).catch(e => { throw new Error(`${short(e, 800)} Nothing was restored and ${name} was not changed.`) })

    // That took a while: is everything still as it was checked?
    try {
      const now = await env.pve.fetchStrict<Conf>(`${base}/config`)
      if (now.lock || confKey(now) !== confKey(conf) || (await statusOf(env, p.node, type, p.vmid))?.status !== 'stopped') throw new Error(`Someone started or changed ${name} while it was being backed up.`)
      await checkSource(env, l, p.source, p.node)
      const s: OverState = { cluster: env.cluster ?? 'home', node: p.node, type, vmid: p.vmid, name, before: confKey(conf), disks: Object.values(disksIn(type, conf)), kept: fate.kept, source: { volid, time: p.source.time }, safety, storage, upid: null, user, seen: (await restoresOf(env, p.node, p.vmid)).map(t => String(t.upid)) }
      c.rec.over = s
      await c.record()
    } catch (e) { delete c.rec.over; throw new Error(`${short(e)} Nothing was restored. The backup made just now is kept: ${safety}.`) }

    await c.step(OVER_STEPS[2])
    const s = c.rec.over
    try {
      s.upid = await env.pve.fetchStrict<string>(`/nodes/${seg(p.node)}/${type}`, 'POST',
        form({ vmid: p.vmid, ...(type === 'lxc' ? { ostemplate: volid, restore: true } : { archive: volid }), force: true, start: false, storage }), 120_000)
      await c.flush()
    } catch (e) { return await conclude(env, c, s, answered(e) ? e : null) }   // no answer is not a no: the task may be running
    return await conclude(env, c, s, null)
  } finally { release() }
}

/** What a task warned about, from its whole log. */
async function warningsOf(env: Env, node: string, upid: string): Promise<string> {
  const log = await env.pve.fetchStrict<Row[]>(`/nodes/${seg(node)}/tasks/${seg(upid)}/log?start=0&limit=5000`).catch(() => [])
  const lines = (Array.isArray(log) ? log : []).map(x => String(x?.t ?? '')).filter(t => /^\s*WARN(ING)?S?:/i.test(t)).map(t => t.trim().slice(0, 160))
  return lines.length ? `${lines.slice(0, 3).join('; ')}${lines.length > 3 ? `; and ${lines.length - 3} more` : ''}` : 'see the lines of that backup'
}

/** A protected backup of the guest as it is now, seen on its storage, and made without a warning: it may lack something. */
async function keep(env: Env, c: JobCtx, l: Loaded, p: OverParams, storage: string): Promise<{ safety: string; user: string }> {
  await c.step(OVER_STEPS[1])
  const old = (await backupsOf(env, p.node, storage, p.vmid)).map(r => r.volid)
  // Protected and remove=0: no keep rule deletes an old backup to make room for it, and none deletes it. stdexcludes=0: /tmp and /var/tmp too.
  const upid = await env.pve.fetchStrict<string>(`/nodes/${seg(p.node)}/vzdump`, 'POST', form({ vmid: p.vmid, storage, mode: 'stop', remove: false, protected: true, stdexcludes: false, 'notes-template': `${SAFETY_NOTE} ({{guestname}})` }))
  const warned = await waitTask(env, c, p.node, upid, { what: 'The safety backup' })
  const made = (await backupsOf(env, p.node, storage, p.vmid)).filter(r => !old.includes(r.volid))
  if (warned) throw new Error(`The safety backup ended with warnings, so it may not have everything: ${await warningsOf(env, p.node, upid)}. Solve that first, then try again.${made.length ? ` That backup is kept: ${made.map(r => String(r.volid)).join(', ')}.` : ''}`)
  if (made.length !== 1 || Number(made[0].protected) !== 1) throw new Error(`Proxmox says the safety backup is done, but there is no new protected backup on ${storage}.`)
  await c.done(OVER_STEPS[1], `${String(made[0].volid)} (protected)`)
  return { safety: String(made[0].volid), user: userOf(upid) }
}

/** The restores of this guest on its node, ended or not. */
async function restoresOf(env: Env, node: string, vmid: number): Promise<Row[]> {
  const rows = await env.pve.fetchStrict<Row[]>(`/nodes/${seg(node)}/tasks?vmid=${vmid}&limit=200&source=all`)
  if (!Array.isArray(rows)) throw new Error('Proxmox did not say which tasks ran.')
  return rows.filter(t => ['vzrestore', 'qmrestore'].includes(String(t?.type)))
}

const MINUTE = 60_000
/** How long a restore without a name is looked for. Proxmox can take the request long before it starts the task, for example while a storage hangs. */
const LOOK_MS = 60 * MINUTE
/** Without an answer nothing is sure, so nothing is promised: a restore may still begin. */
const unsure = (s: OverState) => `Do not start or change ${s.name}: a restore may still be running or begin, and it deletes the disks. Look at ${s.vmid} and at the tasks of ${s.node} in Proxmox.`
/**
 * The way out, for a person, when nobody knows how it ended. First whether it simply worked: a restored guest has new disk names, and a
 * lock can be of a backup, a move or a clone, so neither says that it failed. Once the guest runs, Proxmox itself refuses a restore over it.
 */
const wayOut = (s: OverState) => `First look in Proxmox at the task list of ${s.node} for a restore of ${s.vmid} that began after the backup HyperProx made just before it. If it still runs, leave the guest alone until it ends. If it ended with OK or WARNINGS, it worked: put nothing back, look at the guest and start it. In every other case, wait until no task at all runs for ${s.vmid}. Then open its ${s.type === 'lxc' ? 'Resources' : 'Hardware'} page and check that every disk listed there is on its storage. If they are and the guest has no lock, start it: Proxmox does not restore over a guest that runs. If a disk is missing, no disk is listed, or a lock is left, the restore was cut off: put the state from before back, on ${s.node} as root: ${backCmd(s, true)}. If ${s.vmid} is not there at all: ${backCmd(s, false)}`

/** Our restore, when Proxmox may have it but HyperProx never heard its name: new, asked for by HyperProx, and of this very backup. Never someone else's. */
async function findRestore(env: Env, c: JobCtx, s: OverState): Promise<string | null> {
  c.rec.looking = true
  await c.flush()
  // Stop looking does not wait for a server that is silent, nor for the pause between two looks: one last look, of a few seconds.
  const last = c.whenStopped.then(() => Promise.race([seen(env, s, read => read()).catch(() => null), sleepOf(env)(LAST_LOOK_MS).then(() => null)]))
  const all = look(env, c, s).then(u => u ?? (c.stopped ? last : null), e => { if (c.stopped) return last; throw e })
  try {
    const upid = await Promise.race([all, last])
    if (upid) c.stopped = false   // found just then: it is watched to its end, like any other
    return upid
  } finally { delete c.rec.looking }
}
const LAST_LOOK_MS = 5000
/** One look at the restores of this guest. */
async function seen(env: Env, s: OverState, ask: <T>(read: () => Promise<T>) => Promise<T>): Promise<string | null> {
  const archive = s.source.volid.replace(/^[^:]*:(?:backup\/)?/, '')
  for (const t of await ask(() => restoresOf(env, s.node, s.vmid))) {
    const upid = String(t.upid)
    if (s.seen.includes(upid) || userOf(upid) !== s.user) continue
    const log = await ask(() => env.pve.fetchStrict<Row[]>(`/nodes/${seg(s.node)}/tasks/${seg(upid)}/log?limit=50`))
    if (Array.isArray(log) && log.some(x => String(x?.t).includes(archive))) return upid
  }
  return null
}
async function look(env: Env, c: JobCtx, s: OverState): Promise<string | null> {
  const start = nowOf(env)
  for (let told = false; !c.stopped;) {
    const upid = await seen(env, s, read => patient(env, c, s, read))
    if (upid) return upid
    const ms = nowOf(env) - start
    if (ms >= LOOK_MS) return null
    if (!told && ms >= MINUTE) {
      told = true
      const words = `HyperProx got no answer to its request for the restore, so it does not know whether it will begin. It keeps looking for an hour. ${unsure(s)}`
      c.log(words); await c.flush(); await raise(env, s, words)
    }
    await sleepOf(env)(ms < MINUTE ? env.pollMs ?? 2000 : 15_000)
  }
  return null
}

/** Waits for the restore, also after a restart, and says how it ended. Changes nothing. */
async function conclude(env: Env, c: JobCtx, s: OverState, refused: unknown): Promise<Record<string, unknown>> {
  const both = `The state from before is in ${s.safety} (protected); the backup you chose is ${s.source.volid}.`
  let why: string, known = true
  try {
    if (refused) throw new TaskFailed(`Proxmox did not start the restore: ${short(refused)}`)
    s.upid ??= await findRestore(env, c, s)
    if (!s.upid) throw new Error(`HyperProx got no answer to its request for the restore, and ${c.stopped ? 'had not seen it when it was told to stop looking' : 'saw no such restore for an hour'}.`)
    await c.flush()
    await waitTask(env, c, s.node, s.upid, { what: 'The restore', blindMs: DAY, onSilent: m => raise(env, s, m) })
    const now = await patient(env, c, s, () => env.pve.fetchStrict<Conf>(`/nodes/${seg(s.node)}/${s.type}/${s.vmid}/config`)).catch(() => ({}) as Conf)
    const was = nameOf(now, s.vmid)
    await c.done(OVER_STEPS[2], `${s.name} was restored from ${iso(s.source.time)} and is off. Look at it, then start it.${Object.keys(now).length && was !== s.name ? ` In that backup it was called ${was}, and it is again.` : ''}${keptWords(s)}`)
    return { vmid: s.vmid, node: s.node, type: s.type, running: false, kept: `the state before the restore is in ${s.safety}. When you no longer need it, unprotect and remove it in Backups` }
  } catch (e) { why = dot(short(e)); known = e instanceof TaskFailed }
  const doubt = known ? await untouched(env, c, s).catch(e => `${s.name} may be damaged: Proxmox does not answer (${short(e)})`) : `HyperProx does not know how the restore ended, or whether it began. ${wayOut(s)}`
  if (doubt === null) {
    const state = await statusOf(env, s.node, s.type, s.vmid).then(r => r?.status, () => null)
    throw new Error(`${why} ${s.name} is as it was before${state === 'stopped' ? ', and still off' : state ? `, and ${state} now` : ''}. The backup made just now is kept: ${s.safety}.`)
  }
  const m = `${why} ${dot(doubt)} HyperProx changed nothing more. ${both}`
  await env.alert?.(s.vmid, `${s.name} needs a look after a restore${known ? ' that failed' : ''}`, [m]).catch(() => undefined)
  throw new Error(m)
}

/** The disks that backup does not have. Proxmox lists each as an unused disk of the VM; its page can attach one as an ordinary disk only, not as an EFI or TPM disk. */
function keptWords(s: OverState): string {
  if (!s.kept.length) return ''
  const many = s.kept.length > 1, special = s.kept.filter(k => /^(efidisk|tpmstate)/.test(k)), was = Object.fromEntries(JSON.parse(s.before) as Array<[string, string]>)
  return ` That backup has no ${s.kept.join(', ')}, so Proxmox kept ${many ? 'those disks' : 'that disk'} but no longer uses ${many ? 'them' : 'it'}.${special.length < s.kept.length ? ` To use ${many ? 'an ordinary one' : 'it'} again, open the VM's Hardware page in Proxmox and edit the unused disk.` : ''}${special.length ? ` To use ${special.join(' and ')} again, run on ${s.node} as root: qm set ${s.vmid} ${special.map(k => `--${k} ${was[k]}`).join(' ')}` : ''}`
}

/** The way back, for a person who has looked: given only when it is known that no task works on the guest. */
const wayBack = (s: OverState, there: boolean) => `Look at ${s.vmid} in Proxmox first. Only if its disks are gone, put the state from before back, on ${s.node} as root: ${backCmd(s, there)}`
/** The command that puts the state from before back; `there`: Proxmox still has something under that number. */
function backCmd(s: OverState, there: boolean): string {
  const tool = s.type === 'lxc' ? 'pct' : 'qm'
  return `${there ? `${tool} unlock ${s.vmid}; ` : ''}${s.type === 'lxc' ? `pct restore ${s.vmid} ${s.safety}` : `qmrestore ${s.safety} ${s.vmid}`}${there ? ' --force 1' : ''}${s.storage ? ` --storage ${s.storage}` : ''}`
}

/** Proof that the guest is as it was (null), or what is wrong and what to do. */
async function untouched(env: Env, c: JobCtx, s: OverState): Promise<string | null> {
  const ask = <T>(read: () => Promise<T>) => patient(env, c, s, read)
  const harmed = (what: string, there = true) => `${s.name} may be damaged: ${what}. ${wayBack(s, there)}`
  if ((await ask(() => runningOn(env, s.node, `vmid=${s.vmid}`))).length) return `${s.name} may be damaged: a task is working on it. Do not start or change it before that task has ended`
  let conf: Conf
  try { conf = await ask(() => env.pve.fetchStrict<Conf>(`/nodes/${seg(s.node)}/${s.type}/${s.vmid}/config`)) } catch (e) {
    if (!/does not exist/.test(short(e))) return harmed('its configuration cannot be read')
    const at = await nodeOf(env, c, s)
    if (at === null) return harmed('it is no longer there: Proxmox deleted it and did not finish restoring it', false)
    return `${s.name} is on ${at} now, not on ${s.node}: someone moved it, and HyperProx did not look at it there. Look at it before you start or change it`
  }
  const same = confKey(conf) === s.before
  if (conf.lock) return harmed(same ? unlockWords(s.type, s.vmid, s.node, String(conf.lock)).replace(/\.$/, '') : `the restore was cut off half-way (lock "${conf.lock}")`)
  if (!same) return harmed('its configuration is not what it was before')
  const gone = await ask(() => missingDisks(env, s.node, s.vmid, s.disks))
  return gone.length ? harmed(`its disk ${gone.join(', ')} is gone`) : null
}

/** The other node a guest is on now, or null when it is on none. The cluster's list can be ten seconds old, so one that still has it here is read again. */
async function nodeOf(env: Env, c: JobCtx, s: OverState): Promise<string | null> {
  for (let i = 0; ; i++) {
    const rows = await patient(env, c, s, () => env.pve.fetchStrict<Row[]>('/cluster/resources?type=vm'))
    if (!Array.isArray(rows)) throw new Error('the guests of the cluster cannot be listed')
    const at = rows.find(r => Number(r?.vmid) === s.vmid)?.node
    if (at === undefined || (at === s.node && i >= 6)) return null
    if (at !== s.node) return String(at)
    await sleepOf(env)(2500)
  }
}

/** After a restart of HyperProx: wait for the restore that was asked for. */
export async function resumeOverJob(env: Env, c: JobCtx, rec: JobRec): Promise<Record<string, unknown>> {
  let release = () => {}
  try { release = lockGuest(rec.over!.vmid, 'a restore', env.cluster) } catch { /* another change came first; this one only looks */ }
  c.log('HyperProx was restarted. Looking how far the restore is.')
  try { return await conclude(env, c, rec.over!, null) } finally { release() }
}
