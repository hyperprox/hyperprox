// Deck import routes: admin only, refused to API tokens, audited without secrets, and nothing secret in any reply.
// The gate, the role matrix and the vault-backed stores are the real ones (with the fake vault broker).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { registerGate } from '../src/lib/gate'
import { authRoutes } from '../src/routes/auth'
import { terminalImportRoutes } from '../src/routes/terminal-import'
import { setBroker } from '../src/lib/vault/broker'
import { lock, isUnlocked } from '../src/lib/vault/state'
import { setCredentialTable } from '../src/lib/credentials'
import { requestContext } from '../src/lib/auth'
import { setAuditSink } from '../src/lib/audit'
import { requiredRole } from '../src/lib/roles'
import { MemoryApiTokenStore, setApiTokenStore, createApiToken } from '../src/lib/api-tokens'
import { listManualHosts, saveManualHost } from '../src/lib/terminal-hosts'
import { loadHostSettings, saveHostSettings } from '../src/lib/terminal-host-settings'
import { loadCredentials } from '../src/lib/ssh-broker'
import { loadSessionMeta } from '../src/lib/terminal-session-meta'
import { FakeBroker } from './fakes/fake-broker'
import { signIn } from './fakes/app'

const FIX = join(__dirname, 'fixtures', 'deck-import')
const b64 = (n: string) => readFileSync(join(FIX, n)).toString('base64')
const PASS = 'correct horse'
const SOLAR_PW = 'invented export pw'

const broker = new FakeBroker()
broker.addUser('owner@example.com', 'owner master password', 'owner')
broker.addUser('op@example.com', 'operator master password', 'operator')
let app: FastifyInstance
let owner: { cookie: string }
let ownerSid = ''
const audits: Array<{ action: string; resource: string; details?: Record<string, unknown> }> = []
const bodies: string[] = []

const asOwner = <T>(fn: () => Promise<T>) => requestContext.run({ sid: ownerSid, email: 'owner@example.com', role: 'owner' }, fn)
async function post(url: string, payload: unknown, cookie = owner.cookie) {
  const r = await app.inject({ method: 'POST', url: `/api/terminal/import${url}`, headers: { cookie }, payload: payload as any })
  bodies.push(r.body)
  return r
}

function solarFile(): string {
  const doc = {
    Sessions: [{ Id: 'a1', SessionName: 'Lab/app02', Ip: '10.20.0.71', Port: 22, ConnectionType: 1, CredentialsID: 'c1' }],
    Credentials: [{ Id: 'c1', Username: 'appuser', Password: 'Invented-Solar-Pw-9', PrivateKeyContent: null }],
  }
  const salt = randomBytes(24), iv = randomBytes(24)
  const c = createCipheriv('des-ede3-cbc', pbkdf2Sync(SOLAR_PW, salt, 1000, 24, 'sha1'), iv.subarray(0, 8))
  const body = Buffer.concat([c.update(JSON.stringify(doc)), c.final()])
  return Buffer.from(Buffer.concat([salt, iv, body]).toString('base64')).toString('base64')
}

before(async () => {
  setBroker(broker)
  setCredentialTable({ credential: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) } })
  process.env.ENV_FILE_PATH = '/nonexistent/hyperprox-test.env'
  setAuditSink({ async write(r) { audits.push(r) } })
  setApiTokenStore(new MemoryApiTokenStore())
  app = Fastify({ logger: false })
  await registerGate(app)
  await app.register(authRoutes, { prefix: '/api/auth' })
  await app.register(terminalImportRoutes, { prefix: '/api/terminal/import' })
  await app.ready()
  owner = await signIn(app, 'owner@example.com', 'owner master password')
  ownerSid = [...broker.sessions.values()].find(s => s.email === 'owner@example.com')!.sid
})
after(async () => { setAuditSink(null); setApiTokenStore(null); if (isUnlocked()) await lock('manual'); await app.close() })

test('every import route is admin only', () => {
  for (const p of ['sessions/preview', 'sessions', 'keys/preview', 'keys']) assert.equal(requiredRole('POST', `/api/terminal/import/${p}`), 'admin')
})

test('an operator and an API token are refused', async () => {
  const op = await signIn(app, 'op@example.com', 'operator master password')
  const r = await post('/keys/preview', { files: [{ name: 'a.ppk', content: b64('rsa-v2.ppk') }] }, op.cookie)
  assert.equal(r.statusCode, 403, r.body)
  const { token } = await createApiToken({ name: 'admin-token', role: 'admin' }, 'test')
  for (const url of ['sessions/preview', 'sessions', 'keys/preview', 'keys']) {
    const t = await app.inject({ method: 'POST', url: `/api/terminal/import/${url}`, headers: { authorization: `Bearer ${token}` }, payload: {} })
    assert.equal(t.statusCode, 403, `${url}: ${t.body}`)
  }
})

