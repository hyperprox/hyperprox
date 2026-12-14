// =============================================================================
//  HyperProx — shrink a container's disk (routes/guest-disk.ts)
//
//  Proxmox cannot shrink a volume, so this does what a person would by hand, as one job with visible steps:
//    check (used space + 15% must fit) → back up → shut down → restore over the same ID with the smaller disk
//    → start and check it runs.
//  The ID, address and config stay the same. If any step after the shut-down fails, the backup is restored at the
//  old size and the container is started again. The backup is kept until the person says it looks good (accept),
//  and restoring it again is Undo. A VM is never shrunk here: the guest's own disk has to be shrunk first.
// =============================================================================

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { GuestPve } from './guest-config/service'
import { DiskRefusal, describeDisk, readDisks, type GuestRef } from './guest-disk'

const GIB = 1024 ** 3
export const MARGIN = 1.15
export const VM_SHRINK_LINE = 'A VM cannot be shrunk from here: its disk has to be made smaller inside its operating system first.'
/** The one line shown before a shrink is confirmed. */
export const SHRINK_LINE = 'HyperProx will back this container up, stop it, restore it with the smaller disk and start it again: expect a few minutes of downtime.'

export type StepId = 'check' | 'backup' | 'stop' | 'restore' | 'start'
export const STEP_LABELS: Record<StepId, string> = { check: 'Checking the space', backup: 'Backing up', stop: 'Shutting down', restore: 'Restoring with the smaller disk', start: 'Starting and checking it runs' }
export interface Step { id: StepId; label: string; state: 'pending' | 'running' | 'done' | 'failed' | 'skipped' }
export type JobState = 'running' | 'done' | 'rolled_back' | 'failed' | 'undone' | 'accepted'

export interface ShrinkJob {
  id: string; guest: GuestRef; disk: string; fromGiB: number; toGiB: number; by: string
  steps: Step[]; state: JobState; message: string
  backup: { storage: string; volid: string } | null
  /** An undo is in progress or finished. */
  note: string | null
  /** What a restart needs to put the container right: set when the job starts, kept on disk. */
  storage: string; ha: boolean; wasRunning: boolean; stopped: boolean
  startedAt: number; finishedAt: number | null
  /** When the kept backup is removed on its own, and whether the person has been told. */
  expiresAt: number | null; noticed: boolean
}

export const KEEP_MS = 7 * 24 * 3600_000
const NOTICE_MS = 24 * 3600_000

// ── the job file: every change is written, so a restart can finish or undo what was half done ──
let storeDir: string | null | undefined
const dataDir = () => storeDir === undefined ? (process.env.HYPERPROX_DATA_DIR || path.resolve(__dirname, '..', '..', '..', '..', 'data')) : storeDir
/** Where the job file lives (null: nowhere, for tests). */
export function setStoreDir(d: string | null): void { storeDir = d }
function persist(): void {
  const dir = dataDir(); if (!dir) return
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const f = path.join(dir, 'guest-shrink-jobs.json'), t = `${f}.${process.pid}.tmp`
    fs.writeFileSync(t, JSON.stringify([...jobs.values()]), { mode: 0o600 }); fs.renameSync(t, f)
  } catch { /* a disk that cannot be written must not stop the job */ }
}
function loadJobs(): ShrinkJob[] {
  const dir = dataDir(); if (!dir) return []
  try { const a = JSON.parse(fs.readFileSync(path.join(dir, 'guest-shrink-jobs.json'), 'utf8')); return Array.isArray(a) ? a.filter(j => j && typeof j.id === 'string' && j.guest) : [] } catch { return [] }
}

export interface ShrinkDeps {
  pve: GuestPve
  audit: (action: string, resource: string, details: Record<string, unknown>) => Promise<void>
  /** Waits between polls: replaced in tests. */
  sleep?: (ms: number) => Promise<void>
}

