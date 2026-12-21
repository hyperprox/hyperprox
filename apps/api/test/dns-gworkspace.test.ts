// Google Workspace mail on a domain, in one step (lib/dns-gworkspace.ts, routes/dns.ts): SPF merged and never doubled,
// other mail hosts replaced only when the person says so, Google's older MX set left alone, long DKIM keys split for
// GoDaddy, a second run writing nothing, Undo putting the old records back, API tokens refused, and pasted values
// that cannot smuggle in another record type or name. Only stand-ins: no real DNS provider or resolver is asked.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { makeDnsRoutes } from '../src/routes/dns'
import { DnsRouter, godaddyBackend, cloudflareBackend, type ZoneRecord } from '../src/lib/dns-providers'
import { CloudflareClient } from '../src/lib/cloudflare-client'
import { MemoryWizardStore } from '../src/lib/catalogue-store'
import {
  applySetup, buildPlan, checkSetup, checkedInput, currentPlan, mergeSpf, spfLookups, txtForProvider, txtFromProvider, txtJoin, undoSetup,
  GwsRefusal, GwsPartial, GOOGLE_MX, LEGACY_MX, type GwsDeps, type GwsInput, type Lookup,
} from '../src/lib/dns-gworkspace'
import { requiredRole, needsConfirm } from '../src/lib/roles'
import { registerGate } from '../src/lib/gate'
import { authRoutes } from '../src/routes/auth'
import { setBroker } from '../src/lib/vault/broker'
import { lock, isUnlocked } from '../src/lib/vault/state'
import { setCredentialTable } from '../src/lib/credentials'
import { setAuditSink } from '../src/lib/audit'
import { MemoryApiTokenStore, setApiTokenStore, createApiToken, tokenForbidden } from '../src/lib/api-tokens'
import { FakeBroker } from './fakes/fake-broker'
import { FakeCloudflare } from './fakes/cloudflare'
import { signIn } from './fakes/app'

const DOMAIN = 'example.com'
const VERIFY = 'google-site-verification=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde'
// A 2048-bit RSA public key is 392 base64 characters: the whole value is over 255, so it goes out as two DNS strings.
const KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA' + 'q'.repeat(340) + 'IDAQAB'
const DKIM = `v=DKIM1; k=rsa; p=${KEY}`

/** A GoDaddy stand-in holding one zone in memory, with GoDaddy's calls. */
interface FakeHooks {
  /** Runs before a PUT lands (to stand in for someone editing the zone mid-run, or a slow provider). */
  beforePut?: (t: string, n: string) => void | Promise<void>
  /** A PUT that the provider refuses. */
  failPut?: (t: string, n: string) => boolean
  /** A PUT that lands and is then answered with an error (a provider that changed the set part way). */
  failAfterPut?: (t: string, n: string) => boolean
  /** A by-name read that fails. */
  failRead?: (t: string, n: string) => boolean
  /** The whole-zone list, when it should differ from the by-name reads (a long zone cut short). */
  wholeZone?: () => ZoneRecord[]
}
function fakeGoDaddy(seed: ZoneRecord[], hooks: FakeHooks = {}) {
  let recs: ZoneRecord[] = seed.map(r => ({ ...r }))
  const calls: string[] = []
  const gd = {
    getDomains: async () => [{ domain: DOMAIN, status: 'ACTIVE' }],
    getDomain: async (d: string) => ({ domain: d, status: 'ACTIVE' }),
    getRecords: async (_d: string, type?: string) => (hooks.wholeZone ? hooks.wholeZone() : recs).filter(r => !type || r.type === type).map(r => ({ ...r })),
    getRecordsByName: async (_d: string, t: string, n: string) => {
      if (hooks.failRead?.(t, n)) throw new Error(`GoDaddy GET ${t} ${n} failed 500`)
      return recs.filter(r => r.type === t && r.name === n).map(r => ({ ...r }))
    },
    createRecord: async (_d: string, r: any) => { calls.push(`create ${r.type} ${r.name}`); recs.push({ ...r }) },
    updateRecord: async () => { throw new Error('not used') },
    replaceRecords: async (_d: string, t: string, n: string, list: any[]) => {
      await hooks.beforePut?.(t, n)
      if (hooks.failPut?.(t, n)) throw new Error(`GoDaddy PUT ${t} ${n} failed 500`)
      calls.push(`put ${t} ${n} ${list.length}`)
      recs = recs.filter(r => !(r.type === t && r.name === n)).concat(list.map(x => ({ type: t, name: n, data: x.data, ttl: x.ttl, ...(x.priority !== undefined ? { priority: x.priority } : {}) })))
      if (hooks.failAfterPut?.(t, n)) throw new Error(`GoDaddy PUT ${t} ${n} timed out`)
    },
    deleteRecord: async (_d: string, t: string, n: string) => { calls.push(`delete ${t} ${n}`); recs = recs.filter(r => !(r.type === t && r.name === n)) },
  }
  return { gd, calls, zone: () => recs, edit: (fn: (r: ZoneRecord[]) => ZoneRecord[]) => { recs = fn(recs) }, router: new DnsRouter([godaddyBackend(gd as any)]) }
}

const A: ZoneRecord = { type: 'A', name: '@', data: '192.0.2.10', ttl: 600 }
const OTHER_MX: ZoneRecord[] = [
  { type: 'MX', name: '@', data: 'mx1.mailhost.example.net', ttl: 3600, priority: 10 },
  { type: 'MX', name: '@', data: 'mx2.mailhost.example.net', ttl: 3600, priority: 20 },
]
/** Preview, then apply that preview (applying always needs the planId of the preview it confirms). */
async function run(deps: GwsDeps, domain: string, inp: GwsInput, opts: { replaceMx: boolean; by: string }) {
  const p = await currentPlan(deps.router, domain, inp)
  return applySetup(deps, domain, inp, { ...opts, planId: p.planId })
}
const input = (extra: any = {}) => checkedInput({ verification: VERIFY, ...extra })
const sorted = (rs: ZoneRecord[]) => rs.map(r => `${r.type} ${r.name} ${r.priority ?? ''} ${r.data}`).sort()

// ── SPF ───────────────────────────────────────────────────────────────────────

test('SPF: Google is merged into the existing record, its mechanisms and qualifier kept', () => {
  assert.equal(mergeSpf('v=spf1 include:mailgun.org -all'), 'v=spf1 include:mailgun.org include:_spf.google.com -all')
  assert.equal(mergeSpf('v=spf1 ip4:198.51.100.0/24 a mx ~all'), 'v=spf1 ip4:198.51.100.0/24 a mx include:_spf.google.com ~all')
  assert.equal(mergeSpf('v=spf1 a redirect=_spf.example.net'), 'v=spf1 a include:_spf.google.com redirect=_spf.example.net')
  assert.equal(mergeSpf('v=spf1 a'), 'v=spf1 a include:_spf.google.com')
  assert.equal(mergeSpf('v=spf1 include:_spf.google.com ~all'), 'v=spf1 include:_spf.google.com ~all', 'already there: unchanged')
})

