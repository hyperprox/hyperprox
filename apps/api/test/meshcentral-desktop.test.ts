import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import Fastify from 'fastify'
import { CMD, filterInput, hasInput, openDesktop, relayUrl, sameOrigin } from '../src/lib/meshcentral/desktop'
import { DesktopSessions, CLAIM_MS, PER_USER_MAX, MAX_SESSION_MS } from '../src/lib/meshcentral/desktop-sessions'
import { macsOf, readFleet } from '../src/lib/meshcentral/fleet'
import { buildMeshcentralRoutes, buildMeshcentralDesktopWs } from '../src/routes/meshcentral'
import fastifyWebsocket from '@fastify/websocket'
import { createRequire } from 'node:module'
import { macsFromConfig } from '../src/lib/terminal-targets'
import { normaliseHostSettings } from '../src/lib/terminal-host-settings'

const NODE = 'node//Win1AbCdEfGh1234'
const cmd = (c: number, body: number[] = []) => Buffer.from([c >> 8, c & 255, 0, 4 + body.length, ...body])
const mouse = cmd(CMD.MOUSE, [0, 0, 0, 10, 0, 20])
const key = cmd(CMD.KEY, [0, 65])
const unicode = cmd(CMD.KEYUNICODE, [0, 0, 65])
const refresh = cmd(CMD.REFRESH)
const compression = cmd(CMD.COMPRESSION, [1, 50, 4, 0, 0, 100])

test('filterInput: view passes picture settings and refresh, drops every key and mouse command', () => {
  assert.deepEqual(filterInput(Buffer.concat([compression, refresh]), 'view'), Buffer.concat([compression, refresh]))
  assert.equal(filterInput(mouse, 'view'), null)
  assert.equal(filterInput(key, 'view'), null)
  assert.equal(filterInput(unicode, 'view'), null)
  // a mixed message keeps only the safe part
  assert.deepEqual(filterInput(Buffer.concat([mouse, refresh, key]), 'view'), refresh)
})

test('filterInput: control adds keys and mouse, never Ctrl-Alt-Del, touch or locking the local user out', () => {
  assert.deepEqual(filterInput(Buffer.concat([mouse, key, unicode]), 'control'), Buffer.concat([mouse, key, unicode]))
  assert.equal(filterInput(cmd(CMD.CTRLALTDEL), 'control'), null)
  assert.equal(filterInput(cmd(CMD.TOUCH, [1, 2, 3]), 'control'), null)
  assert.equal(filterInput(cmd(CMD.INPUTLOCK, [1]), 'control'), null, 'locking input is refused')
  assert.deepEqual(filterInput(cmd(CMD.INPUTLOCK, [2]), 'view'), cmd(CMD.INPUTLOCK, [2]), 'asking the lock state is fine')
  assert.equal(filterInput(cmd(99), 'control'), null, 'unknown commands are dropped')
})

test('filterInput: a malformed command drops the rest of the message', () => {
  const lying = Buffer.from([0, CMD.MOUSE, 0, 200, 1, 2, 3])
  assert.equal(filterInput(Buffer.concat([lying]), 'control'), null)
  assert.deepEqual(filterInput(Buffer.concat([refresh, lying, refresh]), 'control'), refresh)
  assert.equal(filterInput(Buffer.from([0, 6, 0, 2]), 'control'), null, 'a size under the header is refused')
  assert.equal(hasInput(refresh), false)
})

test('hasInput: keys and clicks count as activity; a mouse move or wheel alone does not', () => {
  const move = cmd(CMD.MOUSE, [0, 0, 0, 10, 0, 20])
  const click = cmd(CMD.MOUSE, [0, 0x02, 0, 10, 0, 20])
  const release = cmd(CMD.MOUSE, [0, 0x04, 0, 10, 0, 20])
  const wheel = cmd(CMD.MOUSE, [0, 0, 0, 10, 0, 20, 0, 120])
  assert.equal(hasInput(move), false)
  assert.equal(hasInput(Buffer.concat([move, move, wheel])), false)
  assert.equal(hasInput(Buffer.concat([refresh, click])), true)
  assert.equal(hasInput(release), true)
  assert.equal(hasInput(Buffer.concat([move, key])), true)
  assert.equal(hasInput(unicode), true)
  assert.equal(hasInput(refresh), false)
})

