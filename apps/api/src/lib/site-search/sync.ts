// =============================================================================
//  HyperProx — reading Search Console into the store
//
//  First connect reads the last 16 months (Google's limit), five questions per window: the whole day, and the
//  day by query, page, country and device. After that a daily read refreshes the last 14 days, which also
//  picks up the days Google settles late. Only settled data is read (dataState "final"), which trails today by
//  two to three days: the page says "data from <date>" rather than showing a half-counted today.
//
//  Quota: requests are sequential with a short pause, 25,000 rows each, and Google's 429s are retried with
//  backoff in the client. The key is read from the vault for the length of one sync and not kept.
// =============================================================================

import { siteHost, matchProperty, noPropertyWords } from './match'
import { GoogleError, type SearchClient, type SearchRow } from './google'
import { DIMS, emptyState, type AccountInfo, type Dim, type SearchRowOut, type SearchState, type SearchStore, type SyncCode } from './store'

const DAY = 86_400_000
export const BACKFILL_DAYS = 486          // 16 months
export const REFRESH_DAYS = 14
export const ROW_LIMIT = 25_000
const MAX_PAGES = 4                       // per window and dimension: 100,000 rows
const KEEP_PER_DAY: Partial<Record<Dim, number>> = { query: 100, page: 100 }
const WINDOW_DAYS = 60

