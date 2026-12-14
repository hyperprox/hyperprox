// =============================================================================
//  HyperProx — Backups and restores (cluster-wide), wired to a cluster through its Proxmox API
//
//  What the Proxmox backup pages do, in one place: the jobs (list, make, change, turn on or off, run now, delete),
//  every backup on every storage (with notes, protection and removal), a backup of one guest now, restoring to the same
//  or a new number onto a chosen storage, single files from a Proxmox Backup Server snapshot, the guests no job covers,
//  and the stale numbers that make Proxmox fail a job on every node.
//
//  Reads need no more than viewing the cluster. Every change is admin, confirmed on the page (lib/roles.ts), never an API
//  token (refused again here, by name), rate limited, read back, and audited whether it worked or was refused.
//  The safety rules are in model.ts and lib/pbs/guest-backups/plan.ts; the restore steps are lib/pbs/guest-backups/restore.ts.
// =============================================================================

import { hasRole } from '../roles'
import { auditBy } from '../http/request-actor'
import { BackupRefusal, findPbsGuest, form, kindOf, loadCluster, NODE_OK, permissionRefusal, seg, type Loaded, type Pve } from '../pbs/guest-backups/context'
import { addGuest, fixDeadIds, removeGuest } from '../pbs/guest-backups/jobs'
import { startJob, type JobRec, type JobStore } from '../pbs/guest-backups/jobstore'
import { cleanFilePath, downloadPath, listFiles, restoreNew, restoreOver, validateNew, validateOver, waitTask, type Env, type NewParams, type OverParams, type Source } from '../pbs/guest-backups/restore'
import { coverageOf, deadIds, type CoverGuest } from '../pbs/guest-backups/plan'
import type { Actor } from '../pbs/guest-backups/service'
import {
  backupRows, backupStorages, candidateJobs, cleanJobInput, goneIn, guestVerdicts, jobEnabled, jobIds, jobParams, keepOfJob, listsByNumber, otherStorages,
  problemsOf, runParams, runPlan, safeVolid, selectedGuests, selectionOf, JOB_ID_RE, STORAGE_RE,
  type BackupRow, type CleanJob, type PveJob, type StorageInfo,
} from './model'

export interface AreaDeps {
  pve: Pve
  jobs: JobStore
  audit(action: string, resource: string, details: Record<string, unknown>): Promise<void>
  resolve?(host: string): Promise<string[]>
  /** The next free ID and address by the naming rule; null when no rule is saved. */
  suggest?(l: Loaded, node: string): Promise<{ vmid: number; ip: string | null; note: string } | null>
  env?: Partial<Env>
}

export interface Ctx { l: Loaded; storages: StorageInfo[]; mineFor: Loaded }

const RES = 'backups:cluster'
const INSTANCE = 'cluster'
const jobPath = (id: string) => `/cluster/backup/${seg(id)}`

export class BackupsArea {
  private hits = new Map<string, number[]>()
  private servers = new Map<string, { at: number; vmid: number | null }>()
  constructor(private d: AreaDeps) {}
  private env(pve: Pve = this.d.pve): Env { return { ...this.d.env, pve } as Env }

  // ── guards ───────────────────────────────────────────────────────────────

  private guard(actor: Actor): void {
    if (actor.token) throw new BackupRefusal('token_forbidden', 'API tokens can never change backups: a signed-in person confirms it on the page.', 403)
    if (!hasRole(actor.role, 'admin')) throw new BackupRefusal('forbidden', 'Changing backups needs the admin role.', 403)
  }
  private limit(actor: Actor, bucket: string, per: number): void {
    const key = `${actor.sid}:${bucket}`, now = Date.now()
    const recent = (this.hits.get(key) ?? []).filter(t => now - t < 60_000)
    if (recent.length >= per) { this.hits.set(key, recent); throw new BackupRefusal('rate_limited', 'Too many of these in a minute; wait a moment.', 429) }
    recent.push(now); this.hits.set(key, recent)
  }
  private async audit(actor: Actor | null, d: Record<string, unknown>): Promise<void> {
    await this.d.audit('backups', RES, { ...auditBy(actor ? actor.email : 'system'), ...(actor?.token ? { via: `api:${actor.token}` } : {}), ...d })
  }

  /** One change: guarded, rate limited, run, audited either way. A Proxmox permission failure says which privilege. */
  private async change<T>(actor: Actor, action: string, what: Record<string, unknown>, fn: () => Promise<T>, per = 20): Promise<T> {
    try { this.guard(actor) } catch (e: any) { await this.audit(actor, { action, ...what, result: `refused:${e.code}` }); throw e }
    this.limit(actor, 'change', per)
    try {
      const r: any = await fn()
      await this.audit(actor, { action, ...what, result: r && r.ok === false ? 'not_confirmed' : 'done' })
      return r
    } catch (e: any) {
      const perm = permissionRefusal(e)
      await this.audit(actor, { action, ...what, result: e instanceof BackupRefusal ? `refused:${e.code}` : perm ? 'refused:proxmox_permission' : 'failed' })
      throw perm ?? e
    }
  }