test('PuTTY sessions: preview marks existing hosts, import saves hosts, settings and folders', async () => {
  await asOwner(() => saveManualHost({ name: 'web01', address: '10.20.0.99', port: 22 }))
  const content = b64('sample.reg')
  const p = await post('/sessions/preview', { fileName: 'putty.reg', content })
  assert.equal(p.statusCode, 200, p.body)
  const d = p.json().data
  assert.equal(d.format, 'putty-reg')
  const web = d.sessions.find((s: any) => s.name === 'web01')
  assert.deepEqual(web.existing, { id: 'ssh-web01', name: 'web01' })
  const db = d.sessions.find((s: any) => s.name === 'db-primary')

  const r = await post('/sessions', { fileName: 'putty.reg', content, keys: [web.key, db.key, 'reg:not-there'] })
  assert.equal(r.statusCode, 200, r.body)
  const out = r.json().data
  assert.deepEqual(out.imported.map((i: any) => i.id), ['ssh-web01', 'ssh-db-primary'])
  assert.deepEqual(out.skipped.map((s: any) => s.key), ['reg:not-there'])
  await asOwner(async () => {
    const hosts = await listManualHosts()
    assert.equal(hosts.find(h => h.id === 'ssh-web01')!.address, '10.20.0.11')
    assert.equal(hosts.find(h => h.id === 'ssh-db-primary')!.port, 2730)
    assert.deepEqual(await loadHostSettings('ssh-db-primary'), { username: 'postgres', charset: 'ISO-8859-1' })
    assert.equal((await loadSessionMeta('owner@example.com')).folders['ssh-db-primary'], 'Prod/Databases')
  })
  const row = audits.find(a => a.action === 'deck.import.sessions')!
  assert.deepEqual(row.details?.hostIds, ['ssh-web01', 'ssh-db-primary'])
  assert.ok(audits.some(a => a.action === 'deck.import.sessions.preview'))
})

test('Solar-PuTTY: password needed, wrong password, then a clean preview', async () => {
  const content = solarFile()
  const none = await post('/sessions/preview', { fileName: 's.dat', content })
  assert.equal(none.statusCode, 400); assert.equal(none.json().code, 'password-required')
  const wrong = await post('/sessions/preview', { fileName: 's.dat', content, password: 'nope' })
  assert.equal(wrong.statusCode, 400); assert.equal(wrong.json().code, 'wrong-password')
  const ok = await post('/sessions/preview', { fileName: 's.dat', content, password: SOLAR_PW })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.deepEqual(ok.json().data.sessions[0], { key: 'solar:a1', name: 'app02', host: '10.20.0.71', port: 22, user: 'appuser', folder: 'Lab' })
})

test('keys: preview, a bad item saves nothing, then import with key sharing', async () => {
  const pv = await post('/keys/preview', { files: [{ name: 'k.ppk', content: b64('ed25519-v3-enc.ppk') }, { name: 'junk.txt', content: Buffer.from('hello').toString('base64') }] })
  assert.equal(pv.statusCode, 200, pv.body)
  const pd = pv.json().data
  assert.equal(pd.keys[0].type, 'ssh-ed25519'); assert.equal(pd.keys[0].encrypted, true)
  assert.equal(pd.errors[0].index, 1)

  const bad = await post('/keys', { items: [
    { name: 'k.ppk', content: b64('ed25519-v3-enc.ppk'), passphrase: PASS, hostIds: ['ssh-web01'], username: 'deploy' },
    { name: 'r.ppk', content: b64('rsa-v3-enc.ppk'), passphrase: 'wrong horse', hostIds: ['ssh-db-primary'] },
  ] })
  assert.equal(bad.statusCode, 400); assert.equal(bad.json().code, 'wrong-passphrase'); assert.equal(bad.json().index, 1)
  assert.deepEqual(await asOwner(() => loadCredentials('ssh-web01')), [])

  const node = await post('/keys', { items: [{ name: 'k.ppk', content: b64('rsa-v2.ppk'), hostIds: ['node-a'], username: 'root' }] })
  assert.equal(node.statusCode, 403)

  await asOwner(() => saveManualHost({ name: 'nouser', address: '10.20.0.81', port: 22 }))
  const nouser = await post('/keys', { items: [{ name: 'k.ppk', content: b64('rsa-v2.ppk'), hostIds: ['ssh-nouser'] }] })
  assert.equal(nouser.statusCode, 400); assert.equal(nouser.json().code, 'username-required')

  await asOwner(() => saveHostSettings('ssh-db-primary', { username: 'postgres', port: 2730 }))
  const ok = await post('/keys', { items: [
    { name: 'k.ppk', content: b64('ed25519-v3-enc.ppk'), passphrase: PASS, hostIds: ['ssh-db-primary', 'ssh-web01'] },
  ] })
  assert.equal(ok.statusCode, 200, ok.body)
  const saved = ok.json().data.saved[0]
  assert.equal(saved.type, 'ssh-ed25519'); assert.deepEqual(saved.hostIds, ['ssh-db-primary', 'ssh-web01'])
  let openssh = ''
  await asOwner(async () => {
    const [cred] = await loadCredentials('ssh-db-primary')
    assert.equal(cred.username, 'postgres'); assert.equal(cred.port, 2730)
    assert.match(cred.privateKey!, /^-----BEGIN OPENSSH PRIVATE KEY-----/)
    openssh = cred.privateKey!
    assert.equal((await loadHostSettings('ssh-web01')).keyFrom, 'ssh-db-primary')
  })

  // Nothing secret in any reply or audit row: not the key in either form, the passphrase or the Solar password.
  const ppk = readFileSync(join(FIX, 'ed25519-v3-enc.ppk'), 'utf8')
  const privLines = ppk.split('\n').slice(ppk.split('\n').findIndex(l => l.startsWith('Private-Lines')) + 1).filter(l => /^[A-Za-z0-9+/=]{16,}$/.test(l))
  const opensshBody = openssh.split('\n').filter(l => l && !l.startsWith('-----'))
  const everything = bodies.join('\n') + JSON.stringify(audits)
  for (const s of [...privLines, ...opensshBody, PASS, SOLAR_PW, 'Invented-Solar-Pw-9']) assert.ok(!everything.includes(s), `leaked: ${s.slice(0, 12)}…`)
  const row = audits.find(a => a.action === 'deck.import.keys')!
  assert.deepEqual((row.details as any).fingerprints, [saved.fingerprint])
  assert.deepEqual((row.details as any).hostIds, ['ssh-db-primary', 'ssh-web01'])
})
