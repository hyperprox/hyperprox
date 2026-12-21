// =============================================================================
//  HyperProx — shrink a container's disk (routes/guest-disk.ts)
//
//  Proxmox cannot shrink a volume, so this does what a person would by hand, as one job with visible steps:
//    check (used space + 15% must fit) → back up (and protect the backup) → shut down → restore over the same ID
//    with the smaller disk → start and check it runs.
//  The ID, address and config stay the same. A container that was asked to stop is always brought back: from the
//  backup at the old size if the restore may have touched it, or simply started. Every change is written to a job
//  file first, with the ID of each Proxmox task, so a restart finishes or undoes a half-done job without starting a
//  second restore over a running one. One change per guest at a time (an in-process lock plus the job file).
//  The backup is kept (protected) until the person says it looks good, or 7 days pass. A VM is never shrunk here.
// =============================================================================

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { GuestPve } from './guest-config/service'
import { DiskRefusal, describeDisk, readDisks, type GuestRef } from './guest-disk'
import { appLog } from './log-once'

const GIB = 1024 ** 3
export const MARGIN = 1.15
export const VM_SHRINK_LINE = 'A VM cannot be shrunk from here: its disk has to be made smaller inside its operating system first.'
export const SHRINK_LINE = 'HyperProx will back this container up, stop it, restore it with the smaller disk and start it again: expect a few minutes of downtime.'

export type StepId = 'check' | 'backup' | 'stop' | 'restore' | 'start'
export const STEP_LABELS: Record<StepId, string> = { check: 'Checking the space', backup: 'Backing up', stop: 'Shutting down', restore: 'Restoring with the smaller disk', start: 'Starting and checking it runs' }
export interface Step { id: StepId; label: string; state: 'pending' | 'running' | 'done' | 'failed' | 'skipped' }
export type JobState = 'running' | 'done' | 'rolled_back' | 'failed' | 'undone' | 'accepted'
export interface Backup { storage: string; volid: string }
export interface TaskRef { what: string; upid: string }

export interface ShrinkJob {
  id: string; guest: GuestRef; disk: string; fromGiB: number; toGiB: number; by: string
  steps: Step[]; state: JobState; message: string
  backup: Backup | null
  /** Fresh backups taken just before each Undo, so what was written since the shrink is not lost (a second Undo keeps the first's). */
  safety: Backup[]
  note: string | null
  storage: string; ha: boolean; wasRunning: boolean
  /** Set (and written) BEFORE the shut-down is asked for / the restore is started: from then on the container must be brought back. */
  stopRequested: boolean; restoreStarted: boolean
  /** The operation in progress or last run: its restore phases and recovery target are its own. */
  op: 'shrink' | 'undo' | 'restore'
  /** The container may be stopped and could not be brought back: the person has been told and must act. */
  down: boolean
  /** The person has dealt with a failed or rolled-back job. */
  resolved: boolean
  /** Every Proxmox task this job started, in order. */
  tasks: TaskRef[]
  startedAt: number; finishedAt: number | null
  expiresAt: number | null; noticed: boolean
  /** A job file that could not be written, or other thing the person should know. */
  warning: string | null
  recoverTries: number
}

export const KEEP_MS = 7 * 24 * 3600_000
const NOTICE_MS = 24 * 3600_000
const MAX_RECOVER_TRIES = 30

// ── the job file ──
let storeDir: string | null | undefined
const dataDir = () => storeDir === undefined ? (process.env.HYPERPROX_DATA_DIR || path.resolve(__dirname, '..', '..', '..', '..', 'data')) : storeDir
/** Where the job file lives (null: nowhere, for tests). */
export function setStoreDir(d: string | null): void { storeDir = d }
export class PersistError extends Error {}
/** Writes every job. Throws PersistError when it cannot (the caller decides whether that stops the job). */
function persistStrict(): void {
  const dir = dataDir(); if (!dir) return
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const f = path.join(dir, 'guest-shrink-jobs.json'), t = `${f}.${process.pid}.tmp`
    fs.writeFileSync(t, JSON.stringify([...jobs.values()]), { mode: 0o600 }); fs.renameSync(t, f)
  } catch (e) { throw new PersistError(`The job file could not be written (${String((e as Error)?.message ?? e)}).`) }
}
/** Same, for steps where the job must carry on: the failure is logged and shown on the job. */
function persist(job?: ShrinkJob): void {
  try { persistStrict() } catch (e) { appLog.error(`[guest-shrink] ${(e as Error).message}`); if (job) job.warning = (e as Error).message }
}
function loadJobs(): ShrinkJob[] {
  const dir = dataDir(); if (!dir) return []
  try { const a = JSON.parse(fs.readFileSync(path.join(dir, 'guest-shrink-jobs.json'), 'utf8')); return Array.isArray(a) ? a.filter(j => j && typeof j.id === 'string' && j.guest).map(j => ({ tasks: [], warning: null, recoverTries: 0, restoreStarted: false, stopRequested: !!j.stopped, op: 'shrink', down: false, resolved: false, ...j, safety: Array.isArray(j.safety) ? j.safety : j.safetyBackup ? [j.safetyBackup] : [] })) : [] } catch { return [] }
}

