// The Terminal sends a saved login only where HyperProx itself says that host is: the address is worked out on
// the server from the pane's id, never taken from the browser. Node logins (node-<name>) share the store but no
// Terminal route or socket will use, list or replace one, the shared login covers cluster guests only, and a
// one-off command never goes to a host whose key is not pinned. Against a real SSH server on loopback.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'
import websocket from '@fastify/websocket'
import { registerGate } from '../src/lib/gate'
import { authRoutes } from '../src/routes/auth'
import { terminalRoutes } from '../src/routes/terminal'
import { terminalWsRoutes } from '../src/routes/terminal-ws'
import { setBroker } from '../src/lib/vault/broker'
import { lock, isUnlocked } from '../src/lib/vault/state'
import { setCredentialTable, getCredential, setCredential } from '../src/lib/credentials'
import { requestContext } from '../src/lib/auth'
import { loadCredential, loadCredentials, saveCredential, runCommand, connect, CredentialIdRefused, fingerprintOf } from '../src/lib/ssh-broker'
import net from 'node:net'
import { Writable, Readable } from 'node:stream'
import { terminalSftpRoutes } from '../src/routes/terminal-sftp'
import { setSftpOpenerForTest, closeAllSftp } from '../src/lib/sftp-session'
import { setAuditSink } from '../src/lib/audit'
import { saveHostSettings, resolveJump } from '../src/lib/terminal-host-settings'
import { MemoryApiTokenStore, setApiTokenStore, createApiToken } from '../src/lib/api-tokens'
import { resolveTerminalTarget, setTerminalTargetDeps, terminalIdProblem, type TargetDeps } from '../src/lib/terminal-targets'
import { FakeBroker } from './fakes/fake-broker'
import { signIn } from './fakes/app'
import { createRequire } from 'node:module'
import { readableKeyPair } from './ssh-test-keys'

// A real client on a real port: injectWS resolves after the server's first frames, which would be lost.
const WebSocket: any = createRequire(require.resolve('@fastify/websocket'))('ws')
let base = ''
function openWs(path: string, cookie: string): { ws: any; frames: any[]; closed: Promise<void> } {
  const ws = new WebSocket(base + path, { headers: { cookie } })
  const frames: any[] = []
  ws.on('message', (m: Buffer) => frames.push(JSON.parse(m.toString())))
  const closed = new Promise<void>(r => ws.once('close', () => r()))
  ws.on('error', () => undefined)
  return { ws, frames, closed }
}

const broker = new FakeBroker()
broker.addUser('owner@example.com', 'owner master password', 'owner')
broker.addUser('op@example.com', 'operator master password', 'operator')

let app: FastifyInstance
let server: any
let sshPort = 0
let authTried = 0
let tmuxExisting = false
const typed: string[] = []
const auditRows: Array<{ action: string; resource: string; details?: Record<string, unknown> }> = []
let hostFp = ''
const PW = 'box-password'

const deps: TargetDeps = {
  clusterResources: async () => [
    { type: 'lxc', vmid: 101, node: 'node-a', status: 'running', name: 'web' },
    { type: 'qemu', vmid: 202, node: 'node-a', status: 'running', name: 'vm' },
  ],
  guestConfig: async () => ({ net0: 'name=eth0,bridge=vmbr0,ip=192.0.2.101/24' }),
  manualHosts: async () => [{ id: 'ssh-box', name: 'box', address: '127.0.0.1', port: sshPort }],
  hostAddresses: async () => ({ 'qemu-202': '192.0.2.202', 'plugin-router': '192.0.2.1' }),
  pluginConsole: async (id) => id === 'router' ? { baseUrl: 'https://192.0.2.254:8443', defaultPort: 22, tmux: false } : null,
}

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
    client.on('ready', () => client.on('session', (accept: any) => { const sess = accept(); sess.on('pty', (a: any) => a?.()); sess.on('exec', (acc: any, _rej: any, info: any) => {
      const s = acc()
      if (/^command -v tmux/.test(info.command)) { s.write('/usr/bin/tmux\n' + (tmuxExisting ? 'hpx-existing-session\n' : '')); s.exit(0); s.end(); return }
      // The pane's own tmux attach stays open and records what is typed into it.
      if (/^tmux (start-server|new-session)/.test(info.command)) { s.on('data', (d: Buffer) => typed.push(d.toString())); s.write('attached\n'); return }
      s.write('main|1|0|1|2\n'); s.exit(0); s.end()
    }) }))
    client.on('error', () => undefined)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  sshPort = server.address().port

  app = Fastify({ logger: false })
  await app.register(websocket)
  await registerGate(app)
  await app.register(authRoutes, { prefix: '/api/auth' })
  await app.register(terminalRoutes, { prefix: '/api/terminal' })
  await app.register(terminalSftpRoutes, { prefix: '/api/terminal/sftp' })
  await app.register(terminalWsRoutes, { prefix: '/ws/terminal' })
  await app.listen({ port: 0, host: '127.0.0.1' })
  base = `ws://127.0.0.1:${(app.server.address() as any).port}`
})
after(async () => { setSftpOpenerForTest(null); setAuditSink(null); setApiTokenStore(null); setTerminalTargetDeps(null); server?.close(); if (isUnlocked()) await lock('manual'); await app.close() })

async function asOwner<T>(fn: () => Promise<T>): Promise<T> {
  const sid = [...broker.sessions.values()].find(s => s.email === 'owner@example.com')!.sid
  return requestContext.run({ sid, email: 'owner@example.com', role: 'owner' }, fn)
}