const base = (g: GuestRef) => `/nodes/${encodeURIComponent(g.node)}/lxc/${g.vmid}`
const jobs = new Map<string, ShrinkJob>()
export const jobById = (id: string) => jobs.get(id) ?? null
export const activeJobFor = (g: GuestRef) => [...jobs.values()].find(j => j.state === 'running' && j.guest.node === g.node && j.guest.vmid === g.vmid) ?? null
export function resetJobs() { jobs.clear(); storeDir = null }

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
  // Mount points that a backup does not carry over would be lost by a restore: refuse them all, in one line.
  for (const k of Object.keys(cfg)) {
    if (!/^mp\d+$/.test(k)) continue
    const d = describeDisk(k, cfg[k])
    if (d.blocked) throw new DiskRefusal(`This container has a mount point (${k}) that a backup cannot carry over, so it is not shrunk here.`)
    if (/(^|,)backup=0(,|$)/.test(String(cfg[k]))) throw new DiskRefusal(`Mount point ${k} is left out of backups, so a restore would lose it. It is not shrunk here.`)
  }
  const snaps = await pve.get<any[]>(`${base(g)}/snapshot`).catch(() => [])
  if ((snaps ?? []).some(s => s?.name && s.name !== 'current')) throw new DiskRefusal('This container has snapshots, which a restore would delete. Remove them first.')
  const from = Math.round(disk.bytes / GIB)
  if (toGiB >= from) throw new DiskRefusal('That is not smaller than the disk is now.')
  const st = await pve.get<any>(`${base(g)}/status/current`)
  const running = st?.status === 'running'
  const used = disk.key === 'rootfs' ? Number(st?.disk) : NaN
  // Only a running container reports what is used on its root disk; mount points are not measured, so they are not shrunk.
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
    const st = await pve.get<any>(`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(s.storage)}/status`).catch(() => null)
    if (st && st.active !== 0 && Number(st.avail) >= need) rows.push({ id: s.storage, pbs: s.type === 'pbs', avail: Number(st.avail) })
  }
  rows.sort((a, b) => Number(b.pbs) - Number(a.pbs) || b.avail - a.avail)
  if (!rows.length) throw new Error('No backup storage has room for a backup of this container.')
  return rows[0].id
}

export function startShrink(deps: ShrinkDeps, g: GuestRef, plan: ShrinkPlan, by: string): ShrinkJob {
  const job: ShrinkJob = {
    id: randomUUID(), guest: g, disk: plan.disk, fromGiB: plan.fromGiB, toGiB: plan.toGiB, by, state: 'running', message: '', backup: null, note: null,
    storage: plan.storage, ha: plan.ha, wasRunning: plan.running, stopped: false, startedAt: Date.now(), finishedAt: null, expiresAt: null, noticed: false,
    steps: (Object.keys(STEP_LABELS) as StepId[]).map(id => ({ id, label: STEP_LABELS[id], state: 'pending' as const })),
  }
  jobs.set(job.id, job); persist()
  void run(deps, job, plan).catch(e => { job.state = 'failed'; job.message = String((e as Error)?.message ?? e) })
  return job
}

const step = (job: ShrinkJob, id: StepId, state: Step['state']) => { job.steps.find(s => s.id === id)!.state = state; persist() }
/** A job has reached an end: when, and (a finished shrink) when its backup is removed on its own. */
const finish = (job: ShrinkJob) => { job.finishedAt = Date.now(); job.expiresAt = job.state === 'done' ? job.finishedAt + KEEP_MS : null; job.noticed = false; persist() }
const aud = (d: ShrinkDeps, job: ShrinkJob, what: string, extra: Record<string, unknown> = {}) =>
  d.audit('guest.disk.shrink', `lxc/${job.guest.vmid}`, { by: job.by, node: job.guest.node, disk: job.disk, fromGiB: job.fromGiB, toGiB: job.toGiB, step: what, ...extra }).catch(() => {})

async function wait(d: ShrinkDeps, node: string, upid: unknown, what: string, tries = 1800): Promise<void> {
  if (typeof upid !== 'string' || !upid.startsWith('UPID:')) return
  for (let i = 0; i < tries; i++) {
    const s = await d.pve.get<any>(`/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/status`)
    if (s?.status === 'stopped') { if (s.exitstatus === 'OK') return; throw new Error(`${what} failed: ${s.exitstatus ?? 'unknown error'}`) }
    await (d.sleep ?? (ms => new Promise(r => setTimeout(r, ms))))(2000)
  }
  throw new Error(`${what} did not finish in time.`)
}

