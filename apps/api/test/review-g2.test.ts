// Review fixes, group 2: confirmation and audit on settings that send a key somewhere, audit-before-write on DNS
// records, vault reveal/send/generate audited, a server-side address that may not point back at this machine, the
// Proxmox client following the request's cluster, and the Prometheus query limits. Names and addresses are invented.
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { FakeBroker } from './fakes/fake-broker'
import { buildTestApp, resetLock, signIn } from './fakes/app'
import { needsConfirm, needsPassword, requiredRole } from '../src/lib/roles'
import { tokenForbidden } from '../src/lib/api-tokens'
import { setAuditSink } from '../src/lib/audit'
import { buildAiRoutes } from '../src/routes/ai'
import { ollamaRoutes } from '../src/routes/ollama'
import { makeDnsRoutes } from '../src/routes/dns'
import { gpuRoutes } from '../src/routes/gpu'
import { networkRoutes } from '../src/routes/network'
import { prometheusRoutes, rangeStep } from '../src/routes/prometheus'
import { checkServiceUrl } from '../src/lib/safe-url'
import { PreparedStore } from '../src/lib/ai/prepared'

const audits: Array<{ action: string; resource: string; details?: Record<string, unknown> }> = []
let auditFails = false
setAuditSink({ write: async row => { if (auditFails) throw new Error('db down'); audits.push(row) } })
beforeEach(() => { audits.length = 0; auditFails = false })
after(() => setAuditSink(null))

// ── The matrix ───────────────────────────────────────────────────────────────────────────────────────────────────
test('matrix: provider save, HAProxy writes and DNS record delete are confirmed on the page; tokens are refused', () => {
  assert.equal(needsConfirm('PUT', '/api/ai/provider/anthropic'), true)
  assert.equal(tokenForbidden('PUT', '/api/ai/provider/anthropic'), true)
  assert.equal(needsConfirm('POST', '/api/ai/provider/select'), false, 'choosing a provider stays as it was')
  assert.equal(needsConfirm('POST', '/api/ai/provider/test'), false)
  for (const [m, p] of [['POST', '/api/plugins/haproxy/instances/a1/actions/state'], ['POST', '/api/plugins/haproxy/instances/a1/load-balance'], ['DELETE', '/api/plugins/haproxy/instances/a1']]) {
    assert.equal(needsConfirm(m, p), true, `${m} ${p}`)
    assert.equal(tokenForbidden(m, p), true, `${m} ${p}`)
  }
  assert.equal(needsConfirm('GET', '/api/plugins/haproxy/instances/a1/reading'), false)
  assert.equal(needsConfirm('DELETE', '/api/dns/domains/example.com/records/A/www'), true)
  assert.equal(needsConfirm('POST', '/api/dns/domains/example.com/records'), false, 'creating a record is not asked twice')
})
test('matrix: free-form PromQL needs an operator; the dashboards (range) stay viewer', () => {
  assert.equal(requiredRole('GET', '/api/prometheus/query'), 'operator')
  assert.notEqual(requiredRole('GET', '/api/prometheus/range'), 'operator')
  assert.equal(needsPassword('GET', '/api/prometheus/query'), false)
})

// ── R-001 / R-041: the AI provider settings ──────────────────────────────────────────────────────────────────────
function aiApp() {
  const app = Fastify()
  app.register(buildAiRoutes({ prepared: new PreparedStore(), whoami: () => 'admin@example.com', listProviders: async () => [], activeProvider: async () => 'ollama' } as any), { prefix: '/api/ai' })
  return app
}
test('provider save: a non-text value, a non-http address and a failing audit are all refused before anything is stored', async () => {
  const app = aiApp()
  const put = (payload: unknown) => app.inject({ method: 'PUT', url: '/api/ai/provider/anthropic', payload: payload as any })
  assert.equal((await put({ api_key: { a: 1 } })).statusCode, 400)
  assert.equal((await put({ base_url: 'file:///etc/passwd' })).statusCode, 400)
  assert.equal((await put({ url: 'javascript:alert(1)' })).statusCode, 400)
  assert.equal((await put({})).statusCode, 400)
  auditFails = true
  const r = await put({ api_key: 'sk-test-value' })
  assert.equal(r.statusCode, 503, r.body)
  assert.ok(!r.body.includes('sk-test-value'))
})
test('model select: no body is a 400, not a 500; a failing audit stores nothing', async () => {
  const app = aiApp()
  assert.equal((await app.inject({ method: 'POST', url: '/api/ai/model/select' })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: '/api/ai/model/select', payload: { model: 42 } as any })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: '/api/ai/model/select', payload: { model: 'x'.repeat(500) } })).statusCode, 400)
  auditFails = true
  assert.equal((await app.inject({ method: 'POST', url: '/api/ai/model/select', payload: { model: 'qwen3:4b' } })).statusCode, 503)
})