test('SPF: applying keeps one SPF record and every other apex TXT', async () => {
  const z = fakeGoDaddy([A, { type: 'TXT', name: '@', data: 'v=spf1 include:mailgun.org -all', ttl: 600 },
    { type: 'TXT', name: '@', data: 'some-other-verification=xyz', ttl: 600 }])
  const store = new MemoryWizardStore()
  await run({ router: z.router, store }, DOMAIN, input(), { replaceMx: false, by: 'admin@example.com' })
  const txt = z.zone().filter(r => r.type === 'TXT' && r.name === '@').map(r => r.data)
  assert.equal(txt.filter(v => v.startsWith('v=spf1')).length, 1, 'never a second SPF record')
  assert.ok(txt.includes('v=spf1 include:mailgun.org include:_spf.google.com -all'))
  assert.ok(txt.includes('some-other-verification=xyz'), 'other TXT values stay')
  assert.ok(txt.includes(VERIFY))
})

test('SPF: two SPF records already is left for a person, and no third is made', async () => {
  const z = fakeGoDaddy([{ type: 'TXT', name: '@', data: 'v=spf1 a -all', ttl: 600 }, { type: 'TXT', name: '@', data: 'v=spf1 mx -all', ttl: 600 }])
  const p = await currentPlan(z.router, DOMAIN, input())
  assert.match(p.notes.join(' '), /2 SPF records/)
  await run({ router: z.router, store: new MemoryWizardStore() }, DOMAIN, input(), { replaceMx: false, by: 'a' })
  assert.deepEqual(z.zone().filter(r => r.type === 'TXT' && r.data.startsWith('v=spf1')).map(r => r.data), ['v=spf1 a -all', 'v=spf1 mx -all'])
})

// ── MX ────────────────────────────────────────────────────────────────────────

test('MX: another mail host is listed as replaced and needs saying yes; nothing is written until then', async () => {
  const z = fakeGoDaddy([A, ...OTHER_MX])
  const store = new MemoryWizardStore()
  const p = await currentPlan(z.router, DOMAIN, input())
  assert.equal(p.needsMxConfirm, true)
  assert.deepEqual(p.foreignMx.map(m => m.data), ['mx1.mailhost.example.net', 'mx2.mailhost.example.net'])
  assert.deepEqual(p.changes.filter(c => c.type === 'MX' && c.action === 'remove').map(c => [c.value, c.warn]), [['mx1.mailhost.example.net', true], ['mx2.mailhost.example.net', true]])
  await assert.rejects(run({ router: z.router, store }, DOMAIN, input(), { replaceMx: false, by: 'a' }),
    (e: any) => e instanceof GwsRefusal && e.code === 'mx_confirm_required' && e.status === 409)
  assert.deepEqual(z.calls, [], 'nothing written without the yes')
  assert.equal(await store.get('dns-gworkspace:example.com'), null, 'no snapshot either')
  await run({ router: z.router, store }, DOMAIN, input(), { replaceMx: true, by: 'a' })
  assert.deepEqual(z.zone().filter(r => r.type === 'MX').map(r => [r.data, r.priority]), [[GOOGLE_MX.data, 1]])
})

test('MX: an empty zone gets smtp.google.com at priority 1 with no question asked', async () => {
  const z = fakeGoDaddy([A])
  const p = await currentPlan(z.router, DOMAIN, input())
  assert.equal(p.needsMxConfirm, false)
  assert.deepEqual(p.changes.filter(c => c.type === 'MX').map(c => [c.action, c.value, c.priority]), [['add', 'smtp.google.com', 1]])
})

test("MX: Google's older five-record set is recognised and left alone", async () => {
  const legacy = LEGACY_MX.map(m => ({ type: 'MX', name: '@', data: m.data.toUpperCase() + '.', ttl: 3600, priority: m.priority }))
  const z = fakeGoDaddy([A, ...legacy])
  const p = await currentPlan(z.router, DOMAIN, input())
  assert.equal(p.legacyMx, true)
  assert.equal(p.needsMxConfirm, false)
  assert.deepEqual(p.changes.filter(c => c.type === 'MX').map(c => c.action), ['keep'])
  await run({ router: z.router, store: new MemoryWizardStore() }, DOMAIN, input(), { replaceMx: false, by: 'a' })
  assert.ok(!z.calls.some(c => c.includes(' MX ')), 'no MX write')
  assert.equal(z.zone().filter(r => r.type === 'MX').length, 5)
})

test('MX: Google hosts mixed with another host still count as another host', () => {
  const p = buildPlan(DOMAIN, 'godaddy', [{ type: 'MX', name: '@', data: 'aspmx.l.google.com', ttl: 1, priority: 1 }, OTHER_MX[0]], input())
  assert.equal(p.needsMxConfirm, true)
  assert.deepEqual(p.foreignMx.map(m => m.data), ['mx1.mailhost.example.net'])
})

// ── DKIM ──────────────────────────────────────────────────────────────────────

test('DKIM: a long key is sent whole to GoDaddy and Cloudflare, never pre-split with quotes (each provider splits it)', async () => {
  // Live at GoDaddy, a value sent as "a" "b" was served with the quotes as text; sent whole, it joined back exactly.
  assert.ok(DKIM.length > 255)
  assert.equal(txtForProvider('godaddy', DKIM), DKIM)
  assert.equal(txtForProvider('cloudflare', DKIM), DKIM)

  const z = fakeGoDaddy([A])
  await run({ router: z.router, store: new MemoryWizardStore() }, DOMAIN, input({ dkim: { value: DKIM } }), { replaceMx: false, by: 'a' })
  const rec = z.zone().find(r => r.type === 'TXT' && r.name === 'google._domainkey')!
  assert.equal(rec.data, DKIM)
  assert.ok(!rec.data.includes('"'), 'no quote characters reach GoDaddy')

  const cf = new FakeCloudflare()
  cf.addZone(DOMAIN)
  const router = new DnsRouter([cloudflareBackend(new CloudflareClient({ token: cf.validToken }, { fetch: cf.fetch, sleep: async () => {} }))])
  await run({ router, store: new MemoryWizardStore() }, DOMAIN, input({ dkim: { selector: 'gw2', value: DKIM } }), { replaceMx: false, by: 'a' })
  assert.equal(cf.records.find(r => r.name === `gw2._domainkey.${DOMAIN}`)?.content, DKIM)
})