export interface ShrinkDeps {
  pve: GuestPve
  audit: (action: string, resource: string, details: Record<string, unknown>) => Promise<void>
  /** Tells the person (a high-severity notice) that a container may be down. */
  notify?: (j: ShrinkJob, kind: 'down') => Promise<void>
  /** Waits between polls: replaced in tests. */
  sleep?: (ms: number) => Promise<void>
}
const nap = (d: ShrinkDeps) => d.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
const enc = encodeURIComponent
const base = (g: GuestRef) => `/nodes/${enc(g.node)}/lxc/${g.vmid}`
const jobs = new Map<string, ShrinkJob>()
export const jobById = (id: string) => jobs.get(id) ?? null
export const activeJobFor = (g: GuestRef) => [...jobs.values()].find(j => j.state === 'running' && j.guest.vmid === g.vmid) ?? null
export function resetJobs() { jobs.clear(); locks.clear(); storeDir = null }

// ── one change per guest: an in-process lock, taken before any await ──
const locks = new Set<number>()
const BUSY = 'A change to this container is already running.'
export function takeLock(g: GuestRef): () => void {
  if (locks.has(g.vmid) || activeJobFor(g)) throw new DiskRefusal(BUSY)
  locks.add(g.vmid)
  return () => { locks.delete(g.vmid) }
}
/** Runs `fn` holding the guest's lock (grow, undo, accept and keep use this); refuses while anything else is running. */
export async function withGuestLock<T>(g: GuestRef, fn: () => Promise<T>): Promise<T> {
  const release = takeLock(g)
  try { return await fn() } finally { release() }
}

/** The smallest size (whole GiB) that holds `used` bytes with the 15% margin. */
export const minGiB = (used: number) => Math.max(1, Math.ceil(used * MARGIN / GIB))

export interface ShrinkPlan { disk: string; storage: string; fromGiB: number; toGiB: number; used: number; running: boolean; ha: boolean }

/** Everything that has to be true before anything is touched. Throws a DiskRefusal with the one-line reason. */
export async function planShrink(pve: GuestPve, g: GuestRef, diskKey: string, toGiB: number): Promise<ShrinkPlan> {
  if (g.type !== 'lxc') throw new DiskRefusal(VM_SHRINK_LINE)
  const view = await readDisks(pve, g)
  if (view.template) throw new DiskRefusal('A template’s disk cannot be changed.')
  const disk = view.disks.find(d => d.key === diskKey)
  if (!disk) throw new DiskRefusal(`${diskKey} is not a disk of this container.`, 'not_found')
  if (disk.blocked || disk.bytes === null || !disk.storage) throw new DiskRefusal(disk.blocked ?? 'This disk cannot be changed.')
  const cfg = await pve.get<Record<string, any>>(`${base(g)}/config`)
  if (Number(cfg.protection) === 1) throw new DiskRefusal('This container is protected against removal, and a restore replaces it. Turn protection off first.')
  if (cfg.lock) throw new DiskRefusal(`This container is locked (${String(cfg.lock).slice(0, 20)}): something else is working on it. Try again when that is done.`)
  for (const k of Object.keys(cfg)) {
    if (/^unused\d+$/.test(k)) throw new DiskRefusal('This container has unused disks, which a backup does not carry over. Remove them first.')
    if (!/^mp\d+$/.test(k)) continue
    const d = describeDisk(k, cfg[k])
    if (d.blocked) throw new DiskRefusal(`This container has a mount point (${k}) that a backup cannot carry over, so it is not shrunk here.`)
    if (/(^|,)backup=0(,|$)/.test(String(cfg[k]))) throw new DiskRefusal(`Mount point ${k} is left out of backups, so a restore would lose it. It is not shrunk here.`)
  }
  let snaps: any[]
  try { snaps = await pve.get<any[]>(`${base(g)}/snapshot`) } catch { throw new DiskRefusal('This container’s snapshots could not be read, so it is not shrunk.') }
  if ((snaps ?? []).some(s => s?.name && s.name !== 'current')) throw new DiskRefusal('This container has snapshots, which a restore would delete. Remove them first.')
  const from = Math.round(disk.bytes / GIB)
  if (toGiB >= from) throw new DiskRefusal('That is not smaller than the disk is now.')
  const st = await pve.get<any>(`${base(g)}/status/current`)
  const running = st?.status === 'running'
  const used = disk.key === 'rootfs' ? Number(st?.disk) : NaN
  if (disk.key !== 'rootfs') throw new DiskRefusal('Only the root disk can be shrunk from here.')
  if (!running || !Number.isFinite(used) || used <= 0) throw new DiskRefusal('Start the container once so its used space can be read, then shrink it.')
  const min = minGiB(used)
  if (toGiB < min) throw new DiskRefusal(`It uses ${(used / GIB).toFixed(1)} GB, so the smallest size that works is ${min} GB.`)
  const ha = await pve.get<any>(`/cluster/ha/resources/ct:${g.vmid}`).then(() => true, () => false)
  return { disk: disk.key, storage: disk.storage, fromGiB: from, toGiB, used, running, ha }
}

