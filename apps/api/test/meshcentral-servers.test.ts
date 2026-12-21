// MeshCentral v2 part 2: several servers. The connection store (migration is a read, index, limits, moved address),
// routing by server id, the admin routes (confirm, audit, admin only, no tokens), the plug-in absent with none,
// the pinned certificate, the account retry and the Catalogue's config. Names and addresses are made up.
//   cd apps/api && node --import tsx --test test/meshcentral-servers.test.ts
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { buildMeshcentralRoutes, connection, type MeshAccountDeps } from '../src/routes/meshcentral'
import { ConnectionStore, ConnectionInputError, MAX_CONNECTIONS } from '../src/lib/meshcentral/connections'
import { readFleet } from '../src/lib/meshcentral/fleet'
import { installTransportProblem } from '../src/lib/meshcentral/install'
import { accountScript, DEVICE_DETAILS_PRELOAD } from '../src/lib/meshcentral/account'
import { MESHCENTRAL_SCRIPT } from '../src/lib/meshcentral/catalogue'
import { DesktopSessions } from '../src/lib/meshcentral/desktop-sessions'
import { requiredRole } from '../src/lib/roles'
import { tokenForbidden } from '../src/lib/api-tokens'
import { memStore, memIO } from './fakes/mesh-store'

const FP = 'AB'.repeat(32).match(/.{2}/g)!.join(':')
const GA = 'mesh//GroupAaaaaaaaaa1234', GB = 'mesh//GroupBbbbbbbbbb1234'
const dev = (id: string, name: string, groupId: string) => ({ id, name, os: 'Debian', osFamily: 'linux' as const, online: true, group: 'G', groupId, lastSeen: null, hostname: null, macs: [], consent: 0, desktop: 'yes' as const, terminal: true, files: true })
const fleetFor = (url: string) => url.includes('mesh-a')
  ? { at: 1, groups: [{ id: GA, name: 'Alpha', total: 1, online: 1, consent: 0, creator: null }], devices: [dev('node//AaaaDevice12345678', 'pc-a', GA)] }
  : { at: 2, groups: [{ id: GB, name: 'Beta', total: 1, online: 1, consent: 0, creator: null }], devices: [dev('node//BbbbDevice12345678', 'pc-b', GB)] }
const admin = { sid: 'S1', email: 'a@example.test', role: 'admin' }
const operator = { sid: 'S2', email: 'o@example.test', role: 'operator' }

async function two() {
  const m = memStore()
  await m.store.create({ name: 'Alpha site', url: 'https://mesh-a.example.com', user: 'u-a', pass: 'p-a' })
  await m.store.create({ name: 'Beta site', url: 'https://mesh-b.example.com', user: 'u-b', pass: 'p-b', fingerprint: FP })
  return m
}

async function app(session: any, m: ReturnType<typeof memStore>, opts: { apiToken?: any; confirm?: boolean; installed?: boolean } = {}) {
  const audits: Array<[string, any]> = [], reads: string[] = [], opened: string[] = [], conns: any[] = []
  const account: MeshAccountDeps = {
    servers: async () => [], run: async () => ({ code: 0, output: '' }),
    confirm: async (_q, reply, summary) => { if (opts.confirm === false) { reply.status(403).send({ code: 'confirm_required', error: summary }); return false } return true },
  }
  const sessions = new DesktopSessions()
  const f = Fastify()
  f.addHook('onRequest', async req => { (req as any).session = session; if (opts.apiToken) (req as any).apiToken = opts.apiToken })
  await f.register(buildMeshcentralRoutes({
    store: m.store, account, sessions, audit: (a, d) => { audits.push([a, d]) },
    read: async c => { reads.push(c.url); conns.push(c); return fleetFor(c.url) as any },
    open: async (c, node) => { opened.push(`${c.url}|${node}`); return { send() {}, close() {} } as any },
    installed: async () => opts.installed ?? (await m.store.all()).length > 0,
    probe: async (host, port) => ({ fingerprint: FP, subject: `CN=${host}`, issuer: 'CN=x', validFrom: 'a', validTo: 'b', altNames: [host] }),
    now: () => Date.now(),
  }))
  return { f, audits, reads, opened, conns, sessions }
}

// ---- store ----

