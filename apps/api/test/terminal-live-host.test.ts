// Deck files, startup command and jump host against REAL SSH hosts. Skipped unless these are set:
//   HPX_LIVE_HOST (target address), HPX_LIVE_JUMP (a second host to jump through), HPX_LIVE_PASSWORD (root password of both).
// Everything is done under a scratch folder on the target and removed afterwards.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'
import websocket from '@fastify/websocket'
import { createRequire } from 'node:module'
import { registerGate } from '../src/lib/gate'
import { authRoutes } from '../src/routes/auth'
import { terminalRoutes } from '../src/routes/terminal'
import { terminalSftpRoutes } from '../src/routes/terminal-sftp'
import { terminalWsRoutes } from '../src/routes/terminal-ws'
import { setBroker } from '../src/lib/vault/broker'
import { lock, isUnlocked } from '../src/lib/vault/state'
import { setCredentialTable } from '../src/lib/credentials'
import { requestContext } from '../src/lib/auth'
import { saveCredential, runCommand } from '../src/lib/ssh-broker'
import { setTerminalTargetDeps, type TargetDeps } from '../src/lib/terminal-targets'
import { saveHostSettings } from '../src/lib/terminal-host-settings'
import { setAuditSink } from '../src/lib/audit'
import { closeAllSftp } from '../src/lib/sftp-session'
import { FakeBroker } from './fakes/fake-broker'
import { signIn } from './fakes/app'

const sh = (command: string) => runCommand({ host: HOST!, port: 22, cred: { username: 'root', password: PW!, port: 22 }, command })
const HOST = process.env.HPX_LIVE_HOST, JUMP = process.env.HPX_LIVE_JUMP, PW = process.env.HPX_LIVE_PASSWORD
const skip = !HOST || !PW
const WebSocket: any = createRequire(require.resolve('@fastify/websocket'))('ws')
const broker = new FakeBroker()
broker.addUser('owner@example.com', 'owner master password', 'owner')
let app: FastifyInstance, base = '', cookie = ''
const rows: any[] = []
const deps: TargetDeps = {
  clusterResources: async () => [], guestConfig: async () => ({}), hostAddresses: async () => ({}), pluginConsole: async () => null,
  manualHosts: async () => [{ id: 'ssh-live', name: 'live', address: HOST!, port: 22 }, ...(JUMP ? [{ id: 'ssh-jump', name: 'jump', address: JUMP, port: 22 }] : [])],
}
const asOwner = <T>(fn: () => Promise<T>) => requestContext.run({ sid: [...broker.sessions.values()][0].sid, email: 'owner@example.com', role: 'owner' }, fn)
const SCRATCH = `/tmp/hpx-live-${process.pid}`

before(async () => {
  if (skip) return
  setBroker(broker); setAuditSink({ async write(r) { rows.push(r) } })
  setCredentialTable({ credential: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) } })
  process.env.ENV_FILE_PATH = '/nonexistent/hyperprox-test.env'
  setTerminalTargetDeps(deps)
  app = Fastify({ logger: false })
  await app.register(websocket); await registerGate(app)
  await app.register(authRoutes, { prefix: '/api/auth' }); await app.register(terminalRoutes, { prefix: '/api/terminal' })
  await app.register(terminalSftpRoutes, { prefix: '/api/terminal/sftp' }); await app.register(terminalWsRoutes, { prefix: '/ws/terminal' })
  await app.listen({ port: 0, host: '127.0.0.1' })
  base = `ws://127.0.0.1:${(app.server.address() as any).port}`
  cookie = (await signIn(app, 'owner@example.com', 'owner master password')).cookie
  await asOwner(async () => {
    await saveCredential('ssh-live', { username: 'root', password: PW!, port: 22 })
    if (JUMP) await saveCredential('ssh-jump', { username: 'root', password: PW!, port: 22 })
  })
})
after(async () => {
  if (skip) return
  await asOwner(() => sh(`rm -rf ${SCRATCH}; tmux kill-server 2>/dev/null; true`).catch(() => undefined))
  closeAllSftp(); setTerminalTargetDeps(null); setAuditSink(null); if (isUnlocked()) await lock('manual'); await app.close()
})

const call = (method: string, url: string, payload?: any, headers: Record<string, string> = {}) =>
  app.inject({ method: method as any, url: `/api/terminal/sftp/ssh-live/${url}`, headers: { cookie, ...headers }, payload })
const upload = (name: string, body: string, q = '', headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: `/api/terminal/sftp/ssh-live/upload?dir=${SCRATCH}&name=${name}${q}`, headers: { cookie, 'content-type': 'application/octet-stream', ...headers }, payload: Buffer.from(body) })
const list = async (path: string) => (await call('GET', `list?path=${encodeURIComponent(path)}`)).json()
const download = async (path: string) => (await call('GET', `download?path=${encodeURIComponent(path)}`)).body
const confirmed = async (method: string, url: string, payload: any) => {
  const first = await call(method, url, payload)
  assert.equal(first.statusCode, 403, first.body); assert.equal(first.json().code, 'confirm_required')
  return call(method, url, payload, { 'x-hyperprox-confirm': first.json().confirm.token })
}