/** Where the backup goes: the cluster's PBS storage if it has room, else any backup storage with room. */
export async function pickBackupStorage(pve: GuestPve, node: string, need: number): Promise<string> {
  const list = await pve.get<any[]>(`/storage?content=backup`).catch(() => [])
  const rows: Array<{ id: string; pbs: boolean; avail: number }> = []
  for (const s of list ?? []) {
    const st = await pve.get<any>(`/nodes/${enc(node)}/storage/${enc(s.storage)}/status`).catch(() => null)
    if (st && st.active !== 0 && Number(st.avail) >= need) rows.push({ id: s.storage, pbs: s.type === 'pbs', avail: Number(st.avail) })
  }
  rows.sort((a, b) => Number(b.pbs) - Number(a.pbs) || b.avail - a.avail)
  if (!rows.length) throw new Error('No backup storage has room for a backup of this container.')
  return rows[0].id
}

const step = (job: ShrinkJob, id: StepId, state: Step['state']) => { job.steps.find(s => s.id === id)!.state = state; persist(job) }
const held = (j: ShrinkJob): Backup[] => [j.backup, ...j.safety].filter((b): b is Backup => !!b)
/** A job has reached an end. Its backups are removed after 7 days (notice first), unless the container may be down: then they stay until the person acts. */
const finish = (job: ShrinkJob, _keepBackup = true) => { job.finishedAt = Date.now(); job.expiresAt = held(job).length && !job.down ? job.finishedAt + KEEP_MS : null; job.noticed = false; persist(job) }
async function markDown(d: ShrinkDeps, job: ShrinkJob): Promise<void> { job.down = true; job.expiresAt = null; persist(job); await aud(d, job, 'down'); await d.notify?.(job, 'down').catch(() => {}) }
const aud = (d: ShrinkDeps, job: ShrinkJob, what: string, extra: Record<string, unknown> = {}) =>
  d.audit('guest.disk.shrink', `lxc/${job.guest.vmid}`, { by: job.by, node: job.guest.node, disk: job.disk, fromGiB: job.fromGiB, toGiB: job.toGiB, step: what, ...extra }).catch(() => {})
const words = (e: unknown) => String((e as Error)?.message ?? e)
const goneWords = (e: unknown) => /does not exist|not found|HTTP 404|no such/i.test(words(e))

/** Writes the task id (strictly: a task we cannot find again is a task we may run twice), then waits for it. */
async function runTask(d: ShrinkDeps, job: ShrinkJob, what: string, upid: unknown, tries = 1800): Promise<string | null> {
  if (typeof upid !== 'string' || !upid.startsWith('UPID:')) return null
  job.tasks.push({ what, upid }); persist(job)
  await waitTask(d, job.guest.node, upid, what, tries)
  return upid
}
async function waitTask(d: ShrinkDeps, node: string, upid: string, what: string, tries = 1800): Promise<void> {
  for (let i = 0; i < tries; i++) {
    const s = await d.pve.get<any>(`/nodes/${enc(node)}/tasks/${enc(upid)}/status`)
    if (s?.status === 'stopped') { if (s.exitstatus === 'OK') return; throw new Error(`${what} failed: ${s.exitstatus ?? 'unknown error'}`) }
    await nap(d)(2000)
  }
  throw new Error(`${what} did not finish in time.`)
}

async function untilStatus(d: ShrinkDeps, g: GuestRef, want: string, what: string, tries = 60): Promise<void> {
  for (let i = 0; i < tries; i++) {
    const st = await d.pve.get<any>(`${base(g)}/status/current`).catch(() => null)
    if (st?.status === want) return
    await nap(d)(2000)
  }
  throw new Error(`${what}: it did not become ${want}.`)
}

async function power(d: ShrinkDeps, job: ShrinkJob, to: 'stopped' | 'started'): Promise<void> {
  const g = job.guest
  if (job.ha) await d.pve.put(`/cluster/ha/resources/ct:${g.vmid}`, { state: to })   // never a direct stop/start of an HA container
  else if (to === 'stopped') await runTask(d, job, 'shutdown', await d.pve.post(`${base(g)}/status/shutdown`, { timeout: '60', forceStop: '1' }))
  else await runTask(d, job, 'start', await d.pve.post(`${base(g)}/status/start`))
  await untilStatus(d, g, to === 'stopped' ? 'stopped' : 'running', to === 'stopped' ? 'Shut down' : 'Start')
}