  private async track(actor: Actor, action: string, title: string, steps: string[], what: Record<string, unknown>, run: Parameters<typeof startJob>[2]): Promise<JobRec> {
    await this.audit(actor, { action, ...what, result: 'started' })
    return startJob(this.d.jobs, { instanceId: INSTANCE, action, title, by: actor.email, steps }, async c => {
      try { const r = await run(c); await this.audit(actor, { action, ...what, result: 'done' }); return r }
      catch (e) { await this.audit(actor, { action, ...what, result: 'failed' }); throw permissionRefusal(e) ?? e }
    })
  }

  // ── reading the cluster ──────────────────────────────────────────────────

  /** The cluster, its backup storages, and which guest (if any) hosts the backup server behind each `pbs` storage. */
  async load(): Promise<Ctx> {
    const l = await loadCluster(this.d.pve, null)
    const rows = l.guests.map(g => ({ type: g.type, vmid: g.vmid, name: g.name, node: g.node, running: g.running }))
    const serverOf = new Map<string, number | null>()
    for (const s of l.storages) {
      if (s.type !== 'pbs' || s.disable || !s.server) continue
      const key = `${s.storage}|${s.server}|${s.port ?? ''}`, hit = this.servers.get(key)
      if (hit && Date.now() - hit.at < 300_000) { serverOf.set(s.storage, hit.vmid); continue }
      const host = String(s.server)
      const url = `https://${host.includes(':') ? `[${host}]` : host}:${Number(s.port) || 8007}`
      const vmid = await findPbsGuest(this.d.pve, { url, fingerprint: s.fingerprint ?? null, resolve: this.d.resolve }, rows, l.configs).catch(() => null)
      this.servers.set(key, { at: Date.now(), vmid })
      serverOf.set(s.storage, vmid)
    }
    const hosts = new Set([...serverOf.values()].filter((v): v is number => v !== null))
    for (const g of l.guests) g.isPbsServer = hosts.has(g.vmid)
    const storages = backupStorages(l.storages, serverOf)
    const mineFor: Loaded = { ...l, mine: storages.map(s => ({ storage: s.storage, type: s.type })) }
    return { l, storages, mineFor }
  }

  async overview() {
    const { l, storages } = await this.load()
    const pve = this.d.pve
    const [tasks, nodes, nbu, poolList] = await Promise.all([
      pve.fetchStrict<any[]>('/cluster/tasks').catch(() => [] as any[]),
      pve.fetchStrict<any[]>('/nodes').catch(() => [] as any[]),
      pve.fetchStrict<any[]>('/cluster/backup-info/not-backed-up').catch(() => null),
      pve.fetchStrict<any[]>('/pools').catch(() => [] as any[]),
    ])
    const vz = (Array.isArray(tasks) ? tasks : []).filter(t => t?.type === 'vzdump' && t?.endtime)
    const lastTaskOf = (vmid: number) => vz.filter(t => String(t.id) === String(vmid)).sort((a, b) => Number(b.endtime) - Number(a.endtime))[0]
    const guests = l.guests.map(g => {
      const cv = coverageOf(g, l.jobs, l.pools)
      const t = lastTaskOf(g.vmid)
      return {
        type: kindOf(g.type), vmid: g.vmid, name: g.name, node: g.node, running: g.running, template: g.template, ha: g.ha, bindMounts: g.bindMounts, isPbsServer: g.isPbsServer,
        jobs: cv.covered.map(c => ({ id: c.id, how: c.how, storage: c.storage })), skipped: cv.skipped, backedUp: cv.covered.length > 0,
        lastTask: t ? { ok: t.status === 'OK', at: Number(t.endtime) || null, status: String(t.status ?? '').slice(0, 120) } : null,
      }
    })
    // Proxmox's own list is the source; when it will not say, the same answer is worked out from the jobs.
    const nbuIds = Array.isArray(nbu) ? new Set(nbu.map(x => Number(x?.vmid)).filter(Number.isInteger)) : null
    const missing = l.guests.filter(g => !g.template && (nbuIds ? nbuIds.has(g.vmid) : !guests.find(x => x.vmid === g.vmid)?.backedUp))
    const notBackedUp = missing.map(g => ({
      type: kindOf(g.type), vmid: g.vmid, name: g.name, node: g.node, running: g.running, isPbsServer: g.isPbsServer,
      candidates: candidateJobs(g, l.jobs, storages),
      storages: otherStorages(g, storages).map(s => ({ storage: s.storage, pbs: s.pbs })),
      note: g.isPbsServer ? 'This guest hosts a backup server. It can only be backed up to a storage that is not that server, so it is never offered a job that writes there.' : null,
    }))
    const failed = guests.filter(g => g.backedUp && g.lastTask && !g.lastTask.ok).map(g => ({ vmid: g.vmid, name: g.name, status: g.lastTask!.status }))
    const jobs = l.jobs.map(j => ({
      id: j.id, enabled: jobEnabled(j), schedule: String(j.schedule ?? ''), storage: String(j.storage ?? ''), mode: String(j.mode ?? 'snapshot'), compress: String(j.compress ?? ''),
      comment: String(j.comment ?? '').slice(0, 100), selection: selectionOf(j), byNumber: listsByNumber(j), keep: keepOfJob(j), notificationMode: String(j['notification-mode'] ?? 'auto'),
      mailto: String(j.mailto ?? ''), node: String(j.node ?? ''), notesTemplate: String((j as any)['notes-template'] ?? ''), nextRun: typeof j['next-run'] === 'number' ? j['next-run'] : null,
      guests: selectedGuests(selectionOf(j), l.guests, l.pools).map(g => g.vmid), dead: deadIds([j], l.guests.map(g => g.vmid)).map(d => d.vmid),
    }))
    const problems = problemsOf({ jobs: l.jobs, guests: l.guests, storages, pools: l.pools, notBackedUp: missing.length, failed })
    return {
      nodes: (Array.isArray(nodes) ? nodes : []).map(n => ({ node: String(n.node), online: n.status === 'online' })),
      storages, jobs, guests, notBackedUp, problems, dead: deadIds(l.jobs, l.guests.map(g => g.vmid)),
      pools: (Array.isArray(poolList) ? poolList : []).map(p => String(p?.poolid ?? '')).filter(p => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(p)),
      unreadable: nbu === null ? 'Proxmox did not answer the list of guests in no job, so it was worked out from the jobs.' : null,
    }
  }

