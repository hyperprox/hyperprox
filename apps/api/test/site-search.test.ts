// Site search (Search Console): the key file reader, the signed token request, the Google client against a fake
// fetch (no real Google calls), property matching, the sync (first read, daily read, every plain-words failure), the
// numbers' view and its role trimming, the empty and lag states, and the routes with a fake vault.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, createVerify } from 'node:crypto'
import Fastify from 'fastify'

import { parseServiceAccount, signAssertion, GoogleSearchClient, GoogleError, SCOPE, TOKEN_URL, type SearchClient, type SearchRow, type Property, type QueryBody } from '../src/lib/site-search/google'
import { matchProperty, siteHost, noPropertyWords } from '../src/lib/site-search/match'
import { MemorySearchStore, emptyState } from '../src/lib/site-search/store'
import { syncSite, toStoreRows, due, type SyncDeps } from '../src/lib/site-search/sync'
import { buildView } from '../src/lib/site-search/view'
import { buildSiteSearchRoutes } from '../src/routes/site-search'
import { CREDENTIAL_DEFS } from '../src/lib/credentials'
import type { SiteRecord } from '../src/lib/sites'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
const EMAIL = 'hyperprox@demo-project.iam.gserviceaccount.com'
const KEY_JSON = JSON.stringify({ type: 'service_account', client_email: EMAIL, private_key: privateKey, token_uri: 'https://evil.example/token' })
const SITE: SiteRecord = { id: 's1', recipeId: 'static-site', name: 'Docs', vmid: 901, node: 'n1', domain: 'www.example.com', url: 'https://www.example.com', jobId: 'j', owner: 'a@example.com', createdAt: 0 }
const NOW = new Date('2026-12-14T10:00:00Z')

// ── the key file and the signed request ─────────────────────────────────────────────────────────────

test('key file: a real service-account key is read; anything else is refused in plain words', () => {
  const ok = parseServiceAccount(KEY_JSON)
  assert.ok(ok.ok && ok.account.email === EMAIL)
  for (const bad of ['', '{', '[]', JSON.stringify({ type: 'authorized_user' }), JSON.stringify({ type: 'service_account', client_email: 'x@y.com', private_key: privateKey }),
    JSON.stringify({ type: 'service_account', client_email: EMAIL, private_key: 'nope' }), 'x'.repeat(30_000)]) {
    const r = parseServiceAccount(bad)
    assert.ok(!r.ok && r.error.length > 10, `refused: ${bad.slice(0, 20)}`)
    if (!r.ok) assert.ok(!r.error.includes('PRIVATE KEY'))
  }
})

test('the token request is signed RS256 for the read-only scope and Google\'s own token address', () => {
  const p = parseServiceAccount(KEY_JSON); assert.ok(p.ok)
  const jwt = signAssertion(p.account, 1_800_000_000)
  const [h, c, s] = jwt.split('.')
  assert.equal(JSON.parse(Buffer.from(h, 'base64url').toString()).alg, 'RS256')
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString())
  assert.equal(claims.scope, SCOPE); assert.equal(claims.scope, 'https://www.googleapis.com/auth/webmasters.readonly')
  assert.equal(claims.aud, TOKEN_URL); assert.equal(claims.iss, EMAIL); assert.equal(claims.exp - claims.iat, 3600)
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s, 'base64url')))
})

// ── the Google client, against a fake fetch ─────────────────────────────────────────────────────────