test('DKIM: pasted with quotes and line breaks, it is read as the same key', () => {
  const pasted = `"v=DKIM1; k=rsa; " "p=${KEY.slice(0, 200)}"\n "${KEY.slice(200)}"`
  assert.equal(input({ dkim: { value: pasted } }).dkim?.value, DKIM)
})

// ── Idempotent and Undo ───────────────────────────────────────────────────────

test('a second run writes nothing, makes no duplicates and keeps the first snapshot', async () => {
  const z = fakeGoDaddy([A, ...OTHER_MX, { type: 'TXT', name: '@', data: 'v=spf1 a ~all', ttl: 600 }])
  const store = new MemoryWizardStore()
  const full = input({ dkim: { value: DKIM }, dmarc: { enabled: true, rua: 'reports@example.com' } })
  await run({ router: z.router, store, now: () => new Date('2026-01-01T00:00:00Z') }, DOMAIN, full, { replaceMx: true, by: 'a' })
  const after1 = sorted(z.zone())
  const calls = z.calls.length
  const again = await run({ router: z.router, store, now: () => new Date('2026-02-02T00:00:00Z') }, DOMAIN, full, { replaceMx: false, by: 'b' })
  assert.deepEqual(again.written, [])
  assert.equal(again.plan.nothingToDo, true)
  assert.ok(again.plan.changes.every(c => c.action === 'keep'), JSON.stringify(again.plan.changes))
  assert.equal(z.calls.length, calls, 'no write at all')
  assert.deepEqual(sorted(z.zone()), after1)
  const snap = (await store.get('dns-gworkspace:example.com'))!.data
  assert.equal(snap.at, '2026-01-01T00:00:00.000Z', 'the snapshot is still the one from before the first run')
})

test('Undo puts back exactly the records setup changed, and deletes names it created', async () => {
  const seed: ZoneRecord[] = [A, ...OTHER_MX, { type: 'TXT', name: '@', data: 'v=spf1 a ~all', ttl: 600 }, { type: 'TXT', name: 'www', data: 'hello', ttl: 600 }]
  const z = fakeGoDaddy(seed)
  const store = new MemoryWizardStore()
  await run({ router: z.router, store }, DOMAIN, input({ dkim: { value: DKIM }, dmarc: { enabled: true, rua: 'r@example.com' } }), { replaceMx: true, by: 'a' })
  // A later run adding nothing new must not move the snapshot forward.
  await run({ router: z.router, store }, DOMAIN, input({ dkim: { value: DKIM } }), { replaceMx: true, by: 'a' })
  const out = await undoSetup({ router: z.router, store }, DOMAIN)
  assert.deepEqual(out.restored.sort(), ['MX @', 'TXT @', 'TXT _dmarc', 'TXT google._domainkey'])
  assert.deepEqual(sorted(z.zone()), sorted(seed))
  await assert.rejects(undoSetup({ router: z.router, store }, DOMAIN), (e: any) => e.code === 'no_snapshot' && e.status === 404)
})

test('apply refuses when the zone changed since the preview', async () => {
  const z = fakeGoDaddy([A])
  const p = await currentPlan(z.router, DOMAIN, input())
  await z.gd.replaceRecords(DOMAIN, 'MX', '@', [{ data: 'mx.elsewhere.example.net', ttl: 600, priority: 5 }])
  await assert.rejects(applySetup({ router: z.router, store: new MemoryWizardStore() }, DOMAIN, input(), { replaceMx: true, planId: p.planId, by: 'a' }),
    (e: any) => e.code === 'plan_changed')
})

// ── What may be pasted ────────────────────────────────────────────────────────