  /** A node that can read this storage right now. */
  private async nodeFor(storage: string): Promise<string> {
    const rows = await this.d.pve.fetchStrict<any[]>('/cluster/resources?type=storage').catch(() => [] as any[])
    const ok = (Array.isArray(rows) ? rows : []).filter(r => r?.storage === storage && NODE_OK.test(String(r.node)) && r.status === 'available')
    if (!ok.length) throw new BackupRefusal('storage_unavailable', `${storage} is not available on any node right now.`, 409)
    return String(ok[0].node)
  }

  async contents(storage: string) {
    const { l, storages } = await this.load()
    const info = storages.find(s => s.storage === storage)
    if (!info) throw new BackupRefusal('bad_storage', `${storage} is not a storage that takes backups.`, 404)
    const node = await this.nodeFor(storage)
    const raw = await this.d.pve.fetchStrict<any[]>(`/nodes/${seg(node)}/storage/${seg(storage)}/content?content=backup`, 'GET', undefined, 60_000)
    const rows = backupRows(storage, raw)
    const names = new Map(l.guests.map(g => [`${kindOf(g.type)}:${g.vmid}`, g.name]))
    return {
      storage: info, node,
      rows: rows.map(r => ({ ...r, guest: r.vmid && r.type !== 'other' ? { name: names.get(`${r.type}:${r.vmid}`) ?? null, exists: names.has(`${r.type}:${r.vmid}`) } : null })),
    }
  }

