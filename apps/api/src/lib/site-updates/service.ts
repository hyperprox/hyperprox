// =============================================================================
//  HyperProx — website updates: what the routes and the weekly window use
//
//  Keeps, per site, in the wizard store: the plan read last (cached), the settings, the last run, and the window
//  last attempted. Runs happen in the background; the card polls the last run, which is saved after every step.
// =============================================================================

import { wizardStore } from '../catalogue-store'
import { busyJobs, registerLongJob, endLongJob } from '../long-jobs'
import { listSites, getSite, type SiteRecord } from '../sites'
import { engineOf, noteFor, parsePlan, readScript, type SitePlan, type UpdateMode } from './plan'
import { DEFAULT_SETTINGS, dueNow, type SiteSettings } from './schedule'
import { runSiteUpdate, sweepSnapshots, type RunDeps, type RunRecord } from './run'

export const PLAN_FRESH_MS = 6 * 3_600_000

export interface SiteUpdateStore {
  get<T>(key: string, siteId: string): Promise<T | null>
  put(key: string, siteId: string, value: unknown): Promise<void>
}
const KEY = (k: string, id: string) => `siteupd:${k}:${id}`
export const wizardKv = (): SiteUpdateStore => ({
  async get<T>(k: string, id: string) { return ((await wizardStore().get(KEY(k, id)).catch(() => null))?.data as T) ?? null },
  async put(k: string, id: string, v: unknown) { await wizardStore().put({ id: KEY(k, id), kind: 'setting', owner: 'site-updates', data: v, expiresAt: null }) },
})

export interface ServiceDeps extends RunDeps {
  store: SiteUpdateStore
  sites(): Promise<SiteRecord[]>
  site(id: string): Promise<SiteRecord | undefined>
  unlocked(): boolean
  log(msg: string): void
}

const active = new Set<string>()
export const isRunning = (siteId: string) => active.has(siteId)

/** The updates card for one site: cached plan, settings, last run. Reads nothing from the container. */
export async function cardOf(site: SiteRecord, d: Pick<ServiceDeps, 'store' | 'now'>) {
  const [plan, settings, last] = await Promise.all([
    d.store.get<SitePlan>('plan', site.id), d.store.get<SiteSettings>('cfg', site.id), d.store.get<RunRecord>('last', site.id),
  ])
  const engine = engineOf(site)
  return {
    siteId: site.id, engine, note: engine === 'wordpress' || engine === 'ghost' ? null : noteFor(site),
    // A static site served from GitLab updates itself from its branch; the card says so instead of "nothing to update".
    source: site.git ? 'gitlab' as const : null,
    plan, settings: settings ?? DEFAULT_SETTINGS,
    // A run record still "running" with nothing running in this process was cut off: the card says so and offers the way back.
    last: last && last.state === 'running' && !active.has(site.id)
      ? { ...last, state: 'failed' as const, summary: `The run was interrupted${last.snapshot ? `; the snapshot ${last.snapshot.name} was taken before it` : ''}.`, fix: last.snapshot ? 'rollback' as const : 'retry' as const }
      : last,
    running: active.has(site.id),
  }
}

/** Read the site's updates now (WP-CLI or ghost-cli, read-only) and keep the answer. */
export async function refreshPlan(site: SiteRecord, d: Pick<ServiceDeps, 'run' | 'store' | 'now'>): Promise<SitePlan> {
  const engine = engineOf(site)
  if (engine !== 'wordpress' && engine !== 'ghost') return { engine, checkedAt: d.now(), items: [], note: noteFor(site) }
  let plan: SitePlan
  try {
    const r = await d.run(site, readScript(engine))
    plan = r.code === 3
      ? { engine, checkedAt: d.now(), items: [], problem: engine === 'ghost' ? 'No ghost-cli install was found in this container, so updates cannot be read.' : 'No WordPress install was found in this container.' }
      : r.code !== 0 && !/^HPXU end$/m.test(r.output) ? { engine, checkedAt: d.now(), items: [], problem: `Reading updates exited ${r.code}.` }
      : parsePlan(engine, r.output, d.now())
  } catch (e: any) { plan = { engine, checkedAt: d.now(), items: [], problem: `The container could not be reached (${e.message}).` } }
  await d.store.put('plan', site.id, plan)
  return plan
}