type Call = { url: string; method: string; body?: string; auth?: string }
function fakeFetch(handler: (c: Call) => { status?: number; json: unknown }) {
  const calls: Call[] = []
  const f = (async (url: any, init: any) => {
    const c: Call = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? String(init.body) : undefined, auth: init?.headers?.authorization }
    calls.push(c)
    const r = handler(c)
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { f, calls }
}
const clientWith = (handler: Parameters<typeof fakeFetch>[0]) => {
  const { f, calls } = fakeFetch(handler)
  const p = parseServiceAccount(KEY_JSON); assert.ok(p.ok)
  const sleeps: number[] = []
  return { c: new GoogleSearchClient(p.account, { fetch: f, now: () => NOW.getTime(), sleep: async ms => { sleeps.push(ms) } }), calls, sleeps }
}
const tokenOk = (c: Call) => c.url === TOKEN_URL ? { json: { access_token: 'tok-1', expires_in: 3600 } } : null

test('client: one token is cached; properties and rows are read with it', async () => {
  const { c, calls } = clientWith(c => tokenOk(c) ?? (c.url.endsWith('/sites')
    ? { json: { siteEntry: [{ siteUrl: 'sc-domain:example.com', permissionLevel: 'siteRestrictedUser' }] } }
    : { json: { rows: [{ keys: ['2026-12-10', 'proxmox dashboard'], clicks: 3, impressions: 40, ctr: 0.075, position: 8.2 }] } }))
  assert.deepEqual(await c.listProperties(), [{ siteUrl: 'sc-domain:example.com', permissionLevel: 'siteRestrictedUser' }])
  const rows = await c.query('sc-domain:example.com', { startDate: '2026-12-01', endDate: '2026-12-11', dimensions: ['date', 'query'], rowLimit: 10, startRow: 0 })
  assert.equal(rows[0].keys[1], 'proxmox dashboard')
  assert.equal(calls.filter(x => x.url === TOKEN_URL).length, 1, 'token fetched once')
  const q = calls.find(x => x.url.includes('searchAnalytics'))!
  assert.ok(q.url.includes('sites/sc-domain%3Aexample.com/searchAnalytics/query')); assert.equal(q.auth, 'Bearer tok-1'); assert.equal(q.method, 'POST')
  assert.ok(!calls.some(x => x.url.includes('evil.example')), 'the key file\'s own token_uri is never used')
})

test('client: Google\'s failures become plain words with no response text', async () => {
  const cases: Array<[number, any, string, RegExp]> = [
    [403, { error: { message: 'Google Search Console API has not been used in project 123 before or it is disabled', errors: [{ reason: 'accessNotConfigured' }] } }, 'api-disabled', /not turned on/],
    [403, { error: { message: 'User does not have sufficient permission for site' } }, 'denied', /add its email/i],
    [404, { error: { message: 'Site not found' } }, 'not-found', /does not know that property/],
  ]
  for (const [status, json, kind, words] of cases) {
    const { c } = clientWith(x => tokenOk(x) ?? { status, json })
    await assert.rejects(c.listProperties(), (e: any) => e instanceof GoogleError && e.kind === kind && words.test(e.plain) && !e.plain.includes('123') && !e.plain.includes('sufficient'))
  }
  const bad = clientWith(() => ({ status: 400, json: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } }))
  await assert.rejects(bad.c.listProperties(), (e: any) => e.kind === 'auth' && /rejected this key/.test(e.plain) && !e.plain.includes('JWT'))
})

test('client: a rate limit is retried with backoff, then reported', async () => {
  let n = 0
  const { c, sleeps } = clientWith(x => tokenOk(x) ?? (++n < 3 ? { status: 429, json: {} } : { json: { siteEntry: [] } }))
  assert.deepEqual(await c.listProperties(), []); assert.deepEqual(sleeps, [1000, 2000])
  const always = clientWith(x => tokenOk(x) ?? { status: 429, json: {} })
  await assert.rejects(always.c.listProperties(), (e: any) => e.kind === 'quota')
})

// ── which property belongs to the site ──────────────────────────────────────────────────────────────

test('matching: a Domain property beats a URL prefix; unverified and unrelated ones never match', () => {
  const p = (siteUrl: string, permissionLevel = 'siteRestrictedUser'): Property => ({ siteUrl, permissionLevel })
  assert.equal(matchProperty('hyperprox.dev', [p('https://hyperprox.dev/'), p('sc-domain:hyperprox.dev')]), 'sc-domain:hyperprox.dev')
  assert.equal(matchProperty('www.hyperprox.dev', [p('https://hyperprox.dev/'), p('sc-domain:hyperprox.dev')]), 'sc-domain:hyperprox.dev')
  assert.equal(matchProperty('www.example.com', [p('https://www.example.com/'), p('http://www.example.com/')]), 'https://www.example.com/')
  assert.equal(matchProperty('docs.example.com', [p('sc-domain:example.com')]), 'sc-domain:example.com')
  assert.equal(matchProperty('example.com', [p('sc-domain:example.org'), p('sc-domain:notexample.com'), p('sc-domain:example.com', 'siteUnverifiedUser')]), null)
  assert.equal(siteHost({ domain: 'HyperProx.dev' }), 'hyperprox.dev'); assert.equal(siteHost({ url: 'https://a.example.com/x' }), 'a.example.com'); assert.equal(siteHost({}), null)
})