test('the verification code must be in Google format; nothing else becomes a record', () => {
  assert.equal(input().verification, VERIFY)
  assert.equal(checkedInput({ verification: 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde' }).verification, VERIFY, 'the bare token is accepted')
  assert.equal(checkedInput({ verification: `"${VERIFY}"` }).verification, VERIFY, 'quoted as a console shows it')
  for (const bad of ['', 'hello', 'v=spf1 +all', `${VERIFY}\nMX 10 evil.example.net`, `${VERIFY}" "v=spf1 +all`, `${VERIFY}; v=spf1 +all`,
    'google-site-verification=short', `google-site-verification=${'a'.repeat(30)} extra`, 'ms-domain-verification=' + 'a'.repeat(40)]) {
    assert.throws(() => checkedInput({ verification: bad }), (e: any) => e instanceof GwsRefusal && e.code === 'bad_verification', JSON.stringify(bad))
  }
  for (const bad of ['../evil', 'a.b', 'Google Selector', '-x', 'x'.repeat(64)]) {
    assert.throws(() => checkedInput({ verification: VERIFY, dkim: { selector: bad, value: DKIM } }), (e: any) => e.code === 'bad_selector', bad)
  }
  for (const bad of ['v=spf1 +all', `v=DKIM1; k=rsa; p=${KEY}; t=y; x=evil`, `v=DKIM1; k=ed25519; p=${KEY}`, 'v=DKIM1; k=rsa; p=abc', `v=DKIM1; k=rsa; p=${KEY}\u0000`]) {
    assert.throws(() => checkedInput({ verification: VERIFY, dkim: { value: bad } }), (e: any) => e.code === 'bad_dkim', bad)
  }
  for (const bad of ['', 'not-an-address', 'a@b.example.com; p=reject', 'a@example.com,mailto:b@example.org']) {
    assert.throws(() => checkedInput({ verification: VERIFY, dmarc: { enabled: true, rua: bad } }), (e: any) => e.code === 'bad_dmarc', bad)
  }
})

test('extra fields in the body (a type, a name, records) are ignored: only the Google records are touched', async () => {
  const z = fakeGoDaddy([A])
  const p = await currentPlan(z.router, DOMAIN, checkedInput({ verification: VERIFY, type: 'NS', name: 'evil', records: [{ type: 'A', name: '*', data: '203.0.113.9' }], dkim: { value: '' } }))
  assert.deepEqual([...new Set(p.writes.map(w => `${w.type} ${w.name}`))].sort(), ['MX @', 'TXT @'])
})

// ── Check ─────────────────────────────────────────────────────────────────────

test('Check: each record at the provider and at each public resolver, OK / Missing / Wrong', async () => {
  const z = fakeGoDaddy([A, ...OTHER_MX])
  const store = new MemoryWizardStore()
  await run({ router: z.router, store }, DOMAIN, input({ dkim: { value: DKIM } }), { replaceMx: true, by: 'a' })
  // 1.1.1.1 has everything; 8.8.8.8 still has the old MX and no DKIM; 9.9.9.9 cannot be reached.
  const lookup: Lookup = async (server, type, fqdn) => {
    if (server === '9.9.9.9') throw new Error('timeout')
    if (type === 'MX') return server === '1.1.1.1' ? ['1 smtp.google.com'] : ['10 mx1.mailhost.example.net']
    if (fqdn === DOMAIN) return ['v=spf1 include:_spf.google.com ~all', VERIFY]
    if (fqdn === `google._domainkey.${DOMAIN}`) return server === '1.1.1.1' ? [DKIM] : []
    return []
  }
  const c = await checkSetup(z.router, DOMAIN, { lookup, store })
  const row = (k: string) => c.rows.find(r => r.key === k)!
  assert.equal(c.setUp, true)
  for (const k of ['mx', 'spf', 'verification', 'dkim']) assert.equal(row(k).state, 'ok', k)
  assert.deepEqual(row('mx').resolvers.map(r => r.state), ['ok', 'wrong', null])
  assert.deepEqual(row('dkim').resolvers.map(r => r.state), ['ok', 'missing', null])
  assert.equal(row('dmarc').state, 'missing')
  assert.equal(row('dmarc').optional, true)
})

test('Check: before any setup, other mail hosts read as Wrong and missing records as Missing', async () => {
  const z = fakeGoDaddy([A, ...OTHER_MX])
  const c = await checkSetup(z.router, DOMAIN, { lookup: async () => [], store: new MemoryWizardStore() })
  const row = (k: string) => c.rows.find(r => r.key === k)!
  assert.equal(row('mx').state, 'wrong')
  assert.match(row('mx').words, /mx1\.mailhost\.example\.net/)
  assert.equal(row('spf').state, 'missing')
  assert.equal(row('verification').state, 'missing')
  assert.equal(c.rows.some(r => r.key === 'dkim'), false, 'no selector known: no DKIM row')
})

// ── Review fixes: exact undo, raw Check, planId + lock + re-read, SPF limits, by-name reads, partial audit ─────

test('Undo removes only what setup added and restores only what it replaced: records made since stay', async () => {
  const seed: ZoneRecord[] = [A, ...OTHER_MX, { type: 'TXT', name: '@', data: 'v=spf1 a ~all', ttl: 600 }]
  const z = fakeGoDaddy(seed)
  const store = new MemoryWizardStore()
  await run({ router: z.router, store }, DOMAIN, input({ dkim: { value: DKIM } }), { replaceMx: true, by: 'a' })
  // After setup, someone adds a TXT at the apex, a backup MX, and a second value beside the DKIM key.
  z.edit(r => [...r, { type: 'TXT', name: '@', data: 'later-verification=keep-me', ttl: 600 },
    { type: 'MX', name: '@', data: 'backup.example.org', ttl: 600, priority: 50 },
    { type: 'TXT', name: 'google._domainkey', data: 'note=added-later', ttl: 600 }])
  await undoSetup({ router: z.router, store }, DOMAIN)
  const txt = z.zone().filter(r => r.type === 'TXT' && r.name === '@').map(r => r.data).sort()
  assert.deepEqual(txt, ['later-verification=keep-me', 'v=spf1 a ~all'], 'the later TXT stays; setup values gone; the SPF it replaced is back')
  assert.deepEqual(z.zone().filter(r => r.type === 'MX').map(r => r.data).sort(), ['backup.example.org', 'mx1.mailhost.example.net', 'mx2.mailhost.example.net'])
  assert.deepEqual(z.zone().filter(r => r.name === 'google._domainkey').map(r => r.data), ['note=added-later'], 'only the key setup wrote is removed')
})

test('Undo refuses, changing nothing, when someone changed a record setup wrote', async () => {
  const z = fakeGoDaddy([A, { type: 'TXT', name: '@', data: 'v=spf1 a ~all', ttl: 600 }])
  const store = new MemoryWizardStore()
  await run({ router: z.router, store }, DOMAIN, input(), { replaceMx: false, by: 'a' })
  z.edit(r => r.map(x => x.data === 'v=spf1 a include:_spf.google.com ~all' ? { ...x, data: 'v=spf1 a include:_spf.google.com include:other.example.net ~all' } : x))
  const before = sorted(z.zone()); const calls = z.calls.length
  await assert.rejects(undoSetup({ router: z.router, store }, DOMAIN), (e: any) => {
    assert.equal(e.code, 'undo_conflict'); assert.equal(e.status, 409)
    assert.deepEqual(e.extra.conflicts.map((c: any) => c.set), ['TXT @'])
    assert.match(e.message, /no longer has v=spf1 a include:_spf\.google\.com ~all/)
    return true
  })
  assert.deepEqual(sorted(z.zone()), before); assert.equal(z.calls.length, calls, 'nothing written')
  assert.ok(await store.get('dns-gworkspace:example.com'), 'the snapshot is kept')
})

test('long TXT format lives in one function pair; a value stored with literal quotes reads back raw (Check shows Wrong)', () => {
  assert.equal(txtFromProvider('godaddy', txtForProvider('godaddy', DKIM)), DKIM)
  const quoted = `"${DKIM.slice(0, 255)}" "${DKIM.slice(255)}"`
  assert.equal(txtFromProvider('godaddy', quoted), quoted, 'the old pre-split form is not mistaken for the key')
  assert.equal(txtFromProvider('cloudflare', DKIM), DKIM)
})

test('Check compares raw values: a resolver answering with literal quotes is Wrong, not OK', async () => {
  const z = fakeGoDaddy([A])
  const store = new MemoryWizardStore()
  await run({ router: z.router, store }, DOMAIN, input({ dkim: { value: DKIM } }), { replaceMx: false, by: 'a' })
  // A value sent pre-split as "a" "b" is stored by GoDaddy with the quotes as text (seen live), and resolvers answer
  // with them joined in: that must read as Wrong.
  const quoted = `"${DKIM.slice(0, 255)}" "${DKIM.slice(255)}"`
  const lookup: Lookup = async (server, type, fqdn) =>
    type === 'TXT' && fqdn === `google._domainkey.${DOMAIN}` ? [server === '1.1.1.1' ? DKIM : quoted] : []
  const c = await checkSetup(z.router, DOMAIN, { lookup, store })
  const dkim = c.rows.find(r => r.key === 'dkim')!
  assert.equal(dkim.state, 'ok', 'at the provider: exactly what was written')
  assert.deepEqual(dkim.resolvers.map(r => r.state), ['ok', 'wrong', 'wrong'])
  // At the provider too: a value stored in any other form is Wrong.
  z.edit(r => r.map(x => x.name === 'google._domainkey' ? { ...x, data: `"${DKIM}"` } : x))
  assert.equal((await checkSetup(z.router, DOMAIN, { lookup, store })).rows.find(r => r.key === 'dkim')!.state, 'wrong')
})

test('apply needs the preview planId', async () => {
  const z = fakeGoDaddy([A])
  await assert.rejects(applySetup({ router: z.router, store: new MemoryWizardStore() }, DOMAIN, input(), { replaceMx: false, by: 'a' }),
    (e: any) => e.code === 'plan_required' && e.status === 400)
  assert.deepEqual(z.calls, [])
})

test('one run per domain: a second apply or undo while one runs is refused', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const z = fakeGoDaddy([A], { beforePut: () => gate })
  const store = new MemoryWizardStore()
  const p = await currentPlan(z.router, DOMAIN, input())
  const first = applySetup({ router: z.router, store }, DOMAIN, input(), { replaceMx: false, planId: p.planId, by: 'a' })
  await new Promise(r => setImmediate(r))
  await assert.rejects(applySetup({ router: z.router, store }, DOMAIN, input(), { replaceMx: false, planId: p.planId, by: 'b' }), (e: any) => e.code === 'domain_busy')
  await assert.rejects(undoSetup({ router: z.router, store }, DOMAIN), (e: any) => e.code === 'domain_busy')
  release(); await first
  await undoSetup({ router: z.router, store }, DOMAIN)
})

test('each set is read again right before its write; a set changed mid-run stops the run, with what was written', async () => {
  // While the apex TXT write lands, someone adds an MX: the MX write must not overwrite it.
  const z = fakeGoDaddy([A], { beforePut: (t) => { if (t === 'TXT') z.edit(r => [...r, { type: 'MX', name: '@', data: 'mx.sneaky.example.net', ttl: 600, priority: 5 }]) } })
  const store = new MemoryWizardStore()
  await assert.rejects(run({ router: z.router, store }, DOMAIN, input(), { replaceMx: false, by: 'a' }), (e: any) => {
    assert.ok(e instanceof GwsPartial); assert.equal(e.code, 'plan_changed')
    assert.deepEqual(e.done, ['TXT @']); assert.equal(e.failed, 'MX @')
    return true
  })
  assert.ok(z.zone().some(r => r.data === 'mx.sneaky.example.net'))
  assert.ok(!z.zone().some(r => r.data === GOOGLE_MX.data), 'the MX set was not written')
  // Undo knows exactly the TXT it wrote.
  await undoSetup({ router: z.router, store }, DOMAIN)
  assert.equal(z.zone().filter(r => r.type === 'TXT').length, 0)
  assert.ok(z.zone().some(r => r.data === 'mx.sneaky.example.net'))
})

test('SPF: over 10 lookups is warned about; a merged SPF over 255 characters is written whole', async () => {
  const many = 'v=spf1 ' + Array.from({ length: 10 }, (_, i) => `include:s${i}.example.net`).join(' ') + ' -all'
  assert.equal(spfLookups(many), 10)
  assert.equal(spfLookups('v=spf1 a mx ip4:192.0.2.0/24 exists:%{i}.example.net redirect=_spf.example.net'), 4)
  const p = buildPlan(DOMAIN, 'godaddy', [{ type: 'TXT', name: '@', data: many, ttl: 600 }], input())
  assert.match(p.notes.join(' '), /at least 11 DNS lookups/)
  const long = 'v=spf1 ' + Array.from({ length: 9 }, (_, i) => `ip4:198.51.100.${i}/32 ip6:2001:db8:${i}::/48`).join(' ') + ' include:longer-name-for-a-sender.example.net -all'
  assert.ok(mergeSpf(long).length > 255)
  const q = buildPlan(DOMAIN, 'godaddy', [{ type: 'TXT', name: '@', data: long, ttl: 600 }], input())
  const spf = q.writes.find(w => w.name === '@' && w.type === 'TXT')!.records.find(r => txtJoin(r.data).startsWith('v=spf1'))!
  assert.equal(spf.data, mergeSpf(long), 'one string; GoDaddy splits it on the wire')
})

test('the apex TXT set is read by name, not from the whole-zone list', async () => {
  // A long zone whose whole list came back cut short (no TXT at all): the plan must still see the existing SPF.
  const z = fakeGoDaddy([A, { type: 'TXT', name: '@', data: 'v=spf1 a -all', ttl: 600 }], { wholeZone: () => [A] })
  const p = await currentPlan(z.router, DOMAIN, input())
  assert.deepEqual(p.changes.filter(c => c.type === 'TXT' && c.name === '@').map(c => c.action), ['change', 'add'])
  await run({ router: z.router, store: new MemoryWizardStore() }, DOMAIN, input(), { replaceMx: false, by: 'a' })
  assert.equal(z.zone().filter(r => r.type === 'TXT' && /^v=spf1/.test(r.data)).length, 1)
})

test('routes: a run that fails part way is audited with what was written, and says so', async () => {
  const z = fakeGoDaddy([A], { failPut: t => t === 'MX' })
  const audits: any[] = []
  const app = Fastify({ logger: false })
  app.register(makeDnsRoutes({ router: async () => z.router, wanIp: async () => ({ ip: '', source: '' }), store: new MemoryWizardStore(),
    audit: async (action, resource, details) => { audits.push({ action, resource, details }) } }), { prefix: '/api/dns' })
  const base = '/api/dns/domains/example.com/google-workspace'
  const planId = (await app.inject({ method: 'POST', url: `${base}/preview`, payload: { verification: VERIFY } })).json().data.planId
  const r = await app.inject({ method: 'POST', url: `${base}/apply`, payload: { verification: VERIFY, planId } })
  assert.equal(r.statusCode, 502)
  assert.equal(r.json().code, 'partial_write')
  assert.deepEqual(r.json().written, ['TXT @'])
  assert.equal(r.json().failed, 'MX @')
  assert.deepEqual(audits.map(a => a.action), ['dns.gworkspace.apply.partial'])
  assert.deepEqual(audits[0].details.written, ['TXT @'])
  const np = await app.inject({ method: 'POST', url: `${base}/apply`, payload: { verification: VERIFY } })
  assert.equal(np.json().code, 'plan_required')
})

// ── Routes, roles and tokens ──────────────────────────────────────────────────

test('roles: preview, apply and undo are admin; apply and undo are confirmed; every path is refused to API tokens', () => {
  const base = '/api/dns/domains/example.com/google-workspace'
  for (const p of ['preview', 'apply', 'undo']) assert.equal(requiredRole('POST', `${base}/${p}`), 'admin', p)
  assert.equal(requiredRole('GET', `${base}/check`), 'viewer')
  assert.equal(needsConfirm('POST', `${base}/apply`), true)
  assert.equal(needsConfirm('POST', `${base}/undo`), true)
  assert.equal(needsConfirm('POST', `${base}/preview`), false)
  for (const [m, p] of [['GET', base], ['GET', `${base}/check`], ['POST', `${base}/preview`], ['POST', `${base}/apply`], ['POST', `${base}/undo`]]) {
    assert.equal(tokenForbidden(m, p), true, `${m} ${p}`)
  }
  assert.equal(tokenForbidden('GET', '/api/dns/domains/example.com/records'), false, 'the rest of DNS is unchanged')
})

test('routes: preview writes nothing; apply writes and audits; a refusal comes back with its code', async () => {
  const z = fakeGoDaddy([A, ...OTHER_MX])
  const audits: any[] = []
  const store = new MemoryWizardStore()
  const app = Fastify({ logger: false })
  app.register(makeDnsRoutes({ router: async () => z.router, wanIp: async () => ({ ip: '', source: '' }), store,
    audit: async (action, resource, details) => { audits.push({ action, resource, details }) }, lookup: async () => [] }), { prefix: '/api/dns' })
  const base = '/api/dns/domains/example.com/google-workspace'
  const pv = await app.inject({ method: 'POST', url: `${base}/preview`, payload: { verification: VERIFY } })
  assert.equal(pv.statusCode, 200, pv.body)
  const plan = pv.json().data
  assert.equal(plan.needsMxConfirm, true)
  assert.equal(plan.writes, undefined, 'the writes stay on the server')
  assert.deepEqual(z.calls, [])
  const no = await app.inject({ method: 'POST', url: `${base}/apply`, payload: { verification: VERIFY, planId: plan.planId } })
  assert.equal(no.statusCode, 409)
  assert.equal(no.json().code, 'mx_confirm_required')
  const bad = await app.inject({ method: 'POST', url: `${base}/preview`, payload: { verification: 'TXT evil' } })
  assert.equal(bad.statusCode, 400)
  assert.equal(bad.json().code, 'bad_verification')
  const ok = await app.inject({ method: 'POST', url: `${base}/apply`, payload: { verification: VERIFY, planId: plan.planId, replaceMx: true } })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.equal(audits.length, 1)
  assert.equal(audits[0].action, 'dns.gworkspace.apply')
  assert.deepEqual(audits[0].details.replacedMx, ['mx1.mailhost.example.net', 'mx2.mailhost.example.net'])
  assert.ok(!JSON.stringify(audits).includes(VERIFY), 'no pasted value in the audit row')
  const st = await app.inject({ method: 'GET', url: base })
  assert.equal(st.json().data.setUp, true)
  assert.equal(st.json().data.by, undefined, 'the viewer-level status does not carry the admin\'s email')
  const un = await app.inject({ method: 'POST', url: `${base}/undo` })
  assert.equal(un.statusCode, 200, un.body)
  assert.equal(audits[1].action, 'dns.gworkspace.undo')
  assert.deepEqual(z.zone().filter(r => r.type === 'MX').map(r => r.data).sort(), ['mx1.mailhost.example.net', 'mx2.mailhost.example.net'])
})

// Through the real gate: an admin API token is refused before the route runs; a signed-in viewer cannot write.
const broker = new FakeBroker()
broker.addUser('viewer@example.com', 'viewer master password', 'viewer')
broker.addUser('admin@example.com', 'admin master password', 'admin')
let tokens: MemoryApiTokenStore
before(() => {
  setBroker(broker)
  tokens = new MemoryApiTokenStore()
  setApiTokenStore(tokens)
  setCredentialTable({ credential: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) } })
  setAuditSink({ async write() {} })
})
after(async () => { setApiTokenStore(null); setAuditSink(null); if (isUnlocked()) await lock('manual') })