async function restore(d: ShrinkDeps, job: ShrinkJob, from: Backup, gib: number): Promise<void> {
  const g = job.guest
  job.restoreStarted = true; persistStrict()
  await runTask(d, job, 'restore', await d.pve.post(`/nodes/${enc(g.node)}/lxc`, { vmid: String(g.vmid), ostemplate: from.volid, restore: '1', force: '1', [job.disk]: `${job.storage}:${gib}` }))
}

/** Backs the container up and returns the exact archive the task reports (from its log), checked on the storage. */
async function takeBackup(d: ShrinkDeps, job: ShrinkJob, need: number): Promise<Backup> {
  const g = job.guest
  const storage = await pickBackupStorage(d.pve, g.node, need)
  let upid: string | null = null
  const archive = async (): Promise<Backup | null> => {
    if (!upid) return null
    const log = await d.pve.get<any[]>(`/nodes/${enc(g.node)}/tasks/${enc(upid)}/log?limit=5000`).catch(() => [])
    const text = (log ?? []).map(l => String(l?.t ?? '')).join('\n')
    const dump = /creating vzdump archive '([^']+)'/.exec(text), pbs = /creating Proxmox Backup Server archive '([^']+)'/.exec(text)
    return dump ? { storage, volid: `${storage}:backup/${dump[1].split('/').pop()}` } : pbs ? { storage, volid: `${storage}:backup/${pbs[1]}` } : null
  }
  try {
    upid = await runTask(d, job, `backup:${storage}`, await d.pve.post(`/nodes/${enc(g.node)}/vzdump`, { vmid: String(g.vmid), storage, mode: 'snapshot', compress: 'zstd' }))
  } catch (e) {
    // A backup that failed part-way may have left an archive: the one this task names is removed.
    const left = await archive(); if (left) await removeBackup(d, g, left).catch(() => {})
    throw e
  }
  const b = await archive()
  if (!b) throw new Error(upid ? 'The backup finished but its log does not name the archive, so it cannot be identified.' : 'The backup did not report a task, so it cannot be identified.')
  const items = await d.pve.get<any[]>(`/nodes/${enc(g.node)}/storage/${enc(storage)}/content?content=backup&vmid=${g.vmid}`)
  if (!(items ?? []).some(i => i.volid === b.volid && Number(i.size) > 0)) throw new Error('The backup finished but is not on the storage.')
  try { await setProtected(d, g, b, true) }   // so a prune job cannot remove what a restore may need
  catch (e) { await removeBackup(d, g, b).catch(() => {}); throw e }
  return b
}
async function setProtected(d: ShrinkDeps, g: GuestRef, b: Backup, on: boolean): Promise<void> {
  await d.pve.put(`/nodes/${enc(g.node)}/storage/${enc(b.storage)}/content/${enc(b.volid)}`, { protected: on ? '1' : '0' })
}
async function removeBackup(d: ShrinkDeps, g: GuestRef, b: Backup): Promise<void> {
  if (!d.pve.del) throw new Error('This connection cannot remove the backup.')
  // A protected volume cannot be deleted: lift the protection, delete, and put it back if the delete failed.
  await setProtected(d, g, b, false)
  try { await d.pve.del(`/nodes/${enc(g.node)}/storage/${enc(b.storage)}/content/${enc(b.volid)}`) }
  catch (e) { await setProtected(d, g, b, true).catch(() => {}); throw e }
}

export function startShrink(deps: ShrinkDeps, g: GuestRef, plan: ShrinkPlan, by: string): ShrinkJob {
  // Everything up to the first await is synchronous: the lock, the re-check and the job file cannot be raced.
  const release = takeLock(g)
  const job: ShrinkJob = {
    id: randomUUID(), guest: g, disk: plan.disk, fromGiB: plan.fromGiB, toGiB: plan.toGiB, by, state: 'running', message: '', backup: null, safety: [], note: null,
    storage: plan.storage, ha: plan.ha, wasRunning: plan.running, stopRequested: false, restoreStarted: false, op: 'shrink', down: false, resolved: false, tasks: [],
    startedAt: Date.now(), finishedAt: null, expiresAt: null, noticed: false, warning: null, recoverTries: 0,
    steps: (Object.keys(STEP_LABELS) as StepId[]).map(id => ({ id, label: STEP_LABELS[id], state: 'pending' as const })),
  }
  jobs.set(job.id, job)
  try { persistStrict() } catch (e) { jobs.delete(job.id); release(); throw new DiskRefusal(`${(e as Error).message} Nothing was changed.`) }
  void run(deps, job, plan).catch(e => { job.state = 'failed'; job.message = words(e) }).finally(release)
  return job
}