  private async rowOf(storage: string, volid: unknown): Promise<{ row: BackupRow; node: string; ctx: Ctx }> {
    const v = safeVolid(volid)
    if (!v || !v.startsWith(`${storage}:`)) throw new BackupRefusal('bad_volume', 'That is not a backup on this storage.')
    const ctx = await this.load()
    if (!ctx.storages.some(s => s.storage === storage)) throw new BackupRefusal('bad_storage', `${storage} is not a storage that takes backups.`, 404)
    const node = await this.nodeFor(storage)
    const raw = await this.d.pve.fetchStrict<any[]>(`/nodes/${seg(node)}/storage/${seg(storage)}/content?content=backup${/\/(?:ct|vm)\/(\d+)\//.test(v) ? `&vmid=${/\/(?:ct|vm)\/(\d+)\//.exec(v)![1]}` : ''}`, 'GET', undefined, 60_000)
    const row = backupRows(storage, raw).find(r => r.volid === v)
    if (!row) throw new BackupRefusal('no_backup', `${v} is not listed on ${storage}. It may have been removed; reload the list.`, 404)
    return { row, node, ctx }
  }

  // ── backup jobs ──────────────────────────────────────────────────────────

  private checkJob(ctx: Ctx, job: CleanJob, acks: string[], old?: PveJob) {
    const target = ctx.storages.find(s => s.storage === job.storage)
    if (!target) throw new BackupRefusal('bad_storage', `${job.storage} is not a storage that takes backups.`)
    const { l } = ctx
    let sel = job.selection
    const dropped: number[] = []
    if (sel.kind === 'listed') {
      const was = new Set(old ? jobIds(old.vmid) : [])
      const gone = goneIn(sel, l.guests)
      const fresh = gone.filter(v => !was.has(v))
      if (fresh.length) throw new BackupRefusal('no_guest', `No guest ${fresh.join(', ')} in this cluster.`, 422)
      dropped.push(...gone)
      sel = { kind: 'listed', vmids: sel.vmids.filter(v => !gone.includes(v)) }
      if (!sel.vmids.length) throw new BackupRefusal('bad_job', 'Choose at least one guest.', 422)
    }
    if (sel.kind === 'pool' && !(sel.pool in l.pools) && !old) { /* a pool Proxmox does not list yet is refused by Proxmox itself */ }
    const covered = old ? new Set(selectedGuests(selectionOf(old), l.guests, l.pools).map(g => g.vmid)) : new Set<number>()
    const sameTarget = !!old && String(old.storage) === job.storage && String(old.mode ?? 'snapshot') === job.mode
    const verdicts = guestVerdicts(selectedGuests(sel, l.guests, l.pools), target, job.mode, undefined, sameTarget ? covered : new Set())
    const refused = verdicts.filter(v => !v.verdict.allowed)
    if (refused.length) throw new BackupRefusal(refused[0].verdict.refusal!.code, [...new Set(refused.map(r => r.verdict.refusal!.words))].join(' '), 409, { needsMode: refused.find(r => r.verdict.needsMode)?.verdict.needsMode })
    const open = verdicts.flatMap(v => v.verdict.warnings).filter(w => !acks.includes(w.code))
    if (open.length) throw new BackupRefusal('warning_unacknowledged', [...new Set(open.map(w => w.words))].join(' '), 409, { warnings: open })
    return { job: { ...job, selection: sel }, dropped, warnings: [...new Set(verdicts.flatMap(v => v.verdict.warnings.map(w => w.code)))] }
  }

  /** What a form would do, without doing it: the verdict per guest, for the page to show before it asks. */
  async previewJob(input: unknown, jobId?: string) {
    const c = cleanJobInput(input)
    if (!c.job) return { errors: c.errors, verdicts: [], dropped: [] as number[] }
    const ctx = await this.load()
    const old = jobId ? ctx.l.jobs.find(j => j.id === jobId) : undefined
    if (jobId && !old) throw new BackupRefusal('no_job', `No backup job ${jobId}.`, 404)
    const target = ctx.storages.find(s => s.storage === c.job!.storage)
    if (!target) return { errors: [`${c.job.storage} is not a storage that takes backups.`], verdicts: [], dropped: [] }
    const sel = c.job.selection
    const gone = goneIn(sel, ctx.l.guests)
    const live = sel.kind === 'listed' ? { ...sel, vmids: sel.vmids.filter(v => !gone.includes(v)) } : sel
    const was = old ? new Set(selectedGuests(selectionOf(old), ctx.l.guests, ctx.l.pools).map(g => g.vmid)) : new Set<number>()
    const same = !!old && String(old.storage) === c.job.storage && String(old.mode ?? 'snapshot') === c.job.mode
    const v = guestVerdicts(selectedGuests(live, ctx.l.guests, ctx.l.pools), target, c.job.mode, undefined, same ? was : new Set())
    const errors = [...new Set(v.filter(x => !x.verdict.allowed).map(x => x.verdict.refusal!.words))]
    const fresh = gone.filter(g => !(old && jobIds(old.vmid).includes(g)))
    if (fresh.length) errors.push(`No guest ${fresh.join(', ')} in this cluster.`)
    return { errors, verdicts: v.map(x => ({ vmid: x.vmid, name: x.name, allowed: x.verdict.allowed, refusal: x.verdict.refusal ?? null, warnings: x.verdict.warnings })), dropped: gone.filter(g => old && jobIds(old.vmid).includes(g)) }
  }

  async createJob(actor: Actor, input: unknown, acks: string[]) {
    return this.change(actor, 'job.create', {}, async () => {
      const c = cleanJobInput(input)
      if (!c.job) throw new BackupRefusal('bad_job', c.errors.join(' '), 422, { errors: c.errors })
      const ctx = await this.load()
      const k = this.checkJob(ctx, c.job, acks)
      const before = new Set(ctx.l.jobs.map(x => x.id))
      const { set } = jobParams(k.job, false)
      await this.d.pve.fetchStrict('/cluster/backup', 'POST', form(set))
      const after = await this.d.pve.fetchStrict<any[]>('/cluster/backup')
      const made = after.find(x => !before.has(x.id) && x.storage === k.job.storage && String(x.schedule) === k.job.schedule)
      return { ok: !!made, id: made?.id ?? null as string | null, warnings: k.warnings, words: made ? `Created backup job ${made.id}: ${k.job.schedule}, ${k.job.mode}, to ${k.job.storage} (read back).` : 'Proxmox accepted the job, but it is not listed afterwards.' }
    })
  }

  async updateJob(actor: Actor, id: string, input: unknown, acks: string[]) {
    return this.change(actor, 'job.update', { job: id }, async () => {
      if (!JOB_ID_RE.test(id)) throw new BackupRefusal('no_job', 'That is not a backup job id.', 404)
      const c = cleanJobInput(input)
      if (!c.job) throw new BackupRefusal('bad_job', c.errors.join(' '), 422, { errors: c.errors })
      const ctx = await this.load()
      const old = ctx.l.jobs.find(j => j.id === id)
      if (!old) throw new BackupRefusal('no_job', `No backup job ${id}.`, 404)
      const k = this.checkJob(ctx, c.job, acks, old)
      const { set, clear } = jobParams(k.job, true)
      await this.d.pve.fetchStrict(jobPath(id), 'PUT', form({ ...set, ...(clear.length ? { delete: clear.join(',') } : {}) }))
      const back = await this.d.pve.fetchStrict<any>(jobPath(id))
      const ok = String(back?.schedule) === k.job.schedule && String(back?.storage) === k.job.storage && jobEnabled(back) === k.job.enabled && String(back?.mode ?? 'snapshot') === k.job.mode
      return { ok, warnings: k.warnings, dropped: k.dropped.filter(v => old && jobIds(old.vmid).includes(v)), words: ok ? `Saved job ${id} (read back).${k.dropped.length ? ` Guests that no longer exist were left out: ${k.dropped.join(', ')}.` : ''}` : `Job ${id} does not show the new settings after the change.` }
    })
  }

  async setEnabled(actor: Actor, id: string, enabled: boolean) {
    return this.change(actor, enabled ? 'job.enable' : 'job.disable', { job: id }, async () => {
      if (!JOB_ID_RE.test(id)) throw new BackupRefusal('no_job', 'That is not a backup job id.', 404)
      const ctx = await this.load()
      const old = ctx.l.jobs.find(j => j.id === id)
      if (!old) throw new BackupRefusal('no_job', `No backup job ${id}.`, 404)
      if (enabled) this.checkSelfOnly(ctx, old)
      await this.d.pve.fetchStrict(jobPath(id), 'PUT', form({ enabled }))
      const back = await this.d.pve.fetchStrict<any>(jobPath(id))
      const ok = jobEnabled(back) === enabled
      return { ok, words: ok ? `Job ${id} is ${enabled ? 'on' : 'off'} (read back).` : `Job ${id} did not change.` }
    })
  }

  /** The one rule that applies to a job as it already stands: it must not back the backup server up into itself. */
  private checkSelfOnly(ctx: Ctx, j: PveJob): void {
    const t = ctx.storages.find(s => s.storage === String(j.storage))
    if (!t) return
    const bad = guestVerdicts(selectedGuests(selectionOf(j), ctx.l.guests, ctx.l.pools), t, String(j.mode ?? 'snapshot'), undefined, new Set(ctx.l.guests.map(g => g.vmid))).filter(v => !v.verdict.allowed)
    if (bad.length) throw new BackupRefusal(bad[0].verdict.refusal!.code, bad[0].verdict.refusal!.words, 409)
  }

  async deleteJob(actor: Actor, id: string) {
    return this.change(actor, 'job.delete', { job: id }, async () => {
      if (!JOB_ID_RE.test(id)) throw new BackupRefusal('no_job', 'That is not a backup job id.', 404)
      const jobs = await this.d.pve.fetchStrict<any[]>('/cluster/backup')
      if (!jobs.some(j => j.id === id)) throw new BackupRefusal('no_job', `No backup job ${id}.`, 404)
      await this.d.pve.fetchStrict(jobPath(id), 'DELETE')
      const after = await this.d.pve.fetchStrict<any[]>('/cluster/backup')
      const ok = !after.some(j => j.id === id)
      return { ok, words: ok ? `Deleted backup job ${id} (read back). Backups it already made stay where they are until pruned.` : `Job ${id} is still listed after the delete.` }
    })
  }

  /** Run a job now: one vzdump per node, for exactly the guests the job covers, with the job's own settings. */
  async runNow(actor: Actor, id: string): Promise<JobRec> {
    try { this.guard(actor) } catch (e: any) { await this.audit(actor, { action: 'job.run', job: id, result: `refused:${e.code}` }); throw e }
    this.limit(actor, 'run', 6)
    const ctx = await this.load()
    const j = ctx.l.jobs.find(x => x.id === id)
    if (!JOB_ID_RE.test(id) || !j) { await this.audit(actor, { action: 'job.run', job: id, result: 'refused:no_job' }); throw new BackupRefusal('no_job', `No backup job ${id}.`, 404) }
    try { this.checkSelfOnly(ctx, j) } catch (e: any) { await this.audit(actor, { action: 'job.run', job: id, result: `refused:${e.code}` }); throw e }
    const plan = runPlan(j, ctx.l.guests, ctx.l.pools)
    if (!plan.size) { await this.audit(actor, { action: 'job.run', job: id, result: 'refused:empty' }); throw new BackupRefusal('empty', `Job ${id} covers no guest right now, so there is nothing to run.`, 409) }
    if (await this.vzdumpRunning()) { await this.audit(actor, { action: 'job.run', job: id, result: 'refused:busy' }); throw new BackupRefusal('busy', 'A backup is already running. Wait for it to finish, or both slow each other down.', 409) }
    const params = runParams(j)
    const nodes = [...plan.keys()].sort()
    return this.track(actor, 'job.run', `Run backup job ${id} now`, nodes.map(n => `Back up on ${n}`), { job: id, guests: [...plan.values()].flat().length }, async c => {
      for (const n of nodes) {
        const ids = plan.get(n)!
        await c.step(`Back up on ${n}`, `${ids.length} guest${ids.length === 1 ? '' : 's'}`)
        const upid = await this.d.pve.fetchStrict<string>(`/nodes/${seg(n)}/vzdump`, 'POST', form({ vmid: ids.join(','), ...params }))
        await waitTask(this.env(), c, n, upid, { what: `The backup on ${n}` })
        await c.done(`Back up on ${n}`, `${ids.length} guest${ids.length === 1 ? '' : 's'} backed up.`)
      }
      return { job: id, nodes }
    })
  }

  private async vzdumpRunning(): Promise<boolean> {
    const t = await this.d.pve.fetchStrict<any[]>('/cluster/tasks').catch(() => null)
    return Array.isArray(t) && t.some(x => x?.type === 'vzdump' && !x?.endtime)
  }

  async addToJob(actor: Actor, jobId: string, vmid: number, acks: string[]) {
    return this.change(actor, 'job.add-guest', { job: jobId, vmid }, async () => {
      const ctx = await this.load()
      const j = ctx.l.jobs.find(x => x.id === jobId)
      if (!j) throw new BackupRefusal('no_job', `No backup job ${jobId}.`, 404)
      const g = ctx.l.guests.find(x => x.vmid === vmid)
      if (!g) throw new BackupRefusal('no_guest', `No guest ${vmid} in this cluster.`, 404)
      const t = ctx.storages.find(s => s.storage === String(j.storage))
      if (!t) throw new BackupRefusal('bad_storage', `${j.storage} is not a storage that takes backups.`)
      // addGuest applies the same rules with the self-backup rule fed from this page's storage map.
      const loaded: Loaded = { ...ctx.l, backupStorages: ctx.storages.map(s => ({ storage: s.storage, type: s.type, pbs: s.pbs, mine: s.serverVmid === vmid })) }
      return addGuest(this.d.pve, loaded, jobId, vmid, acks)
    })
  }

  async removeFromJob(actor: Actor, jobId: string, vmid: number, deleteIfEmpty: boolean) {
    return this.change(actor, 'job.remove-guest', { job: jobId, vmid }, async () => removeGuest(this.d.pve, (await this.load()).l, jobId, vmid, { deleteIfEmpty }))
  }

  async fixDead(actor: Actor) {
    return this.change(actor, 'job.fix-dead', {}, async () => fixDeadIds(this.d.pve, (await this.load()).l))
  }

  // ── a backup of one guest now ────────────────────────────────────────────

  async backupNow(actor: Actor, b: Record<string, unknown>): Promise<JobRec> {
    try { this.guard(actor) } catch (e: any) { await this.audit(actor, { action: 'backup.now', vmid: Number(b.vmid) || null, result: `refused:${e.code}` }); throw e }
    this.limit(actor, 'run', 6)
    const vmid = Number(b.vmid), storage = String(b.storage ?? ''), acks = Array.isArray(b.acks) ? b.acks.map(String) : []
    const mode = b.mode === 'suspend' || b.mode === 'stop' ? b.mode : 'snapshot'
    const ctx = await this.load()
    const refuse = async (e: BackupRefusal) => { await this.audit(actor, { action: 'backup.now', vmid, storage, result: `refused:${e.code}` }); return e }
    const g = ctx.l.guests.find(x => x.vmid === vmid)
    if (!g) throw await refuse(new BackupRefusal('no_guest', `No guest ${vmid} in this cluster.`, 404))
    const t = ctx.storages.find(s => s.storage === storage)
    if (!STORAGE_RE.test(storage) || !t) throw await refuse(new BackupRefusal('bad_storage', `${storage} is not a storage that takes backups.`))
    const v = guestVerdicts([g], t, mode, undefined)[0].verdict
    if (!v.allowed) throw await refuse(new BackupRefusal(v.refusal!.code, v.refusal!.words, 409, { needsMode: v.needsMode }))
    const open = v.warnings.filter(w => !acks.includes(w.code))
    if (open.length) throw await refuse(new BackupRefusal('warning_unacknowledged', open.map(w => w.words).join(' '), 409, { warnings: open }))
    const notes = String(b.notes ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200)
    return this.track(actor, 'backup.now', `Back up ${g.name} (${vmid}) now`, ['Back up'], { vmid, storage, mode }, async c => {
      await c.step('Back up', `${g.name} (${vmid}) to ${storage}, ${mode} mode`)
      const upid = await this.d.pve.fetchStrict<string>(`/nodes/${seg(g.node)}/vzdump`, 'POST', form({ vmid, storage, mode, ...(t.pbs ? {} : { compress: 'zstd' }), 'notes-template': notes || '{{guestname}}' }))
      await waitTask(this.env(), c, g.node, upid, { what: 'The backup' })
      await c.done('Back up', `${g.name} (${vmid}) is backed up to ${storage}.`)
      return { vmid, storage }
    })
  }

  // ── backups on a storage ─────────────────────────────────────────────────

  async setNotes(actor: Actor, storage: string, volid: unknown, notes: unknown) {
    return this.change(actor, 'content.notes', { storage, volume: String(volid).slice(0, 200) }, async () => {
      const { row, node } = await this.rowOf(storage, volid)
      const text = String(notes ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').slice(0, 1000)
      await this.d.pve.fetchStrict(`/nodes/${seg(node)}/storage/${seg(storage)}/content/${seg(row.volid)}`, 'PUT', form({ notes: text }))
      const back = (await this.rowOf(storage, volid)).row
      const ok = back.notes === text.trim() || back.notes === text
      return { ok, words: ok ? 'The note is saved (read back).' : 'The note does not show after the change.' }
    })
  }

  async setProtected(actor: Actor, storage: string, volid: unknown, on: boolean) {
    return this.change(actor, on ? 'content.protect' : 'content.unprotect', { storage, volume: String(volid).slice(0, 200) }, async () => {
      const { row, node } = await this.rowOf(storage, volid)
      await this.d.pve.fetchStrict(`/nodes/${seg(node)}/storage/${seg(storage)}/content/${seg(row.volid)}`, 'PUT', form({ protected: on }))
      const back = (await this.rowOf(storage, volid)).row
      return { ok: back.protected === on, words: back.protected === on ? `This backup is ${on ? 'protected: pruning and removal skip it' : 'no longer protected'} (read back).` : 'The protection did not change.' }
    })
  }

  /** Removing a backup: confirmed on the page, and the guest's number typed. A protected backup is refused. */
  async deleteBackup(actor: Actor, b: Record<string, unknown>): Promise<JobRec> {
    const storage = String(b.storage ?? ''), what = { storage, volume: String(b.volid ?? '').slice(0, 200) }
    try { this.guard(actor) } catch (e: any) { await this.audit(actor, { action: 'content.delete', ...what, result: `refused:${e.code}` }); throw e }
    this.limit(actor, 'delete', 10)
    let r: Awaited<ReturnType<BackupsArea['rowOf']>>
    try { r = await this.rowOf(storage, b.volid) } catch (e: any) { await this.audit(actor, { action: 'content.delete', ...what, result: `refused:${e.code ?? 'error'}` }); throw e }
    const refuse = async (e: BackupRefusal) => { await this.audit(actor, { action: 'content.delete', ...what, result: `refused:${e.code}` }); return e }
    if (r.row.protected) throw await refuse(new BackupRefusal('protected', 'This backup is protected. Turn protection off first if you really mean to remove it.', 409))
    const want = r.row.vmid !== null ? String(r.row.vmid) : 'delete'
    if (String(b.confirmId ?? '').trim() !== want) throw await refuse(new BackupRefusal('confirm', r.row.vmid !== null ? `Type the guest's number (${r.row.vmid}) to remove this backup.` : 'Type the word delete to remove this backup.', 428))
    return this.track(actor, 'content.delete', `Remove the backup of ${r.row.vmid ?? r.row.volid}`, ['Remove'], what, async c => {
      await c.step('Remove', r.row.volid)
      const upid = await this.d.pve.fetchStrict<string>(`/nodes/${seg(r.node)}/storage/${seg(storage)}/content/${seg(r.row.volid)}`, 'DELETE')
      if (typeof upid === 'string' && upid.startsWith('UPID:')) await waitTask(this.env(), c, r.node, upid, { what: 'The removal', timeoutMs: 1800_000 })
      const left = (await this.d.pve.fetchStrict<any[]>(`/nodes/${seg(r.node)}/storage/${seg(storage)}/content?content=backup`, 'GET', undefined, 60_000)).some(x => x?.volid === r.row.volid)
      if (left) throw new Error('The backup is still listed after the removal.')
      await c.done('Remove', 'It is gone from the list (read back).')
      return { volid: r.row.volid }
    })
  }

  // ── restore ──────────────────────────────────────────────────────────────

  async restoreOptions(node: string | undefined) {
    const { l, storages } = await this.load()
    const pve = this.d.pve
    const nodes = await pve.fetchStrict<any[]>('/nodes').catch(() => [] as any[])
    const on = (Array.isArray(nodes) ? nodes : []).filter(n => n.status === 'online').map(n => String(n.node))
    const n = node && on.includes(node) ? node : on[0]
    let suggestion: Awaited<ReturnType<NonNullable<AreaDeps['suggest']>>> = null
    if (this.d.suggest && n) suggestion = await this.d.suggest(l, n).catch(() => null)
    if (!suggestion) {
      const next = await pve.fetchStrict<string | number>('/cluster/nextid').catch(() => null)
      suggestion = next ? { vmid: Number(next), ip: null, note: 'The next free number. The network is left as it was.' } : null
    }
    const targets: Array<{ storage: string; content: string }> = []
    if (n) for (const s of await pve.fetchStrict<any[]>(`/nodes/${seg(n)}/storage?enabled=1`).catch(() => [])) if (s?.active !== 0 && /images|rootdir/.test(String(s.content ?? ''))) targets.push({ storage: String(s.storage), content: String(s.content) })
    return { nodes: on, node: n ?? null, suggestion, targets, backupStorages: storages.map(s => s.storage) }
  }

  private sourceOf(row: BackupRow): Source {
    const type = row.type === 'ct' || row.type === 'vm' ? row.type : null
    if (!type || row.vmid === null) throw new BackupRefusal('not_a_guest_backup', 'That file is not a backup of a guest, so it cannot be restored here.', 422)
    return { storage: row.storage, type, id: row.vmid, time: row.time, volid: row.volid }
  }

  async restoreAsNew(actor: Actor, b: Record<string, unknown>): Promise<JobRec> {
    const what = { storage: String(b.storage ?? ''), volume: String(b.volid ?? '').slice(0, 200), newId: Number(b.newId) || null }
    try { this.guard(actor) } catch (e: any) { await this.audit(actor, { action: 'restore.new', ...what, result: `refused:${e.code}` }); throw e }
    this.limit(actor, 'restore', 4)
    try {
      const { row, ctx } = await this.rowOf(String(b.storage ?? ''), b.volid)
      const source = this.sourceOf(row)
      const p: NewParams = { source, node: String(b.node ?? ''), storage: String(b.targetStorage ?? ''), vmid: Number(b.newId), ip: typeof b.ip === 'string' && b.ip ? b.ip : null, disconnected: b.disconnected !== false, start: b.start === true }
      validateNew(ctx.mineFor, p)
      const g = ctx.l.guests.find(x => x.vmid === source.id && kindOf(x.type) === source.type)
      if (!p.disconnected && b.ackClash !== true && g) throw new BackupRefusal('clash_unacknowledged', `With its network connected, the copy may clash with ${g.name} (${g.vmid}): the same hostname, and possibly the same address (a VM keeps its address inside the guest). Tick "I understand" to go ahead.`, 409)
      return this.track(actor, 'restore.new', `Restore ${source.type}/${source.id} as ${p.vmid}`, ['Check the backup', 'Restore', 'Set it up as a copy', ...(p.start ? ['Start it'] : [])], { ...what, node: p.node, disconnected: p.disconnected }, c => restoreNew(this.env(), c, ctx.mineFor, p))
    } catch (e: any) { if (e instanceof BackupRefusal) await this.audit(actor, { action: 'restore.new', ...what, result: `refused:${e.code}` }); throw e }
  }

  async restoreOverOriginal(actor: Actor, b: Record<string, unknown>): Promise<JobRec> {
    const what = { storage: String(b.storage ?? ''), volume: String(b.volid ?? '').slice(0, 200) }
    try { this.guard(actor) } catch (e: any) { await this.audit(actor, { action: 'restore.over', ...what, result: `refused:${e.code}` }); throw e }
    this.limit(actor, 'restore', 4)
    try {
      const { row, ctx } = await this.rowOf(String(b.storage ?? ''), b.volid)
      const source = this.sourceOf(row)
      const safety = b.safety === 'snapshot' || b.safety === 'backup' || b.safety === 'none' ? b.safety : 'backup'
      const safetyStorage = typeof b.safetyStorage === 'string' && ctx.storages.some(s => s.storage === b.safetyStorage) ? b.safetyStorage : undefined
      const p: OverParams = { source, node: String(b.node ?? ''), vmid: source.id, confirmName: '', confirmId: String(b.confirmId ?? ''), safety, startAfter: b.startAfter !== false, storage: typeof b.targetStorage === 'string' && STORAGE_RE.test(b.targetStorage) ? b.targetStorage : undefined, safetyStorage }
      validateOver(ctx.mineFor, p)
      if (safety === 'none' && b.ackNoSafety !== true) throw new BackupRefusal('no_safety_unacknowledged', 'Nothing of the current state would be kept. Tick the box to say you understand that, or choose to back it up first.', 409)
      if (safety === 'backup' && !safetyStorage && !ctx.storages.length) throw new BackupRefusal('no_safety_storage', 'There is no storage to write the safety backup to.', 409)
      const withSafety: OverParams = safety === 'backup' && !safetyStorage ? { ...p, safetyStorage: ctx.storages.find(s => s.serverVmid !== source.id)?.storage ?? ctx.storages[0].storage } : p
      return this.track(actor, 'restore.over', `Restore ${source.type}/${source.id} over the original`, ['Check the backup and the guest', 'Stop it', 'Keep the current state', 'Restore', 'Bring it back'], { ...what, vmid: source.id, safety }, c => restoreOver(this.env(), c, ctx.mineFor, withSafety))
    } catch (e: any) { if (e instanceof BackupRefusal) await this.audit(actor, { action: 'restore.over', ...what, result: `refused:${e.code}` }); throw e }
  }

  // ── single files (a Proxmox Backup Server snapshot only) ─────────────────

  private async fileSource(storage: string, volid: unknown, node: unknown) {
    const { row, ctx } = await this.rowOf(storage, volid)
    const info = ctx.storages.find(s => s.storage === storage)!
    if (!info.pbs) throw new BackupRefusal('no_file_restore', 'Browsing single files works for backups on a Proxmox Backup Server. For this storage, restore the whole guest instead.', 422)
    const n = String(node ?? '')
    if (!NODE_OK.test(n)) throw new BackupRefusal('bad_node', 'Choose a node.')
    return { source: this.sourceOf(row), node: n, ctx }
  }

  async files(storage: string, volid: unknown, node: unknown, path: unknown) {
    const { source, node: n, ctx } = await this.fileSource(storage, volid, node)
    return listFiles(this.env(), ctx.mineFor, source, n, String(path ?? '/'))
  }

  async downloadFile(actor: Actor, b: Record<string, unknown>, asTar: boolean) {
    const what = { storage: String(b.storage ?? ''), volume: String(b.volid ?? '').slice(0, 200) }
    try { this.guard(actor) } catch (e: any) { await this.audit(actor, { action: 'files.download', ...what, result: `refused:${e.code}` }); throw e }
    this.limit(actor, 'download', 10)
    const { source, node } = await this.fileSource(what.storage, b.volid, b.node)
    const path = cleanFilePath(b.path)
    await this.audit(actor, { action: 'files.download', ...what, path: path.slice(0, 200), result: 'started' })
    return { pveUrl: downloadPath(source, node, path, asTar), filename: (path.split('/').filter(Boolean).pop() ?? `${source.type}-${source.id}`) + (asTar ? '.tar' : '') }
  }

  async job(id: string): Promise<JobRec | null> { const j = await this.d.jobs.get(id); return j && j.instanceId === INSTANCE ? j : null }
  async recent(): Promise<JobRec[]> { return this.d.jobs.recent(INSTANCE, 20) }
}

export type { CoverGuest }