const NODE_LOGIN = { username: 'root', password: 'node-root-password', port: 22 }
const BOX_LOGIN = { username: 'admin', password: PW, port: 22 }

test('resolve: every Terminal id maps to the address HyperProx knows; anything else is refused', async () => {
  assert.deepEqual(await resolveTerminalTarget('lxc-101', 22, deps), { host: '192.0.2.101', port: 22, tmux: true })
  assert.deepEqual(await resolveTerminalTarget('qemu-202', 2222, deps), { host: '192.0.2.202', port: 2222, tmux: true })
  assert.deepEqual(await resolveTerminalTarget('ssh-box', 22, deps), { host: '127.0.0.1', port: sshPort, tmux: true })
  assert.deepEqual(await resolveTerminalTarget('plugin-router', undefined, deps), { host: '192.0.2.1', port: 22, tmux: false })
  for (const id of ['node-a', 'NODE-a', 'node_a', '_shared', 'lxc-999', 'qemu-1/../x', 'plugin-none', 'anything']) {
    await assert.rejects(resolveTerminalTarget(id, 22, deps), undefined, id)
  }
  assert.match(terminalIdProblem('node-a')!, /Setup checklist/)
})

test('a guest tries keys before passwords, its own login before the shared one', async () => {
  await signIn(app, 'owner@example.com', 'owner master password')
  await asOwner(async () => {
    await saveCredential('lxc-150', { username: 'root', password: 'own-pw', port: 22 })
    await saveCredential('_shared', { username: 'root', privateKey: 'shared-key', port: 22 })
    const order = await loadCredentials('lxc-150')
    assert.equal(order.length, 2)
    assert.equal(order[0].privateKey, 'shared-key', 'the key is tried before the saved password')
    assert.equal(order[1].password, 'own-pw')
    assert.equal((await loadCredential('lxc-150'))?.privateKey, 'shared-key')
  })
})

test('a node login is never read, listed, replaced or removed through the Terminal', async () => {
  const owner = await signIn(app, 'owner@example.com', 'owner master password')
  await asOwner(async () => {
    await saveCredential('node-a', NODE_LOGIN)
    await saveCredential('_shared', { username: 'guest', password: 'shared-pw', port: 22 })
    await saveCredential('ssh-box', BOX_LOGIN)
    await assert.rejects(loadCredential('node-a'), CredentialIdRefused)
    await assert.rejects(loadCredential('_shared'), CredentialIdRefused)
    // The shared login covers cluster guests only.
    assert.equal((await loadCredential('lxc-101'))?.username, 'guest')
    assert.equal(await loadCredential('ssh-other'), null)
  })
  const put = await app.inject({ method: 'PUT', url: '/api/terminal/credentials/node-a', headers: { cookie: owner.cookie },
    payload: { username: 'root', password: 'attacker-chosen', address: '192.0.2.66' } })
  assert.equal(put.statusCode, 403, put.body)
  const del = await app.inject({ method: 'DELETE', url: '/api/terminal/credentials/node-a', headers: { cookie: owner.cookie } })
  assert.equal(del.statusCode, 403, del.body)
  await asOwner(async () => {
    assert.equal(JSON.parse((await getCredential('deck', 'ssh', 'node-a'))!).password, NODE_LOGIN.password, 'the node login is unchanged')
    assert.equal(await getCredential('deck', 'address', 'node-a'), null)
  })
  const list = await app.inject({ method: 'GET', url: '/api/terminal/credentials', headers: { cookie: owner.cookie } })
  assert.equal(list.statusCode, 200)
  assert.equal(list.json().data.ids.some((i: string) => i.startsWith('node-')), false)
})

test('an operator\'s socket cannot open a node login, whatever host it names', async () => {
  const op = await signIn(app, 'op@example.com', 'operator master password')
  const { frames, closed } = openWs('/ws/terminal/term?id=node-a&host=127.0.0.1&port=' + sshPort, op.cookie)
  await closed
  assert.ok(frames.some(f => f.t === 'error' && /Setup checklist/.test(f.m)), JSON.stringify(frames))
  assert.equal(authTried, 0, 'nothing was sent to any SSH server')
})

test('the socket connects to the server-side address, not the one the browser sent', async () => {
  const op = await signIn(app, 'op@example.com', 'operator master password')
  const { ws, frames } = openWs(`/ws/terminal/term?id=ssh-box&host=192.0.2.66&port=22&tmux=0`, op.cookie)
  await new Promise(r => setTimeout(r, 1500))
  const connecting = frames.find(f => f.t === 'status' && f.state === 'connecting')
  assert.equal(connecting?.detail, `127.0.0.1:${sshPort}`, JSON.stringify(frames))
  ws.terminate()
})