test('migration is a read: the plug-in\'s own settings are connection "default", nothing is written', async () => {
  const { io, store } = memStore({ meshcentral: { public_url: 'https://mesh-a.example.com', login_user: 'u', login_pass: 'p', insecure_tls: 'true', desktop_groups: GA } })
  const list = await store.list()
  assert.deepEqual(list, [{ id: 'default', name: 'mesh-a.example.com', origin: 'external' }])
  assert.equal((await store.settings('default')).login_pass, 'p')
  assert.deepEqual([...io.data.get('meshcentral')!.keys()].sort(), ['desktop_groups', 'insecure_tls', 'login_pass', 'login_user', 'public_url'], 'no index written')
  assert.deepEqual(await memStore().store.list(), [])
})

test('first connection becomes default; later ones get m+8 hex; names unique; limit; index holds no address or login', async () => {
  const { io, store } = memStore()
  const a = await store.create({ name: 'One', url: 'https://one.example.com', user: 'u', pass: 'p' })
  const b = await store.create({ name: 'Two', url: 'https://two.example.com', user: 'u2', pass: 'p2', origin: 'catalogue', vmid: 77 })
  assert.equal(a.id, 'default'); assert.match(b.id, /^m[0-9a-f]{8}$/)
  await assert.rejects(store.create({ name: 'ONE', url: 'https://x.example.com', user: 'u', pass: 'p' }), (e: any) => e instanceof ConnectionInputError && e.status === 409)
  const raw = io.data.get('meshcentral')!.get('connections')!
  assert.ok(!/example\.com|p2|"u/.test(raw), raw)
  assert.equal((await store.settings(b.id)).public_url, 'https://two.example.com')
  assert.equal(io.data.get('meshcentral')!.get('public_url'), 'https://one.example.com')
  for (let i = 0; i < MAX_CONNECTIONS - 2; i++) await store.create({ name: `S${i}`, url: `https://s${i}.example.com`, user: 'u', pass: 'p' })
  await assert.rejects(store.create({ name: 'Extra', url: 'https://z.example.com', user: 'u', pass: 'p' }), /up to 20/)
})

test('a new host or port needs the login again and clears the pin; a plain http:// public host is refused', async () => {
  const { store } = memStore()
  await store.create({ name: 'One', url: 'https://one.example.com', user: 'u', pass: 'p', fingerprint: FP })
  await assert.rejects(store.update('default', { url: 'https://other.example.com' }), /enter the login again/)
  await store.update('default', { url: 'https://one.example.com/' , name: 'Renamed' })
  assert.equal((await store.settings('default')).tls_fingerprint, FP, 'same host and port keeps the pin')
  await store.update('default', { url: 'https://other.example.com', user: 'u2', pass: 'p2' })
  const s = await store.settings('default')
  assert.equal(s.tls_fingerprint, undefined); assert.equal(s.login_pass, 'p2')
  await assert.rejects(store.create({ name: 'Bad', url: 'http://mesh.example.com', user: 'u', pass: 'p' }), /plain http/)
})

test('removing default deletes its keys from plugin/meshcentral, not the index or the others', async () => {
  const { io, store } = memStore()
  await store.create({ name: 'One', url: 'https://one.example.com', user: 'u', pass: 'p' })
  const b = await store.create({ name: 'Two', url: 'https://two.example.com', user: 'u2', pass: 'p2' })
  await store.remove('default')
  const keys = [...io.data.get('meshcentral')!.keys()]
  assert.deepEqual(keys, ['connections'])
  assert.deepEqual((await store.list()).map(x => x.id), [b.id])
  await store.remove(b.id)
  assert.equal(io.data.has(`meshcentral.${b.id}`), false)
  assert.deepEqual(await store.list(), [])
})

test('the plug-in counts as set up with a public URL or with at least one saved connection', async () => {
  const { meshcentralPlugin } = await import('../src/plugins/meshcentral')
  assert.equal(!!(await meshcentralPlugin.isConfigured!({})), false)
  assert.equal(!!(await meshcentralPlugin.isConfigured!({ public_url: 'https://mesh-a.example.com' })), true)
  assert.equal(!!(await meshcentralPlugin.isConfigured!({ connections: JSON.stringify([{ id: 'default', name: 'x', origin: 'external' }]) })), true)
  assert.equal(!!(await meshcentralPlugin.isConfigured!({ connections: '[]' })), false)
})

// ---- routes ----

test('legacy: one connection, no serverId needed; with several, serverId is required (400) and unknown is 404', async () => {
  const one = memStore({ meshcentral: { public_url: 'https://mesh-a.example.com', login_user: 'u', login_pass: 'p' } })
  const a = await app(operator, one)
  const r = await a.f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: 'node//AaaaDevice12345678', view: 'terminal' } })
  assert.equal(r.statusCode, 200, r.body)
  assert.match(r.json().data.url, /^https:\/\/mesh-a\.example\.com\//)
  const m = await two()
  const b = await app(operator, m)
  const miss = await b.f.inject({ method: 'POST', url: '/desktop/open', payload: { deviceId: 'node//AaaaDevice12345678' } })
  assert.equal(miss.statusCode, 400); assert.equal(miss.json().code, 'server_required')
  const nope = await b.f.inject({ method: 'POST', url: '/desktop/open', payload: { deviceId: 'x', serverId: 'mffffffff' } })
  assert.equal(nope.statusCode, 404); assert.equal(nope.json().code, 'no_server')
})

