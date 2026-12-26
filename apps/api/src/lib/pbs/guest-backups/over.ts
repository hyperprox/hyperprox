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
import { BackupRefusal, form, seg, type Loaded } from './context'
import { type JobCtx, type JobRec } from './jobstore'
import { backupsOf, checkOver, disksIn, missingDisks, runningOn, SAFETY_NOTE, unlockWords, type Conf, type OverParams, type Row } from './over-checks'
import { checkSource, iso, nameOf, nowOf, silence, sleepOf, statusOf, TaskFailed, waitTask, type Env } from './restore'

export const OVER_STEPS = ['Check the backup and the guest', 'Keep the current state', 'Restore']

/** Not proved on real servers yet, so it is switched off unless this is set. */
export const overPaused = (): BackupRefusal | null => (process.env.HYPERPROX_RESTORE_OVER === '1' ? null
  : new BackupRefusal('paused', 'Restoring over an existing guest is paused until it has been proved on real servers. Restoring a backup as a new guest works.', 409))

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
const short = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300)
const userOf = (upid: string) => upid.split(':')[7] ?? ''

/** A read that is asked again for a day, until Proxmox answers: an answer with an error in it is an answer. */
async function patient<T>(env: Env, c: JobCtx, s: OverState, read: () => Promise<T>): Promise<T> {
  const start = nowOf(env), quiet = silence(c, s.node, 'the restore', m => raise(env, s, m))
  for (;;) {
    try { return await read() } catch (e) {
      const ms = nowOf(env) - start
      if (answered(e) || ms >= DAY) throw e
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
    const { safety, user } = await keep(env, c, l, p, safetyStorage).catch(e => { throw new Error(`${short(e)} Nothing was restored and ${name} was not changed.`) })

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
        form({ vmid: p.vmid, ...(type === 'lxc' ? { ostemplate: volid, restore: true } : { archive: volid }), force: true, start: false, storage }))
      await c.flush()
    } catch (e) { return await conclude(env, c, s, answered(e) ? e : null) }   // no answer is not a no: the task may be running
    return await conclude(env, c, s, null)
  } finally { release() }
}