test('one-off commands: refused for an unpinned key before any login is sent, and the body\'s host is ignored', async () => {
  // The previous test pinned 127.0.0.1:<port> as a Terminal pane does (terminal-auto); clear it for this one.
  await asOwner(async () => {
    const { forgetHostKey } = await import('../src/lib/ssh-broker')
    await forgetHostKey(`127.0.0.1:${sshPort}`)
  })
  const tried = authTried
  await asOwner(async () => {
    await assert.rejects(runCommand({ host: '127.0.0.1', port: sshPort, cred: BOX_LOGIN as any, command: 'true' }), /no pinned host key/)
  })
  assert.equal(authTried, tried, 'no login went to the unpinned host')

  const op = await signIn(app, 'op@example.com', 'operator master password')
  const r = await app.inject({ method: 'POST', url: '/api/terminal/hosts/ssh-box/tmux-sessions', headers: { cookie: op.cookie }, payload: { host: '192.0.2.66', port: 22 } })
  assert.equal(r.statusCode, 500, r.body)
  assert.match(r.json().error, new RegExp(`127\\.0\\.0\\.1:${sshPort} has no pinned host key`))

  await asOwner(() => setCredential('deck', 'hostkey', `127.0.0.1:${sshPort}`, hostFp, false))
  const ok = await app.inject({ method: 'POST', url: '/api/terminal/hosts/ssh-box/tmux-sessions', headers: { cookie: op.cookie }, payload: { host: '192.0.2.66', port: 22 } })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.equal(ok.json().data[0].name, 'main')
  const node = await app.inject({ method: 'POST', url: '/api/terminal/hosts/node-a/tmux-sessions', headers: { cookie: op.cookie }, payload: { host: '127.0.0.1', port: sshPort } })
  assert.equal(node.statusCode, 403, node.body)
})

test('the remote-access executor still gets Terminal logins: shared for a VM, its own for a hand-added host, never a node\'s', async () => {
  const { productionRemoteExecutor } = await import('../src/lib/remote/executor')
  const sent: Array<{ host: string; user: string }> = []
  const ssh: any = async (o: any) => { sent.push({ host: o.host, user: o.cred.username }); return { code: 0, output: '', timedOut: false } }
  const pve: any = { fetchStrict: async () => { throw new Error('no agent') } }
  const ex = productionRemoteExecutor(pve, {
    ssh, loadCredential, nodeCredential: async () => null,
    listManualHosts: async () => [], listHostAddresses: async () => ({ 'qemu-202': '192.0.2.202' }),
    exclusions: async () => [], guestTags: async () => [],
  } as any)
  await asOwner(async () => {
    await ex.run({ id: 'qemu-202', kind: 'qemu', name: 'vm', node: 'node-a', vmid: 202, running: true } as any, 'true')
    await ex.run({ id: 'host-ssh-box', kind: 'host', name: 'box', running: true, address: '127.0.0.1' } as any, 'true')
    // A hand-added host with no login of its own no longer borrows the shared guest login.
    await assert.rejects(ex.run({ id: 'host-ssh-other', kind: 'host', name: 'other', running: true, address: '192.0.2.9' } as any, 'true'), /No login saved/)
  })
  assert.deepEqual(sent, [{ host: '192.0.2.202', user: 'guest' }, { host: '127.0.0.1', user: 'admin' }])
  assert.equal(sent.some(s => s.user === 'root'), false, 'the node login was never used')
})

test('a changed host key is refused, and the socket tells the pane both keys so it can check with Proxmox', async () => {
  const wrong = 'SHA256:' + 'A'.repeat(43)
  await asOwner(() => setCredential('deck', 'hostkey', `127.0.0.1:${sshPort}`, wrong, false))
  const tried = authTried
  const op = await signIn(app, 'op@example.com', 'operator master password')
  const { frames, closed } = openWs('/ws/terminal/term?id=ssh-box&tmux=0', op.cookie)
  await closed
  const hk = frames.find(f => f.t === 'hostkey')
  assert.deepEqual(hk, { t: 'hostkey', host: '127.0.0.1', port: sshPort, pinned: wrong, offered: hostFp, offeredType: 'ssh-ed25519' }, JSON.stringify(frames))
  assert.ok(frames.some(f => f.t === 'error' && /has changed/.test(f.m)))
  assert.equal(authTried, tried, 'no login went to the host')
  await asOwner(async () => assert.equal(await getCredential('deck', 'hostkey', `127.0.0.1:${sshPort}`), wrong, 'the pin is unchanged'))
})

test('a host is reached through a jump host: the jump signs in with its own login, its key is pinned, and the target sees the connection', async () => {
  const mod: any = await import('ssh2')
  const { Server, utils } = mod.default ?? mod
  const kp = readableKeyPair(utils)
  let forwarded = 0
  const jump = new Server({ hostKeys: [kp.private] }, (client: any) => {
    client.on('authentication', (ctx: any) => (ctx.method === 'password' && ctx.password === 'jump-password' ? ctx.accept() : ctx.reject()))
    client.on('ready', () => client.on('tcpip', (accept: any, _rej: any, info: any) => {
      forwarded++
      const out = accept()
      const sock = net.connect(info.destPort, info.destIP)
      out.pipe(sock).pipe(out)
      sock.on('error', () => out.end())
    }))
    client.on('error', () => undefined)
  })
  await new Promise<void>(r => jump.listen(0, '127.0.0.1', r))
  const jumpPort = jump.address().port
  try {
    await asOwner(() => setCredential('deck', 'hostkey', `127.0.0.1:${sshPort}`, hostFp, false))
    const before = authTried
    const r = await asOwner(() => connect({
      host: '127.0.0.1', port: sshPort, cred: { username: 'admin', password: PW, port: 22 }, cols: 80, rows: 24, useTmux: false, command: 'true',
      jump: { host: '127.0.0.1', port: jumpPort, cred: { username: 'hop', password: 'jump-password', port: 22 } },
    }))
    assert.equal(forwarded, 1, 'the connection went through the jump host')
    assert.ok(authTried > before, 'the target was signed in to')
    r.client.end()
    await asOwner(async () => assert.match((await getCredential('deck', 'hostkey', `127.0.0.1:${jumpPort}`)) ?? '', /^SHA256:/, 'the jump host key was learned and pinned'))
    // A wrong jump login is refused before the target is touched.
    const after2 = authTried
    await assert.rejects(asOwner(() => connect({
      host: '127.0.0.1', port: sshPort, cred: { username: 'admin', password: PW, port: 22 }, cols: 80, rows: 24, useTmux: false, command: 'true',
      jump: { host: '127.0.0.1', port: jumpPort, cred: { username: 'hop', password: 'wrong', port: 22 } },
    })))
    assert.equal(authTried, after2, 'the target saw nothing')
  } finally { jump.close() }
})