async function untilStatus(d: ShrinkDeps, g: GuestRef, want: string, what: string, tries = 60): Promise<void> {
  for (let i = 0; i < tries; i++) {
    const st = await d.pve.get<any>(`${base(g)}/status/current`).catch(() => null)
    if (st?.status === want) return
    await (d.sleep ?? (ms => new Promise(r => setTimeout(r, ms))))(2000)
  }
  throw new Error(`${what}: it did not become ${want}.`)
}

async function power(d: ShrinkDeps, g: GuestRef, ha: boolean, to: 'stopped' | 'started'): Promise<void> {
  if (ha) {
    // An HA container is stopped and started through its HA state, never directly (HA would fight it).
    await d.pve.put(`/cluster/ha/resources/ct:${g.vmid}`, { state: to })
  } else if (to === 'stopped') await wait(d, g.node, await d.pve.post(`${base(g)}/status/shutdown`, { timeout: '60', forceStop: '1' }), 'The shut-down')
  else await wait(d, g.node, await d.pve.post(`${base(g)}/status/start`), 'The start')
  await untilStatus(d, g, to === 'stopped' ? 'stopped' : 'running', to === 'stopped' ? 'Shut down' : 'Start')
}

async function restore(d: ShrinkDeps, g: GuestRef, backup: { storage: string; volid: string }, diskKey: string, storage: string, gib: number): Promise<void> {
  const upid = await d.pve.post(`/nodes/${encodeURIComponent(g.node)}/lxc`, { vmid: String(g.vmid), ostemplate: backup.volid, restore: '1', force: '1', [diskKey]: `${storage}:${gib}` })
  await wait(d, g.node, upid, 'The restore')
}

async function run(d: ShrinkDeps, job: ShrinkJob, plan: ShrinkPlan): Promise<void> {
  const g = job.guest
  await aud(d, job, 'start')
  let stopped = false
  try {
    step(job, 'check', 'running'); step(job, 'check', 'done')
    step(job, 'backup', 'running')
    const storage = await pickBackupStorage(d.pve, g.node, Math.ceil(plan.used * 1.1))
    const t0 = Math.floor(Date.now() / 1000) - 5
    await wait(d, g.node, await d.pve.post(`/nodes/${encodeURIComponent(g.node)}/vzdump`, { vmid: String(g.vmid), storage, mode: 'snapshot', compress: 'zstd' }), 'The backup')
    const items = await d.pve.get<any[]>(`/nodes/${encodeURIComponent(g.node)}/storage/${encodeURIComponent(storage)}/content?content=backup&vmid=${g.vmid}`)
    const fresh = (items ?? []).filter(i => Number(i.ctime) >= t0 && Number(i.size) > 0).sort((a, b) => Number(b.ctime) - Number(a.ctime))[0]
    if (!fresh?.volid) throw new Error('The backup finished but is not on the storage, so nothing was changed.')
    job.backup = { storage, volid: String(fresh.volid) }
    step(job, 'backup', 'done'); await aud(d, job, 'backup', { volid: job.backup.volid })
    step(job, 'stop', 'running')
    await power(d, g, plan.ha, 'stopped'); stopped = true; job.stopped = true; persist()
    step(job, 'stop', 'done')
    step(job, 'restore', 'running')
    await restore(d, g, job.backup, plan.disk, plan.storage, plan.toGiB)
    step(job, 'restore', 'done')
    step(job, 'start', 'running')
    await power(d, g, plan.ha, 'started')
    const cfg = await d.pve.get<Record<string, any>>(`${base(g)}/config`)
    const now = describeDisk(plan.disk, cfg?.[plan.disk])
    if (!now.bytes || Math.round(now.bytes / GIB) !== plan.toGiB) throw new Error('The container runs but its disk is not the new size.')
    step(job, 'start', 'done')
    job.state = 'done'; job.message = `Done: ${plan.disk} is now ${plan.toGiB} GB and ${plan.running ? 'the container is running' : 'ready'}. The backup is kept in case you want to undo.`
    finish(job); await aud(d, job, 'done')
  } catch (e) {
    const why = String((e as Error)?.message ?? e)
    const failed = job.steps.find(s => s.state === 'running'); if (failed) failed.state = 'failed'
    await aud(d, job, 'failed', { error: why.slice(0, 300) })
    if (!stopped || !job.backup) { // nothing on the container was touched
      job.state = 'failed'; job.message = `${why} Nothing was changed.`; finish(job)
      return
    }
    // The container was stopped: put it back from the backup, at the old size, and start it.
    try {
      await restore(d, g, job.backup, plan.disk, plan.storage, plan.fromGiB)
      await power(d, g, plan.ha, 'started')
      job.state = 'rolled_back'; job.message = `${why} The container was put back as it was (${plan.fromGiB} GB) and started.`
      finish(job); await aud(d, job, 'rolled_back')
    } catch (e2) {
      job.state = 'failed'
      job.message = `${why} Putting it back also failed (${String((e2 as Error)?.message ?? e2)}). Restore ${job.backup.volid} from Proxmox to recover it.`
      finish(job); await aud(d, job, 'rollback_failed')
    }
  }
}