test('gate: an admin API token is refused on every path; a viewer cannot preview; an admin is asked to confirm apply', async () => {
  const z = fakeGoDaddy([A])
  const a = Fastify({ logger: false })
  await registerGate(a)
  await a.register(authRoutes, { prefix: '/api/auth' })
  await a.register(makeDnsRoutes({ router: async () => z.router, wanIp: async () => ({ ip: '', source: '' }), audit: async () => {}, store: new MemoryWizardStore(), lookup: async () => [] }), { prefix: '/api/dns' })
  await a.ready()
  try {
    const admin = await signIn(a, 'admin@example.com', 'admin master password')
    const viewer = await signIn(a, 'viewer@example.com', 'viewer master password')
    const tok = (await createApiToken({ name: 'bot', role: 'admin' }, 'test', tokens)).token
    const base = '/api/dns/domains/example.com/google-workspace'
    for (const [method, url] of [['GET', base], ['GET', `${base}/check`], ['POST', `${base}/preview`], ['POST', `${base}/apply`], ['POST', `${base}/undo`]] as const) {
      const r = await a.inject({ method, url, headers: { authorization: `Bearer ${tok}` }, ...(method === 'POST' ? { payload: { verification: VERIFY, replaceMx: true } } : {}) })
      assert.equal(r.statusCode, 403, `${method} ${url}`)
      assert.equal(r.json().code, 'token_forbidden', `${method} ${url}`)
    }
    const vp = await a.inject({ method: 'POST', url: `${base}/preview`, headers: { cookie: viewer.cookie }, payload: { verification: VERIFY } })
    assert.equal(vp.statusCode, 403)
    const ap = await a.inject({ method: 'POST', url: `${base}/preview`, headers: { cookie: admin.cookie }, payload: { verification: VERIFY } })
    assert.equal(ap.statusCode, 200, ap.body)
    const planId = ap.json().data.planId
    const aa = await a.inject({ method: 'POST', url: `${base}/apply`, headers: { cookie: admin.cookie }, payload: { verification: VERIFY, planId } })
    assert.equal(aa.statusCode, 403)
    assert.equal(aa.json().code, 'confirm_required')
    assert.match(aa.json().confirm.summary, /Google Workspace mail on example\.com/)
    const done = await a.inject({ method: 'POST', url: `${base}/apply`, headers: { cookie: admin.cookie, 'x-hyperprox-confirm': aa.json().confirm.token }, payload: { verification: VERIFY, planId } })
    assert.equal(done.statusCode, 200, done.body)
    assert.ok(z.zone().some(r => r.type === 'MX' && r.data === 'smtp.google.com'))
  } finally { await a.close() }
})