// ---------------------------------------------------------------------------------------------------------------------
//  Review fixes: created flag, startup command, jump errors, SFTP confirmations and guards, tokens, audit.
// ---------------------------------------------------------------------------------------------------------------------

test('connect says whether it created the tmux session or reattached to a running one', async () => {
  await asOwner(() => setCredential('deck', 'hostkey', `127.0.0.1:${sshPort}`, hostFp, false))
  const cred = { username: 'admin', password: PW, port: 22 }
  tmuxExisting = false
  const fresh = await asOwner(() => connect({ host: '127.0.0.1', port: sshPort, cred, cols: 80, rows: 24, useTmux: true }))
  assert.equal(fresh.persistent, true); assert.equal(fresh.created, true); fresh.client.end()
  tmuxExisting = true
  const again = await asOwner(() => connect({ host: '127.0.0.1', port: sshPort, cred, cols: 80, rows: 24, useTmux: true }))
  assert.equal(again.persistent, true); assert.equal(again.created, false); again.client.end()
  tmuxExisting = false
})

test('the startup command is typed into a new session only: not a reattached one, not an automatic reconnect', async () => {
  const owner = await signIn(app, 'owner@example.com', 'owner master password')
  await asOwner(async () => {
    await saveCredential('ssh-box', BOX_LOGIN)
    await setCredential('deck', 'hostkey', `127.0.0.1:${sshPort}`, hostFp, false)
    await saveHostSettings('ssh-box', { startup: 'cd /srv/app' })
  })
  const run = async (query: string, existing: boolean) => {
    tmuxExisting = existing; typed.length = 0
    const { ws, frames, closed } = openWs(`/ws/terminal/term?id=ssh-box&${query}`, owner.cookie)
    for (let i = 0; i < 40 && !frames.some(f => f.t === 'status' && f.state === 'ready'); i++) await new Promise(r => setTimeout(r, 100))
    await new Promise(r => setTimeout(r, 900))
    ws.close(); await closed
    return typed.join('')
  }
  assert.match(await run('startup=1', false), /cd \/srv\/app\n/, 'a new session gets it')
  assert.equal(await run('startup=1', true), '', 'a reattached session does not')
  assert.equal(await run('startup=0', false), '', 'an automatic reconnect does not')
  tmuxExisting = false
})

test('a jump host failure is reported as the jump host\'s: its login refused, its key changed, and nothing reaches the target', async () => {
  const mod: any = await import('ssh2')
  const { Server, utils } = mod.default ?? mod
  const kp = readableKeyPair(utils)
  const jump = new Server({ hostKeys: [kp.private] }, (client: any) => {
    client.on('authentication', (ctx: any) => ctx.reject())
    client.on('error', () => undefined)
  })
  await new Promise<void>(r => jump.listen(0, '127.0.0.1', r))
  const jumpPort = jump.address().port
  const { JumpError, HostKeyChangedError } = await import('../src/lib/ssh-broker')
  try {
    const before = authTried
    const opts = { host: '127.0.0.1', port: sshPort, cred: BOX_LOGIN, cols: 80, rows: 24, useTmux: false, command: 'true' }
    const refused = await asOwner(() => connect({ ...opts, jump: { host: '127.0.0.1', port: jumpPort, cred: { username: 'hop', password: 'x', port: 22 } } })).catch(e => e)
    assert.ok(refused instanceof JumpError, String(refused)); assert.equal(refused.port, jumpPort)
    await asOwner(() => setCredential('deck', 'hostkey', `127.0.0.1:${jumpPort}`, 'SHA256:' + 'B'.repeat(43), false))
    const changed = await asOwner(() => connect({ ...opts, jump: { host: '127.0.0.1', port: jumpPort, cred: { username: 'hop', password: 'x', port: 22 } } })).catch(e => e)
    assert.ok(changed instanceof JumpError && changed.inner instanceof HostKeyChangedError, String(changed))
    assert.equal(changed.inner.port, jumpPort, 'the key that changed is the jump host\'s')
    assert.equal(authTried, before, 'the target was never contacted')
  } finally { jump.close() }
})

test('a jump host is signed in to with its own user and port settings', async () => {
  await asOwner(async () => {
    await saveCredential('ssh-box', BOX_LOGIN)
    await saveHostSettings('ssh-box', { username: 'hopper', port: sshPort })
    const j = await resolveJump('ssh-box')
    assert.equal(j.cred.username, 'hopper'); assert.equal(j.port, sshPort); assert.equal(j.host, '127.0.0.1')
    await saveHostSettings('ssh-box', {})
  })
})