async function run(d: ShrinkDeps, job: ShrinkJob, plan: ShrinkPlan): Promise<void> {
  const g = job.guest
  await aud(d, job, 'start')
  try {
    step(job, 'check', 'running')
    await planShrink(d.pve, g, plan.disk, plan.toGiB)   // again, now that this job holds the guest
    step(job, 'check', 'done')
    step(job, 'backup', 'running')
    job.backup = await takeBackup(d, job, Math.ceil(plan.used * 1.1))
    step(job, 'backup', 'done'); await aud(d, job, 'backup', { volid: job.backup.volid })
  } catch (e) {
    // Nothing on the container was touched; a backup that was made for nothing is removed.
    const failed = job.steps.find(s => s.state === 'running'); if (failed) failed.state = 'failed'
    if (job.backup) await removeBackup(d, g, job.backup).then(() => { job.backup = null }, () => {})
    job.state = 'failed'; job.message = `${words(e)} Nothing was changed.`; finish(job, false)
    await aud(d, job, 'failed', { error: words(e).slice(0, 300) }); return
  }
  try {
    // From here the container may go down: the job file says so before it is asked to.
    job.stopRequested = true; persistStrict()
  } catch (e) {
    await removeBackup(d, g, job.backup!).then(() => { job.backup = null }, () => {})
    job.state = 'failed'; job.message = `${words(e)} Nothing was changed.`; finish(job, false); await aud(d, job, 'failed', { error: words(e) }); return
  }
  try {
    step(job, 'stop', 'running'); await power(d, job, 'stopped'); step(job, 'stop', 'done')
    step(job, 'restore', 'running'); await restore(d, job, job.backup!, plan.toGiB); step(job, 'restore', 'done')
    step(job, 'start', 'running'); await power(d, job, 'started')
    const cfg = await d.pve.get<Record<string, any>>(`${base(g)}/config`)
    const now = describeDisk(plan.disk, cfg?.[plan.disk])
    if (!now.bytes || Math.round(now.bytes / GIB) !== plan.toGiB) throw new Error('The container runs but its disk is not the new size.')
    step(job, 'start', 'done')
    job.state = 'done'; job.message = `Done: ${plan.disk} is now ${plan.toGiB} GB and the container is running. The backup is kept in case you want to undo.`
    finish(job, true); await aud(d, job, 'done')
  } catch (e) {
    const failed = job.steps.find(s => s.state === 'running'); if (failed) failed.state = 'failed'
    await aud(d, job, 'failed', { error: words(e).slice(0, 300) })
    await putBack(d, job, words(e))
  }
}

/**
 * After a failure with the container possibly down: say what is true and make the container run.
 * Running and unchanged -> nothing to do. Stopped and never restored over -> just start it. Possibly restored over -> restore the backup
 * at the old size, then start. Whatever happens, it never says "nothing was changed" about a container it did not check.
 */
async function putBack(d: ShrinkDeps, job: ShrinkJob, why: string): Promise<void> {
  const g = job.guest
  try {
    const st = await d.pve.get<any>(`${base(g)}/status/current`).catch(e => { if (goneWords(e)) return null; throw e })
    const cfg: Record<string, any> = st ? await d.pve.get<Record<string, any>>(`${base(g)}/config`).catch(() => ({})) : {}
    const size = describeDisk(job.disk, cfg?.[job.disk]).bytes
    const gib = size ? Math.round(size / GIB) : null
    if (st?.status === 'running' && gib === job.fromGiB) {
      job.state = 'failed'; job.message = `${why} The container is running at its original size (${job.fromGiB} GB).`; finish(job, true); await aud(d, job, 'rolled_back_not_needed'); return
    }
    if (st && !job.restoreStarted) {
      await power(d, job, 'started')
      job.state = 'failed'; job.message = `${why} The container was stopped, so it was started again at its original size (${job.fromGiB} GB).`; finish(job, true); await aud(d, job, 'restarted'); return
    }
    if (!job.backup) throw new Error('there is no backup to restore from')
    await restore(d, job, job.backup, job.fromGiB)
    await power(d, job, 'started')
    job.state = 'rolled_back'; job.message = `${why} The container was restored from its backup at the original size (${job.fromGiB} GB) and started.`; finish(job, true); await aud(d, job, 'rolled_back')
  } catch (e2) {
    job.state = 'failed'
    job.message = `${why} Putting the container back also failed (${words(e2)}). It may be down.${job.backup ? ` Restore ${job.backup.volid} from Proxmox to recover it.` : ''}`
    finish(job, false); await aud(d, job, 'rollback_failed'); await markDown(d, job)
  }
}