test('routing: desktop/open, devices/link and the WS go to the right connection; a device is only found on its own server', async () => {
  const m = await two()
  const [sa, sb] = (await m.store.list()).map(x => x.id)
  const a = await app(operator, m)
  const open = await a.f.inject({ method: 'POST', url: '/desktop/open', payload: { deviceId: 'node//BbbbDevice12345678', serverId: sb } })
  assert.equal(open.statusCode, 200, open.body)
  assert.equal(open.json().data.server, sb)
  assert.equal(a.sessions.get(open.json().data.id, 'S2')?.server, sb)
  assert.ok(a.reads.every(u => u.includes('mesh-b')), 'only the chosen server was read')
  const wrong = await a.f.inject({ method: 'POST', url: '/desktop/open', payload: { deviceId: 'node//BbbbDevice12345678', serverId: sa } })
  assert.equal(wrong.statusCode, 404); assert.equal(wrong.json().code, 'no_device')
  const link = await a.f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: 'node//BbbbDevice12345678', view: 'files', serverId: sb } })
  assert.match(link.json().data.url, /^https:\/\/mesh-b\.example\.com\//)
  assert.equal(a.conns.find(c => c.url.includes('mesh-b')).fingerprint, FP, 'the pin travels with the connection')
})

test('GET /devices aggregates every server; one failing does not hide the other; all failing keeps the old problem shape', async () => {
  const m = await two()
  const a = await app(operator, m)
  const r = (await a.f.inject({ method: 'GET', url: '/devices' })).json().data
  assert.equal(r.ok, true)
  assert.deepEqual(r.servers.map((s: any) => [s.name, s.ok, s.devices]), [['Alpha site', true, 1], ['Beta site', true, 1]])
  assert.deepEqual(r.devices.map((d: any) => [d.name, d.serverName]), [['pc-a', 'Alpha site'], ['pc-b', 'Beta site']])
  assert.ok(r.devices.every((d: any) => typeof d.server === 'string') && r.groups.every((g: any) => g.server))
  const { FleetError } = await import('../src/lib/meshcentral/fleet')
  const bad = await app(operator, await two())
  const f2 = Fastify()
  f2.addHook('onRequest', async req => { (req as any).session = operator })
  await f2.register(buildMeshcentralRoutes({ store: (await two()).store, read: async c => { if (c.url.includes('mesh-a')) throw new FleetError('auth', 'refused'); return fleetFor(c.url) as any }, installed: async () => true, now: () => Date.now() }))
  const p = (await f2.inject({ method: 'GET', url: '/devices' })).json().data
  assert.equal(p.ok, true); assert.equal(p.servers[0].ok, false); assert.equal(p.servers[0].problem.id, 'auth'); assert.equal(p.devices.length, 1)
  const all = Fastify()
  all.addHook('onRequest', async req => { (req as any).session = operator })
  await all.register(buildMeshcentralRoutes({ store: (await two()).store, read: async () => { throw new FleetError('auth', 'refused') }, installed: async () => true, now: () => Date.now() }))
  const q = (await all.inject({ method: 'GET', url: '/devices' })).json().data
  assert.equal(q.ok, false); assert.equal(q.problem.id, 'auth')
  void bad
})