/** Start a run in the background. Returns at once; the run record says how it goes. */
export async function startRun(site: SiteRecord, o: { mode: UpdateMode; trigger: 'manual' | 'schedule' }, d: ServiceDeps): Promise<{ started: boolean; reason?: string }> {
  if (active.has(site.id)) return { started: false, reason: 'An update of this site is already running.' }
  const busy = d.busy()
  if (busy.length) return { started: false, reason: `Not started: ${busy.join('; ')}.` }
  const cfg = (await d.store.get<SiteSettings>('cfg', site.id)) ?? DEFAULT_SETTINGS
  active.add(site.id)
  void (async () => {
    try {
      const plan = await refreshPlan(site, d)
      if (plan.problem) {
        await d.save({ id: `${site.id}-${d.now()}`, siteId: site.id, trigger: o.trigger, mode: o.mode, startedAt: d.now(), finishedAt: d.now(), state: 'stopped', items: [], steps: [], failures: [], summary: `Not started: ${plan.problem}`, fix: 'check' })
        return
      }
      await runSiteUpdate(site, plan, { mode: o.mode, keepHours: cfg.keepHours, trigger: o.trigger }, { ...d, save: r => d.save(r) })
      await refreshPlan(site, d)
    } catch (e: any) { d.log(`[site-updates] ${site.id}: ${e.message}`) }
    finally { active.delete(site.id) }
  })()
  return { started: true }
}

/** The weekly window: one pass, called every minute while HyperProx is unlocked. */
export async function tick(d: ServiceDeps): Promise<string[]> {
  const out: string[] = []
  if (!d.unlocked()) return out
  const sites = await d.sites()
  const byId = new Map(sites.map(s => [s.id, s]))
  const recs: RunRecord[] = []
  for (const s of sites) { const l = await d.store.get<RunRecord>('last', s.id); if (l) recs.push(l) }
  // Removed snapshots first: an old one must never outlive its time because a run is in the way.
  out.push(...await sweepSnapshots(recs, byId, d))
  for (const s of sites) {
    const e = engineOf(s)
    if (e !== 'wordpress' && e !== 'ghost') continue
    const cfg = await d.store.get<SiteSettings>('cfg', s.id)
    if (!cfg?.enabled) continue
    const last = await d.store.get<number>('win', s.id)
    const due = dueNow(new Date(d.now()), cfg, last, d.busy().length > 0 || active.size > 0)
    if (!due.due) continue
    await d.store.put('win', s.id, due.window)
    const r = await startRun(s, { mode: cfg.mode, trigger: 'schedule' }, d)
    if (r.started) { out.push(`started ${s.id}`); while (active.has(s.id)) await d.sleep(2000) } else d.log(`[site-updates] ${s.id}: ${r.reason}`)
  }
  return out
}

/** Everything that is running and must not be overlapped: any busy marker, including an Updates run's. */
export const realBusy = (): string[] => busyJobs().map(j => j.label)

export function realBegin(site: SiteRecord, label: string): () => void {
  const id = `siteupd-${site.id}`.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 80)
  registerLongJob({ id, owner: 'site-updates', label, detached: false, guest: { kind: 'lxc', vmid: site.vmid } })
  return () => endLongJob(id)
}

export { getSite, listSites }

/** Put a site back to the snapshot its last run took (the card's button after an interrupted or failed run). */
export async function rollbackLast(site: SiteRecord, d: ServiceDeps): Promise<RunRecord> {
  const last = await d.store.get<RunRecord>('last', site.id)
  const name = last?.snapshot && !last.snapshot.removed ? last.snapshot.name : null
  if (!last || !name) throw new Error('There is no snapshot of this site to go back to.')
  if (active.has(site.id) || d.busy().length) throw new Error('Something is running; roll back when it has finished.')
  active.add(site.id)
  const done = d.begin(site, `Rolling back website ${site.name}`)
  try {
    await d.rollback(site, name)
    const base = (site.url ?? site.localUrl ?? '').replace(/\/+$/, '')
    let ok = false
    for (let i = 0; i < 6 && !ok; i++) { const r = base ? await d.probe(base + '/') : null; ok = !!r && r.status < 500; if (!ok) await d.sleep(5000) }
    const next: RunRecord = { ...last, state: ok ? 'rolled-back' : 'rollback-failed', finishedAt: d.now(), fix: ok ? 'retry' : 'check',
      summary: ok ? `Rolled back to ${name}; the site answers.` : `Rolled back to ${name}, but the site does not answer yet.`,
      steps: [...last.steps, { label: 'Rolled back by hand', ok }] }
    await d.save(next)
    return next
  } finally { done(); active.delete(site.id) }
}
