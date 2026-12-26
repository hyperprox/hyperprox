// =============================================================================
//  HyperProx — shrink a container's disk (routes/guest-disk.ts)
//
//  Proxmox cannot shrink a volume, so this does what a person would by hand, as one job with visible steps:
//    check (used space + 15% must fit) → shut down → back up (and protect the backup) → restore over the same ID
//    with the smaller disk → start and check it runs.
//  It is shut down BEFORE the backup: the restore puts that backup in the container's place, so anything written
//  after a backup began would be lost. Undo keeps the same order. The container is off for the whole job.
//  The ID, address and config stay the same. A container that was asked to stop is always brought back: from the
//  backup at the old size if the restore may have touched it, or simply started (one that was stopped before an Undo
//  stays stopped). While HyperProx is locked, or Proxmox does not answer, the job waits. Every change is written to a job
//  file first, with the ID of each Proxmox task, so a restart finishes or undoes a half-done job without starting a
//  second restore over a running one. One change per guest at a time (an in-process lock plus the job file).
//  The backup is kept (protected) until the person says it looks good, or 7 days pass. A VM is never shrunk here.
// =============================================================================

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { GuestPve } from './guest-config/service'
import { DiskRefusal, describeDisk, readDisks, type GuestRef } from './guest-disk'
import { inBackups } from './pbs/guest-backups/plan'
import { appLog } from './log-once'

const GIB = 1024 ** 3
export const MARGIN = 1.15
export const VM_SHRINK_LINE = 'A VM cannot be shrunk from here: its disk has to be made smaller inside its operating system first.'
/** How long it is off, for every text that promises something about it (lib/confirm-text.ts says the same). */
export const OFFLINE_LINE = 'It is offline the whole time, the backup included: a few minutes for a small disk, an hour or more for a big one.'
export const SHRINK_LINE = `HyperProx will stop this container, back it up, restore it with the smaller disk and start it again. ${OFFLINE_LINE}`
export const SELF_LINE = 'HyperProx itself runs in this container. It would switch itself off half-way and could not finish, so its disk cannot be shrunk from here.'

export type StepId = 'check' | 'stop' | 'backup' | 'restore' | 'start'
export const STEP_LABELS: Record<StepId, string> = { check: 'Checking the space', stop: 'Shutting down', backup: 'Backing up while it is off', restore: 'Restoring with the smaller disk', start: 'Starting and checking it runs' }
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
  storage: string; ha: boolean
  /** It ran when this operation began, so it is started again at the end, whatever happens. */
  wasRunning: boolean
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
/** Polls of one task, 2 seconds apart: a day. Giving up on a task that still runs would start a second one over it. */
const TASK_POLLS = 43_200
/** Polls in a row that Proxmox did not answer before the job gives up on it: about half an hour. */
const BLIND_POLLS = 900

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
/** What is running now, in words, for lib/busy.ts. */
export const runningShrinks = (): string[] => [...jobs.values()].filter(j => j.state === 'running').map(j => `a disk shrink of container ${j.guest.vmid}`)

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