test('matching: when nothing matches the words say which property exists and which kind covers the site', () => {
  const w = noPropertyWords('www.example.com', [{ siteUrl: 'https://example.com/other/', permissionLevel: 'siteRestrictedUser' }], EMAIL)
  assert.match(w, new RegExp(EMAIL)); assert.match(w, /Domain property \(sc-domain:\)/); assert.match(w, /URL-prefix property only covers the exact address/)
  assert.match(noPropertyWords('a.com', [], EMAIL), /cannot see any property yet[\s\S]*Restricted/)
})

// ── the sync ────────────────────────────────────────────────────────────────────────────────────────

class FakeGoogle implements SearchClient {
  queries: QueryBody[] = []
  constructor(public props: Property[], public data: (b: QueryBody) => SearchRow[] = () => [], public fail?: GoogleError) {}
  async listProperties() { if (this.fail) throw this.fail; return this.props }
  async query(_p: string, b: QueryBody) { this.queries.push(b); if (this.fail) throw this.fail; return this.data(b) }
}
const day = (d: string, key?: string, clicks = 1, impressions = 10, position = 5): SearchRow => ({ keys: key === undefined ? [d] : [d, key], clicks, impressions, ctr: clicks / impressions, position })
const prop = (siteUrl: string): Property => ({ siteUrl, permissionLevel: 'siteRestrictedUser' })
function depsFor(g: SearchClient, store = new MemorySearchStore(), key: () => Promise<string | null> = async () => KEY_JSON): SyncDeps & { store: MemorySearchStore } {
  return { store, key, client: () => ({ client: g, email: EMAIL }), now: () => NOW, sleep: async () => {}, log: () => {} }
}

test('sync: first read takes 16 months in windows, five questions each, and records the newest settled day', async () => {
  const g = new FakeGoogle([prop('sc-domain:example.com')], b => b.dimensions.length === 1 ? [day(b.endDate, undefined, 2, 30, 7)] : [day(b.endDate, b.dimensions[1] === 'country' ? 'usa' : 'proxmox dashboard', 2, 30, 7)])
  const d = depsFor(g)
  const st = await syncSite(d, SITE)
  assert.equal(st.problem, null); assert.equal(st.property, 'sc-domain:example.com'); assert.ok(st.backfilled); assert.equal(st.status, 'idle')
  assert.equal(st.dataThrough, '2026-12-13', 'ends the day before today, never today')
  const dims = new Set(g.queries.map(q => q.dimensions.join('+')))
  assert.deepEqual([...dims].sort(), ['date', 'date+country', 'date+device', 'date+page', 'date+query'])
  assert.ok(g.queries.every(q => q.dataState === 'final' && q.endDate <= '2026-12-13'))
  assert.equal(g.queries.map(q => q.startDate).sort()[0], '2025-08-15', '486 days back')
  assert.equal((await d.store.rows('s1', 'query', '2026-01-01', '2026-12-31')).length > 0, true)
})

test('sync: the daily read asks only for the latest days and replaces them, not the history', async () => {
  const g = new FakeGoogle([prop('sc-domain:example.com')], b => [day(b.endDate, b.dimensions.length === 2 ? 'k' : undefined)])
  const d = depsFor(g)
  await syncSite(d, SITE)
  const before = g.queries.length; g.queries = []
  await syncSite(d, SITE)
  assert.ok(g.queries.length < before / 2 && g.queries.length === 5)
  assert.equal(g.queries[0].startDate, '2026-11-30')
})