// ── Second review: failed writes, Cloudflare MX priority and split TXT, write order, canonical planId ─────────────

const cfRouter = (cf: FakeCloudflare) => new DnsRouter([cloudflareBackend(new CloudflareClient({ token: cf.validToken }, { fetch: cf.fetch, sleep: async () => {} }))])
const cfSorted = (cf: FakeCloudflare) => cf.records.map(r => `${r.type} ${r.name} ${r.priority ?? ''} ${r.content}`).sort()

test('a write that fails is never recorded as added: the run stops, and Undo puts back exactly what was written', async () => {
  const seed: ZoneRecord[] = [A, ...OTHER_MX, { type: 'TXT', name: '@', data: 'v=spf1 a ~all', ttl: 600 }]
  const z = fakeGoDaddy(seed, { failPut: (t, n) => t === 'TXT' && n === 'google._domainkey' })
  const store = new MemoryWizardStore()
  await assert.rejects(run({ router: z.router, store }, DOMAIN, input({ dkim: { value: DKIM } }), { replaceMx: true, by: 'a' }), (e: any) => {
    assert.ok(e instanceof GwsPartial); assert.equal(e.code, 'partial_write')
    assert.deepEqual(e.done, ['TXT @']); assert.equal(e.failed, 'TXT google._domainkey'); assert.deepEqual(e.notTried, ['MX @'])
    assert.doesNotMatch(e.message, /Nothing was written/)
    assert.equal(e.extra.partlyWritten, undefined)
    return true
  })
  const snap = (await store.get('dns-gworkspace:example.com'))!.data
  assert.deepEqual(snap.sets.map((x: any) => `${x.type} ${x.name}`), ['TXT @'], 'the failed DKIM set is not in the snapshot')
  assert.ok(snap.sets.every((x: any) => !x.pending), 'the written set is confirmed')
  assert.deepEqual(z.zone().filter(r => r.type === 'MX').map(r => r.data).sort(), ['mx1.mailhost.example.net', 'mx2.mailhost.example.net'], 'mail routing untouched')
  const out = await undoSetup({ router: z.router, store }, DOMAIN)
  assert.deepEqual(out.restored, ['TXT @'])
  assert.deepEqual(sorted(z.zone()), sorted(seed))
})

