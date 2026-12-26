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
import type { OverState } from './over'

export type StepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped'
export interface JobStep { name: string; state: StepState; detail?: string }
export interface JobRec {
  id: string; instanceId: string; action: string; title: string; state: 'running' | 'done' | 'failed'
  startedAt: string; endedAt: string | null; by: string; steps: JobStep[]; log: string[]
  result?: Record<string, unknown>; error?: string
  /** A restore over a guest that Proxmox was asked for: a restart goes on waiting for it (over.ts). */
  over?: OverState
}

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

export const MAX_LOG = 600

export class JobCtx {
  constructor(readonly rec: JobRec, private store: JobStore) {}
  private last = 0
  async flush(force = true): Promise<void> {
    const now = Date.now()
    if (!force && now - this.last < 1500) return
    this.last = now
    await this.store.save(this.rec).catch(() => undefined)
  }
  /** Writes the job, and throws when it cannot: for what must be on record before the next step may start. */
  async record(): Promise<void> { this.last = Date.now(); await this.store.save(this.rec) }
  log(line: string): void {
    this.rec.log.push(String(line).replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').slice(0, 300))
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
export async function startJob(store: JobStore, o: { instanceId: string; action: string; title: string; by: string; steps: string[] }, run: (c: JobCtx) => Promise<Record<string, unknown>>): Promise<JobRec> {
  const rec: JobRec = { id: crypto.randomBytes(8).toString('hex'), instanceId: o.instanceId, action: o.action, title: o.title, state: 'running', startedAt: new Date().toISOString(), endedAt: null, by: o.by, steps: o.steps.map(name => ({ name, state: 'pending' })), log: [] }
  await runTracked(store, rec, run)
  return rec
}

/** Jobs this process is running now. */
const live = new Set<string>()

async function runTracked(store: JobStore, rec: JobRec, run: (c: JobCtx) => Promise<Record<string, unknown>>): Promise<void> {
  const c = new JobCtx(rec, store)
  live.add(rec.id)
  let marked = false
  try { registerLongJob({ id: `pbs-${rec.id}`, owner: 'pbs', label: `Backup server: ${rec.title}`, detached: false }); marked = true } catch { /* a read-only run dir must not stop a restore from being tracked */ }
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
    j.state = 'failed'; j.endedAt = new Date().toISOString(); j.error = `HyperProx restarted while this was running. ${j.action === 'restore.over' ? 'Nothing was restored and the guest was not changed. A protected backup with the note "Before a restore by HyperProx" may have been made: delete it in Backups when you do not need it.' : 'Check the task on Proxmox for how far it got.'}`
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
