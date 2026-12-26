// =============================================================================
//  HyperProx — Proxmox Backup Server: tracked jobs (restores, restore tests)
//
//  A restore takes minutes and has steps, so it is a job: it is written to the database (PluginJob) at every change,
//  the page polls it for live output, and the shared busy marker (lib/long-jobs.ts) stops a deploy from restarting
//  HyperProx under it. A job still "running" at start-up belongs to a process that is gone: it is marked failed and
//  says to check the task on Proxmox.
// =============================================================================

import crypto from 'node:crypto'
import { endLongJob, registerLongJob } from '../../long-jobs'
import { BackupRefusal } from './context'
import { GuestBusy } from '../../guest-lock'
import type { OverState } from './over'

export type StepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped'
export interface JobStep { name: string; state: StepState; detail?: string }
export interface JobRec {
  id: string; instanceId: string; action: string; title: string; state: 'running' | 'done' | 'failed'
  startedAt: string; endedAt: string | null; by: string; steps: JobStep[]; log: string[]
  result?: Record<string, unknown>; error?: string
  /** A restore over a guest that Proxmox was asked for: a restart goes on waiting for it (over.ts). */
  over?: OverState
  /** The guest a restore over it is about, for the whole job: nothing else may touch it, and no node restarts. */
  guest?: JobGuest
  /** It got no answer to its request and looks for the restore: a person may end that (stopLooking). */
  looking?: boolean
}
export interface JobGuest { cluster: string; node: string; kind: 'lxc' | 'qemu'; vmid: number }

export interface JobStore {
  save(j: JobRec): Promise<void>
  get(id: string): Promise<JobRec | null>
  recent(instanceId: string, n?: number): Promise<JobRec[]>
  running(): Promise<JobRec[]>
}

export class MemoryJobStore implements JobStore {
  rows = new Map<string, JobRec>()
  async save(j: JobRec) { this.rows.set(j.id, JSON.parse(JSON.stringify(j))) }
  async get(id: string) { return this.rows.get(id) ?? null }
  async recent(instanceId: string, n = 20) { return [...this.rows.values()].filter(j => j.instanceId === instanceId).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, n) }
  async running() { return [...this.rows.values()].filter(j => j.state === 'running') }
}

const fromRow = (r: any): JobRec | null => (r?.data && typeof r.data === 'object' ? { ...(r.data as JobRec), id: r.id, instanceId: r.instanceId, state: r.state } : null)

export function prismaJobStore(db: any): JobStore {
  return {
    async save(j) {
      const row = { plugin: 'pbs', instanceId: j.instanceId, action: j.action, state: j.state, data: j as any, startedAt: new Date(j.startedAt), endedAt: j.endedAt ? new Date(j.endedAt) : null }
      await db.pluginJob.upsert({ where: { id: j.id }, create: { id: j.id, ...row }, update: row })
    },
    async get(id) { const r = await db.pluginJob.findUnique({ where: { id } }); return r?.plugin === 'pbs' ? fromRow(r) : null },
    async recent(instanceId, n = 20) { return (await db.pluginJob.findMany({ where: { plugin: 'pbs', instanceId }, orderBy: { startedAt: 'desc' }, take: n })).map(fromRow).filter(Boolean) as JobRec[] },
    async running() { return (await db.pluginJob.findMany({ where: { plugin: 'pbs', state: 'running' } })).map(fromRow).filter(Boolean) as JobRec[] },
  }
}

let shared: JobStore = new MemoryJobStore()
/** The job store the backups services share (restores and the like are tracked here). */
export const backupJobStore = (): JobStore => shared
export const useJobStore = (s: JobStore): void => { shared = s }

/** The restores over a guest that have not ended, from the database: they count after a restart of HyperProx too, while it is still locked. */
export const restoresNow = async (cluster: string): Promise<Array<JobRec & { guest: JobGuest }>> =>
  (await shared.running()).filter((j): j is JobRec & { guest: JobGuest } => j.guest?.cluster === cluster)

const GUEST_PATH = /^\/nodes\/[^/]+\/(?:lxc|qemu)\/(\d+)(?:[/?]|$)|^\/cluster\/ha\/resources\/(?:ct|vm)(?::|%3A)(\d+)(?:\?|$)/i
/** Before HyperProx changes something in Proxmox: a guest that is being restored over is not started or changed, whoever asks. */
export async function refuseDuringRestore(cluster: string, path: string, body?: string): Promise<void> {
  const m = GUEST_PATH.exec(path) ?? (path === '/cluster/ha/resources' ? /(?:^|&)sid=(?:ct|vm)(?::|%3A)(\d+)(?:&|$)/i.exec(body ?? '') : null)
  if (m && (await restoresNow(cluster)).some(j => j.guest.vmid === Number(m[1] ?? m[2]))) throw new GuestBusy('a restore')
}

export const MAX_LOG = 600

