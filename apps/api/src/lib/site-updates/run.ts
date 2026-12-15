// =============================================================================
//  HyperProx — website updates: the run
//
//  Order, and why:
//   1. Refuse while anything else is busy (an Updates run, an install, another site), so two jobs never share a guest.
//   2. Snapshot the container. A container that cannot be snapshotted (a bind mount) STOPS the run with the reason.
//   3. Read what the site answers on its homepage and its login/admin page, and how many PHP fatals are logged.
//   4. Update. Then check both pages answer in the same status class as before and no new PHP fatal was logged.
//   5. Any check fails: roll back to the snapshot, prove the site answers again, say what broke.
//   6. Success: the snapshot is removed, or kept for `keepHours` and removed by the sweep.
//  Every step lands in the run record, which the card shows. Nothing here is silent.
// =============================================================================

import { findRecipe, answerProblem } from '../catalogue'
import type { SiteRecord } from '../sites'
import { engineOf, fatalsScript, parseFatals, pickItems, updateScript, type Engine, type PlanItem, type SitePlan, type UpdateMode } from './plan'

export interface Step { label: string; ok: boolean | null; note?: string }
export type RunState = 'running' | 'ok' | 'rolled-back' | 'rollback-failed' | 'stopped' | 'failed'
/** What the card offers next: a button for every problem. */
export type Fix = 'retry' | 'backup' | 'rollback' | 'check'

export interface RunRecord {
  id: string; siteId: string; trigger: 'manual' | 'schedule'; mode: UpdateMode
  startedAt: number; finishedAt?: number
  state: RunState
  items: PlanItem[]
  steps: Step[]
  /** One plain sentence: what happened, and what broke when it did not work. */
  summary: string
  failures: string[]
  snapshot?: { name: string; deleteAt: number | null; removed?: boolean }
  fix?: Fix
}

export interface RunDeps {
  run(site: SiteRecord, script: string): Promise<{ code: number | null; output: string }>
  probe(url: string): Promise<{ status: number; body: string } | null>
  /** null: the container's config could not be read. */
  snapshotCapable(site: SiteRecord): Promise<boolean | null>
  snapshot(site: SiteRecord, name: string): Promise<void>
  snapshots(site: SiteRecord): Promise<string[]>
  rollback(site: SiteRecord, name: string): Promise<void>
  deleteSnapshot(site: SiteRecord, name: string): Promise<void>
  /** Words for everything running that this must not overlap (empty: nothing). */
  busy(): string[]
  begin(site: SiteRecord, label: string): () => void
  save(r: RunRecord): Promise<void>
  now(): number
  sleep(ms: number): Promise<unknown>
}

/** 2xx and 3xx both mean "answers" (a site may redirect to its canonical name); 4xx and 5xx are their own classes. */
export function statusClass(status: number | null): string {
  if (status === null) return 'none'
  return status >= 200 && status < 400 ? 'ok' : `${Math.floor(status / 100)}xx`
}

export function checkPaths(site: Pick<SiteRecord, 'recipeId'>): Array<{ label: string; path: string }> {
  const e = engineOf(site)
  return e === 'ghost' || site.recipeId === 'ghost' ? [{ label: 'homepage', path: '/' }, { label: 'Ghost admin', path: '/ghost/' }]
    : [{ label: 'homepage', path: '/' }, { label: 'wp-login', path: '/wp-login.php' }]
}

interface Seen { label: string; path: string; status: number | null; body: string }

async function look(site: SiteRecord, d: RunDeps): Promise<Seen[]> {
  const base = (site.url ?? site.localUrl ?? '').replace(/\/+$/, '')
  const out: Seen[] = []
  for (const p of checkPaths(site)) {
    const r = base ? await d.probe(base + p.path) : null
    out.push({ ...p, status: r?.status ?? null, body: r?.body ?? '' })
  }
  return out
}

