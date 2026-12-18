// The Deck host picker's login status: each saved login is signed in with and straight back out (no shell, no
// command), at most four at a time, answers kept ten minutes. A host whose key is not pinned, or has changed, is
// never sent a login. The route streams one line per host, is operator, writes one audit row with counts, and never
// carries a username, key or password. Against a real SSH server on loopback.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'
import { registerGate } from '../src/lib/gate'
import { authRoutes } from '../src/routes/auth'
import { terminalRoutes } from '../src/routes/terminal'
import { setBroker } from '../src/lib/vault/broker'
import { lock, isUnlocked } from '../src/lib/vault/state'
import { setCredentialTable, setCredential, deleteCredential } from '../src/lib/credentials'
import { requestContext } from '../src/lib/auth'
import { saveCredential, checkLogin, fingerprintOf, LoginCheckSkipped } from '../src/lib/ssh-broker'
import { setAuditSink } from '../src/lib/audit'
import { setTerminalTargetDeps, type TargetDeps } from '../src/lib/terminal-targets'
import { requiredRole } from '../src/lib/roles'
import {
  runLoginChecks, clearLoginCheckCache, classifyLoginError, productionProbe, acceptedIds,
  LOGIN_CHECK_TTL_MS, LOGIN_REFUSED_HOLD_MS, type LoginCheckResult,
} from '../src/lib/terminal-login-check'
import { MemoryApiTokenStore, setApiTokenStore, createApiToken } from '../src/lib/api-tokens'
import { FakeBroker } from './fakes/fake-broker'
import { signIn } from './fakes/app'
import { readableKeyPair } from './ssh-test-keys'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
beforeEach(() => clearLoginCheckCache())

// ── The runner: pool, cache, de-duplication ─────────────────────────────────

test('runLoginChecks: never more than four at once, every id answered once', async () => {
  let active = 0, peak = 0
  const probe = async () => { active++; peak = Math.max(peak, active); await sleep(15); active--; return { state: 'works' as const, reason: 'ok' } }
  const seen: string[] = []
  const ids = Array.from({ length: 11 }, (_, i) => `lxc-${100 + i}`)
  const out = await runLoginChecks([...ids, 'lxc-100'], { probe, onResult: r => seen.push(r.id) })
  assert.equal(peak, 4)
  assert.equal(out.length, 11)
  assert.deepEqual([...seen].sort(), [...ids].sort())
})

test('runLoginChecks: answers kept ten minutes, fresh asks again, a failing probe is "not checked"', async () => {
  let t = 1_000_000, calls = 0
  const now = () => t
  const probe = async (id: string) => { calls++; if (id === 'ssh-bad') throw new Error('boom'); return { state: 'works' as const, reason: 'ok' } }
  await runLoginChecks(['lxc-1', 'ssh-bad'], { probe, now })
  assert.equal(calls, 2)
  const again = await runLoginChecks(['lxc-1', 'ssh-bad'], { probe, now })
  assert.equal(calls, 2, 'served from the cache')
  assert.ok(again.every(r => r.cached))
  assert.equal(again.find(r => r.id === 'ssh-bad')!.state, 'not-checked')
  assert.doesNotMatch(again.find(r => r.id === 'ssh-bad')!.reason, /boom/, 'the error text stays in the log')
  await runLoginChecks(['lxc-1'], { probe, now, fresh: true })
  assert.equal(calls, 3)
  t += LOGIN_CHECK_TTL_MS + 1
  const late = await runLoginChecks(['lxc-1'], { probe, now })
  assert.equal(calls, 4)
  assert.equal(late[0].cached, false)
})

test('runLoginChecks: a refused login is not sent again for a minute, even when asked fresh (fail2ban)', async () => {
  let t = 5_000_000, calls = 0
  const now = () => t
  const probe = async (id: string) => {
    calls++
    return id === 'ssh-wrong'
      ? { state: 'refused' as const, reason: 'refused', fix: 'add-key' as const }
      : { state: 'refused' as const, reason: 'host key changed' }
  }
  await runLoginChecks(['ssh-wrong', 'ssh-moved'], { probe, now })
  assert.equal(calls, 2)
  t += LOGIN_REFUSED_HOLD_MS - 1
  const again = await runLoginChecks(['ssh-wrong', 'ssh-moved'], { probe, now, fresh: true })
  assert.equal(calls, 3, 'only the changed host key (which sends no login) was asked again')
  assert.equal(again.find(r => r.id === 'ssh-wrong')!.cached, true)
  assert.equal(again.find(r => r.id === 'ssh-moved')!.cached, false)
  t += 2
  await runLoginChecks(['ssh-wrong'], { probe, now, fresh: true })
  assert.equal(calls, 4, 'after the hold, fresh asks again')
})

test('runLoginChecks: a host already being checked is not checked twice', async () => {
  let calls = 0
  const probe = async () => { calls++; await sleep(20); return { state: 'works' as const, reason: 'ok' } }
  await Promise.all([runLoginChecks(['lxc-1'], { probe }), runLoginChecks(['lxc-1'], { probe })])
  assert.equal(calls, 1)
})