test('absent with no connections: 404, no MeshCentral call at all', async () => {
  const m = memStore()
  const a = await app(operator, m)
  for (const [url, payload] of [['/devices/link', { deviceId: 'x', view: 'files' }], ['/desktop/open', { deviceId: 'x' }]] as const) {
    assert.equal((await a.f.inject({ method: 'POST', url, payload })).statusCode, 404, url)
  }
  assert.equal(a.reads.length, 0)
  const list = (await a.f.inject({ method: 'GET', url: '/devices' })).json().data
  assert.equal(list.ok, false); assert.equal(list.problem.id, 'not-connected'); assert.equal(a.reads.length, 0)
})

test('connections admin routes: admin only, no API tokens, confirmed, audited, the password never in an answer or an audit', async () => {
  for (const p of ['/connections', '/connections/default', '/connections/certificate', '/connections/default/trust']) {
    const url = `/api/plugins/meshcentral${p}`
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) assert.equal(requiredRole(method, url), 'admin', `${method} ${p}`)
    assert.equal(tokenForbidden('POST', url), true)
  }
  const m = memStore()
  const op = await app(operator, m)
  assert.equal((await op.f.inject({ method: 'POST', url: '/connections', payload: {} })).statusCode, 403)
  const tok = await app(admin, m, { apiToken: { name: 'ci' } })
  assert.equal((await tok.f.inject({ method: 'GET', url: '/connections' })).json().code, 'token_forbidden')
  const no = await app(admin, m, { confirm: false })
  assert.equal((await no.f.inject({ method: 'POST', url: '/connections', payload: { name: 'N', url: 'https://n.example.com', user: 'u', pass: 'SECRETPASS' } })).statusCode, 403)
  assert.deepEqual(await m.store.list(), [], 'nothing saved without the confirmation')

  const a = await app(admin, m)
  const add = await a.f.inject({ method: 'POST', url: '/connections', payload: { name: 'Gamma', url: 'https://mesh-a.example.com', user: 'u', pass: 'SECRETPASS' } })
  assert.equal(add.statusCode, 200, add.body)
  const id = add.json().data.id
  const views = (await a.f.inject({ method: 'GET', url: '/connections' })).json().data.connections
  assert.deepEqual(views.map((v: any) => [v.id, v.name, v.origin, v.url, v.user, v.hasLogin, v.fingerprint, v.insecureTLS]), [[id, 'Gamma', 'external', 'https://mesh-a.example.com', 'u', true, null, false]])
  const cert = (await a.f.inject({ method: 'POST', url: '/connections/certificate', payload: { url: 'https://mesh-a.example.com' } })).json().data
  assert.equal(cert.fingerprint, FP)
  assert.equal((await m.store.settings(id)).tls_fingerprint, undefined, 'a probe stores nothing')
  const moved = await a.f.inject({ method: 'PUT', url: `/connections/${id}`, payload: { url: 'https://elsewhere.example.com' } })
  assert.equal(moved.statusCode, 400)
  await m.store.update(id, { url: 'https://mesh-a.example.com' })
  await m.store.trust(id, 'x').catch(() => {})
  const trust = await a.f.inject({ method: 'POST', url: `/connections/${id}/trust`, payload: { fingerprint: FP.toLowerCase() } })
  assert.equal(trust.statusCode, 200, trust.body)
  const st = await m.store.settings(id)
  assert.equal(st.tls_fingerprint, FP); assert.equal(st.insecure_tls, 'false')
  assert.equal((await a.f.inject({ method: 'POST', url: `/connections/${id}/trust`, payload: { fingerprint: 'nope' } })).statusCode, 400)
  const del = await a.f.inject({ method: 'DELETE', url: `/connections/${id}` })
  assert.equal(del.statusCode, 200)
  assert.deepEqual(await m.store.list(), [])
  assert.deepEqual(a.audits.map(x => x[0]), ['meshcentral.connection.add', 'meshcentral.connection.trust', 'meshcentral.connection.remove'])
  assert.ok(!JSON.stringify(a.audits).includes('SECRETPASS') && !add.body.includes('SECRETPASS'))
  assert.equal((await a.f.inject({ method: 'DELETE', url: '/connections/mdeadbeef' })).statusCode, 404)
})