/** What a restore over this container would lose: a disk that no backup holds, or that does not come back as it was. */
function refuseLostMounts(cfg: Record<string, unknown>): void {
  for (const k of Object.keys(cfg).filter(x => /^mp\d+$/.test(x))) {
    if (describeDisk(k, cfg[k]).blocked) throw new DiskRefusal(`This container has a mount point (${k}) that a backup cannot carry over, so it is not shrunk here.`)
    if (!inBackups(cfg[k])) throw new DiskRefusal(`Mount point ${k} is left out of backups, so a restore would lose it. It is not shrunk here.`)
    // Proxmox: with a new root disk size given, the other mount points of the backup are not made again (API2/LXC.pm create_vm).
    throw new DiskRefusal(`This container has an extra disk (${k}). Proxmox would put its files on the smaller root disk and drop the extra one, so it is not shrunk here.`)
  }
}
/** Everything else that makes a restore over this container lose something, or fail. */
async function refuseRestoreOver(pve: GuestPve, g: GuestRef, cfg: Record<string, unknown>): Promise<void> {
  if (Number(cfg.protection) === 1) throw new DiskRefusal('This container is protected against removal, and a restore replaces it. Turn protection off first.')
  if (cfg.lock) throw new DiskRefusal(`This container is locked (${String(cfg.lock).slice(0, 20)}): something else is working on it. Try again when that is done.`)
  if (Object.keys(cfg).some(k => /^unused\d+$/.test(k))) throw new DiskRefusal('This container has unused disks, which a backup does not carry over. Remove them first.')
  // Proxmox drops raw lxc.* lines on a restore unless root@pam itself asks, which an API token never is (LXC/Create.pm).
  const raw = Array.isArray(cfg.lxc) ? cfg.lxc.map((l: unknown) => (Array.isArray(l) ? String(l[0] ?? '') : '')).filter(Boolean) : []
  if (raw.length) throw new DiskRefusal(`This container has settings that Proxmox drops when it restores a backup (${[...new Set(raw)].slice(0, 3).join(', ')}), so it is not shrunk here.`)
  refuseLostMounts(cfg)
  let snaps: any[]
  try { snaps = await pve.get<any[]>(`${base(g)}/snapshot`) } catch { throw new DiskRefusal('This container’s snapshots could not be read, so it is not shrunk.') }
  if ((snaps ?? []).some(s => s?.name && s.name !== 'current')) throw new DiskRefusal('This container has snapshots, which a restore would delete. Remove them first.')
}
/** Managed by HA (one that HA is told to ignore is stopped and started directly, as Proxmox itself does). */
const isHa = (pve: GuestPve, g: GuestRef) => pve.get<any>(`/cluster/ha/resources/ct:${g.vmid}`).then(r => r?.state !== 'ignored', () => false)

export interface ShrinkPlan { disk: string; storage: string; fromGiB: number; toGiB: number; used: number; running: boolean; ha: boolean }