/** Undo: a fresh safety backup of the container as it is, then the kept backup restored at the old size. A failed restore starts whatever exists. */
export async function undoShrink(deps: ShrinkDeps, job: ShrinkJob): Promise<void> {
  if (job.state !== 'done' || !job.backup) throw new DiskRefusal('There is nothing to undo.')
  const release = takeLock(job.guest)
  try {
    const g = job.guest
    job.state = 'running'; job.note = 'Undoing'; job.expiresAt = null
    job.op = 'undo'; job.restoreStarted = false; job.stopRequested = false; persist(job)   // this operation's phases start clean
    const cfg: Record<string, any> = await deps.pve.get<Record<string, any>>(`${base(g)}/config`).catch(() => ({}))
    job.storage = String(cfg?.[job.disk] ?? '').split(':')[0] || job.storage
    await aud(deps, job, 'undo')
    try {
      job.safety.push(await takeBackup(deps, job, 1))
      persist(job)
      job.stopRequested = true; persistStrict()
      await power(deps, job, 'stopped')
      await restore(deps, job, job.backup!, job.fromGiB)
      await power(deps, job, 'started')
      job.state = 'undone'; job.message = `Undone: ${job.disk} is back to ${job.fromGiB} GB. What was written since the shrink is kept in a backup for 7 days.`; job.note = null; job.op = 'shrink'
      finish(job, true); await aud(deps, job, 'undone')
    } catch (e) {
      const why = words(e); job.note = null
      let tail = '', couldNotStart = false
      try {
        const st = await deps.pve.get<any>(`${base(g)}/status/current`).catch(() => null)
        if (st?.status !== 'running') {
          // The restore may have failed part-way: put the container's latest state back if there is one, then start whatever exists.
          if (job.restoreStarted && job.safety.length) { try { await restore(deps, job, job.safety[job.safety.length - 1], job.toGiB) } catch { /* start what exists */ } }
          await power(deps, job, 'started')
          tail = ' The container was started again.'
        } else tail = ' The container is still running.'
      } catch (e2) { tail = ` It could not be started (${words(e2)}); it may be down.`; couldNotStart = true }
      job.state = 'done'; job.expiresAt = Date.now() + KEEP_MS; job.restoreStarted = false; job.op = 'shrink'; persist(job)
      job.message = `Undo failed: ${why}.${tail} The backups ${held(job).map(b => b.volid).join(', ')} are still there to restore from Proxmox.`
      await aud(deps, job, 'undo_failed')
      // A container that could not be started is a job the person must act on: Restore original or Start it, and a critical notice.
      if (couldNotStart) { job.state = 'failed'; await markDown(deps, job) }
      throw new DiskRefusal(job.message)
    }
  } finally { release() }
}

/** The state is written before the backups go; one that cannot be removed stays listed (and protected), and the job is left as it was. */
async function removeAll(deps: ShrinkDeps, job: ShrinkJob, to: JobState, msg: string, audit: string): Promise<void> {
  const prev = { state: job.state, message: job.message, expiresAt: job.expiresAt }
  const list = held(job), gone: string[] = []
  job.state = to; job.message = msg; job.expiresAt = null; persistStrict()
  try {
    for (const b of list) { await removeBackup(deps, job.guest, b); gone.push(b.volid); if (job.backup?.volid === b.volid) job.backup = null; job.safety = job.safety.filter(x => x.volid !== b.volid); persist(job) }
    job.resolved = true; persist(job); await aud(deps, job, audit, { volids: gone })
  } catch (e) { job.state = prev.state; job.message = prev.message; job.expiresAt = prev.expiresAt; persist(job); await aud(deps, job, `${audit}_failed`, { error: words(e).slice(0, 200), removed: gone }); throw e }
}

/** "Looks good": the backups are removed. Refused while anything else is running on the guest. */
export async function acceptShrink(deps: ShrinkDeps, job: ShrinkJob): Promise<void> {
  if (!['done', 'undone', 'rolled_back', 'failed'].includes(job.state) || job.down || !held(job).length) throw new DiskRefusal(job.down ? 'The container may be down: restore it or start it first.' : 'There is nothing to confirm.')
  await withGuestLock(job.guest, () => removeAll(deps, job, 'accepted', 'Kept as it is now. The backup was removed.', 'accepted'))
}

/** "Keep it longer": the backup stays another 7 days, and the person is told again before it goes. */
export function keepLonger(job: ShrinkJob, now = Date.now()): void {
  if (!['done', 'undone', 'rolled_back', 'failed'].includes(job.state) || !held(job).length) throw new DiskRefusal('There is no kept backup to extend.')
  if (locks.has(job.guest.vmid) || activeJobFor(job.guest)) throw new DiskRefusal(BUSY)
  job.expiresAt = Math.max(job.expiresAt ?? now, now) + KEEP_MS; job.noticed = false; persist(job)
}
/** The kept backup of a finished shrink on this guest, if any (the page offers Undo / Looks good again). */
export const keptJobFor = (g: GuestRef) => [...jobs.values()].find(j => j.state === 'done' && !!j.backup && j.guest.node === g.node && j.guest.vmid === g.vmid) ?? null