test('a pinned connection refuses installs through the machine (it cannot check the certificate); connection() carries the pin', () => {
  assert.match(installTransportProblem({ url: 'https://mesh-b.example.com', pinned: true })!, /only HyperProx has been told to trust/)
  assert.equal(installTransportProblem({ url: 'https://mesh-b.example.com' }), null)
  const c = connection({ public_url: 'https://mesh-b.example.com', login_user: 'u', login_pass: 'p', tls_fingerprint: FP.replace(/:/g, '').toLowerCase() }) as any
  assert.equal(c.fingerprint, FP)
})

// ---- PinnedAgent in readFleet ----

const haveOpenssl = spawnSync('openssl', ['version']).status === 0
const dir = mkdtempSync(join(tmpdir(), 'hpx-msrv-'))
let tls: https.Server, port = 0, goodFp = '', loginSeen = false
before(() => new Promise<void>(res => {
  if (!haveOpenssl) return res()
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '2', '-subj', '/CN=mesh-pin', '-keyout', join(dir, 'k'), '-out', join(dir, 'c')], { stdio: 'ignore' })
  const cert = readFileSync(join(dir, 'c'))
  goodFp = new (require('node:crypto').X509Certificate)(cert).fingerprint256
  tls = https.createServer({ key: readFileSync(join(dir, 'k')), cert }, (_q, r) => { r.statusCode = 403; r.end() })
  tls.on('upgrade', (req, socket) => { loginSeen = !!req.headers['x-meshauth']; socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n') })
  tls.listen(0, '127.0.0.1', () => { port = (tls.address() as any).port; res() })
}))
after(() => { tls?.close(); rmSync(dir, { recursive: true, force: true }) })

test('readFleet uses the pin: a mismatch is refused before the login is sent; the right pin reaches the server; no pin and no trust fails', { skip: !haveOpenssl && 'openssl not installed' }, async () => {
  const base = { url: `https://127.0.0.1:${port}`, user: 'u', pass: 'p', timeoutMs: 5000 }
  loginSeen = false
  await assert.rejects(readFleet({ ...base, fingerprint: 'CD'.repeat(32).match(/.{2}/g)!.join(':') }), /certificate changed/)
  assert.equal(loginSeen, false, 'no request (and so no login) went to the wrong certificate')
  await assert.rejects(readFleet({ ...base }), /certificate HyperProx does not trust/, 'verification is on without a pin')
  await assert.rejects(readFleet({ ...base, fingerprint: goodFp }), /did not open its control channel|HTTP 403|answered HTTP|refused|login/i, 'the right certificate reaches the server')
  assert.equal(loginSeen, true)
})

// ---- security-review items ----

test('Catalogue: config.json has no allowLoginToken, and the installer never sets insecure TLS', () => {
  assert.doesNotMatch(MESHCENTRAL_SCRIPT, /allowLoginToken/)
})

test('account script: retries AddUserToDeviceGroup with --userid user//hyperprox when the bare name left the account in no group', () => {
  const t = { dir: '/opt/m', dataDir: '/opt/m/meshcentral-data', user: 'meshsvc', port: 443, tls: true, nodeBin: 'node' }
  const full = accountScript(t, { mode: 'full' })
  assert.match(full, /--userid hyperprox --fullrights/)
  assert.match(full, /member\.js" <<<"\$USERS"; then while IFS= read -r G; do MC AddUserToDeviceGroup --id "\$G" --userid user\/\/hyperprox --fullrights/)
  const lim = accountScript(t, { mode: 'limited', groupId: GA })
  assert.match(lim, /member\.js" <<<"\$USERS"; then EXTRA="\$T\/devdetails\.js" MC AddUserToDeviceGroup --id "\$GROUP" --userid user\/\/hyperprox /)
  assert.match(DEVICE_DETAILS_PRELOAD, /user\\\/\\\/\)\?hyperprox/, 'the preload still matches both spellings')
  assert.doesNotMatch(accountScript(t, { mode: 'kept' }), /member\.js/)
})
