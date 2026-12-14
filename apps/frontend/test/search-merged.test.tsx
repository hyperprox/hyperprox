// Google search numbers are part of the site's Metrics page: tiles under the visitor tiles, the chart in the Traffic card,
// lists as tabs, and tidy placeholders (never zeros) when nothing is connected or Google has no data yet.
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { SiteMetrics } from '../components/sites/metrics/SiteMetrics'
import { GoogleSettings, type SearchApi, type SearchView } from '../components/sites/metrics/SearchConsole'

const detail: any = {
  summary: { id: 'a', name: 'a', kind: 'static', adopted: false, domain: 'example.test', url: null, up: true, latencyMs: 5, checkedAt: 1, visitorsToday: 3, trendPct: null, pageViewsToday: 4, spark: [], errorRatePct: 0, p95Ms: 9, certDays: 50, alerts: [] },
  range: '7d',
  hud: { visitors: 3, pageViews: 4, requests: 9, errorRatePct: 0, p95Ms: 9, p50Ms: 5, bytes: 100, uptimePct: 100, hasRequestTime: true },
  series: [{ at: 1_700_000_000_000, people: 1, bots: 1, visitors: 1 }, { at: 1_700_086_400_000, people: 2, bots: 0, visitors: 2 }],
  status: { s2xx: 5, s3xx: 0, s4xx: 0, s5xx: 0 }, devices: [], browsers: [], os: [],
  pages: [{ key: '/', value: 4 }], referrers: [], notFound: [], health: { up: true, status: 200, latencyMs: 5, problem: null, certDays: 50, certIssuer: null, certError: null },
  container: null, canAdmin: true,
}
const totals = { clicks: 12, impressions: 340, ctr: 0.035, position: 8.2 }
const base: SearchView = {
  connected: true, account: { email: 'svc@example.test' }, site: { domain: 'example.test' }, property: 'sc-domain:example.test',
  state: { status: 'idle', progress: null, lastTryAt: 1, lastOkAt: 1, dataThrough: null, backfilled: true, problem: null },
  range: '28d', from: null, to: null, empty: 'Google has no search data for this site yet.', totals: null, previous: null, series: [], step: 'day',
  canSeeLists: true, canAdmin: true,
}
const api = (v: SearchView | null, over: Partial<SearchApi> = {}): SearchApi => ({
  v, err: '', busy: '', range: '28d', setRange: () => {}, enabled: true, reload: async () => {}, act: async () => {}, disconnect: async () => {}, ...over,
})

test('without a Google API the page is exactly the visitor page', () => {
  const html = renderToStaticMarkup(<SiteMetrics d={detail} range="7d" />)
  assert.doesNotMatch(html, /Google/)
  assert.match(html, /Top pages/)
})

test('connected, no data yet: four dashes with the reason, no zeros, no separate Search section', () => {
  const html = renderToStaticMarkup(<SiteMetrics d={detail} range="7d" g={api(base)} />)
  assert.match(html, /aria-label="Google search summary"/)
  for (const w of ['clicks', 'impressions', 'CTR', 'avg position']) assert.match(html, new RegExp(`Google</b> ${w}`))
  assert.equal((html.match(/title="Google has no search data for this site yet\."/g) ?? []).length, 4)
  assert.doesNotMatch(html, /Google<\/b> [^<]*<\/dt><dd>0/)
  assert.match(html, /<dd>—/)
  assert.doesNotMatch(html, /GOOGLE SEARCH CONSOLE/)
})

test('not connected: tiles say where to connect', () => {
  const html = renderToStaticMarkup(<SiteMetrics d={detail} range="7d" g={api({ ...base, connected: false, account: null })} />)
  assert.match(html, /Use the Google Search button above/)
})

test('with data: tiles, chart in the Traffic card, and the Google tabs on the lists', () => {
  const v: SearchView = { ...base, totals, previous: totals, from: '2026-11-01', to: '2026-11-28', series: [{ day: '2026-11-01', ...totals }, { day: '2026-11-02', ...totals }], queries: [{ key: 'proxmox tips', ...totals }] }
  const html = renderToStaticMarkup(<SiteMetrics d={detail} range="7d" g={api(v)} />)
  assert.match(html, /<dd>12/)
  assert.match(html, /<dd>3\.5%/)
  const traffic = html.slice(html.indexOf('id="sm-traffic"'))
  const at = traffic.indexOf('Google search over time')
  assert.ok(at > 0 && at < traffic.indexOf('Top pages'), 'chart sits in the Traffic card, above the lists')
  assert.match(html, /aria-label="Top pages source"/)
  assert.match(html, /Google queries/)
})

test('no site address: nothing from Google is shown at all', () => {
  assert.doesNotMatch(renderToStaticMarkup(<SiteMetrics d={detail} range="7d" g={api(base, { enabled: false })} />), /Google/)
})

test('settings: admins get connect and guide; viewers get a plain note only', () => {
  const html = renderToStaticMarkup(<GoogleSettings g={api({ ...base, connected: false, account: null })} />)
  assert.match(html, /How to connect Google Search Console/)
  assert.match(html, /Connect/)
  const conn = renderToStaticMarkup(<GoogleSettings g={api(base)} />)
  assert.match(conn, /Refresh now/)
  assert.match(conn, /Disconnect/)
  const viewer = renderToStaticMarkup(<GoogleSettings g={api({ ...base, connected: false, canAdmin: false })} />)
  assert.doesNotMatch(viewer, /Disconnect|Service account key/)
})