/** Undo: restore the kept backup over the container at the old size. */
export async function undoShrink(deps: ShrinkDeps, job: ShrinkJob): Promise<void> {
  if (job.state !== 'done' || !job.backup) throw new DiskRefusal('There is nothing to undo.')
  if (activeJobFor(job.guest)) throw new DiskRefusal('Another change to this container is running.')
  job.state = 'running'; job.note = 'Undoing'; job.expiresAt = null; persist()
  const g = job.guest
  const cfg: Record<string, any> = await deps.pve.get<Record<string, any>>(`${base(g)}/config`).catch(() => ({}))
  const storage = String(cfg?.[job.disk] ?? '').split(':')[0] || 'local'
  const ha = await deps.pve.get<any>(`/cluster/ha/resources/ct:${g.vmid}`).then(() => true, () => false)
  await aud(deps, job, 'undo')
  try {
    await power(deps, g, ha, 'stopped')
    await restore(deps, g, job.backup, job.disk, storage, job.fromGiB)
    await power(deps, g, ha, 'started')
    job.state = 'undone'; job.message = `Undone: ${job.disk} is back to ${job.fromGiB} GB.`; job.note = null; finish(job)
    await aud(deps, job, 'undone')
  } catch (e) {
    job.state = 'done'; job.note = null; job.expiresAt = (job.finishedAt ?? Date.now()) + KEEP_MS; persist()
    job.message = `Undo failed: ${String((e as Error)?.message ?? e)}. The backup ${job.backup.volid} is still there to restore from Proxmox.`
    await aud(deps, job, 'undo_failed')
    throw new DiskRefusal(job.message)
  }
}

/** "Looks good": the backup is removed. */
export async function acceptShrink(deps: ShrinkDeps, job: ShrinkJob): Promise<void> {
  if (job.state !== 'done' || !job.backup) throw new DiskRefusal('There is nothing to confirm.')
  const { storage, volid } = job.backup
  if (!deps.pve.del) throw new DiskRefusal('This connection cannot remove the backup.')
  await deps.pve.del(`/nodes/${encodeURIComponent(job.guest.node)}/storage/${encodeURIComponent(storage)}/content/${encodeURIComponent(volid)}`)
  job.state = 'accepted'; job.message = 'Kept as it is now. The backup was removed.'; job.expiresAt = null; persist()
  await aud(deps, job, 'accepted', { volid })
}

/** "Keep it longer": the backup stays another 7 days, and the person is told again before it goes. */
export function keepLonger(job: ShrinkJob, now = Date.now()): void {
  if (job.state !== 'done' || !job.backup) throw new DiskRefusal('There is no kept backup to extend.')
  job.expiresAt = Math.max(job.expiresAt ?? now, now) + KEEP_MS; job.noticed = false; persist()
}
/** The kept backup of a finished shrink on this guest, if any (the page offers Undo / Looks good again). */
export const keptJobFor = (g: GuestRef) => [...jobs.values()].find(j => j.state === 'done' && !!j.backup && j.guest.node === g.node && j.guest.vmid === g.vmid) ?? null