test('classifyLoginError and acceptedIds', () => {
  assert.deepEqual(classifyLoginError(Object.assign(new Error('All configured authentication methods failed'), { level: 'client-authentication' })).fix, 'add-key')
  assert.equal(classifyLoginError(new Error('Timed out while waiting for handshake')).state, 'no-answer')
  assert.equal(classifyLoginError(new Error('connect ECONNREFUSED 10.20.0.9:22')).state, 'no-answer')
  assert.equal(classifyLoginError(new LoginCheckSkipped('x', 'unpinned')).state, 'not-checked')
  const changed = classifyLoginError(new LoginCheckSkipped('x', 'changed'))
  assert.equal(changed.state, 'refused')
  assert.equal(changed.fix, undefined, 'a changed host key is not fixed by adding a key')
  assert.deepEqual(acceptedIds(['lxc-1', 'node-a', '_shared', 'ssh-box', 'lxc-1', 42, 'nonsense', 'qemu-7']), ['lxc-1', 'ssh-box', 'qemu-7'])
  assert.deepEqual(acceptedIds('lxc-1'), [])
})

// ── Against a real SSH server ────────────────────────────────────────────────

const broker = new FakeBroker()
broker.addUser('owner@example.com', 'owner master password', 'owner')
broker.addUser('op@example.com', 'operator master password', 'operator')
broker.addUser('viewer@example.com', 'viewer master password', 'viewer')

const PW = 'box-password-not-in-any-answer'
let server: any, sshPort = 0, closedPort = 0, hostFp = '', authTried = 0, sessions = 0
let app: FastifyInstance
const auditRows: Array<{ action: string; resource: string; details?: Record<string, unknown> }> = []

const deps: TargetDeps = {
  clusterResources: async () => [
    { type: 'lxc', vmid: 101, node: 'node-a', status: 'stopped', name: 'parked' },
  ],
  guestConfig: async () => ({}),
  manualHosts: async () => [
    { id: 'ssh-box', name: 'box', address: '127.0.0.1', port: sshPort },
    { id: 'ssh-wrong', name: 'wrong', address: '127.0.0.1', port: sshPort },
    { id: 'ssh-gone', name: 'gone', address: '127.0.0.1', port: closedPort },
    { id: 'ssh-none', name: 'none', address: '127.0.0.1', port: sshPort },
  ],
  hostAddresses: async () => ({ 'lxc-101': '127.0.0.1' }),
  pluginConsole: async () => null,
}

async function asOwner<T>(fn: () => Promise<T>): Promise<T> {
  const sid = [...broker.sessions.values()].find(s => s.email === 'owner@example.com')!.sid
  return requestContext.run({ sid, email: 'owner@example.com', role: 'owner' }, fn)
}
const pin = (fp: string) => asOwner(() => setCredential('deck', 'hostkey', `127.0.0.1:${sshPort}`, fp, false))

before(async () => {
  setBroker(broker)
  setAuditSink({ async write(row) { auditRows.push(row) } })
  setCredentialTable({ credential: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) } })
  process.env.ENV_FILE_PATH = '/nonexistent/hyperprox-test.env'
  setTerminalTargetDeps(deps)
  const mod: any = await import('ssh2')
  const { Server, utils } = mod.default ?? mod
  const kp = readableKeyPair(utils)
  hostFp = fingerprintOf(utils.parseKey(kp.public).getPublicSSH())
  server = new Server({ hostKeys: [kp.private] }, (client: any) => {
    client.on('authentication', (ctx: any) => { authTried++; ctx.method === 'password' && ctx.password === PW ? ctx.accept() : ctx.reject() })
    client.on('ready', () => client.on('session', (accept: any) => { sessions++; accept() }))
    client.on('error', () => undefined)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  sshPort = server.address().port
  const net = await import('node:net')
  const s = net.createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); closedPort = (s.address() as any).port; await new Promise(r => s.close(r))

  app = Fastify({ logger: false })
  await registerGate(app)
  await app.register(authRoutes, { prefix: '/api/auth' })
  await app.register(terminalRoutes, { prefix: '/api/terminal' })
  await app.ready()
  await signIn(app, 'owner@example.com', 'owner master password')
  await asOwner(async () => {
    await saveCredential('ssh-box', { username: 'admin', password: PW, port: 22 })
    await saveCredential('ssh-gone', { username: 'admin', password: PW, port: 22 })
    await saveCredential('ssh-wrong', { username: 'admin', password: 'not-it', port: 22 })
  })
})
after(async () => { setAuditSink(null); setTerminalTargetDeps(null); server?.close(); if (isUnlocked()) await lock('manual'); await app.close() })

const probeAll = (ids: string[]) => asOwner(async () => {
  const out: Record<string, LoginCheckResult> = {}
  for (const r of await runLoginChecks(ids, { fresh: true, probe: productionProbe(deps, o => checkLogin({ ...o, timeoutMs: 2000 })) })) out[r.id] = r
  return out
})