export class JobCtx {
  constructor(readonly rec: JobRec, private store: JobStore) {}
  private last = 0
  /** A person ended the looking for a restore. */
  stopped = false
  async flush(force = true): Promise<void> {
    const now = Date.now()
    if (!force && now - this.last < 1500) return
    this.last = now
    await this.store.save(this.rec).catch(() => undefined)
  }
  /** Writes the job, and throws when it cannot: for what must be on record before the next step may start. */
  async record(): Promise<void> { this.last = Date.now(); await this.store.save(this.rec) }
  log(line: string): void {
    this.rec.log.push(String(line).replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').slice(0, 1200))
    if (this.rec.log.length > MAX_LOG) this.rec.log.splice(0, this.rec.log.length - MAX_LOG)
  }
  async step(name: string, detail?: string): Promise<void> {
    const s = this.rec.steps.find(x => x.name === name)
    if (s) { s.state = 'running'; if (detail) s.detail = detail } else this.rec.steps.push({ name, state: 'running', detail })
    this.log(`== ${name}`)
    await this.flush()
  }
  async done(name: string, detail?: string, state: StepState = 'done'): Promise<void> {
    const s = this.rec.steps.find(x => x.name === name)
    if (s) { s.state = state; if (detail) s.detail = detail }
    if (detail) this.log(detail)
    await this.flush()
  }
}

/** Start a job: it runs in this process, tracked in the store and marked busy until it ends. Resolves with the new record at once. */
export async function startJob(store: JobStore, o: { instanceId: string; action: string; title: string; by: string; steps: string[]; guest?: JobGuest }, run: (c: JobCtx) => Promise<Record<string, unknown>>): Promise<JobRec> {
  const rec: JobRec = { id: crypto.randomBytes(8).toString('hex'), instanceId: o.instanceId, action: o.action, title: o.title, state: 'running', startedAt: new Date().toISOString(), endedAt: null, by: o.by, steps: o.steps.map(name => ({ name, state: 'pending' })), log: [], ...(o.guest ? { guest: o.guest } : {}) }
  await runTracked(store, rec, run)
  return rec
}

/** Jobs this process is running now. */
const live = new Map<string, JobCtx>()

/** Ends the looking for a restore that got no answer. It stops nothing in Proxmox. */
export function stopLooking(j: JobRec | null): { ok: true; words: string } {
  const c = j && live.get(j.id)
  if (!c?.rec.looking) throw new BackupRefusal('not_looking', 'HyperProx is not looking for a restore here (any more).', 409)
  c.stopped = true
  return { ok: true, words: 'HyperProx stops looking within a few seconds. The restore may still begin in Proxmox.' }
}

async function runTracked(store: JobStore, rec: JobRec, run: (c: JobCtx) => Promise<Record<string, unknown>>): Promise<void> {
  const c = new JobCtx(rec, store)
  live.set(rec.id, c)
  let marked = false
  try { registerLongJob({ id: `pbs-${rec.id}`, owner: 'pbs', label: `Backup server: ${rec.title}`, detached: false, guest: rec.guest }); marked = true } catch { /* a read-only run dir must not stop a restore from being tracked */ }
  await c.flush()
  void (async () => {
    try { rec.result = await run(c); rec.state = 'done' }
    catch (e: any) { rec.state = 'failed'; rec.error = String(e?.message ?? e).slice(0, 1200); c.log(`FAILED: ${rec.error}`); for (const s of rec.steps) if (s.state === 'running') s.state = 'failed' }
    rec.endedAt = new Date().toISOString()
    await c.flush()
    live.delete(rec.id)
    if (marked) endLongJob(`pbs-${rec.id}`)
  })()
}

/** At start-up: jobs left running by a process that is gone. A restore over a guest is not one of them: resumeOver goes on with it. */
export async function failOrphans(store: JobStore): Promise<number> {
  const rows = (await store.running()).filter(j => !j.over && !live.has(j.id))
  for (const j of rows) {
    j.state = 'failed'; j.endedAt = new Date().toISOString(); j.error = `HyperProx restarted while this was running. ${j.action === 'restore.over' ? 'Nothing was restored and the guest was not changed. A protected backup with the note "Before a restore by HyperProx" may have been made: when you do not need it, unprotect and remove it in Backups.' : 'Check the task on Proxmox for how far it got.'}`
    for (const s of j.steps) if (s.state === 'running') s.state = 'failed'
    await store.save(j)
  }
  return rows.length
}

/** Takes up every restore over a guest that a process that is gone left half-way. Returns how many. */
export async function resumeOver(store: JobStore, run: (rec: JobRec, c: JobCtx) => Promise<Record<string, unknown>>): Promise<number> {
  const rows = (await store.running()).filter(j => j.over && !live.has(j.id))
  for (const j of rows) await runTracked(store, j, c => run(j, c))
  return rows.length
}