// ── R-013: Ollama connect ────────────────────────────────────────────────────────────────────────────────────────
test('checkServiceUrl: loopback, link-local, metadata and non-http are refused; a LAN address and a LAN name pass', async () => {
  const none = async () => [] as string[]
  for (const u of ['http://127.0.0.1:9', 'http://localhost:80', 'http://[::1]:9', 'http://0.0.0.0', 'http://169.254.169.254/latest', 'http://metadata.google.internal', 'ftp://10.0.0.5', 'file:///etc/passwd', 'http://user:pw@10.0.0.5', 'nonsense'])
    assert.equal((await checkServiceUrl(u, none)).ok, false, u)
  for (const u of ['http://127.0.0.1:11434', 'http://localhost:11434', 'http://[::1]:11434'])
    assert.equal((await checkServiceUrl(u, none)).ok, true, `${u}: the managed local Ollama port`)
  for (const u of ['http://127.0.0.1:8080', 'http://localhost:22', 'http://127.0.0.1', 'http://169.254.169.254:11434'])
    assert.equal((await checkServiceUrl(u, none)).ok, false, `${u}: any other loopback port stays refused`)
  assert.equal((await checkServiceUrl('http://evil.example.com', async () => ['127.0.0.1'])).ok, false, 'a name that resolves to loopback')
  for (const u of ['http://10.0.0.5:11434', 'http://172.16.4.2:11434', 'http://10.0.0.20:11434', 'https://ollama.lan:11434'])
    assert.equal((await checkServiceUrl(u, async () => ['10.0.0.20'])).ok, true, u)
})
test('POST /connect refuses loopback and metadata addresses without connecting', async () => {
  const app = Fastify(); app.register(ollamaRoutes, { prefix: '/api/ai' })
  for (const url of ['http://127.0.0.1:1', 'http://169.254.169.254', 'gopher://10.0.0.5']) {
    const r = await app.inject({ method: 'POST', url: '/api/ai/connect', payload: { url } })
    assert.equal(r.statusCode, 400, url); assert.equal(r.json().code, 'bad_address')
  }
  assert.equal((await app.inject({ method: 'POST', url: '/api/ai/connect' })).statusCode, 400)
})

// ── R-008: DNS record writes ─────────────────────────────────────────────────────────────────────────────────────
function dnsApp(order: string[]) {
  const router: any = {
    providerOf: async () => 'cloudflare',
    createRecord: async () => { order.push('create') }, updateRecord: async () => { order.push('update') }, deleteRecord: async () => { order.push('delete') },
  }
  const app = Fastify()
  app.register(makeDnsRoutes({ router: async () => router, wanIp: async () => ({ ip: '203.0.113.5', source: 'test' }),
    audit: async () => { order.push('audit-after') }, auditBefore: async (a: string) => { order.push(`audit:${a}`); if (auditFails) throw new Error('db down') } }), { prefix: '/api/dns' })
  return app
}
test('DNS record create, update and delete write their audit row first; with no row, the provider is not called', async () => {
  const order: string[] = []; const app = dnsApp(order)
  await app.inject({ method: 'POST', url: '/api/dns/domains/example.com/records', payload: { type: 'A', name: 'www', data: '192.0.2.1' } })
  await app.inject({ method: 'PUT', url: '/api/dns/domains/example.com/records/A/www', payload: { data: '192.0.2.2' } })
  await app.inject({ method: 'DELETE', url: '/api/dns/domains/example.com/records/MX/@' })
  assert.deepEqual(order, ['audit:dns.record.create', 'create', 'audit:dns.record.update', 'update', 'audit:dns.record.delete', 'delete'])
  order.length = 0; auditFails = true
  const r = await app.inject({ method: 'DELETE', url: '/api/dns/domains/example.com/records/MX/@' })
  assert.notEqual(r.statusCode, 200)
  assert.ok(!order.includes('delete'), 'nothing was deleted')
})