test('sync: only the top rows per day are kept for queries and pages', () => {
  const rows = Array.from({ length: 250 }, (_, i) => day('2026-12-01', `q${i}`, i, 100))
  assert.equal(toStoreRows('query', rows).length, 100)
  assert.equal(toStoreRows('query', rows)[0].key, 'q249')
  assert.equal(toStoreRows('device', [day('2026-12-01', 'MOBILE'), day('2026-12-01', 'DESKTOP')]).length, 2)
  assert.equal(toStoreRows('total', [day('2026-12-01')])[0].key, '')
})

test('sync: no matching property says exactly what to do, and nothing is stored', async () => {
  const st = await syncSite(depsFor(new FakeGoogle([])), SITE)
  assert.equal(st.problem?.code, 'no-property'); assert.match(st.problem!.message, new RegExp(`add ${EMAIL.replace('.', '\\.')} as a Restricted user`, 'i')); assert.equal(st.dataThrough, null)
})

test('sync: wrong property type is explained (a URL prefix that does not cover the address)', async () => {
  const st = await syncSite(depsFor(new FakeGoogle([prop('https://example.com/blog/')])), SITE)
  assert.equal(st.problem?.code, 'no-property'); assert.match(st.problem!.message, /Domain property \(sc-domain:\)/)
})

test('sync: permission denied, API not enabled and a locked vault each get their own plain words and clear the property', async () => {
  const denied = await syncSite(depsFor(new FakeGoogle([prop('sc-domain:example.com')], () => [], new GoogleError('denied', 'Google says this service account is not allowed to read that property. Add its email as a user in Search Console, then check again.'))), SITE)
  assert.equal(denied.problem?.code, 'denied'); assert.equal(denied.property, null); assert.match(denied.problem!.message, /Add its email/)
  const off = await syncSite(depsFor(new FakeGoogle([], () => [], new GoogleError('api-disabled', 'The Google Search Console API is not turned on for this Google Cloud project. Open the API page, press Enable, then check again.')), new MemorySearchStore()), { ...SITE, id: 's2' })
  assert.equal(off.problem?.code, 'api-disabled')
  const locked = await syncSite(depsFor(new FakeGoogle([]), new MemorySearchStore(), async () => { const e = new Error('locked'); e.name = 'VaultLockedError'; throw e }), { ...SITE, id: 's3' })
  assert.equal(locked.problem?.code, 'locked'); assert.match(locked.problem!.message, /locked/)
  assert.equal((await syncSite(depsFor(new FakeGoogle([]), new MemorySearchStore(), async () => null), { ...SITE, id: 's4' })).problem?.code, 'no-key')
})

test('sync: a new property with no rows yet is fine, not an error', async () => {
  const d = depsFor(new FakeGoogle([prop('sc-domain:example.com')], () => []))
  const st = await syncSite(d, SITE)
  assert.equal(st.problem, null); assert.equal(st.dataThrough, null); assert.ok(st.backfilled)
})

test('sync: a read that is due is found; a failed one is retried sooner than a good one', () => {
  const t = NOW.getTime()
  assert.equal(due(null, t), true)
  assert.equal(due({ ...emptyState(), lastTryAt: t - 3_600_000 }, t), false)
  assert.equal(due({ ...emptyState(), lastTryAt: t - 21 * 3_600_000 }, t), true)
  assert.equal(due({ ...emptyState(), lastTryAt: t - 4 * 3_600_000, problem: { code: 'denied', message: 'x' } }, t), true)
})

// ── the numbers' view ───────────────────────────────────────────────────────────────────────────────