/** What differs from the "before" look; empty when the site answers as it did. */
export function brokenSince(site: SiteRecord, before: Seen[], after: Seen[]): string[] {
  const recipe = findRecipe(site.recipeId)
  const bad: string[] = []
  for (const a of after) {
    const b = before.find(x => x.path === a.path)
    if (!b) continue
    if (statusClass(a.status) !== statusClass(b.status)) {
      bad.push(`${a.label} answered ${a.status ?? 'nothing'} (it was ${b.status ?? 'nothing'} before the update)`)
      continue
    }
    // The recipe's own page check (the login form is really there), only when it passed before.
    if (recipe && a.path === recipe.healthPath && !answerProblem(recipe, b.status, b.body)) {
      const p = answerProblem(recipe, a.status, a.body)
      if (p) bad.push(`${a.label} ${p}`)
    }
  }
  return bad
}

const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12)
const wait = { tries: 6, ms: 5000 }

export async function runSiteUpdate(site: SiteRecord, plan: SitePlan, o: { mode: UpdateMode; keepHours: number; trigger: 'manual' | 'schedule' }, d: RunDeps): Promise<RunRecord> {
  const t0 = d.now()
  const engine: Engine = engineOf(site)
  const items = pickItems(plan, o.mode)
  const rec: RunRecord = { id: `${site.id}-${t0}`, siteId: site.id, trigger: o.trigger, mode: o.mode, startedAt: t0, state: 'running', items, steps: [], summary: 'Running.', failures: [] }
  const step = async (label: string, ok: boolean | null, note?: string) => { rec.steps.push({ label, ok, ...(note ? { note } : {}) }); await d.save(rec) }
  const end = async (state: RunState, summary: string, fix?: Fix) => { rec.state = state; rec.summary = summary; rec.finishedAt = d.now(); if (fix) rec.fix = fix; await d.save(rec); return rec }

  if (engine !== 'wordpress' && engine !== 'ghost') return end('stopped', 'There is nothing to update on this site.')
  if (!items.length) return end('ok', 'Nothing to update.')
  const busy = d.busy()
  if (busy.length) return end('stopped', `Not started: ${busy.join('; ')}. Nothing was changed.`, 'retry')

  const done = d.begin(site, `Updating website ${site.name}`)
  let snap: string | null = null
  try {
    const capable = await d.snapshotCapable(site)
    if (capable !== true) {
      await step('Snapshot', false, capable === null ? 'the container configuration could not be read' : 'not possible')
      return await end('stopped', capable === null
        ? 'Stopped before changing anything: the container configuration could not be read, so it cannot be known whether a snapshot is possible.'
        : 'Stopped before changing anything: this container has a bind-mounted folder, which Proxmox cannot snapshot, so a failed update could not be undone. Back the site up first (Backups page), then update it by hand.', capable === null ? 'retry' : 'backup')
    }
    snap = `hpx-siteupd-${stamp(t0)}`
    try {
      await d.snapshot(site, snap)
      if (!(await d.snapshots(site)).includes(snap)) throw new Error('Proxmox did not list it afterwards')
    } catch (e: any) {
      await step('Snapshot', false, e.message)
      return await end('stopped', `Stopped before changing anything: the snapshot could not be taken (${e.message}).`, 'retry')
    }
    rec.snapshot = { name: snap, deleteAt: null }
    await step('Snapshot', true, snap)

    const before = await look(site, d)
    const fatalBefore = parseFatals((await d.run(site, fatalsScript(engine)).catch(() => ({ output: '' }))).output)
    await step('Checked the site before updating', true, before.map(b => `${b.label} ${b.status ?? 'no answer'}`).join(', '))

    let upd: { code: number | null; output: string } | null = null
    let updErr = ''
    try { upd = await d.run(site, updateScript(engine, items, o.mode)) } catch (e: any) { updErr = e.message }
    const updOk = !!upd && upd.code === 0 && /^HPXU done$/m.test(upd.output)
    await step('Updated', updOk, updOk ? `${items.length} item${items.length === 1 ? '' : 's'}` : updErr || `the update exited ${upd?.code}`)

    let after = await look(site, d)
    for (let i = 1; i < wait.tries && brokenSince(site, before, after).length; i++) { await d.sleep(wait.ms); after = await look(site, d) }
    const failures = brokenSince(site, before, after)
    if (!updOk) failures.unshift(updErr || `the update command failed (exit ${upd?.code ?? 'none'})`)
    const fatalAfter = parseFatals((await d.run(site, fatalsScript(engine)).catch(() => ({ output: '' }))).output)
    if (fatalBefore !== null && fatalAfter !== null && fatalAfter > fatalBefore) failures.push(`${fatalAfter - fatalBefore} new PHP fatal error${fatalAfter - fatalBefore === 1 ? '' : 's'} in the logs`)
    await step('Checked the site after updating', failures.length === 0, failures.length ? failures.join('; ') : after.map(b => `${b.label} ${b.status ?? 'no answer'}`).join(', '))

    if (failures.length) {
      rec.failures = failures
      try {
        await d.rollback(site, snap)
      } catch (e: any) {
        await step('Rolled back', false, e.message)
        return await end('rollback-failed', `The update broke the site (${failures.join('; ')}) and rolling back failed (${e.message}). The snapshot ${snap} is kept. Roll back to it from the card.`, 'rollback')
      }
      let proven: Seen[] = []
      for (let i = 0; i < wait.tries; i++) {
        proven = await look(site, d)
        if (!brokenSince(site, before, proven).length) break
        await d.sleep(wait.ms)
      }
      const back = brokenSince(site, before, proven)
      await step('Rolled back and checked the site answers again', back.length === 0, back.length ? back.join('; ') : proven.map(b => `${b.label} ${b.status ?? 'no answer'}`).join(', '))
      if (back.length) return await end('rollback-failed', `The update broke the site (${failures.join('; ')}). It was rolled back, but the site still does not answer as before (${back.join('; ')}). The snapshot ${snap} is kept.`, 'check')
      await d.deleteSnapshot(site, snap).then(() => { rec.snapshot = { name: snap!, deleteAt: null, removed: true } }, () => {})
      return await end('rolled-back', `The update broke the site (${failures.join('; ')}), so it was rolled back and the site answers again.`, 'retry')
    }

    if (o.keepHours <= 0) {
      try { await d.deleteSnapshot(site, snap); rec.snapshot = { name: snap, deleteAt: null, removed: true }; await step('Snapshot removed', true) }
      catch (e: any) { rec.snapshot = { name: snap, deleteAt: d.now() }; await step('Snapshot removed', false, `${e.message}; it is removed by the next sweep`) }
    } else {
      rec.snapshot = { name: snap, deleteAt: d.now() + o.keepHours * 3_600_000 }
      await step('Snapshot kept', true, `for ${o.keepHours} hour${o.keepHours === 1 ? '' : 's'}`)
    }
    return await end('ok', `Updated ${items.length} item${items.length === 1 ? '' : 's'}; the site answers as before.`)
  } catch (e: any) {
    return await end('failed', `The run stopped unexpectedly (${e.message}).${snap ? ` The snapshot ${snap} is kept.` : ''}`, snap ? 'rollback' : 'retry')
  } finally { done() }
}

/** Remove the snapshots whose time has come. Returns what it removed. */
export async function sweepSnapshots(recs: RunRecord[], sites: Map<string, SiteRecord>, d: Pick<RunDeps, 'deleteSnapshot' | 'save' | 'now'>): Promise<string[]> {
  const out: string[] = []
  for (const r of recs) {
    const s = r.snapshot, site = sites.get(r.siteId)
    if (!s || s.removed || s.deleteAt === null || s.deleteAt > d.now() || !site || r.state !== 'ok') continue
    try { await d.deleteSnapshot(site, s.name); r.snapshot = { ...s, removed: true }; await d.save(r); out.push(s.name) } catch { /* tried again next sweep */ }
  }
  return out
}