// ── R-015: vault reveal, send, generate ──────────────────────────────────────────────────────────────────────────
const broker = new FakeBroker()
broker.addUser('admin@example.com', 'admin master password', 'admin')
;(broker as any).createSend = async () => ({ id: 's1', url: 'https://example.invalid/s1' })
const appP = buildTestApp(broker)
after(async () => { await resetLock(); await (await appP).close() })
test('vault reveal, send and generate each leave an audit row (names only), and no row means no reveal', async () => {
  await resetLock()
  broker.items.set('router-admin', { id: 'r1', name: 'router-admin', fields: { password: 's3cret-value' } })
  const app = await appP
  const a = await signIn(app, 'admin@example.com', 'admin master password')
  await app.inject({ method: 'POST', url: '/api/auth/reconfirm', headers: { cookie: a.cookie }, payload: { password: 'admin master password' } })
  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, headers: { cookie: a.cookie }, payload: payload as any })
  auditFails = true
  const denied = await post('/api/secrets/reveal', { name: 'router-admin' })
  assert.equal(denied.statusCode, 503); assert.ok(!denied.body.includes('s3cret-value'))
  auditFails = false
  assert.equal((await post('/api/secrets/reveal', { name: 'router-admin' })).statusCode, 200)
  assert.equal((await post('/api/secrets/send', { name: 'router-admin' })).statusCode, 200)
  assert.equal((await post('/api/secrets/generate', { name: 'new-one', purpose: 'test' })).statusCode, 200)
  const own = audits.filter(r => r.action.startsWith('secret.')).map(r => r.action)
  assert.deepEqual(own, ['secret.reveal', 'secret.send', 'secret.generate'])
  assert.ok(!JSON.stringify(audits).includes('s3cret-value'))
})

// ── R-002: GPU :node ─────────────────────────────────────────────────────────────────────────────────────────────
test('GPU routes refuse a node name that is a path', async () => {
  const app = Fastify(); app.register(gpuRoutes, { prefix: '/api/gpu' })
  for (const u of ['/api/gpu/x%2F..%2Fy', '/api/gpu/x%3Fa%3Db/metrics-status'])
    assert.equal((await app.inject({ method: 'GET', url: u })).statusCode, 400, u)
})

// ── R-045 / R-046: the client for the request's cluster, not one built from the environment ──────────────────────
test('network stats and power: with no cluster client available the answer is an error, not zeros or an empty list', async () => {
  for (const k of ['PROXMOX_HOST', 'PROXMOX_TOKEN_SECRET']) delete process.env[k]
  const app = Fastify(); app.register(networkRoutes, { prefix: '/api/network' }); app.register(prometheusRoutes)
  assert.notEqual((await app.inject({ method: 'GET', url: '/api/network/stats' })).statusCode, 200)
  assert.notEqual((await app.inject({ method: 'GET', url: '/api/prometheus/power' })).statusCode, 200)
})
test('Ollama detect uses the cluster client too: unconfigured, it says the scan could not finish', async () => {
  for (const k of ['PROXMOX_HOST', 'PROXMOX_TOKEN_SECRET']) delete process.env[k]
  const app = Fastify(); app.register(ollamaRoutes, { prefix: '/api/ai' })
  const r = await app.inject({ method: 'GET', url: '/api/ai/detect' })
  assert.match(r.json().error ?? '', /could not finish/)
})

// ── R-014: Prometheus limits ─────────────────────────────────────────────────────────────────────────────────────
test('range queries: every window the UI offers keeps its step; a too-fine step is widened, a year-long window is refused', () => {
  const now = 1_800_000_000
  // The UI's windows: Glance 30 minutes and the monitoring page 1 hour, both at 60 s. The largest the API allows is 7 days.
  assert.deepEqual(rangeStep(String(now - 1800), String(now), '60'), { step: 60 })
  assert.deepEqual(rangeStep(String(now - 3600), String(now), '60'), { step: 60 })
  assert.deepEqual(rangeStep(String(now - 7 * 86400), String(now), '60'), { step: 60 }, '10080 points is accepted')
  assert.deepEqual(rangeStep(String(now - 3600), String(now), '1'), { step: 15 })
  assert.deepEqual(rangeStep(String(now - 7 * 86400), String(now), '15'), { step: 55 }, 'widened to stay under 11000 points')
  assert.match((rangeStep(String(now - 365 * 86400), String(now), '3600') as any).error, /too long/)
  assert.match((rangeStep('abc', String(now), '60') as any).error, /numbers/)
  assert.match((rangeStep(String(now), String(now - 5), '60') as any).error, /after/)
})