test('sameOrigin: the desktop socket is only accepted from HyperProx\'s own address', () => {
  assert.equal(sameOrigin({ origin: 'https://hpx.example.test', host: 'hpx.example.test' }), true)
  assert.equal(sameOrigin({ origin: 'https://hpx.example.test:8443', 'x-forwarded-host': 'hpx.example.test:8443', host: '127.0.0.1:3001' }), true)
  assert.equal(sameOrigin({ origin: 'https://evil.example.test', host: 'hpx.example.test' }), false)
  assert.equal(sameOrigin({ origin: 'https://hpx.example.test.evil.test', host: 'hpx.example.test' }), false)
  assert.equal(sameOrigin({ host: 'hpx.example.test' }), false, 'no Origin is refused')
  assert.equal(sameOrigin({ origin: 'null', host: 'hpx.example.test' }), false)
  assert.equal(sameOrigin({ origin: 'file://hpx.example.test', host: 'hpx.example.test' }), false)
})

test('relayUrl: MeshCentral relay path under the configured address, desktop protocol', () => {
  const u = relayUrl('https://mesh.example.test/sub', NODE, 'abc', 'COOKIE')
  assert.equal(u.pathname, '/sub/meshrelay.ashx')
  assert.equal(u.searchParams.get('p'), '2')
  assert.equal(u.searchParams.get('nodeid'), NODE)
  assert.equal(u.searchParams.get('auth'), 'COOKIE')
})

test('DesktopSessions: one claim, same sign-in only, expires unclaimed, per-user cap', () => {
  let now = 1_000_000
  const s = new DesktopSessions(() => now)
  const a = s.create({ sid: 'S1', email: 'a@example.test' }, NODE, 'front-desk')!
  assert.equal(a.mode, 'view')
  assert.equal(s.claim(a.id, 'S2'), null, 'another sign-in cannot attach')
  assert.ok(s.claim(a.id, 'S1'))
  assert.equal(s.claim(a.id, 'S1'), null, 'a session attaches once')
  assert.equal(s.setMode(a.id, 'S2', 'control'), null)
  assert.equal(s.setMode(a.id, 'S1', 'control')?.mode, 'control')
  const b = s.create({ sid: 'S1', email: 'a@example.test' }, NODE, 'front-desk')!
  now += CLAIM_MS + 1
  assert.equal(s.claim(b.id, 'S1'), null, 'unclaimed sessions expire')
  for (let i = 1; i < PER_USER_MAX; i++) assert.ok(s.create({ sid: 'S1', email: 'a@example.test' }, NODE, 'x'))
  assert.equal(s.create({ sid: 'S1', email: 'a@example.test' }, NODE, 'x'), null, 'cap reached')
  let closed = ''
  a.close = why => { closed = why }
  assert.equal(s.endFor('S1', 'signed out'), PER_USER_MAX)
  assert.equal(closed, 'signed out')
})

test('DesktopSessions.timeLeft counts down from 4 hours after creation', () => {
  let now = 5_000_000
  const s = new DesktopSessions(() => now)
  const a = s.create({ sid: 'S1', email: 'a@example.test' }, NODE, 'x')!
  assert.equal(s.timeLeft(a), MAX_SESSION_MS)
  now += MAX_SESSION_MS - 10
  assert.equal(s.timeLeft(a), 10)
  now += 100
  assert.equal(s.timeLeft(a), 0)
})

test('MAC addresses: from MeshCentral network info and from Proxmox guest configs; device link setting', () => {
  assert.deepEqual(macsOf({ Ethernet: [{ mac: 'aa:bb:cc:00:11:22', address: '10.20.0.5' }], lo: [{ mac: '00:00:00:00:00:00' }] }), ['AA:BB:CC:00:11:22'])
  assert.deepEqual(macsOf(null), [])
  assert.deepEqual(macsFromConfig({ net0: 'virtio=bc:24:11:00:00:01,bridge=vmbr0', net1: 'name=eth0,hwaddr=BC:24:11:00:00:02,ip=dhcp', scsi0: 'virtio=nope' }), ['BC:24:11:00:00:01', 'BC:24:11:00:00:02'])
  assert.equal(normaliseHostSettings({ desktop: NODE }, 'lxc-101').desktop, NODE)
  assert.equal(normaliseHostSettings({ desktop: 'none' }, 'lxc-101').desktop, 'none')
  assert.equal(normaliseHostSettings({ desktop: 'https://evil' }, 'lxc-101').desktop, undefined)
})