/** Everything that has to be true before anything is touched. Throws a DiskRefusal with the one-line reason. */
export async function planShrink(pve: GuestPve, g: GuestRef, diskKey: string, toGiB: number): Promise<ShrinkPlan> {
  if (g.type !== 'lxc') throw new DiskRefusal(VM_SHRINK_LINE)
  const view = await readDisks(pve, g)
  if (view.template) throw new DiskRefusal('A template’s disk cannot be changed.')
  const disk = view.disks.find(d => d.key === diskKey)
  if (!disk) throw new DiskRefusal(`${diskKey} is not a disk of this container.`, 'not_found')
  if (disk.blocked || disk.bytes === null || !disk.storage) throw new DiskRefusal(disk.blocked ?? 'This disk cannot be changed.')
  if (disk.key !== 'rootfs') throw new DiskRefusal('Only the root disk can be shrunk from here.')
  const cfg = await pve.get<Record<string, any>>(`${base(g)}/config`)
  await refuseRestoreOver(pve, g, cfg)
  const from = Math.round(disk.bytes / GIB)
  if (toGiB >= from) throw new DiskRefusal('That is not smaller than the disk is now.')
  const st = await pve.get<any>(`${base(g)}/status/current`)
  const running = st?.status === 'running'
  const used = Number(st?.disk)
  if (!running || !Number.isFinite(used) || used <= 0) throw new DiskRefusal('Start the container once so its used space can be read, then shrink it.')
  const min = minGiB(used)
  if (toGiB < min) throw new DiskRefusal(`It uses ${(used / GIB).toFixed(1)} GB, so the smallest size that works is ${min} GB.`)
  return { disk: disk.key, storage: disk.storage, fromGiB: from, toGiB, used, running, ha: await isHa(pve, g) }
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

const backupNeed = (used: number) => Math.ceil(used * 1.1)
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
async function runTask(d: ShrinkDeps, job: ShrinkJob, what: string, upid: unknown): Promise<string | null> {
  if (typeof upid !== 'string' || !upid.startsWith('UPID:')) return null
  job.tasks.push({ what, upid }); persist(job)
  await waitTask(d, job.guest.node, upid, what)
  return upid
}
async function waitTask(d: ShrinkDeps, node: string, upid: string, what: string, tries = TASK_POLLS): Promise<void> {
  let blind = 0
  for (let i = 0; i < tries; i++) {
    // No answer is not an answer: the task goes on, and the container may be off, so the next poll asks again.
    const s = await d.pve.get<any>(`/nodes/${enc(node)}/tasks/${enc(upid)}/status`).then(r => { blind = 0; return r }, e => { if (goneWords(e) || ++blind >= BLIND_POLLS) throw e; return null })
    if (s?.status === 'stopped') { if (s.exitstatus === 'OK') return; throw new Error(`${what} failed: ${s.exitstatus ?? 'unknown error'}`) }
    await nap(d)(2000)
  }
  throw new Error(`${what} did not finish in time.`)
}

const LOCKED_NOTE = 'HyperProx is locked. This goes on when somebody signs in'
/** The same dependencies for a job that has begun: while HyperProx is locked nothing was sent, so each call waits and asks again. */
function waitsForUnlock(d: ShrinkDeps, job: ShrinkJob): ShrinkDeps {
  const held = async <T>(call: () => Promise<T>): Promise<T> => {
    for (let note: string | null | undefined; ;) {
      try { const r = await call(); if (note !== undefined) { job.note = note; persist(job) } return r }
      catch (e) {
        if ((e as Error)?.name !== 'VaultLockedError') throw e
        if (note === undefined) { note = job.note; job.note = LOCKED_NOTE; persist(job) }
        await nap(d)(5000)
      }
    }
  }
  const { pve } = d
  return { ...d, pve: { get: p => held(() => pve.get(p)), put: (p, a) => held(() => pve.put(p, a)), post: (p, a) => held(() => pve.post(p, a)), ...(pve.del ? { del: p => held(() => pve.del!(p)) } : {}) } as GuestPve }
}

async function untilStatus(d: ShrinkDeps, g: GuestRef, want: string, what: string, tries = 120): Promise<void> {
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
  job.restoreStarted = true
  try { persistStrict() } catch (e) { job.restoreStarted = false; throw e }   // not started, so the container's disk is as it was
  await runTask(d, job, 'restore', await d.pve.post(`/nodes/${enc(g.node)}/lxc`, { vmid: String(g.vmid), ostemplate: from.volid, restore: '1', force: '1', [job.disk]: `${job.storage}:${gib}` }))
}

/** The archive a backup task says it is making (from its log), or null. */
async function archiveOf(d: ShrinkDeps, g: GuestRef, storage: string, upid: string): Promise<Backup | null> {
  const log = await d.pve.get<any[]>(`/nodes/${enc(g.node)}/tasks/${enc(upid)}/log?limit=5000`).catch(() => [])
  const text = (log ?? []).map(l => String(l?.t ?? '')).join('\n')
  const dump = /creating vzdump archive '([^']+)'/.exec(text), pbs = /creating Proxmox Backup Server archive '([^']+)'/.exec(text)
  return dump ? { storage, volid: `${storage}:backup/${dump[1].split('/').pop()}` } : pbs ? { storage, volid: `${storage}:backup/${pbs[1]}` } : null
}
/** Backs the stopped container up and returns the exact archive the task reports, checked on the storage. */
async function takeBackup(d: ShrinkDeps, job: ShrinkJob, need: number): Promise<Backup> {
  const g = job.guest
  const storage = await pickBackupStorage(d.pve, g.node, need)
  // A task that fails is written down before it is waited for, so its archive can still be found.
  const archive = async (): Promise<Backup | null> => { const t = job.tasks.at(-1); return t?.what === `backup:${storage}` ? archiveOf(d, g, storage, t.upid) : null }
  let upid: string | null = null
  try {
    upid = await runTask(d, job, `backup:${storage}`, await d.pve.post(`/nodes/${enc(g.node)}/vzdump`, { vmid: String(g.vmid), storage, mode: 'stop', compress: 'zstd' }))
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
  // The restore replaces the container with this backup: if anything started it meanwhile, what it wrote is not in there.
  const st = await d.pve.get<any>(`${base(g)}/status/current`)
  if (st?.status !== 'stopped') { await removeBackup(d, g, b).catch(() => {}); throw new Error('Something started the container while it was being backed up, so the backup may miss its newest changes.') }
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

/** A backup nothing was restored from: the container is as it was, so it is not kept. One that cannot be removed stays listed. */
async function dropBackup(d: ShrinkDeps, job: ShrinkJob, b: Backup | null): Promise<void> {
  if (b) await removeBackup(d, job.guest, b).then(() => { job.backup = null }, () => {})
}
/** After a restart: the job's backup, or the one it was still making (a start may have followed that task). */
async function unfinishedBackup(d: ShrinkDeps, job: ShrinkJob): Promise<Backup | null> {
  const t = [...job.tasks].reverse().find(x => x.what.startsWith('backup:'))
  return job.backup ?? (t ? archiveOf(d, job.guest, t.what.slice('backup:'.length), t.upid) : null)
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

async function run(deps: ShrinkDeps, job: ShrinkJob, plan: ShrinkPlan): Promise<void> {
  const g = job.guest, d = waitsForUnlock(deps, job)
  await aud(d, job, 'start')
  try {
    step(job, 'check', 'running')
    await planShrink(d.pve, g, plan.disk, plan.toGiB)   // again, now that this job holds the guest
    await pickBackupStorage(d.pve, g.node, backupNeed(plan.used))   // no room is found out while it still runs
    step(job, 'check', 'done')
    // From here the container may go down: the job file says so before it is asked to.
    job.stopRequested = true; persistStrict()
  } catch (e) {
    const failed = job.steps.find(s => s.state === 'running'); if (failed) failed.state = 'failed'
    job.stopRequested = false; job.state = 'failed'; job.message = `${words(e)} Nothing was changed.`; finish(job, false)
    await aud(d, job, 'failed', { error: words(e).slice(0, 300) }); return
  }
  try {
    step(job, 'stop', 'running'); await power(d, job, 'stopped'); step(job, 'stop', 'done')
    step(job, 'backup', 'running'); job.backup = await takeBackup(d, job, backupNeed(plan.used)); step(job, 'backup', 'done')
    await aud(d, job, 'backup', { volid: job.backup.volid })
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
 * Never restored over -> its disk is as it was: just start it, and drop a backup made for nothing. Running and unchanged ->
 * nothing to do. Possibly restored over -> restore the backup at the old size, then start. Whatever happens, it never says "nothing was changed" about a container it did not check.
 */
async function putBack(d: ShrinkDeps, job: ShrinkJob, why: string): Promise<void> {
  const g = job.guest
  try {
    const st = await d.pve.get<any>(`${base(g)}/status/current`).catch(e => { if (goneWords(e)) return null; throw e })
    const cfg: Record<string, any> = st ? await d.pve.get<Record<string, any>>(`${base(g)}/config`).catch(() => ({})) : {}
    const size = describeDisk(job.disk, cfg?.[job.disk]).bytes
    const gib = size ? Math.round(size / GIB) : null
    const running = st?.status === 'running'
    if (st && (!job.restoreStarted || (running && gib === job.fromGiB))) {
      // HA may still have been asked to stop a container that runs: "started" takes that back.
      if (!running || job.ha) await power(d, job, 'started')
      if (!job.restoreStarted) await dropBackup(d, job, job.backup)
      job.state = 'failed'; job.message = running ? `${why} The container is running at its original size (${job.fromGiB} GB).` : `${why} The container was stopped, so it was started again at its original size (${job.fromGiB} GB).`
      finish(job, true); await aud(d, job, running ? 'rolled_back_not_needed' : 'restarted'); return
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

/**
 * Undo: the container is stopped, a fresh safety backup is taken of it as it is, then the kept backup is restored at the old size. A failed
 * restore starts whatever exists. A container that was stopped stays stopped.
 */
export async function undoShrink(deps: ShrinkDeps, job: ShrinkJob): Promise<void> {
  if (job.state !== 'done' || !job.backup) throw new DiskRefusal('There is nothing to undo.')
  const release = takeLock(job.guest)
  try {
    const g = job.guest
    // Read and refused while nothing has happened yet: it may have changed since the shrink.
    const cfg = await deps.pve.get<Record<string, any>>(`${base(g)}/config`)
    await refuseRestoreOver(deps.pve, g, cfg)
    const now = await deps.pve.get<any>(`${base(g)}/status/current`)
    const need = backupNeed(Number(now?.disk) || 1)
    await pickBackupStorage(deps.pve, g.node, need).catch(e => { throw new DiskRefusal(`${words(e)} Nothing was changed.`) })
    const ha = await isHa(deps.pve, g)
    const d = waitsForUnlock(deps, job)
    job.wasRunning = now?.status === 'running'; job.ha = ha
    job.state = 'running'; job.note = 'Undoing'; job.expiresAt = null
    job.op = 'undo'; job.restoreStarted = false; job.stopRequested = false; persist(job)   // this operation's phases start clean
    job.storage = String(cfg?.[job.disk] ?? '').split(':')[0] || job.storage
    await aud(d, job, 'undo')
    try {
      job.stopRequested = true; persistStrict()
      if (job.wasRunning) await power(d, job, 'stopped')
      job.safety.push(await takeBackup(d, job, need)); persist(job)
      await restore(d, job, job.backup!, job.fromGiB)
      if (job.wasRunning) await power(d, job, 'started')
      job.state = 'undone'; job.message = `Undone: ${job.disk} is back to ${job.fromGiB} GB. What was written since the shrink is kept in a backup for 7 days.${job.wasRunning ? '' : ' The container was stopped, so it was left stopped.'}`; job.note = null; job.op = 'shrink'
      finish(job, true); await aud(d, job, 'undone')
    } catch (e) {
      const why = words(e); job.note = null
      let tail = '', couldNotStart = false
      try {
        const st = await d.pve.get<any>(`${base(g)}/status/current`).catch(() => null)
        const running = st?.status === 'running'
        // The restore may have failed part-way: put the container's latest state back if there is one, then start whatever exists.
        if (!running && job.restoreStarted && job.safety.length) { try { await restore(d, job, job.safety[job.safety.length - 1], job.toGiB) } catch { /* start what exists */ } }
        if (job.wasRunning && (!running || job.ha)) await power(d, job, 'started')   // HA may still have been asked to stop one that runs
        tail = running ? ' The container is still running.' : job.wasRunning ? ' The container was started again.' : ' The container was stopped, so it was left stopped.'
      } catch (e2) { tail = ` It could not be started (${words(e2)}); it may be down.`; couldNotStart = true }
      job.state = 'done'; job.expiresAt = Date.now() + KEEP_MS; job.restoreStarted = false; job.op = 'shrink'; persist(job)
      job.message = `Undo failed: ${why}.${tail} The backups ${held(job).map(b => b.volid).join(', ')} are still there to restore from Proxmox.`
      await aud(d, job, 'undo_failed')
      // A container that could not be started is a job the person must act on: Restore original or Start it, and a critical notice.
      if (couldNotStart) { job.state = 'failed'; await markDown(d, job) }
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
    const st = await deps.pve.get<any>(`${base(job.guest)}/status/current`).catch(e => { if (goneWords(e)) return null; throw e })
    if (st) refuseLostMounts(await deps.pve.get<Record<string, unknown>>(`${base(job.guest)}/config`).catch(() => ({})))
    job.wasRunning = true; job.ha = await isHa(deps.pve, job.guest)
    job.state = 'running'; job.note = 'Restoring the original'; job.op = 'restore'; job.restoreStarted = false; job.stopRequested = true; job.expiresAt = null; persist(job)
    try {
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
      if (s?.status === 'running') { const again = await d.pve.get<{ status?: string; exitstatus?: string } | null>(`/nodes/${enc(g.node)}/tasks/${enc(last.upid)}/status`); if (again?.status === 'running') return false; lastOk = again?.exitstatus === 'OK' }
    }
    // A stop, a backup or a restore can have been asked for in the moment before the restart, with no time to write its task down.
    if (j.stopRequested && ((await d.pve.get<Array<{ endtime?: number; status?: string }> | null>(`/nodes/${enc(g.node)}/tasks?source=active&vmid=${g.vmid}`)) ?? []).some(t => !t?.endtime && /^(running)?$/i.test(String(t?.status ?? '')))) return false
    const bring = async () => { if (j.wasRunning) await power(d, j, 'started') }
    const again = j.wasRunning ? 'started again' : 'left stopped'
    let st: any
    try { st = await d.pve.get<any>(`${base(g)}/status/current`) } catch (e) { if (goneWords(e)) st = null; else throw e }
    const cfg: Record<string, any> = st ? await d.pve.get<Record<string, any>>(`${base(g)}/config`).catch(() => ({})) : {}
    const bytes = describeDisk(j.disk, cfg?.[j.disk]).bytes
    const gib = bytes ? Math.round(bytes / GIB) : null
    const target = j.op === 'shrink' ? j.toGiB : j.fromGiB
    if (st?.status === 'running') {
      if (j.ha && j.stopRequested) await power(d, j, 'started')   // HA may still have been asked to stop it
      if (j.op === 'shrink' && j.stopRequested && !j.restoreStarted) await dropBackup(d, j, await unfinishedBackup(d, j))
      if (j.op !== 'shrink') { j.state = gib === j.fromGiB ? 'undone' : 'done'; j.op = 'shrink'; j.message = `HyperProx restarted during the ${j.state === 'undone' ? 'undo; it finished' : 'undo; it did not finish'}. The container is running at ${gib ?? 'an unknown number of'} GB.`; finish(j, true); await aud(d, j, 'recovered_undo'); return true }
      if (gib === j.toGiB && j.backup) { j.state = 'done'; j.message = `Done (finished while HyperProx restarted): ${j.disk} is now ${j.toGiB} GB. The backup is kept in case you want to undo.`; finish(j, true); await aud(d, j, 'recovered_done') }
      else { j.state = 'failed'; j.message = `HyperProx restarted during this job. The container is running at ${gib ?? 'an unknown number of'} GB${gib === j.fromGiB ? ', its original size; nothing was changed' : ''}.`; finish(j, true); await aud(d, j, 'recovered_running') }
      return true
    }
    if (st && !j.restoreStarted) {
      // Its disk is as it was: a backup that was being made is not needed, and an undo simply did not happen.
      await bring()
      if (j.op === 'undo') { j.state = 'done'; j.message = `HyperProx restarted during the undo, before the disk was changed. The container was ${again} and its disk is still ${j.toGiB} GB.` }
      else { if (j.op === 'shrink') await dropBackup(d, j, await unfinishedBackup(d, j)); j.state = 'failed'; j.message = `HyperProx restarted during this job, before the disk was changed. The container was ${again}${j.op === 'shrink' ? ` at its original size (${j.fromGiB} GB)` : ''}.` }
      j.op = 'shrink'; j.note = null; finish(j, true); await aud(d, j, 'recovered'); return true
    }
    // Stopped, or gone mid-restore.
    if (st && gib === target && j.restoreStarted && lastOk !== false && last?.what === 'restore') {
      await bring(); j.state = j.op === 'shrink' ? 'done' : 'undone'; j.op = 'shrink'; j.message = `Done (finished while HyperProx restarted): ${j.disk} is now ${target} GB. The backup is kept in case you want to undo.`; finish(j, true); await aud(d, j, 'recovered_forward'); return true
    }
    let verified = false
    if (j.backup) {
      const items = await d.pve.get<any[]>(`/nodes/${enc(g.node)}/storage/${enc(j.backup.storage)}/content?content=backup&vmid=${g.vmid}`)
      verified = !!items?.some(i => i.volid === j.backup!.volid && Number(i.size) > 0)
    }
    if (verified && j.backup) {
      await restore(d, j, j.backup, j.fromGiB); await bring()
      j.state = j.op === 'shrink' ? 'rolled_back' : 'undone'; j.op = 'shrink'; j.message = `HyperProx restarted during this job. The container was restored from its backup at ${j.fromGiB} GB and ${j.wasRunning ? 'started' : again}.`; finish(j, true); await aud(d, j, 'recovered'); return true
    }
    if (st && Object.keys(cfg).length) {
      await bring(); j.state = 'failed'; j.message = j.backup ? 'HyperProx restarted during this job. The backup could not be found on its storage, so the container was started as it was.' : 'HyperProx restarted during this job. There was no backup, so the container was started as it was.'; finish(j, true); await aud(d, j, 'recovered'); return true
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