/** Hourly: a notice a day before a kept backup goes, then the removal. Skips any guest something is running on. */
export async function sweepKept(deps: ShrinkDeps, tell: (j: ShrinkJob, days: number) => Promise<void>, now = Date.now()): Promise<void> {
  for (const j of [...jobs.values()]) {
    if (!['done', 'undone', 'rolled_back', 'failed'].includes(j.state) || !held(j).length || j.expiresAt === null || j.down) continue
    if (locks.has(j.guest.vmid) || activeJobFor(j.guest)) continue
    if (now >= j.expiresAt) {
      try { await withGuestLock(j.guest, () => removeAll(deps, j, 'accepted', 'Kept as it is now. The backup was removed after 7 days.', 'expired')) } catch { /* audited; tried again next hour */ }
    } else if (!j.noticed && now >= j.expiresAt - NOTICE_MS) {
      j.noticed = true; persist(j); await tell(j, 1).catch(() => { j.noticed = false })
    }
  }
}

/** Failed or rolled-back jobs the person has not dealt with yet, and that have something to deal with (a container that may be down, or a kept backup). */
export const unresolvedFor = (g: GuestRef) => [...jobs.values()].filter(j => j.guest.vmid === g.vmid && j.guest.node === g.node && (j.state === 'failed' || j.state === 'rolled_back') && !j.resolved && (j.down || held(j).length > 0))

/** "Restore original": the kept backup restored at the old size and started. For a container that may be down after a failed shrink. */
export async function restoreOriginal(deps: ShrinkDeps, job: ShrinkJob): Promise<void> {
  if (!['failed', 'rolled_back'].includes(job.state)) throw new DiskRefusal(job.state === 'done' || job.state === 'undone' ? 'This shrink finished: use Undo to go back.' : 'There is nothing to restore.')
  if (!job.backup) throw new DiskRefusal('There is no backup to restore from.')
  const release = takeLock(job.guest)
  try {
    const prev = job.state
    job.state = 'running'; job.note = 'Restoring the original'; job.op = 'restore'; job.restoreStarted = false; job.stopRequested = true; job.expiresAt = null; persist(job)
    try {
      const st = await deps.pve.get<any>(`${base(job.guest)}/status/current`).catch(e => { if (goneWords(e)) return null; throw e })
      if (st?.status === 'running') await power(deps, job, 'stopped')
      await restore(deps, job, job.backup!, job.fromGiB)
      await power(deps, job, 'started')
      job.state = 'rolled_back'; job.down = false; job.resolved = true; job.note = null; job.op = 'shrink'
      job.message = `Restored: ${job.disk} is back to ${job.fromGiB} GB and the container is running.`; finish(job); await aud(deps, job, 'restored_original')
    } catch (e) {
      job.state = prev === 'running' ? 'failed' : prev; job.note = null; job.op = 'shrink'
      job.message = `Restoring the original failed: ${words(e)}. The backup ${job.backup!.volid} is still there to restore from Proxmox.`; persist(job); await aud(deps, job, 'restore_original_failed')
      throw new DiskRefusal(job.message)
    }
  } finally { release() }
}

/** "Start it": starts a container that may have been left stopped (through HA when it is HA-managed). */
export async function startIt(deps: ShrinkDeps, job: ShrinkJob): Promise<void> {
  if (!['failed', 'rolled_back'].includes(job.state)) throw new DiskRefusal('Nothing to start.')
  const release = takeLock(job.guest)
  try {
    const st = await deps.pve.get<any>(`${base(job.guest)}/status/current`).catch(e => { if (goneWords(e)) return null; throw e })
    if (!st) throw new DiskRefusal('The container does not exist any more. Use Restore original.')
    if (st.status !== 'running') await power(deps, job, 'started')
    job.down = false; job.resolved = true; job.message = `${job.message} Started by hand.`; finish(job); await aud(deps, job, 'started_by_hand')
  } finally { release() }
}

/**
 * At start, and on each retry until every job is settled: a job that was running when the API stopped is made safe.
 * A running Proxmox task of the job is waited for (never a second restore over a CT a restore is working on). A container
 * that was asked to stop is brought back: moved forward if its restore finished, otherwise restored at the old size from the verified
 * backup, or just started. A transient Proxmox error leaves the job for the next try (and after many tries says so on the job).
 * Returns true when every job is settled.
 */
export async function recoverJobs(deps: ShrinkDeps): Promise<boolean> {
  for (const j of loadJobs()) if (!jobs.has(j.id)) jobs.set(j.id, j)
  let settled = true
  for (const j of [...jobs.values()]) {
    if (j.state !== 'running') continue
    const release = (() => { try { return takeLockForRecovery(j.guest) } catch { return null } })()
    if (!release) { settled = false; continue }
    try { if (!await recoverOne(deps, j)) settled = false } finally { release() }
  }
  persist()
  return settled
}
const takeLockForRecovery = (g: GuestRef) => { if (locks.has(g.vmid)) throw new DiskRefusal(BUSY); locks.add(g.vmid); return () => { locks.delete(g.vmid) } }