// -- A MeshCentral stand-in with a control channel and a relay -----------------------------------------------------

const sframe = (op: number, data: Buffer | string) => {
  const b = typeof data === 'string' ? Buffer.from(data) : data
  const h = b.length < 126 ? Buffer.from([0x80 | op, b.length]) : Buffer.from([0x80 | op, 126, b.length >> 8, b.length & 255])
  return Buffer.concat([h, b])
}
function readFrames(onFrame: (op: number, body: Buffer) => void) {
  let buf = Buffer.alloc(0)
  return (d: Buffer) => {
    buf = Buffer.concat([buf, d])
    for (;;) {
      if (buf.length < 2) return
      let len = buf[1] & 0x7f, off = 2
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 }
      if (buf.length < off + 4 + len) return
      const mask = buf.subarray(off, off + 4), body = Buffer.from(buf.subarray(off + 4, off + 4 + len))
      for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4]
      const op = buf[0] & 0x0f
      buf = buf.subarray(off + 4 + len)
      onFrame(op, body)
    }
  }
}

function fakeMesh(opts: { agentJoins?: boolean } = {}) {
  const seen = { auth: '', relayQuery: '', tunnel: null as any, proto: '', input: [] as Buffer[], netinfo: 0 }
  const srv = http.createServer((_q, r) => { r.writeHead(404); r.end() })
  const open = new Set<import('node:stream').Duplex>()
  srv.on('upgrade', (req, socket) => {
    open.add(socket); socket.on('close', () => open.delete(socket))
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const url = new URL(req.url!, 'http://x')
    if (url.pathname.endsWith('control.ashx')) {
      seen.auth = String(req.headers['x-meshauth'])
      socket.write(sframe(1, JSON.stringify({ action: 'serverinfo', serverinfo: {} })))
      socket.on('data', readFrames((op, body) => {
        if (op !== 1) return
        const m = JSON.parse(body.toString())
        if (m.action === 'authcookie') socket.write(sframe(1, JSON.stringify({ action: 'authcookie', cookie: 'CK1', rcookie: 'RCK1' })))
        if (m.action === 'msg' && m.type === 'tunnel') seen.tunnel = m
        if (m.action === 'meshes') socket.write(sframe(1, JSON.stringify({ action: 'meshes', meshes: [{ _id: 'mesh//AbCdEfGhIjKlMnOp1234', name: 'Office' }] })))
        if (m.action === 'nodes') socket.write(sframe(1, JSON.stringify({ action: 'nodes', nodes: { 'mesh//AbCdEfGhIjKlMnOp1234': [{ _id: NODE, name: 'front-desk', rname: 'FRONT-DESK', conn: 1 }] } })))
        if (m.action === 'getnetworkinfo') { seen.netinfo++; socket.write(sframe(1, JSON.stringify({ action: 'getnetworkinfo', nodeid: m.nodeid, netif2: { Ethernet: [{ mac: 'aa:bb:cc:00:11:22' }] } }))) }
      }))
    } else {
      seen.relayQuery = url.search
      if (opts.agentJoins !== false) setTimeout(() => socket.write(sframe(1, 'c')), 20)
      socket.on('data', readFrames((op, body) => {
        if (op === 1 && !seen.proto) {
          seen.proto = body.toString()
          socket.write(sframe(2, Buffer.from([0, CMD.SCREEN, 0, 8, 0x07, 0x80, 0x04, 0x38])))
        } else if (op === 2) seen.input.push(body)
      }))
    }
  })
  return new Promise<{ url: string; seen: typeof seen; close: () => void }>(r => srv.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${(srv.address() as any).port}/`, seen, close: () => { for (const s of open) s.destroy(); srv.closeAllConnections(); srv.close() } })))
}

test('openDesktop: relay cookie per session, tunnel to the same id, protocol 2, filtered input, frames out', async () => {
  const m = await fakeMesh()
  try {
    const got: Buffer[] = []
    const relay = await openDesktop({ url: m.url, user: 'hyperprox', pass: 'SECRET-PASS' }, NODE, { onData: d => got.push(d), onClose: () => {} })
    await new Promise(r => setTimeout(r, 50))
    const q = new URLSearchParams(m.seen.relayQuery)
    assert.equal(q.get('auth'), 'CK1')
    assert.equal(q.get('nodeid'), NODE)
    assert.equal(m.seen.tunnel.nodeid, NODE)
    assert.match(m.seen.tunnel.value, new RegExp(`id=${q.get('id')}&rauth=RCK1$`))
    assert.equal(m.seen.proto, '2')
    assert.equal(Buffer.from(m.seen.auth.split(',')[1], 'base64').toString(), 'SECRET-PASS', 'login travels only in the header')
    assert.ok(!m.seen.relayQuery.includes('SECRET'), 'never in a URL')
    assert.equal(got[0].readUInt16BE(0), CMD.SCREEN)
    assert.equal(relay.send(mouse, 'view'), false)
    assert.equal(relay.send(Buffer.concat([refresh, mouse]), 'view'), true)
    assert.equal(relay.send(mouse, 'control'), true)
    await new Promise(r => setTimeout(r, 50))
    assert.deepEqual(m.seen.input, [refresh, mouse])
    relay.close()
  } finally { m.close() }
})

test('openDesktop: an agent that never joins is reported offline, not hung', async () => {
  const m = await fakeMesh({ agentJoins: false })
  try {
    await assert.rejects(openDesktop({ url: m.url, user: 'u', pass: 'p', timeoutMs: 300 } as any, NODE, { onData: () => {}, onClose: () => {} }, { timeoutMs: 300 }), (e: any) => e.kind === 'offline')
  } finally { m.close() }
})

test('readFleet: carries the hostname and the MAC addresses from device details', async () => {
  const m = await fakeMesh()
  try {
    const f = await readFleet({ url: m.url, user: 'u', pass: 'p' })
    assert.equal(f.devices[0].hostname, 'FRONT-DESK')
    assert.deepEqual(f.devices[0].macs, ['AA:BB:CC:00:11:22'])
    assert.equal(m.seen.netinfo, 1)
  } finally { m.close() }
})

// -- Routes -----------------------------------------------------------------------------------------------------------

const fleet = { at: 1, groups: [{ id: 'mesh//AbCdEfGhIjKlMnOp1234', name: 'Office', total: 2, online: 1, consent: 0, creator: 'user//hyperprox' }], devices: [
  { id: NODE, name: 'front-desk', os: 'Windows 11', osFamily: 'windows' as const, online: true, group: 'Office', groupId: 'mesh//AbCdEfGhIjKlMnOp1234', lastSeen: null, hostname: null, macs: [] },
  { id: 'node//Off1AbCdEfGh1234', name: 'laptop', os: 'Windows 11', osFamily: 'windows' as const, online: false, group: 'Office', groupId: 'mesh//AbCdEfGhIjKlMnOp1234', lastSeen: null, hostname: null, macs: [] },
] }

async function app(session: any, apiToken?: any) {
  const audits: Array<[string, any]> = []
  const sessions = new DesktopSessions()
  const f = Fastify()
  f.addHook('onRequest', async req => { (req as any).session = session; if (apiToken) (req as any).apiToken = apiToken })
  await f.register(buildMeshcentralRoutes({
    settings: async () => ({ public_url: 'https://mesh.example.test', login_user: 'hyperprox', login_pass: 'SECRET-PASS', desktop_groups: '' }),
    read: async () => fleet, audit: (a, d) => { audits.push([a, d]) }, now: () => Date.now(), sessions,
    installed: async () => true, saveAllowlist: async () => {},
  }))
  return { f, audits, sessions }
}

test('desktop/open: operator only, API tokens refused, offline refused, audited without secrets', async () => {
  const viewer = await app({ sid: 'S1', email: 'v@example.test', role: 'viewer' })
  assert.equal((await viewer.f.inject({ method: 'POST', url: '/desktop/open', payload: { deviceId: NODE } })).statusCode, 403)
  const tok = await app({ sid: 'S1', email: 'o@example.test', role: 'admin' }, { name: 'ci' })
  assert.equal((await tok.f.inject({ method: 'POST', url: '/desktop/open', payload: { deviceId: NODE } })).statusCode, 403)

  const op = await app({ sid: 'S1', email: 'o@example.test', role: 'operator' })
  const off = await op.f.inject({ method: 'POST', url: '/desktop/open', payload: { deviceId: 'node//Off1AbCdEfGh1234' } })
  assert.equal(off.statusCode, 409)
  assert.equal((await op.f.inject({ method: 'POST', url: '/desktop/open', payload: { deviceId: 'node//Nope1AbCdEfGh12' } })).statusCode, 404)
  const ok = await op.f.inject({ method: 'POST', url: '/desktop/open', payload: { deviceId: NODE } })
  assert.equal(ok.statusCode, 200)
  const body = ok.json()
  assert.equal(body.data.mode, 'view')
  assert.ok(!ok.body.includes('SECRET'), 'no credential in the answer')
  assert.deepEqual(op.audits.map(a => a[0]), ['meshcentral.desktop.open'])
  assert.equal(op.audits[0][1].device, 'front-desk')
  assert.ok(!JSON.stringify(op.audits).includes('SECRET'))

  // control needs the session attached, by the same sign-in, and is audited
  assert.equal((await op.f.inject({ method: 'POST', url: `/desktop/${body.data.id}/mode`, payload: { mode: 'control' } })).statusCode, 404)
  op.sessions.claim(body.data.id, 'S1')
  const ctl = await op.f.inject({ method: 'POST', url: `/desktop/${body.data.id}/mode`, payload: { mode: 'control' } })
  assert.equal(ctl.json().data.mode, 'control')
  assert.equal(op.audits.at(-1)![0], 'meshcentral.desktop.control')
  assert.equal((await op.f.inject({ method: 'POST', url: `/desktop/${body.data.id}/close` })).statusCode, 200)
  assert.equal(op.sessions.get(body.data.id, 'S1'), null)
})

// The desktop socket on a real port: the Origin check, and the 4-hour limit enforced by a timer.
const WS: any = createRequire(require.resolve('@fastify/websocket'))('ws')
test('desktop socket: another site\'s Origin is refused; the 4-hour limit closes a live session on time', async () => {
  const session = { sid: 'S9', email: 'o@example.test', role: 'operator' }
  // The 4-hour limit is shortened to 1.5 s for this test; the timer that enforces it is the real one.
  class ShortSessions extends DesktopSessions { override timeLeft() { return 1500 } }
  const sessions = new ShortSessions()
  const audits: string[] = []
  const f = Fastify()
  await f.register(fastifyWebsocket)
  f.addHook('onRequest', async req => { (req as any).session = session })
  await f.register(buildMeshcentralDesktopWs({
    settings: async () => ({ public_url: 'https://mesh.example.test', login_user: 'hyperprox', login_pass: 'SECRET-PASS' }),
    read: async () => fleet, audit: a => { audits.push(a) }, now: () => Date.now(), sessions,
    open: async () => ({ send: () => true, close: () => undefined }),
  }))
  const port = await f.listen({ port: 0, host: '127.0.0.1' }).then(u => new URL(u).port)
  const run = (origin: string | undefined) => new Promise<{ frames: any[]; ms: number }>(resolve => {
    const s = sessions.create({ sid: 'S9', email: 'o@example.test' }, NODE, 'front-desk')!
    const started = Date.now()
    const ws = new WS(`ws://127.0.0.1:${port}/connect?id=${s.id}`, { headers: origin ? { origin } : {} })
    const frames: any[] = []
    ws.on('message', (m: Buffer, bin: boolean) => { if (!bin) frames.push(JSON.parse(m.toString())) })
    ws.on('error', () => undefined)
    ws.once('close', () => resolve({ frames, ms: Date.now() - started }))
  })
  try {
    for (const origin of ['https://evil.example.test', undefined]) {
      const bad = await run(origin)
      assert.match(bad.frames.at(-1)?.detail ?? '', /only be opened from HyperProx/)
      assert.ok(!bad.frames.some(x => x.state === 'ready'))
    }
    const ok = await run(`http://127.0.0.1:${port}`)
    assert.ok(ok.frames.some(x => x.state === 'ready'), JSON.stringify(ok.frames))
    assert.match(ok.frames.at(-1)?.detail ?? '', /4-hour limit/)
    assert.ok(ok.ms < 5000)
    assert.ok(audits.includes('meshcentral.desktop.close'))
  } finally { await f.close() }
})