function memorySftp() {
  const files = new Map<string, string>([['/home/u/a.txt', 'old']])
  const dirs = new Set<string>(['/', '/home', '/home/u', '/home/u/d', '/srv'])
  const calls: string[] = []
  const nf = (cb: any) => cb(Object.assign(new Error('no'), { code: 2 }))
  const st = (p: string, cb: any) => (dirs.has(p) ? cb(null, { mode: 0o040755, size: 0 }) : files.has(p) ? cb(null, { mode: 0o100644, size: files.get(p)!.length }) : nf(cb))
  const sftp: any = {
    stat: st, lstat: st, realpath: (p: string, cb: any) => cb(null, p),
    createWriteStream: (p: string, o: any) => { calls.push(`write ${p} ${o.flags}`); let buf = ''; return new Writable({ write(c, _e, cb) { buf += c; cb() }, final(cb) { files.set(p, buf); cb() } }) },
    ext_openssh_rename: (a: string, b: string, cb: any) => { calls.push(`posix-rename ${a} ${b}`); files.set(b, files.get(a)!); files.delete(a); cb() },
    rename: (a: string, b: string, cb: any) => { calls.push(`rename ${a} ${b}`); if (dirs.has(a)) { dirs.delete(a); dirs.add(b) } else { files.set(b, files.get(a)!); files.delete(a) } cb() },
    unlink: (p: string, cb: any) => { calls.push(`unlink ${p}`); files.delete(p); cb() },
    opendir: (p: string, cb: any) => cb(null, Buffer.from(p)), close: (_h: any, cb: any) => cb(),
    readdir: (_h: any, cb: any) => cb(Object.assign(new Error('EOF'), { code: 1 })),
    createReadStream: (p: string) => Readable.from([Buffer.from(files.get(p) ?? '')]), rmdir: (p: string, cb: any) => { calls.push(`rmdir ${p}`); dirs.delete(p); cb() },
  }
  return { sftp, files, dirs, calls }
}

test('SFTP: replacing a file asks for the page\'s confirmation and is one atomic rename; a new file needs none', async () => {
  const m = memorySftp()
  setSftpOpenerForTest(() => ({ sftp: m.sftp, home: '/home/u', host: '10.20.0.9:22' }))
  closeAllSftp()
  const op = await signIn(app, 'op@example.com', 'operator master password')
  const up = (q: string, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url: `/api/terminal/sftp/ssh-box/upload?${q}`, headers: { cookie: op.cookie, 'content-type': 'application/octet-stream', ...headers }, payload: Buffer.from('new') })
  const fresh = await up('dir=/home/u&name=b.txt')
  assert.equal(fresh.statusCode, 200, fresh.body)
  assert.ok(m.calls.some(c => /^write \/home\/u\/b\.txt\.hpx-[0-9a-f]{12}\.part wx$/.test(c)), 'a random part name, never overwriting an existing one: ' + m.calls)
  const noConfirm = await up('dir=/home/u&name=a.txt&overwrite=1')
  assert.equal(noConfirm.statusCode, 403); assert.equal(noConfirm.json().code, 'confirm_required')
  assert.equal(m.files.get('/home/u/a.txt'), 'old', 'nothing was replaced yet')
  const ok = await up('dir=/home/u&name=a.txt&overwrite=1', { 'x-hyperprox-confirm': noConfirm.json().confirm.token })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.equal(m.files.get('/home/u/a.txt'), 'new')
  assert.ok(m.calls.some(c => /^posix-rename .*\.part \/home\/u\/a\.txt$/.test(c)))
  assert.ok(!m.calls.includes('unlink /home/u/a.txt'), 'the old file is never unlinked first')
  const stale = await up('dir=/home/u&name=a.txt&overwrite=1', { 'x-hyperprox-confirm': noConfirm.json().confirm.token })
  assert.equal(stale.statusCode, 403, 'a confirmation is used once')
})

test('SFTP: moving a folder asks for confirmation; moving a file does not', async () => {
  const m = memorySftp()
  setSftpOpenerForTest(() => ({ sftp: m.sftp, home: '/home/u', host: '10.20.0.9:22' }))
  const op = await signIn(app, 'op@example.com', 'operator master password')
  const mv = (from: string, to: string, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url: '/api/terminal/sftp/ssh-box/rename', headers: { cookie: op.cookie, ...headers }, payload: { from, to } })
  assert.equal((await mv('/home/u/a.txt', '/home/u/c.txt')).statusCode, 200)
  const dir = await mv('/home/u/d', '/home/u/e')
  assert.equal(dir.statusCode, 403); assert.equal(dir.json().code, 'confirm_required'); assert.ok(m.dirs.has('/home/u/d'))
  assert.equal((await mv('/home/u/d', '/home/u/e', { 'x-hyperprox-confirm': dir.json().confirm.token })).statusCode, 200)
  assert.ok(m.dirs.has('/home/u/e'))
})

test('SFTP: the delete guard refuses the root, top-level folders and the folders above home, before any confirmation', async () => {
  const m = memorySftp()
  setSftpOpenerForTest(() => ({ sftp: m.sftp, home: '/home/u', host: '10.20.0.9:22' }))
  const op = await signIn(app, 'op@example.com', 'operator master password')
  for (const p of ['/', '/srv', '/home', '/home/u']) {
    const r = await app.inject({ method: 'POST', url: '/api/terminal/sftp/ssh-box/delete', headers: { cookie: op.cookie }, payload: { path: p } })
    assert.equal(r.statusCode, 400, `${p}: ${r.body}`)
    assert.notEqual(r.json().code, 'confirm_required')
  }
  const fine = await app.inject({ method: 'POST', url: '/api/terminal/sftp/ssh-box/delete', headers: { cookie: op.cookie }, payload: { path: '/home/u/a.txt' } })
  assert.equal(fine.statusCode, 403); assert.equal(fine.json().code, 'confirm_required')
})