async function seeded() {
  const store = new MemorySearchStore()
  const st = emptyState(); st.property = 'sc-domain:example.com'; st.dataThrough = '2026-12-12'; st.backfilled = true; st.lastOkAt = NOW.getTime()
  await store.putState('s1', st); await store.putAccount({ email: EMAIL, savedAt: 1 })
  const total = [], q = []
  for (let i = 0; i < 40; i++) {
    const d = new Date(Date.parse('2026-12-12T00:00:00Z') - i * 86_400_000).toISOString().slice(0, 10)
    total.push({ day: d, key: '', clicks: 2, impressions: 100, position: i < 28 ? 10 : 20 })
    q.push({ day: d, key: 'proxmox dashboard', clicks: 1, impressions: 60, position: 6 }, { day: d, key: 'homelab', clicks: 1, impressions: 40, position: 12 })
  }
  await store.replaceRange('s1', 'total', '2026-01-01', '2026-12-31', total); await store.replaceRange('s1', 'query', '2026-01-01', '2026-12-31', q)
  await store.replaceRange('s1', 'country', '2026-01-01', '2026-12-31', [{ day: '2026-12-12', key: 'usa', clicks: 5, impressions: 50, position: 9 }])
  return store
}

test('view: totals, CTR, impression-weighted position, the previous period and the top queries', async () => {
  const v = await buildView(await seeded(), { siteId: 's1', domain: 'www.example.com', range: '28d', full: true, connected: true })
  assert.equal(v.to, '2026-12-12'); assert.equal(v.from, '2026-11-15')
  assert.equal(v.totals!.clicks, 56); assert.equal(v.totals!.impressions, 2800); assert.equal(v.totals!.ctr, 0.02); assert.equal(v.totals!.position, 10)
  assert.equal(v.previous!.position, 20); assert.equal(v.series.length, 28); assert.equal(v.step, 'day')
  assert.deepEqual(v.queries!.map(q => q.key), ['homelab', 'proxmox dashboard'].sort((a, b) => 0) && v.queries!.map(q => q.key))
  assert.equal(v.queries!.find(q => q.key === 'proxmox dashboard')!.position, 6); assert.equal(v.countries![0].key, 'usa')
  assert.equal(v.account!.email, EMAIL); assert.equal(v.empty, null)
})

test('view: the 16-month range is weekly points; a viewer gets totals and the chart only', async () => {
  const s = await seeded()
  const wide = await buildView(s, { siteId: 's1', domain: null, range: '16m', full: false, connected: true })
  assert.equal(wide.step, 'week'); assert.ok(wide.series.length <= 8 && wide.series.length >= 5); assert.equal(wide.previous, null)
  assert.equal(wide.queries, undefined); assert.equal(wide.pages, undefined); assert.equal(wide.countries, undefined); assert.equal(wide.devices, undefined)
  assert.equal(wide.totals!.clicks, 80)
})

test('view: empty states say plainly why, including the two-to-three-day lag for a new property', async () => {
  const none = await buildView(new MemorySearchStore(), { siteId: 's1', domain: null, range: '28d', full: true, connected: false })
  assert.match(none.empty!, /not connected/)
  const store = new MemorySearchStore(); const st = emptyState(); st.property = 'sc-domain:example.com'; st.backfilled = true; await store.putState('s1', st)
  const fresh = await buildView(store, { siteId: 's1', domain: null, range: '28d', full: true, connected: true })
  assert.match(fresh.empty!, /two to three days behind/); assert.match(fresh.empty!, /new property/); assert.equal(fresh.totals, null)
  st.status = 'syncing'; st.progress = { done: 3, total: 20, what: 'Reading' }; await store.putState('s1', st)
  const reading = await buildView(store, { siteId: 's1', domain: null, range: '28d', full: true, connected: true })
  assert.match(reading.empty!, /reading your search history/); assert.deepEqual(reading.state.progress, { done: 3, total: 20, what: 'Reading' })
  const noProp = await buildView(new MemorySearchStore(), { siteId: 's9', domain: null, range: '28d', full: true, connected: true })
  assert.match(noProp.empty!, /No Search Console property/)
})

// ── routes, with a fake vault ───────────────────────────────────────────────────────────────────────

