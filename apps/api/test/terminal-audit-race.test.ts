// A tab closed while the session-start audit row is still being written must not leak the SSH connection,
// and keystrokes typed in that window must still reach the host.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'
import websocket from '@fastify/websocket'
import { createRequire } from 'node:module'
import { registerGate } from '../src/lib/gate'
import { authRoutes } from '../src/routes/auth'
import { terminalWsRoutes } from '../src/routes/terminal-ws'
import { setBroker } from '../src/lib/vault/broker'
import { lock, isUnlocked } from '../src/lib/vault/state'
import { setCredentialTable } from '../src/lib/credentials'
import { requestContext } from '../src/lib/auth'
import { saveCredential } from '../src/lib/ssh-broker'
import { setAuditSink } from '../src/lib/audit'
import { setTerminalTargetDeps, type TargetDeps } from '../src/lib/terminal-targets'
import { FakeBroker } from './fakes/fake-broker'
import { signIn } from './fakes/app'
import { readableKeyPair } from './ssh-test-keys'

const WebSocket: any = createRequire(require.resolve('@fastify/websocket'))('ws')
const broker = new FakeBroker()
broker.addUser('owner@example.com', 'owner master password', 'owner')
const PW = 'box-password'
let app: FastifyInstance, server: any, sshPort = 0, base = '', cookie = ''
let release: () => void = () => undefined
let gate: Promise<void> = Promise.resolve()
let startWritten = false, startEntered = false
const typed: string[] = []
const live = new Set<any>()
let serverSideClosed: Promise<void> = Promise.resolve()
let markClosed: () => void = () => undefined

const deps: TargetDeps = {
  clusterResources: async () => [], guestConfig: async () => ({}), hostAddresses: async () => ({}), pluginConsole: async () => null,
  manualHosts: async () => [{ id: 'ssh-box', name: 'box', address: '127.0.0.1', port: sshPort }],
}

before(async () => {
  setBroker(broker)
  setAuditSink({ async write(row) { if (row.action === 'deck.session.start') { startEntered = true; await gate; startWritten = true } } })
  setCredentialTable({ credential: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) } })
  process.env.ENV_FILE_PATH = '/nonexistent/hyperprox-test.env'
  setTerminalTargetDeps(deps)
  const mod: any = await import('ssh2')
  const { Server, utils } = mod.default ?? mod
  const kp = readableKeyPair(utils)
  server = new Server({ hostKeys: [kp.private] }, (client: any) => {
    client.on('authentication', (ctx: any) => { ctx.method === 'password' && ctx.password === PW ? ctx.accept() : ctx.reject() })
    client.on('ready', () => client.on('session', (accept: any) => { const sess = accept(); sess.on('pty', (a: any) => a?.()); sess.on('shell', (acc: any) => {
      const s = acc(); s.on('data', (d: Buffer) => typed.push(d.toString())); s.write('attached\n')
    }) }))
    live.add(client); client.on('close', () => { live.delete(client); markClosed() })
    client.on('error', () => undefined)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  sshPort = server.address().port
  app = Fastify({ logger: false })
  await app.register(websocket); await registerGate(app)
  await app.register(authRoutes, { prefix: '/api/auth' }); await app.register(terminalWsRoutes, { prefix: '/ws/terminal' })
  await app.listen({ port: 0, host: '127.0.0.1' })
  base = `ws://127.0.0.1:${(app.server.address() as any).port}`
  cookie = (await signIn(app, 'owner@example.com', 'owner master password')).cookie
  const sid = [...broker.sessions.values()][0].sid
  await requestContext.run({ sid, email: 'owner@example.com', role: 'owner' }, () => saveCredential('ssh-box', { username: 'admin', password: PW, port: 22 }))
})
after(async () => { release(); for (const c of live) c.end(); setAuditSink(null); setTerminalTargetDeps(null); server?.close(); if (isUnlocked()) await lock('manual'); await app.close() })

function arm() {
  gate = new Promise<void>(r => { release = r }); startWritten = false; startEntered = false; typed.length = 0
  serverSideClosed = new Promise<void>(r => { markClosed = r })
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

test('a tab closed while the start audit is still being written ends the SSH connection', async () => {
  arm()
  const ws = new WebSocket(`${base}/ws/terminal/term?id=ssh-box&tmux=0`, { headers: { cookie } })
  ws.on('error', () => undefined)
  await new Promise<void>(r => ws.once('open', () => r()))
  await sleep(1000)
  assert.ok(startEntered && !startWritten, 'the audit write is pending')
  ws.close()
  const outcome = await Promise.race([serverSideClosed.then(() => 'closed'), sleep(1500).then(() => 'leaked')])
  release()
  assert.equal(outcome, 'closed', 'the SSH connection must not outlive the tab')
})

test('keystrokes typed while the start audit is pending reach the host', async () => {
  arm()
  const ws = new WebSocket(`${base}/ws/terminal/term?id=ssh-box&tmux=0`, { headers: { cookie } })
  ws.on('error', () => undefined)
  await new Promise<void>(r => ws.once('open', () => r()))
  await sleep(1000)
  ws.send(JSON.stringify({ t: 'data', d: 'ls\n' }))
  await sleep(500)
  release()
  assert.ok(typed.join('').includes('ls'), `typed: ${JSON.stringify(typed)}`)
  ws.close()
})