test('live: make a scratch folder, upload, refuse a silent overwrite, replace after confirmation, leave no part file', { skip }, async () => {
  assert.equal((await call('POST', 'mkdir', { path: SCRATCH })).statusCode, 200)
  assert.equal((await upload('a.txt', 'first')).statusCode, 200)
  assert.equal(await download(`${SCRATCH}/a.txt`), 'first')
  const dup = await upload('a.txt', 'second'); assert.equal(dup.statusCode, 409); assert.equal(dup.json().code, 'exists')
  const noTok = await upload('a.txt', 'second', '&overwrite=1'); assert.equal(noTok.statusCode, 403)
  assert.equal(await download(`${SCRATCH}/a.txt`), 'first', 'unchanged without the confirmation')
  const first = await upload('a.txt', 'second', '&overwrite=1')
  const ok = await upload('a.txt', 'second', '&overwrite=1', { 'x-hyperprox-confirm': first.json().confirm.token })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.equal(await download(`${SCRATCH}/a.txt`), 'second')
  const names = (await list(SCRATCH)).data.entries.map((e: any) => e.name)
  assert.deepEqual(names, ['a.txt'], 'no part or old file left behind: ' + names)
  assert.ok(rows.some(r => r.action === 'deck.sftp.upload'))
})

test('live: rename a file freely, a folder only after confirmation; the delete guard holds on a real filesystem', { skip }, async () => {
  assert.equal((await call('POST', 'rename', { from: `${SCRATCH}/a.txt`, to: `${SCRATCH}/b.txt` })).statusCode, 200)
  assert.equal((await call('POST', 'mkdir', { path: `${SCRATCH}/d1` })).statusCode, 200)
  assert.equal((await call('POST', 'mkdir', { path: `${SCRATCH}/d1/inner` })).statusCode, 200)
  assert.equal((await confirmed('POST', 'rename', { from: `${SCRATCH}/d1`, to: `${SCRATCH}/d2` })).statusCode, 200)
  for (const p of ['/', '/etc', '/root', '/tmp', '']) {
    const r = await call('POST', 'delete', { path: p || '/root' }); assert.equal(r.statusCode, 400, `${p}: ${r.body}`)
  }
  // A link to the root is judged by where it leads, and removing the link itself is fine.
  await asOwner(() => sh(`ln -s / ${SCRATCH}/rootlink`))
  const viaLink = await call('POST', 'delete', { path: `${SCRATCH}/rootlink/etc` }); assert.equal(viaLink.statusCode, 400, viaLink.body)
  assert.equal((await confirmed('POST', 'delete', { path: `${SCRATCH}/rootlink` })).statusCode, 200)
  assert.equal((await confirmed('POST', 'delete', { path: `${SCRATCH}/d2` })).statusCode, 200, 'a folder with a folder in it goes')
  assert.deepEqual((await list(SCRATCH)).data.entries.map((e: any) => e.name), ['b.txt'])
  assert.ok(rows.some(r => r.action === 'deck.sftp.delete'))
})

const typedMarker = async (name: string) => (await list(SCRATCH)).data.entries.some((e: any) => e.name === name)
const openPane = async (query: string) => {
  const ws = new WebSocket(`${base}/ws/terminal/term?id=ssh-live&session=livetest&${query}`, { headers: { cookie } })
  const frames: any[] = []; ws.on('message', (m: Buffer) => frames.push(JSON.parse(m.toString()))); ws.on('error', () => undefined)
  for (let i = 0; i < 60 && !frames.some(f => f.t === 'status' && f.state === 'ready'); i++) await new Promise(r => setTimeout(r, 100))
  await new Promise(r => setTimeout(r, 1500)); ws.close(); await new Promise(r => setTimeout(r, 500))
  return frames
}

test('live: the startup command runs in a new tmux session, not when the pane reattaches to it, not on a reconnect', { skip }, async () => {
  await asOwner(() => saveHostSettings('ssh-live', { startup: `touch ${SCRATCH}/started-$(date +%s%N)` }))
  const count = async () => (await list(SCRATCH)).data.entries.filter((e: any) => e.name.startsWith('started-')).length
  const f1 = await openPane('startup=1'); assert.ok(f1.some(f => f.t === 'status' && f.persistent), JSON.stringify(f1.slice(0, 3)))
  assert.equal(await count(), 1, 'a new session ran it')
  await openPane('startup=1'); assert.equal(await count(), 1, 'reattaching a running session did not')
  await asOwner(() => sh('tmux kill-session -t livetest'))
  await openPane('startup=0'); assert.equal(await count(), 1, 'an automatic reconnect did not')
  await asOwner(() => saveHostSettings('ssh-live', {}))
})

test('live: files and a shell are reached through a jump host', { skip: skip || !JUMP }, async () => {
  await asOwner(() => saveHostSettings('ssh-live', { jump: 'ssh-jump' })); closeAllSftp()
  const ls = await list(SCRATCH); assert.deepEqual(ls.data.entries.some((e: any) => e.name === 'b.txt'), true, JSON.stringify(ls).slice(0, 200))
  assert.equal((await upload('via-jump.txt', 'hello')).statusCode, 200)
  assert.equal(await download(`${SCRATCH}/via-jump.txt`), 'hello')
  const sess = await openPane('startup=0'); assert.ok(sess.some(f => f.t === 'status' && f.state === 'ready'), JSON.stringify(sess.slice(0, 4)))
  // A wrong login on the jump host is reported as the jump host's.
  await asOwner(() => saveCredential('ssh-jump', { username: 'root', password: 'wrong-password', port: 22 })); closeAllSftp()
  const bad = await call('GET', `list?path=${SCRATCH}`); assert.equal(bad.statusCode, 401, bad.body); assert.match(bad.json().error, /jump host/)
  await asOwner(() => saveHostSettings('ssh-live', {}))
})