async function recoverOne(d: ShrinkDeps, j: ShrinkJob): Promise<boolean> {
  const g = j.guest
  try {
    // A task of this job that is still running is waited for first.
    const last = j.tasks.at(-1)
    let lastOk: boolean | null = null
    if (last) {
      const s = await d.pve.get<any>(`/nodes/${enc(g.node)}/tasks/${enc(last.upid)}/status`).catch(e => { if (goneWords(e)) return null; throw e })
      if (s?.status === 'running') { await waitTask(d, g.node, last.upid, last.what, 600).catch(() => {}); lastOk = null }
      else if (s?.status === 'stopped') lastOk = s.exitstatus === 'OK'
      if (s?.status === 'running') { const again = await d.pve.get<any>(`/nodes/${enc(g.node)}/tasks/${enc(last.upid)}/status`); if (again?.status === 'running') throw new Error('a task is still running') ; lastOk = again?.exitstatus === 'OK' }
    }
    let st: any
    try { st = await d.pve.get<any>(`${base(g)}/status/current`) } catch (e) { if (goneWords(e)) st = null; else throw e }
    const cfg: Record<string, any> = st ? await d.pve.get<Record<string, any>>(`${base(g)}/config`).catch(() => ({})) : {}
    const bytes = describeDisk(j.disk, cfg?.[j.disk]).bytes
    const gib = bytes ? Math.round(bytes / GIB) : null
    const target = j.op === 'shrink' ? j.toGiB : j.fromGiB
    if (st?.status === 'running') {
      if (j.op !== 'shrink') { j.state = gib === j.fromGiB ? 'undone' : 'done'; j.op = 'shrink'; j.message = `HyperProx restarted during the ${j.state === 'undone' ? 'undo; it finished' : 'undo; it did not finish'}. The container is running at ${gib ?? 'an unknown number of'} GB.`; finish(j, true); await aud(d, j, 'recovered_undo'); return true }
      if (gib === j.toGiB && j.backup) { j.state = 'done'; j.message = `Done (finished while HyperProx restarted): ${j.disk} is now ${j.toGiB} GB. The backup is kept in case you want to undo.`; finish(j, true); await aud(d, j, 'recovered_done') }
      else { j.state = 'failed'; j.message = `HyperProx restarted during this job. The container is running at ${gib ?? 'an unknown number of'} GB${gib === j.fromGiB ? ', its original size; nothing was changed' : ''}.`; finish(j, true); await aud(d, j, 'recovered_running') }
      return true
    }
    if (st && !j.stopRequested) { await power(d, j, 'started'); j.state = 'failed'; j.message = 'HyperProx restarted during this job, before the container was stopped. It was started again; nothing was changed.'; finish(j, true); await aud(d, j, 'recovered'); return true }
    // Stopped, or gone mid-restore.
    if (st && gib === target && j.restoreStarted && lastOk !== false && last?.what === 'restore') {
      await power(d, j, 'started'); j.state = j.op === 'shrink' ? 'done' : 'undone'; j.op = 'shrink'; j.message = `Done (finished while HyperProx restarted): ${j.disk} is now ${j.toGiB} GB. The backup is kept in case you want to undo.`; finish(j, true); await aud(d, j, 'recovered_forward'); return true
    }
    let verified = false
    if (j.backup) {
      const items = await d.pve.get<any[]>(`/nodes/${enc(g.node)}/storage/${enc(j.backup.storage)}/content?content=backup&vmid=${g.vmid}`)
      verified = !!items?.some(i => i.volid === j.backup!.volid && Number(i.size) > 0)
    }
    if (verified && j.backup && (j.restoreStarted || !st)) {
      await restore(d, j, j.backup, j.fromGiB); await power(d, j, 'started')
      j.state = j.op === 'shrink' ? 'rolled_back' : 'undone'; j.op = 'shrink'; j.message = `HyperProx restarted during this job. The container was restored from its backup at ${j.fromGiB} GB and started.`; finish(j, true); await aud(d, j, 'recovered'); return true
    }
    if (st && Object.keys(cfg).length) {
      await power(d, j, 'started'); j.state = 'failed'; j.message = j.backup ? 'HyperProx restarted during this job. The backup could not be found on its storage, so the container was started as it was.' : 'HyperProx restarted during this job. There was no backup, so the container was started as it was.'; finish(j, true); await aud(d, j, 'recovered'); return true
    }
    throw Object.assign(new Error('The container is gone and there is no usable backup.'), { final: true })
  } catch (e) {
    if ((e as any)?.final || ++j.recoverTries >= MAX_RECOVER_TRIES) {
      j.state = 'failed'; j.message = `HyperProx restarted during this job and could not put the container back: ${words(e)}.${j.backup ? ` Restore ${j.backup.volid} from Proxmox.` : ''}`; finish(j, false); await aud(d, j, 'recover_failed'); await markDown(d, j); return true
    }
    persist(j)
    return false   // transient: tried again on the next pass
  }
}