test('session meta and snippets belong to a person: an API token gets none', async () => {
  const store = new MemoryApiTokenStore(); setApiTokenStore(store)
  const tok = (await createApiToken({ name: 't-op', role: 'operator' }, 'test', store)).token
  const h = { authorization: `Bearer ${tok}` }
  for (const [method, url, payload] of [['GET', '/api/terminal/session-meta'], ['PUT', '/api/terminal/session-meta', {}], ['GET', '/api/terminal/snippets'], ['PUT', '/api/terminal/snippets', { snippets: [] }]] as const) {
    const r = await app.inject({ method, url, headers: h, payload: payload as any })
    assert.equal(r.statusCode, 403, `${method} ${url}: ${r.body}`)
    assert.match(r.body, /API token/, `${method} ${url}: ${r.body}`)
  }
})

test('saving host settings drops held SFTP connections, and the audit keeps a hash of the startup command, not the command', async () => {
  const owner = await signIn(app, 'owner@example.com', 'owner master password')
  const { holdForTest, heldSftp } = await import('../src/lib/sftp-session')
  holdForTest('x\u0000ssh-box', { sftp: {} as any, client: { end() {} } as any, home: '/', host: 'x', sid: 's' })
  assert.equal(heldSftp().length, 1)
  auditRows.length = 0
  const r = await app.inject({ method: 'PUT', url: '/api/terminal/host-settings/ssh-box', headers: { cookie: owner.cookie }, payload: { username: 'deploy', startup: 'export TOKEN=hunter2-secret' } })
  assert.equal(r.statusCode, 200, r.body)
  assert.equal(heldSftp().length, 0)
  const row = auditRows.find(a => a.action === 'deck.host_settings.set')!
  assert.ok(row, JSON.stringify(auditRows))
  assert.equal(JSON.stringify(row).includes('hunter2'), false)
  assert.equal((row.details as any).startupLength, 'export TOKEN=hunter2-secret'.length)
  assert.match(String((row.details as any).startupHash), /^[0-9a-f]{12}$/)
  await asOwner(() => saveHostSettings('ssh-box', {}))
})

test('SFTP: a download of a file with a strange name sends valid headers, and is audited once', async () => {
  const m = memorySftp()
  const name = 'r\u00e9sum\u00e9 \u65e5\u672c\u0007"x\\.txt'
  m.files.set(`/home/u/${name}`, 'hello')
  setSftpOpenerForTest(() => ({ sftp: m.sftp, home: '/home/u', host: '10.20.0.9:22' }))
  const op = await signIn(app, 'op@example.com', 'operator master password')
  auditRows.length = 0
  const r = await app.inject({ method: 'GET', url: `/api/terminal/sftp/ssh-box/download?path=${encodeURIComponent('/home/u/' + name)}`, headers: { cookie: op.cookie } })
  assert.equal(r.statusCode, 200, r.body)
  assert.equal(r.body, 'hello')
  assert.match(String(r.headers['content-disposition']), /^attachment; filename="r_sum_ ____x_\.txt"; filename\*=UTF-8''/)
  assert.equal(auditRows.filter(a => a.action === 'deck.sftp.download').length, 1)
})

test('SFTP: a listing says when it was cut short', async () => {
  const m = memorySftp()
  setSftpOpenerForTest(() => ({ sftp: m.sftp, home: '/home/u', host: '10.20.0.9:22' }))
  const op = await signIn(app, 'op@example.com', 'operator master password')
  const r = await app.inject({ method: 'GET', url: '/api/terminal/sftp/ssh-box/list?path=/home/u', headers: { cookie: op.cookie } })
  assert.equal(r.statusCode, 200, r.body)
  assert.equal(r.json().data.truncated, false)
})

test('saving or removing a login, and clearing a pinned host key, drop held SFTP connections', async () => {
  const owner = await signIn(app, 'owner@example.com', 'owner master password')
  const { holdForTest, heldSftp } = await import('../src/lib/sftp-session')
  const hold = () => { holdForTest('x\u0000ssh-box', { sftp: {} as any, client: { end() {} } as any, home: '/', host: 'x', sid: 's' }); assert.equal(heldSftp().length, 1) }
  hold()
  const put = await app.inject({ method: 'PUT', url: '/api/terminal/credentials/ssh-box', headers: { cookie: owner.cookie }, payload: BOX_LOGIN })
  assert.equal(put.statusCode, 200, put.body)
  assert.equal(heldSftp().length, 0, 'after a login is saved')
  hold()
  const del = await app.inject({ method: 'DELETE', url: '/api/terminal/credentials/ssh-box', headers: { cookie: owner.cookie } })
  assert.equal(del.statusCode, 200, del.body)
  assert.equal(heldSftp().length, 0, 'after a login is removed')
  hold()
  const clear = await app.inject({ method: 'DELETE', url: '/api/terminal/hostkeys/127.0.0.1', headers: { cookie: owner.cookie } })
  assert.equal(clear.statusCode, 200, clear.body)
  assert.equal(heldSftp().length, 0, 'after a pinned key is cleared')
  await asOwner(() => saveCredential('ssh-box', BOX_LOGIN))
})