/**
 * Hourly: a notice a day before a kept backup goes, then the removal. `tell` publishes the notice.
 * Only a finished shrink with its backup is touched; anything else is left alone.
 */
export async function sweepKept(deps: ShrinkDeps, tell: (j: ShrinkJob, days: number) => Promise<void>, now = Date.now()): Promise<void> {
  for (const j of [...jobs.values()]) {
    if (j.state !== 'done' || !j.backup || j.expiresAt === null) continue
    if (now >= j.expiresAt) {
      try {
        if (!deps.pve.del) continue
        await deps.pve.del(`/nodes/${encodeURIComponent(j.guest.node)}/storage/${encodeURIComponent(j.backup.storage)}/content/${encodeURIComponent(j.backup.volid)}`)
        j.state = 'accepted'; j.message = 'Kept as it is now. The backup was removed after 7 days.'; j.expiresAt = null; persist(); await aud(deps, j, 'expired', { volid: j.backup.volid })
      } catch (e) { await aud(deps, j, 'expire_failed', { error: String((e as Error)?.message ?? e).slice(0, 200) }) }
    } else if (!j.noticed && now >= j.expiresAt - NOTICE_MS) {
      j.noticed = true; persist(); await tell(j, 1).catch(() => { j.noticed = false })
    }
  }
}

/**
 * At start (and until the vault lets Proxmox be asked): every job that was running when the API stopped is made safe.
 * A container left stopped is never left down: it is restored from its verified backup at the OLD size and started, or,
 * with no verified backup, started as it is. A container already running is checked for which size it has.
 * Returns false when Proxmox could not be reached yet (try again later).
 */
export async function recoverJobs(deps: ShrinkDeps): Promise<boolean> {
  for (const j of loadJobs()) if (!jobs.has(j.id)) jobs.set(j.id, j)
  for (const j of [...jobs.values()]) {
    if (j.state !== 'running') continue
    const g = j.guest
    let st: any, cfg: Record<string, any>
    try { st = await deps.pve.get<any>(`${base(g)}/status/current`); cfg = await deps.pve.get<Record<string, any>>(`${base(g)}/config`).catch(() => ({})) } catch { return false }
    const now = describeDisk(j.disk, cfg?.[j.disk]).bytes
    const gib = now ? Math.round(now / GIB) : null
    if (st?.status === 'running') {
      if (gib === j.toGiB && j.backup) { j.state = 'done'; j.message = `Done (finished while HyperProx restarted): ${j.disk} is now ${j.toGiB} GB. The backup is kept in case you want to undo.`; finish(j); await aud(deps, j, 'recovered_done') }
      else { j.state = j.backup ? 'rolled_back' : 'failed'; j.message = 'HyperProx restarted during this job. The container is running as it was; nothing needs doing.'; finish(j); await aud(deps, j, 'recovered_running') }
      continue
    }
    // Stopped (or gone mid-restore). Put it back from a verified backup, or just start it.
    let verified = false
    if (j.backup) {
      const items = await deps.pve.get<any[]>(`/nodes/${encodeURIComponent(g.node)}/storage/${encodeURIComponent(j.backup.storage)}/content?content=backup&vmid=${g.vmid}`).catch(() => null)
      verified = !!items?.some(i => i.volid === j.backup!.volid && Number(i.size) > 0)
    }
    try {
      if (verified && j.backup) { await restore(deps, g, j.backup, j.disk, j.storage, j.fromGiB); await power(deps, g, j.ha, 'started'); j.message = `HyperProx restarted during this job. The container was restored from its backup at ${j.fromGiB} GB and started.` }
      else if (Object.keys(cfg).length) { await power(deps, g, j.ha, 'started'); j.message = 'HyperProx restarted during this job. There was no usable backup, so the container was started as it was.' }
      else throw new Error('The container is gone and there is no usable backup.')
      j.state = 'rolled_back'; finish(j); await aud(deps, j, 'recovered')
    } catch (e) {
      j.state = 'failed'; j.message = `HyperProx restarted during this job and could not put the container back: ${String((e as Error)?.message ?? e)}.${j.backup ? ` Restore ${j.backup.volid} from Proxmox.` : ''}`; finish(j); await aud(deps, j, 'recover_failed')
    }
  }
  persist()
  return true
}