test('an unpinned host key: no login is sent, nothing is pinned', async () => {
  await asOwner(() => deleteCredential('deck', 'hostkey', `127.0.0.1:${sshPort}`))
  const before_ = authTried
  const r = await probeAll(['ssh-box'])
  assert.equal(r['ssh-box'].state, 'not-checked')
  assert.match(r['ssh-box'].reason, /not pinned/)
  assert.equal(authTried, before_, 'the server never saw a login')
})

test('works, refused, no answer, not checked: signed in and out, never a session', async () => {
  await pin(hostFp)
  const r = await probeAll(['ssh-box', 'ssh-wrong', 'ssh-gone', 'ssh-none', 'lxc-101'])
  assert.equal(r['ssh-box'].state, 'works')
  assert.equal(r['ssh-wrong'].state, 'refused')
  assert.equal(r['ssh-wrong'].fix, 'add-key')
  assert.equal(r['ssh-gone'].state, 'no-answer')
  assert.equal(r['ssh-none'].state, 'not-checked')
  assert.match(r['ssh-none'].reason, /No saved login/)
  assert.equal(r['lxc-101'].state, 'not-checked')
  assert.match(r['lxc-101'].reason, /stopped/)
  assert.equal(sessions, 0, 'no shell, exec or subsystem was ever opened')
})

test('an address that cannot be worked out: the target\'s own words, never another error\'s text', async () => {
  const leaky: TargetDeps = { ...deps, manualHosts: async () => { throw new Error('connect ECONNREFUSED 10.0.0.5:5432 user=hyperprox') } }
  const out = await asOwner(() => runLoginChecks(['ssh-box'], { fresh: true, probe: productionProbe(leaky) }))
  assert.equal(out[0].state, 'not-checked')
  assert.doesNotMatch(out[0].reason, /ECONNREFUSED|5432|user=/)
  const gone: TargetDeps = { ...deps, manualHosts: async () => [] }
  const out2 = await asOwner(() => runLoginChecks(['ssh-box'], { fresh: true, probe: productionProbe(gone) }))
  assert.match(out2[0].reason, /no longer in the Terminal/)
})

test('a changed host key is refused before any login is sent, and offers no key fix', async () => {
  await pin('SHA256:' + 'A'.repeat(43))
  const before_ = authTried
  const r = await probeAll(['ssh-box'])
  assert.equal(r['ssh-box'].state, 'refused')
  assert.equal(r['ssh-box'].fix, undefined)
  assert.equal(authTried, before_)
  await pin(hostFp)
})

test('the route: operator, streams one line per host, one audit row with counts, no secrets', async () => {
  await pin(hostFp)
  assert.equal(requiredRole('POST', '/api/terminal/login-check'), 'operator')
  const viewer = await signIn(app, 'viewer@example.com', 'viewer master password')
  const denied = await app.inject({ method: 'POST', url: '/api/terminal/login-check', headers: { cookie: viewer.cookie }, payload: { ids: ['ssh-box'] } })
  assert.equal(denied.statusCode, 403)

  const op = await signIn(app, 'op@example.com', 'operator master password')
  auditRows.length = 0
  const res = await app.inject({ method: 'POST', url: '/api/terminal/login-check', headers: { cookie: op.cookie }, payload: { ids: ['ssh-box', 'ssh-wrong', 'node-a', '_shared'], fresh: true } })
  assert.equal(res.statusCode, 200)
  assert.match(String(res.headers['content-type']), /application\/x-ndjson/)
  const lines = res.body.trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(lines[0], { t: 'start', total: 2 }, 'node logins and the shared login are never checked')
  const results = lines.filter(l => l.t === 'result')
  assert.deepEqual(results.map(l => [l.id, l.state]).sort(), [['ssh-box', 'works'], ['ssh-wrong', 'refused']])
  assert.equal(lines.at(-1).t, 'done')
  for (const l of results) assert.deepEqual(Object.keys(l).sort(), ['cached', 'checkedAt', 'id', 'reason', 'state', 't', ...(l.fix ? ['fix'] : [])].sort())
  assert.doesNotMatch(res.body, new RegExp(`${PW}|not-it|admin`), 'no password or username in the answer')

  const rows = auditRows.filter(r => r.action === 'terminal.login-check')
  assert.equal(rows.length, 1, 'one row per run, not one per host')
  assert.equal(rows[0].details?.works, 1)
  assert.equal(rows[0].details?.refused, 1)
  assert.equal(rows[0].details?.hosts, 2)
})

test('the route refuses an API token: nothing is checked, nothing audited', async () => {
  const tokens = new MemoryApiTokenStore()
  setApiTokenStore(tokens)
  try {
    const tok = (await createApiToken({ name: 'bot', role: 'admin' }, 'test', tokens)).token
    auditRows.length = 0
    const before_ = authTried
    const res = await app.inject({ method: 'POST', url: '/api/terminal/login-check', headers: { authorization: `Bearer ${tok}` }, payload: { ids: ['ssh-box'], fresh: true } })
    assert.equal(res.statusCode, 403)
    assert.equal(authTried, before_, 'no login was sent')
    assert.equal(auditRows.filter(r => r.action === 'terminal.login-check').length, 0)
  } finally { setApiTokenStore(null) }
})