test('a first write that fails leaves no snapshot: "Nothing was written" and no Undo offered', async () => {
  const z = fakeGoDaddy([A], { failPut: t => t === 'TXT' })
  const store = new MemoryWizardStore()
  await assert.rejects(run({ router: z.router, store }, DOMAIN, input(), { replaceMx: false, by: 'a' }), (e: any) => {
    assert.deepEqual(e.done, []); assert.equal(e.failed, 'TXT @')
    assert.match(e.message, /Nothing was written/)
    return true
  })
  assert.equal(await store.get('dns-gworkspace:example.com'), null)
  await assert.rejects(undoSetup({ router: z.router, store }, DOMAIN), (e: any) => e.code === 'no_snapshot')
})

test('a write that lands and then errors is kept as pending; Undo puts back what really happened', async () => {
  const seed: ZoneRecord[] = [A, ...OTHER_MX]
  let once = true
  const z = fakeGoDaddy(seed, { failAfterPut: t => { if (t === 'MX' && once) { once = false; return true } return false } })
  const store = new MemoryWizardStore()
  await assert.rejects(run({ router: z.router, store }, DOMAIN, input(), { replaceMx: true, by: 'a' }), (e: any) => {
    assert.deepEqual(e.done, ['TXT @']); assert.equal(e.failed, 'MX @')
    assert.equal(e.partly, true); assert.equal(e.extra.partlyWritten, true)
    assert.match(e.message, /MX @ may be partly written/)
    return true
  })
  const snap = (await store.get('dns-gworkspace:example.com'))!.data
  assert.ok(snap.sets.find((x: any) => x.type === 'MX').pending, 'the MX set stays pending')
  await undoSetup({ router: z.router, store }, DOMAIN)
  assert.deepEqual(sorted(z.zone()), sorted(seed))
})

test('a partly landed write, then an Undo that stops part way: the next Undo finishes it instead of refusing for ever', async () => {
  const seed: ZoneRecord[] = [A, ...OTHER_MX, { type: 'TXT', name: '@', data: 'v=spf1 a ~all', ttl: 600 }]
  let applyFails = true, undoFails = false
  const z = fakeGoDaddy(seed, {
    failAfterPut: t => { if (t === 'TXT' && applyFails) { applyFails = false; return true } return false },
    failPut: t => { if (t === 'TXT' && undoFails) { undoFails = false; return true } return false },
  })
  const store = new MemoryWizardStore()
  await assert.rejects(run({ router: z.router, store }, DOMAIN, input(), { replaceMx: true, by: 'a' }), (e: any) => e.failed === 'TXT @' && e.partly === true)
  const snap0 = (await store.get('dns-gworkspace:example.com'))!.data
  assert.equal(snap0.sets.find((x: any) => x.type === 'TXT').pending.keys.length, 2, 'the merged SPF and the verification code were both new')
  // Only part of it landed: the provider kept the merged SPF but not the verification record.
  z.edit(rs => rs.filter(r => !(r.type === 'TXT' && r.data === VERIFY)))
  undoFails = true
  await assert.rejects(undoSetup({ router: z.router, store }, DOMAIN), (e: any) => e instanceof GwsPartial && e.failed === 'TXT @')
  const snap1 = (await store.get('dns-gworkspace:example.com'))!.data
  const txt = snap1.sets.find((x: any) => x.type === 'TXT')
  assert.ok(txt.pending || (txt.exempt ?? []).length, 'the saved set still knows which new values never landed')
  const out = await undoSetup({ router: z.router, store }, DOMAIN)
  assert.deepEqual(out.restored, ['TXT @'])
  assert.deepEqual(sorted(z.zone()), sorted(seed))
  assert.equal(await store.get('dns-gworkspace:example.com'), null)
})

test('an Undo whose write lands part way and errors is finished by the next Undo, not refused as someone else\'s edit', async () => {
  const seed: ZoneRecord[] = [A, ...OTHER_MX, { type: 'TXT', name: '@', data: 'v=spf1 a ~all', ttl: 600 }]
  const z = fakeGoDaddy(seed)
  const store = new MemoryWizardStore()
  await run({ router: z.router, store }, DOMAIN, input(), { replaceMx: true, by: 'a' })
  // The undo's TXT write lands only part way (the verification record goes, the old SPF is not back yet) and then errors.
  const real = z.gd.replaceRecords
  z.gd.replaceRecords = async (_d: string, t: string) => {
    if (t === 'TXT') { z.edit(rs => rs.filter(r => !(r.type === 'TXT' && r.data === VERIFY))); throw new Error('GoDaddy PUT TXT @ timed out') }
    throw new Error('not reached')
  }
  await assert.rejects(undoSetup({ router: z.router, store }, DOMAIN), (e: any) => e instanceof GwsPartial && e.failed === 'TXT @')
  z.gd.replaceRecords = real
  await undoSetup({ router: z.router, store }, DOMAIN)
  assert.deepEqual(sorted(z.zone()), sorted(seed))
})