export const dayStr = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`)

export interface SyncSite { id: string; domain?: string; url?: string }
export interface SyncDeps {
  store: SearchStore
  /** The service-account key as pasted, from the vault; throws when the vault is locked, null when none is stored. */
  key(): Promise<string | null>
  client(keyJson: string): { client: SearchClient; email: string } | null
  now(): Date
  sleep(ms: number): Promise<void>
  log(msg: string): void
}

const running = new Set<string>()
export const isSyncing = (siteId: string) => running.has(siteId)

function problemOf(e: unknown): { code: SyncCode; message: string } {
  if (e instanceof GoogleError) return { code: e.kind === 'bad-key' ? 'bad-key' : e.kind, message: e.plain }
  if (e && typeof e === 'object' && (e as any).name === 'VaultLockedError') return { code: 'locked', message: 'HyperProx is locked, so the Google key cannot be read. The numbers refresh after the next sign-in.' }
  return { code: 'other', message: 'Something went wrong reading Search Console. HyperProx will try again.' }
}

/** Rows of one Search Analytics answer as store rows for a dimension, capped per day. */
export function toStoreRows(dim: Dim, rows: SearchRow[]): SearchRowOut[] {
  const out: SearchRowOut[] = []
  for (const r of rows) {
    const day = r.keys[0]
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? '')) continue
    const key = dim === 'total' ? '' : String(r.keys[1] ?? '').slice(0, 500)
    if (dim !== 'total' && !key) continue
    out.push({ day, key, clicks: r.clicks, impressions: r.impressions, position: r.position })
  }
  const cap = KEEP_PER_DAY[dim]
  if (!cap) return out
  const byDay = new Map<string, SearchRowOut[]>()
  for (const r of out) byDay.set(r.day, [...(byDay.get(r.day) ?? []), r])
  return [...byDay.values()].flatMap(v => v.sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions).slice(0, cap))
}

async function readWindow(client: SearchClient, property: string, dim: Dim, from: string, to: string, sleep: SyncDeps['sleep']): Promise<SearchRow[]> {
  const all: SearchRow[] = []
  const dimensions = dim === 'total' ? ['date'] : ['date', dim]
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = await client.query(property, { startDate: from, endDate: to, dimensions, rowLimit: ROW_LIMIT, startRow: page * ROW_LIMIT, dataState: 'final' })
    all.push(...rows)
    if (rows.length < ROW_LIMIT) break
    await sleep(200)
  }
  return all
}

/** Find (and remember) the property for a site. Returns the property or the reason there is none. */
export async function findProperty(d: SyncDeps, site: SyncSite, client: SearchClient, email: string): Promise<{ property: string } | { problem: { code: SyncCode; message: string } }> {
  const host = siteHost(site)
  if (!host) return { problem: { code: 'no-property', message: 'This site has no public address, so there is no Search Console property to match.' } }
  const props = await client.listProperties()
  const hit = matchProperty(host, props)
  return hit ? { property: hit } : { problem: { code: 'no-property', message: noPropertyWords(host, props, email) } }
}

/** One site's sync. Never throws: what went wrong is kept on the site's state in plain words. */
export async function syncSite(d: SyncDeps, site: SyncSite, opts: { full?: boolean; property?: string | null } = {}): Promise<SearchState> {
  const st = (await d.store.getState(site.id)) ?? emptyState()
  if (running.has(site.id)) return st
  running.add(site.id)
  const save = async () => { await d.store.putState(site.id, st) }
  try {
    st.lastTryAt = d.now().getTime()
    const raw = await d.key().catch(e => { throw e })
    if (!raw) { st.problem = { code: 'no-key', message: 'Google Search Console is not connected yet.' }; st.status = 'idle'; await save(); return st }
    const made = d.client(raw)
    if (!made) { st.problem = { code: 'bad-key', message: 'The stored Google key cannot be read. Disconnect and paste a new key.' }; st.status = 'idle'; await save(); return st }
    st.status = 'syncing'; st.progress = { done: 0, total: 1, what: 'Finding the property' }; st.problem = null; await save()

    if (opts.property !== undefined) st.property = opts.property
    if (!st.property) {
      const f = await findProperty(d, site, made.client, made.email)
      if ('problem' in f) { st.problem = f.problem; st.status = 'idle'; st.progress = null; await save(); return st }
      st.property = f.property
    }

    const today = Math.floor(d.now().getTime() / DAY) * DAY
    const end = dayStr(today - DAY)
    const full = opts.full === true || !st.backfilled
    const start = dayStr(today - (full ? BACKFILL_DAYS : REFRESH_DAYS) * DAY)
    const windows: Array<[string, string]> = []
    for (let from = dayMs(start); from <= dayMs(end); from += WINDOW_DAYS * DAY) windows.push([dayStr(from), dayStr(Math.min(from + (WINDOW_DAYS - 1) * DAY, dayMs(end)))])
    const total = windows.length * DIMS.length
    let done = 0, newest = ''
    for (const [from, to] of windows) {
      for (const dim of DIMS) {
        st.progress = { done, total, what: full ? 'Reading the last 16 months from Google' : 'Reading the latest days from Google' }; await save()
        const rows = await readWindow(made.client, st.property, dim, from, to, d.sleep)
        await d.store.replaceRange(site.id, dim, from, to, toStoreRows(dim, rows))
        if (dim === 'total') for (const r of rows) if (r.keys[0] > newest) newest = r.keys[0]
        done++
        await d.sleep(150)
      }
    }
    st.status = 'idle'; st.progress = null; st.problem = null
    st.lastOkAt = d.now().getTime()
    if (newest && newest > (st.dataThrough ?? '')) st.dataThrough = newest
    if (full) st.backfilled = true
    await save()
    return st
  } catch (e) {
    st.status = 'idle'; st.progress = null
    st.problem = problemOf(e)
    // A property that stopped answering is found again next time.
    if (e instanceof GoogleError && (e.kind === 'denied' || e.kind === 'not-found')) st.property = null
    await save().catch(() => {})
    d.log(`[site-search] ${site.id}: ${st.problem.code}`)
    return st
  } finally { running.delete(site.id) }
}

/** The account a stored key belongs to; null when the key cannot be read. */
export type { AccountInfo }

export const DUE_OK_MS = 20 * 3_600_000
export const DUE_RETRY_MS = 3 * 3_600_000
/** Whether a site is due for its daily read. A site with nothing to match is looked at again only after a retry gap. */
export function due(st: SearchState | null, now: number): boolean {
  if (!st || st.lastTryAt === null) return true
  return now - st.lastTryAt >= (st.problem ? DUE_RETRY_MS : DUE_OK_MS)
}