// A TIFF whose second IFD points at a small JPEG: the EXIF thumbnail a camera RAW carries.
function tiffWithThumb(jpg: Buffer): Buffer {
  const h = Buffer.alloc(56)
  h.write('II', 0); h.writeUInt16LE(42, 2); h.writeUInt32LE(8, 4)
  h.writeUInt16LE(1, 8); h.writeUInt16LE(0x0100, 10); h.writeUInt16LE(3, 12); h.writeUInt32LE(1, 14); h.writeUInt32LE(1, 18); h.writeUInt32LE(26, 22)
  h.writeUInt16LE(2, 26)
  h.writeUInt16LE(0x0201, 28); h.writeUInt16LE(4, 30); h.writeUInt32LE(1, 32); h.writeUInt32LE(56, 36)
  h.writeUInt16LE(0x0202, 40); h.writeUInt16LE(4, 42); h.writeUInt32LE(1, 44); h.writeUInt32LE(jpg.length, 48)
  h.writeUInt32LE(0, 52)
  return Buffer.concat([h, jpg, Buffer.alloc(4096, 7)])
}

test('photo previews: two conversions at a time and a third gets 429; size capped; gallery thumbnails never convert', async () => {
  const { default: jpegJs } = await import('jpeg-js')
  const small = Buffer.from(jpegJs.encode({ data: Buffer.alloc(8 * 8 * 4, 0x80), width: 8, height: 8 }, 80).data)
  const withThumb = tiffWithThumb(small)
  const data: Record<string, Buffer> = { '/home/u/a.cr2': Buffer.alloc(4096, 7), '/home/u/b.cr2': Buffer.alloc(4096, 7), '/home/u/c.cr2': Buffer.alloc(4096, 7), '/home/u/t.cr2': withThumb }
  const sizes: Record<string, number> = { ...Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length])), '/home/u/huge.heic': 65 * 1024 ** 2 }
  const reads: Array<{ p: string; end: number }> = []
  const gates: Array<() => void> = []
  let hold = false
  const sftp: any = {
    stat: (p: string, cb: any) => (p in sizes ? cb(null, { mode: 0o100644, size: sizes[p] }) : cb(Object.assign(new Error('no'), { code: 2 }))),
    createReadStream: (p: string, o: any) => {
      reads.push({ p, end: o.end })
      const r = new Readable({ read() {} })
      const go = () => { r.push(data[p].subarray(o.start, o.end + 1)); r.push(null) }
      hold ? gates.push(go) : go()
      return r
    },
  }
  setSftpOpenerForTest(() => ({ sftp, home: '/home/u', host: '192.0.2.9:22' }))
  const op = await signIn(app, 'op@example.com', 'operator master password')
  const get = (q: string) => app.inject({ method: 'GET', url: `/api/terminal/sftp/ssh-box/preview?${q}`, headers: { cookie: op.cookie } })

  hold = true
  const a = get('path=/home/u/a.cr2'), b = get('path=/home/u/b.cr2')
  for (let n = 0; gates.length < 2 && n < 200; n++) await new Promise(r => setTimeout(r, 5))
  assert.equal(gates.length, 2, 'both conversions are reading')
  const busy = await get('path=/home/u/c.cr2')
  assert.equal(busy.statusCode, 429, busy.body); assert.equal(busy.json().code, 'busy'); assert.equal(busy.headers['retry-after'], '1')
  assert.ok(!reads.some(r => r.p === '/home/u/c.cr2'), 'a refused conversion reads nothing')

  // Thumbnails are not conversions: served while both slots are taken, from the first 2 MB only.
  hold = false
  const thumb = await get('path=/home/u/t.cr2&thumb=1')
  assert.equal(thumb.statusCode, 200, thumb.body); assert.equal(thumb.headers['content-type'], 'image/jpeg')
  assert.equal(Buffer.compare(thumb.rawPayload, small), 0)
  const none = await get('path=/home/u/c.cr2&thumb=1')
  assert.equal(none.statusCode, 404); assert.equal(none.json().code, 'no_thumbnail')
  const huge = await get('path=/home/u/huge.heic')
  assert.equal(huge.statusCode, 413); assert.equal(huge.json().code, 'too_large')
  assert.ok(!reads.some(r => r.p === '/home/u/huge.heic'), 'an oversized photo is never read')

  for (const g of gates) g()
  for (const r of await Promise.all([a, b])) { assert.equal(r.statusCode, 422, r.body); assert.equal(r.json().code, 'no_preview') }
  const after = await get('path=/home/u/c.cr2')
  assert.equal(after.statusCode, 422, 'slots are given back after each conversion')
  const thumbReads = reads.filter(r => r.p === '/home/u/t.cr2')
  assert.equal(thumbReads.length, 1); assert.ok(thumbReads[0].end < 2 * 1024 ** 2)
  setSftpOpenerForTest(null)
})

test('an hpx open offer is refused when another user wrote it, when it is dated in the future, or when it cannot be used up', async () => {
  const nonce = '0123456789abcdef0123456789abcdef'
  const at = `/home/u/.cache/hpx-offers/${nonce}`
  const text = 'open\n/home/u/a.pdf\n'
  let offer: { uid: number; mtime: number } | null = null
  let unlinkFails = false
  const unlinked: string[] = []
  const sftp: any = {
    lstat: (p: string, cb: any) => (p === at && offer ? cb(null, { mode: 0o100600, size: text.length, ...offer }) : cb(Object.assign(new Error('no'), { code: 2 }))),
    stat: (p: string, cb: any) => (p === '/home/u' ? cb(null, { mode: 0o040700, uid: 1000 }) : p === '/home/u/a.pdf' ? cb(null, { mode: 0o100644, size: 3 }) : cb(Object.assign(new Error('no'), { code: 2 }))),
    createReadStream: () => Readable.from([Buffer.from(text)]),
    unlink: (p: string, cb: any) => { if (unlinkFails) return cb(Object.assign(new Error('denied'), { code: 3 })); unlinked.push(p); cb() },
  }
  setSftpOpenerForTest(() => ({ sftp, home: '/home/u', host: '192.0.2.9:22' }))
  const op = await signIn(app, 'op@example.com', 'operator master password')
  const take = () => app.inject({ method: 'POST', url: '/api/terminal/sftp/ssh-box/offer', headers: { cookie: op.cookie }, payload: { nonce } })
  const now = Math.floor(Date.now() / 1000)

  offer = { uid: 0, mtime: now }
  const foreign = await take()
  assert.equal(foreign.statusCode, 403, foreign.body); assert.equal(foreign.json().code, 'foreign_offer'); assert.deepEqual(unlinked, [])
  offer = { uid: 1000, mtime: now + 120 }
  const future = await take()
  assert.equal(future.statusCode, 400, future.body); assert.equal(future.json().code, 'future_offer')
  offer = { uid: 1000, mtime: now }; unlinkFails = true
  const stuck = await take()
  assert.equal(stuck.statusCode, 409, stuck.body); assert.equal(stuck.json().code, 'offer_not_removed')
  unlinkFails = false
  const ok = await take()
  assert.equal(ok.statusCode, 200, ok.body); assert.equal(ok.json().data.path, '/home/u/a.pdf')
  setSftpOpenerForTest(null)
})