test('a pending set whose write never landed (the run could not even read it back) is skipped by Undo, not a conflict', async () => {
  let down = false
  const seed: ZoneRecord[] = [A, { type: 'TXT', name: '@', data: 'v=spf1 a ~all', ttl: 600 }]
  const z = fakeGoDaddy(seed, { failPut: t => { if (t === 'MX') { down = true; return true } return false }, failRead: () => down })
  const store = new MemoryWizardStore()
  await assert.rejects(run({ router: z.router, store }, DOMAIN, input(), { replaceMx: false, by: 'a' }), (e: any) => e.failed === 'MX @' && e.partly === true)
  const snap = (await store.get('dns-gworkspace:example.com'))!.data
  assert.deepEqual(snap.sets.find((x: any) => x.type === 'MX').pending, { keys: ['1 smtp.google.com'], was: null })
  down = false
  const out = await undoSetup({ router: z.router, store }, DOMAIN)
  assert.deepEqual(out.restored, ['TXT @'])
  assert.deepEqual(sorted(z.zone()), sorted(seed))
})

test('Cloudflare: a kept smtp.google.com at another priority ends at priority 1, and Undo puts the old priority back', async () => {
  const cf = new FakeCloudflare()
  const zone = cf.addZone(DOMAIN)
  cf.addRecord(zone, { type: 'MX', name: DOMAIN, content: 'smtp.google.com', ttl: 3600, priority: 10 })
  cf.addRecord(zone, { type: 'MX', name: DOMAIN, content: 'mx1.mailhost.example.net', ttl: 3600, priority: 20 })
  const before = cfSorted(cf)
  const router = cfRouter(cf)
  const store = new MemoryWizardStore()
  await run({ router, store }, DOMAIN, input(), { replaceMx: true, by: 'a' })
  assert.deepEqual(cf.records.filter(r => r.type === 'MX').map(r => [r.content, r.priority]), [['smtp.google.com', 1]])
  await undoSetup({ router, store }, DOMAIN)
  assert.deepEqual(cfSorted(cf), before)
})

test('Cloudflare: a long TXT answered as several quoted strings is read joined (keep, Check, Undo); writes stay whole', async () => {
  const split = (v: string) => `"${v.slice(0, 255)}" "${v.slice(255)}"`
  // Already set up, as Cloudflare lists it: the DKIM key in two strings, the other values quoted.
  const cf = new FakeCloudflare()
  const zone = cf.addZone(DOMAIN)
  cf.addRecord(zone, { type: 'MX', name: DOMAIN, content: 'smtp.google.com', ttl: 3600, priority: 1 })
  cf.addRecord(zone, { type: 'TXT', name: DOMAIN, content: '"v=spf1 include:_spf.google.com ~all"', ttl: 3600 })
  cf.addRecord(zone, { type: 'TXT', name: DOMAIN, content: `"${VERIFY}"`, ttl: 3600 })
  cf.addRecord(zone, { type: 'TXT', name: `google._domainkey.${DOMAIN}`, content: split(DKIM), ttl: 3600 })
  const router = cfRouter(cf)
  const p = await currentPlan(router, DOMAIN, input({ dkim: { value: DKIM } }))
  assert.equal(p.writes.length, 0, JSON.stringify(p.changes))
  assert.ok(p.changes.every(c => c.action === 'keep'))
  const c = await checkSetup(router, DOMAIN, { selector: 'google', lookup: async () => [], store: new MemoryWizardStore() })
  for (const k of ['mx', 'spf', 'verification', 'dkim']) assert.equal(c.rows.find(r => r.key === k)!.state, 'ok', k)

  // Set up from empty, then Cloudflare lists what was written as split strings: Undo still finds every value.
  const cf2 = new FakeCloudflare()
  cf2.addZone(DOMAIN)
  const router2 = cfRouter(cf2)
  const store = new MemoryWizardStore()
  await run({ router: router2, store }, DOMAIN, input({ dkim: { value: DKIM } }), { replaceMx: false, by: 'a' })
  const key = cf2.records.find(r => r.name === `google._domainkey.${DOMAIN}`)!
  assert.equal(key.content, DKIM, 'sent whole')
  key.content = split(DKIM)
  for (const r of cf2.records) if (r.type === 'TXT' && r.name === DOMAIN) r.content = `"${r.content}"`
  const sc = await checkSetup(router2, DOMAIN, { lookup: async () => [], store })
  assert.equal(sc.rows.find(r => r.key === 'dkim')!.state, 'ok', 'the Check joins the strings at the provider')
  const out = await undoSetup({ router: router2, store }, DOMAIN)
  assert.deepEqual(out.restored.sort(), ['MX @', 'TXT @', 'TXT google._domainkey'])
  assert.deepEqual(cf2.records, [])
  // GoDaddy is unchanged: quotes there are literal text.
  assert.equal(txtFromProvider('godaddy', split(DKIM)), split(DKIM))
  assert.equal(txtFromProvider('cloudflare', split(DKIM)), DKIM)
})

test('write order: every TXT first and MX last, so a run that stops part way leaves mail routing alone', async () => {
  const z = fakeGoDaddy([A, ...OTHER_MX])
  await run({ router: z.router, store: new MemoryWizardStore() }, DOMAIN, input({ dkim: { value: DKIM }, dmarc: { enabled: true, rua: 'r@example.com' } }), { replaceMx: true, by: 'a' })
  assert.deepEqual(z.calls.map(c => c.split(' ').slice(0, 3).join(' ')), ['put TXT @', 'put TXT google._domainkey', 'put TXT _dmarc', 'put MX @'])
})

test('planId: the same records in another provider order give the same planId, and apply goes ahead', async () => {
  const txt: ZoneRecord[] = [
    { type: 'TXT', name: '@', data: 'v=spf1 a ~all', ttl: 600 },
    { type: 'TXT', name: '@', data: 'some-other-verification=xyz', ttl: 600 },
    { type: 'TXT', name: '@', data: 'another=1', ttl: 300 },
  ]
  const one = buildPlan(DOMAIN, 'godaddy', [A, ...OTHER_MX, ...txt], input())
  const two = buildPlan(DOMAIN, 'godaddy', [...txt].reverse().concat([...OTHER_MX].reverse(), [A]), input())
  assert.equal(one.planId, two.planId)
  // Previewed in one order; the provider lists the set in another order at apply.
  const z = fakeGoDaddy([A, ...OTHER_MX, ...txt])
  const p = await currentPlan(z.router, DOMAIN, input())
  z.edit(r => [...r].reverse())
  const out = await applySetup({ router: z.router, store: new MemoryWizardStore() }, DOMAIN, input(), { replaceMx: true, planId: p.planId, by: 'a' })
  assert.deepEqual(out.written, ['TXT @', 'MX @'])
})
