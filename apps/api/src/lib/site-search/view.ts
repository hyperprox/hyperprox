// =============================================================================
//  HyperProx — Search Console numbers, as the Metrics page reads them
//
//  Ranges end at the newest day Google has given us (never at today), so a figure is never a half-counted day.
//  A viewer gets totals and the chart; queries, pages, countries and devices need operator, like referrers.
//  No key, token or Google error text is ever in an answer.
// =============================================================================

import type { SearchState, SearchStore, SearchRowOut } from './store'
import { emptyState } from './store'

const DAY = 86_400_000
export type SearchRange = '28d' | '3m' | '16m'
export const SEARCH_RANGES: Record<SearchRange, number> = { '28d': 28, '3m': 90, '16m': 486 }
export const isSearchRange = (v: unknown): v is SearchRange => typeof v === 'string' && v in SEARCH_RANGES

const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`)
const dayStr = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export interface Totals { clicks: number; impressions: number; ctr: number; position: number | null }
export interface Item { key: string; clicks: number; impressions: number; ctr: number; position: number | null }
export interface Point extends Totals { day: string }

export interface SearchView {
  connected: boolean
  account: { email: string } | null
  site: { domain: string | null }
  property: string | null
  state: {
    status: 'idle' | 'syncing'
    progress: SearchState['progress']
    lastTryAt: number | null
    lastOkAt: number | null
    dataThrough: string | null
    backfilled: boolean
    problem: SearchState['problem']
  }
  range: SearchRange
  /** First and last day the numbers cover; null when there is nothing yet. */
  from: string | null
  to: string | null
  /** Why there is nothing to show, in words; null when there is data. */
  empty: string | null
  totals: Totals | null
  previous: Totals | null
  series: Point[]
  /** "day" for ranges up to 90 days, "week" beyond (each point is a week starting on `day`). */
  step: 'day' | 'week'
  queries?: Item[]
  pages?: Item[]
  countries?: Item[]
  devices?: Item[]
  canSeeLists: boolean
}

interface Acc { clicks: number; impressions: number; posW: number }
const add = (a: Acc, r: SearchRowOut) => { a.clicks += r.clicks; a.impressions += r.impressions; a.posW += r.position * r.impressions }
const done = (a: Acc): Totals => ({ clicks: a.clicks, impressions: a.impressions, ctr: a.impressions ? a.clicks / a.impressions : 0, position: a.impressions ? a.posW / a.impressions : null })
const round = (n: number | null, p = 100) => (n === null ? null : Math.round(n * p) / p)
const tidy = (t: Totals): Totals => ({ clicks: t.clicks, impressions: t.impressions, ctr: Math.round(t.ctr * 10_000) / 10_000, position: round(t.position) })

function group(rows: SearchRowOut[], limit: number): Item[] {
  const m = new Map<string, Acc>()
  for (const r of rows) { const a = m.get(r.key) ?? { clicks: 0, impressions: 0, posW: 0 }; add(a, r); m.set(r.key, a) }
  return [...m].map(([key, a]) => ({ key, ...tidy(done(a)) }))
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions).slice(0, limit)
}

export const NOT_CONNECTED = 'Google Search Console is not connected yet.'
export function emptyWords(st: SearchState, hasProperty: boolean): string {
  if (!hasProperty) return 'No Search Console property is matched to this site yet.'
  if (st.status === 'syncing') return 'HyperProx is reading your search history from Google now.'
  return 'Google has no search data for this site yet. A new property starts with little or none, and Search Console runs two to three days behind, so the first numbers can take several days to appear. HyperProx checks again every day.'
}

export async function buildView(store: SearchStore, o: { siteId: string; domain: string | null; range: SearchRange; full: boolean; connected: boolean }): Promise<SearchView> {
  const st = (await store.getState(o.siteId)) ?? emptyState()
  const acct = await store.getAccount()
  const base: SearchView = {
    connected: o.connected, account: acct ? { email: acct.email } : null, site: { domain: o.domain }, property: st.property,
    state: { status: st.status, progress: st.progress, lastTryAt: st.lastTryAt, lastOkAt: st.lastOkAt, dataThrough: st.dataThrough, backfilled: st.backfilled, problem: st.problem },
    range: o.range, from: null, to: null, empty: null, totals: null, previous: null, series: [], step: 'day', canSeeLists: o.full,
  }
  if (!o.connected) { base.empty = NOT_CONNECTED; return base }
  if (!st.dataThrough) { base.empty = emptyWords(st, Boolean(st.property)); return base }

  const days = SEARCH_RANGES[o.range]
  const to = st.dataThrough, from = dayStr(dayMs(to) - (days - 1) * DAY)
  const totalRows = await store.rows(o.siteId, 'total', dayStr(dayMs(from) - days * DAY), to)
  const inRange = totalRows.filter(r => r.day >= from)
  if (!inRange.length) { base.empty = emptyWords(st, true); base.from = from; base.to = to; return base }
  base.from = from; base.to = to

  const cur: Acc = { clicks: 0, impressions: 0, posW: 0 }, prev: Acc = { clicks: 0, impressions: 0, posW: 0 }
  for (const r of totalRows) add(r.day >= from ? cur : prev, r)
  base.totals = tidy(done(cur))
  if (o.range !== '16m' && prev.impressions + prev.clicks > 0) base.previous = tidy(done(prev))

  if (days > 90) {
    base.step = 'week'
    const weeks = new Map<string, Acc>()
    for (const r of inRange) {
      const ms = dayMs(r.day), mon = dayStr(ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY)
      const a = weeks.get(mon) ?? { clicks: 0, impressions: 0, posW: 0 }; add(a, r); weeks.set(mon, a)
    }
    base.series = [...weeks].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, a]) => ({ day, ...tidy(done(a)) }))
  } else {
    base.series = inRange.map(r => ({ day: r.day, ...tidy(done({ clicks: r.clicks, impressions: r.impressions, posW: r.position * r.impressions })) }))
  }

  if (o.full) {
    const [q, p, c, dv] = await Promise.all((['query', 'page', 'country', 'device'] as const).map(d => store.rows(o.siteId, d, from, to)))
    base.queries = group(q, 25); base.pages = group(p, 15); base.countries = group(c, 10); base.devices = group(dv, 5)
  }
  return base
}