/** A protected backup of the guest as it is now, seen on its storage. */
async function keep(env: Env, c: JobCtx, l: Loaded, p: OverParams, storage: string): Promise<{ safety: string; user: string }> {
  await c.step(OVER_STEPS[1])
  const old = (await backupsOf(env, p.node, storage, p.vmid)).map(r => r.volid)
  // Protected and remove=0: no keep rule deletes an old backup to make room for it, and none deletes it. stdexcludes=0: /tmp and /var/tmp too.
  const upid = await env.pve.fetchStrict<string>(`/nodes/${seg(p.node)}/vzdump`, 'POST', form({ vmid: p.vmid, storage, mode: 'stop', remove: false, protected: true, stdexcludes: false, 'notes-template': `${SAFETY_NOTE} ({{guestname}})` }))
  await waitTask(env, c, p.node, upid, { what: 'The safety backup' })
  const made = (await backupsOf(env, p.node, storage, p.vmid)).filter(r => !old.includes(r.volid))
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

/** Our restore, when Proxmox has it but HyperProx never heard its name: new, asked for by HyperProx, and of this very backup. Never someone else's. */
async function findRestore(env: Env, c: JobCtx, s: OverState): Promise<string | null> {
  const archive = s.source.volid.replace(/^[^:]*:(?:backup\/)?/, '')
  for (let i = 0; i < 15; i++) {
    for (const t of await patient(env, c, s, () => restoresOf(env, s.node, s.vmid))) {
      const upid = String(t.upid)
      if (s.seen.includes(upid) || userOf(upid) !== s.user) continue
      const log = await patient(env, c, s, () => env.pve.fetchStrict<Row[]>(`/nodes/${seg(s.node)}/tasks/${seg(upid)}/log?limit=50`))
      if (Array.isArray(log) && log.some(x => String(x?.t).includes(archive))) return upid
    }
    await sleepOf(env)(env.pollMs ?? 2000)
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
    if (!s.upid) throw new TaskFailed('Proxmox never started the restore.')
    await c.flush()
    await waitTask(env, c, s.node, s.upid, { what: 'The restore', blindMs: DAY, onSilent: m => raise(env, s, m) })
    const now = await patient(env, c, s, () => env.pve.fetchStrict<Conf>(`/nodes/${seg(s.node)}/${s.type}/${s.vmid}/config`)).catch(() => ({}) as Conf)
    const many = s.kept.length > 1, was = nameOf(now, s.vmid)
    await c.done(OVER_STEPS[2], `${s.name} was restored from ${iso(s.source.time)} and is off. Look at it, then start it.${Object.keys(now).length && was !== s.name ? ` In that backup it was called ${was}, and it is again.` : ''}${s.kept.length ? ` That backup has no ${s.kept.join(', ')}, so Proxmox kept ${many ? 'those disks' : 'that disk'} but no longer uses ${many ? 'them' : 'it'}: attach ${many ? 'them' : 'it'} again in Proxmox (an unused disk).` : ''}`)
    return { vmid: s.vmid, node: s.node, type: s.type, running: false, kept: `the state before the restore is in ${s.safety}. It is protected: delete it in Backups when you no longer need it` }
  } catch (e) { why = short(e); known = e instanceof TaskFailed }
  const doubt = known ? await untouched(env, c, s).catch(e => `Proxmox does not answer (${short(e)})`) : 'HyperProx could not see how the restore ended'
  if (doubt === null) throw new Error(`${why} ${s.name} is as it was before, and still off. The backup made just now is kept: ${s.safety}.`)
  const there = doubt !== GONE, tool = s.type === 'lxc' ? 'pct' : 'qm'
  const byHand = `${there ? `${tool} unlock ${s.vmid}; ` : ''}${s.type === 'lxc' ? `pct restore ${s.vmid} ${s.safety}` : `qmrestore ${s.safety} ${s.vmid}`}${there ? ' --force 1' : ''}${s.storage ? ` --storage ${s.storage}` : ''}`
  const m = `${why} ${s.name} may be damaged, and HyperProx changed nothing more: ${doubt}. Look at ${s.vmid} in Proxmox first. Only if its disks are gone, put the state from before back, on ${s.node} as root: ${byHand}. ${both}`
  await env.alert?.(s.vmid, `${s.name} may be damaged after a restore that failed`, [m]).catch(() => undefined)
  throw new Error(m)
}

const GONE = 'it is no longer there: Proxmox deleted it and did not finish restoring it'
/** Proof that the guest is as it was (null), or why there is none. */
async function untouched(env: Env, c: JobCtx, s: OverState): Promise<string | null> {
  const ask = <T>(read: () => Promise<T>) => patient(env, c, s, read)
  let conf: Conf
  try { conf = await ask(() => env.pve.fetchStrict<Conf>(`/nodes/${seg(s.node)}/${s.type}/${s.vmid}/config`)) } catch (e) { return /does not exist/.test(short(e)) ? GONE : 'its configuration cannot be read' }
  if ((await ask(() => runningOn(env, s.node, `vmid=${s.vmid}`))).length) return 'a task is working on it'
  const same = confKey(conf) === s.before
  if (conf.lock) return same ? unlockWords(s.type, s.vmid, s.node, String(conf.lock)).replace(/\.$/, '') : `the restore was cut off half-way (lock "${conf.lock}")`
  if (!same) return 'its configuration is not what it was before'
  const gone = await ask(() => missingDisks(env, s.node, s.vmid, s.disks))
  return gone.length ? `its disk ${gone.join(', ')} is gone` : null
}

/** After a restart of HyperProx: wait for the restore that was asked for. */
export async function resumeOverJob(env: Env, c: JobCtx, rec: JobRec): Promise<Record<string, unknown>> {
  let release = () => {}
  try { release = lockGuest(rec.over!.vmid, 'a restore', env.cluster) } catch { /* another change came first; this one only looks */ }
  c.log('HyperProx was restarted. Looking how far the restore is.')
  try { return await conclude(env, c, rec.over!, null) } finally { release() }
}