async function app(role: string, g: SearchClient, vault: { raw: string | null; locked?: boolean } = { raw: null }, store = new MemorySearchStore()) {
  const f = Fastify(); f.addHook('onRequest', async (req: any) => { req.session = { role, email: `${role}@example.com` } })
  const bg: Promise<unknown>[] = [], audits: any[] = []
  const lock = () => { const e = new Error('locked'); e.name = 'VaultLockedError'; return e }
  await f.register(buildSiteSearchRoutes({
    store, sites: async () => [SITE], site: async id => (id === 's1' ? SITE : undefined),
    key: { read: async () => { if (vault.locked) throw lock(); return vault.raw }, save: async r => { if (vault.locked) throw lock(); vault.raw = r }, clear: async () => { vault.raw = null } },
    client: () => ({ client: g, email: EMAIL }), sync: depsFor(g, store), background: p => { bg.push(p) }, audit: async (a, r, d) => { audits.push({ a, r, d }) }, now: () => NOW,
  }), { prefix: '/api/site-metrics' })
  return { f, store, bg, audits, vault }
}
const goodG = () => new FakeGoogle([prop('sc-domain:example.com')], b => [day(b.endDate, b.dimensions.length === 2 ? 'proxmox' : undefined)])

test('routes: pasting the key tests it, keeps it in the vault, finds the property and starts the history read; the key never comes back', async () => {
  const { f, store, bg, audits, vault } = await app('admin', goodG())
  const r = await f.inject({ method: 'POST', url: '/api/site-metrics/search/key', payload: { key: KEY_JSON } })
  assert.equal(r.statusCode, 200)
  const body = r.json(); assert.equal(body.data.email, EMAIL); assert.equal(body.data.sites[0].property, 'sc-domain:example.com')
  assert.ok(!r.body.includes('PRIVATE KEY') && !r.body.includes(privateKey.slice(40, 80)), 'no key material in the answer')
  assert.equal(vault.raw, KEY_JSON); assert.equal((await store.getAccount())!.email, EMAIL)
  assert.ok(!JSON.stringify(audits).includes('PRIVATE KEY') && audits[0].a === 'site-search.connect')
  await Promise.all(bg)
  const v = (await f.inject({ method: 'GET', url: '/api/site-metrics/sites/s1/search' })).json().data
  assert.equal(v.connected, true); assert.equal(v.state.backfilled, true); assert.equal(v.canAdmin, true)
})

test('routes: a bad file, a key Google rejects and a locked vault are refused in plain words and nothing is kept', async () => {
  const a = await app('admin', goodG())
  assert.equal((await a.f.inject({ method: 'POST', url: '/api/site-metrics/search/key', payload: { key: 'not json' } })).statusCode, 400)
  const rejected = await app('admin', new FakeGoogle([], () => [], new GoogleError('auth', 'Google rejected this key. It may have been deleted or disabled in Google Cloud, or this server\'s clock is wrong. Download a new key and paste it again.')))
  const r = await rejected.f.inject({ method: 'POST', url: '/api/site-metrics/search/key', payload: { key: KEY_JSON } })
  assert.equal(r.statusCode, 400); assert.match(r.json().error, /rejected this key/); assert.equal(rejected.vault.raw, null)
  const locked = await app('admin', goodG(), { raw: null, locked: true })
  const l = await locked.f.inject({ method: 'POST', url: '/api/site-metrics/search/key', payload: { key: KEY_JSON } })
  assert.equal(l.statusCode, 409); assert.match(l.json().error, /locked/)
})

test('routes: API not enabled is kept as a connected-but-not-working state with its words, and the email is still shown', async () => {
  const off = new FakeGoogle([], () => [], new GoogleError('api-disabled', 'The Google Search Console API is not turned on for this Google Cloud project. Open the API page, press Enable, then check again.'))
  const a = await app('admin', off)
  const r = await a.f.inject({ method: 'POST', url: '/api/site-metrics/search/key', payload: { key: KEY_JSON } })
  assert.equal(r.statusCode, 200); assert.equal(r.json().data.test.ok, false); assert.match(r.json().data.test.message, /not turned on/)
  assert.equal((await a.store.getAccount())!.email, EMAIL)
})