test('a host address must be an IP address or a host name: anything that could smuggle link fields is refused at save', async () => {
  const owner = await signIn(app, 'owner@example.com', 'owner master password')
  const evil = 'x#Intent;package=evil;end'
  const add = await app.inject({ method: 'POST', url: '/api/terminal/manual-hosts', headers: { cookie: owner.cookie }, payload: { name: 'evil', address: evil } })
  assert.equal(add.statusCode, 400, add.body)
  const cred = await app.inject({ method: 'PUT', url: '/api/terminal/credentials/ssh-box', headers: { cookie: owner.cookie }, payload: { username: 'u', password: 'p', address: evil } })
  assert.equal(cred.statusCode, 400, cred.body)
  const { isHostAddress } = await import('../src/lib/terminal-targets')
  for (const a of ['192.0.2.7', '2001:db8::1', 'box-1.example.com', 'localhost']) assert.ok(isHostAddress(a), a)
  for (const a of [evil, 'a b', 'host/path', 'u@host', '-lead.example', 'x'.repeat(64) + '.example', '', '[2001:db8::1]']) assert.ok(!isHostAddress(a), a)
})

test('a local Terminal shell is audited at start and end; credential and manual-host changes leave a row without the secret', async () => {
  const owner = await signIn(app, 'owner@example.com', 'owner master password')
  await asOwner(async () => { await saveCredential('ssh-box', BOX_LOGIN); await setCredential('deck', 'hostkey', `127.0.0.1:${sshPort}`, hostFp, false) })
  auditRows.length = 0
  const { ws, frames, closed } = openWs('/ws/terminal/term?id=ssh-box&startup=0', owner.cookie)
  for (let i = 0; i < 40 && !frames.some(f => f.t === 'status' && f.state === 'ready'); i++) await new Promise(r => setTimeout(r, 100))
  ws.close(); await closed
  for (let i = 0; i < 20 && !auditRows.some(a => a.action === 'deck.session.end'); i++) await new Promise(r => setTimeout(r, 50))
  const start = auditRows.find(a => a.action === 'deck.session.start')!
  assert.ok(start, JSON.stringify(auditRows)); assert.equal(start.details?.by, 'owner@example.com'); assert.equal(start.details?.host, '127.0.0.1')
  assert.ok(auditRows.find(a => a.action === 'deck.session.end'), 'the end is audited too')
  assert.doesNotMatch(JSON.stringify(auditRows), new RegExp(PW))

  auditRows.length = 0
  const put = await app.inject({ method: 'PUT', url: '/api/terminal/credentials/ssh-box', headers: { cookie: owner.cookie }, payload: { username: 'admin', password: 'new-secret-pw' } })
  assert.equal(put.statusCode, 200, put.body)
  const del = await app.inject({ method: 'DELETE', url: '/api/terminal/credentials/ssh-box', headers: { cookie: owner.cookie } })
  assert.equal(del.statusCode, 200, del.body)
  const add = await app.inject({ method: 'POST', url: '/api/terminal/manual-hosts', headers: { cookie: owner.cookie }, payload: { name: 'x', address: '192.0.2.77' } })
  assert.equal(add.statusCode, 200, add.body)
  for (const a of ['deck.credential.save', 'deck.credential.remove', 'deck.manual_host.add']) assert.ok(auditRows.some(r => r.action === a), `${a}: ${JSON.stringify(auditRows)}`)
  assert.doesNotMatch(JSON.stringify(auditRows), /new-secret-pw/)
})

test('DELETE /manual-hosts/:id refuses a node login, the shared login and a guest id, and removes nothing', async () => {
  const owner = await signIn(app, 'owner@example.com', 'owner master password')
  await asOwner(async () => { await saveCredential('node-a', NODE_LOGIN); await saveCredential('_shared', { username: 'guest', password: 'shared-pw', port: 22 }) })
  for (const id of ['node-a', '_shared', 'lxc-101']) {
    const r = await app.inject({ method: 'DELETE', url: `/api/terminal/manual-hosts/${id}`, headers: { cookie: owner.cookie } })
    assert.equal(r.statusCode, 400, `${id}: ${r.body}`)
  }
  await asOwner(async () => { assert.ok(await getCredential('deck', 'ssh', 'node-a'), 'node login kept'); assert.ok(await getCredential('deck', 'ssh', '_shared'), 'shared login kept') })
})