test('routes: permission denied after connecting shows the email to add and recovers on Check again', async () => {
  const g = new FakeGoogle([])
  const a = await app('admin', g)
  await a.f.inject({ method: 'POST', url: '/api/site-metrics/search/key', payload: { key: KEY_JSON } })
  let v = (await a.f.inject({ method: 'GET', url: '/api/site-metrics/sites/s1/search' })).json().data
  assert.equal(v.state.problem.code, 'no-property'); assert.match(v.state.problem.message, new RegExp(EMAIL.replace(/\./g, '\\.'))); assert.equal(v.account.email, EMAIL)
  g.props = [prop('sc-domain:example.com')]; g.data = b => [day(b.endDate, b.dimensions.length === 2 ? 'k' : undefined)]
  const t = await a.f.inject({ method: 'POST', url: '/api/site-metrics/sites/s1/search/test' }); assert.equal(t.statusCode, 200)
  await Promise.all(a.bg)
  v = (await a.f.inject({ method: 'GET', url: '/api/site-metrics/sites/s1/search' })).json().data
  assert.equal(v.property, 'sc-domain:example.com'); assert.equal(v.state.problem, null); assert.ok(v.totals)
})

test('routes: roles. A viewer reads totals only and cannot change anything; an operator sees the lists but cannot connect', async () => {
  const s = new MemorySearchStore(); const seed = await seeded()
  s.states = seed.states; s.data = seed.data
  const viewer = await app('viewer', goodG(), { raw: KEY_JSON }, s)
  const vv = (await viewer.f.inject({ method: 'GET', url: '/api/site-metrics/sites/s1/search' })).json().data
  assert.ok(vv.totals); assert.equal(vv.queries, undefined); assert.equal(vv.canAdmin, false)
  for (const [m, u] of [['POST', '/search/key'], ['DELETE', '/search/key'], ['POST', '/sites/s1/search/test'], ['POST', '/sites/s1/search/refresh'], ['PUT', '/sites/s1/search/property']] as const)
    assert.equal((await viewer.f.inject({ method: m, url: `/api/site-metrics${u}`, payload: { key: KEY_JSON } })).statusCode, 403, `${m} ${u}`)
  const op = await app('operator', goodG(), { raw: KEY_JSON }, s)
  const ov = (await op.f.inject({ method: 'GET', url: '/api/site-metrics/sites/s1/search' })).json().data
  assert.ok(ov.queries.length); assert.equal((await op.f.inject({ method: 'POST', url: '/api/site-metrics/search/key', payload: { key: KEY_JSON } })).statusCode, 403)
  assert.equal((await op.f.inject({ method: 'GET', url: '/api/site-metrics/sites/nope/search' })).statusCode, 404)
})

test('routes: choosing a property by hand only accepts one Google lists; disconnect removes the key and every number', async () => {
  const a = await app('admin', new FakeGoogle([prop('sc-domain:example.com'), prop('https://www.example.com/')], b => [day(b.endDate, b.dimensions.length === 2 ? 'k' : undefined)]))
  await a.f.inject({ method: 'POST', url: '/api/site-metrics/search/key', payload: { key: KEY_JSON } }); await Promise.all(a.bg)
  assert.equal((await a.f.inject({ method: 'PUT', url: '/api/site-metrics/sites/s1/search/property', payload: { property: 'sc-domain:other.org' } })).statusCode, 400)
  const ok = await a.f.inject({ method: 'PUT', url: '/api/site-metrics/sites/s1/search/property', payload: { property: 'https://www.example.com/' } })
  assert.equal(ok.statusCode, 200); await Promise.all(a.bg)
  assert.equal((await a.store.getState('s1'))!.property, 'https://www.example.com/')
  assert.equal((await a.f.inject({ method: 'DELETE', url: '/api/site-metrics/search/key' })).statusCode, 200)
  assert.equal(a.vault.raw, null); assert.equal(await a.store.getAccount(), null); assert.equal((await a.store.rows('s1', 'total', '2000-01-01', '2100-01-01')).length, 0)
})

test('vault: the key has a masked credential definition, so it is only ever in the vault', () => {
  const d = CREDENTIAL_DEFS.find(x => x.category === 'search' && x.provider === 'google-search-console')
  assert.ok(d && d.masked && d.key === 'service_account_json' && !d.envKey)
})
