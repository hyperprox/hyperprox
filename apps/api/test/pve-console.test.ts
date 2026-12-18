import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import Fastify from 'fastify'
import websocket from '@fastify/websocket'
import { openMeshSocket } from '../src/lib/meshcentral/socket'
import { desEncryptBlock, vncAuthResponse } from '../src/lib/pve-console/des'
import { ByteQueue, InputFilter, clientHandshake, serverHandshake, messageLength } from '../src/lib/pve-console/rfb'
import { openPveConsole } from '../src/lib/pve-console/console'
import { buildConsoleRoutes, buildConsoleWs, PRE_HANDSHAKE_MAX_BYTES } from '../src/routes/pve-console'
import { DesktopSessions } from '../src/lib/meshcentral/desktop-sessions'

test('DES: the FIPS 46 worked example', () => {
  assert.equal(desEncryptBlock(Buffer.from('133457799BBCDFF1', 'hex'), Buffer.from('0123456789ABCDEF', 'hex')).toString('hex'), '85e813540f0ab405')
})

test('vncAuthResponse: the key is the password with each byte bit-reversed, both halves encrypted', () => {
  const ch = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
  // "P" = 0x50 reversed is 0x0a; padded with zero bytes to 8.
  const key = Buffer.from([0x0a, 0, 0, 0, 0, 0, 0, 0])
  assert.deepEqual(vncAuthResponse(ch, 'P'), Buffer.concat([desEncryptBlock(key, ch.subarray(0, 8)), desEncryptBlock(key, ch.subarray(8))]))
  assert.equal(vncAuthResponse(ch, 'abcdefghXYZ').length, 16, 'only the first 8 characters count')
})

const kb = (down: number, key: number) => Buffer.from([4, down, 0, 0, 0, 0, (key >> 8) & 255, key & 255])
const ptr = Buffer.from([5, 1, 0, 10, 0, 20])
const fbur = Buffer.from([3, 1, 0, 0, 0, 0, 4, 0, 3, 0])
const enc = Buffer.from([2, 0, 0, 2, 0, 0, 0, 7, 0xff, 0xff, 0xff, 0x21])
const xvp = Buffer.from([250, 0, 1, 2])
const cut = Buffer.concat([Buffer.from([6, 0, 0, 0, 0, 0, 0, 3]), Buffer.from('abc')])
const qkey = Buffer.from([255, 0, 0, 1, 0, 0, 0, 65, 0, 0, 0, 30])

test('InputFilter: view keeps picture requests only; control adds keys, mouse and clipboard; power never', () => {
  const v = new InputFilter()
  assert.deepEqual(v.push(Buffer.concat([enc, fbur, kb(1, 65), ptr, cut, qkey, xvp]), 'view').forward, Buffer.concat([enc, fbur]))
  const c = new InputFilter()
  const out = c.push(Buffer.concat([kb(1, 65), ptr, cut, qkey, xvp, fbur]), 'control')
  assert.deepEqual(out.forward, Buffer.concat([kb(1, 65), ptr, cut, qkey, fbur]))
  assert.equal(out.input, true)
})

test('InputFilter: messages split over frames are joined; an unknown type ends the session', () => {
  const f = new InputFilter()
  const k = kb(1, 66)
  assert.equal(f.push(k.subarray(0, 3), 'control').forward, null)
  assert.deepEqual(f.push(Buffer.concat([k.subarray(3), fbur.subarray(0, 4)]), 'control').forward, k)
  assert.deepEqual(f.push(fbur.subarray(4), 'control').forward, fbur)
  assert.match(new InputFilter().push(Buffer.from([99, 1, 2, 3]), 'control').error ?? '', /does not take/)
  assert.equal(messageLength(Buffer.from([6, 0, 0, 0, 0x7f, 0xff, 0xff, 0xff])), -1, 'a huge clipboard is refused')
})

test('handshakes: VNC auth answered with the one-time password; the browser is offered no authentication', async () => {
  // Proxmox's side
  const fromPve = new ByteQueue(), sent: Buffer[] = []
  const challenge = Buffer.alloc(16, 7)
  fromPve.push(Buffer.from('RFB 003.008\n'))
  fromPve.push(Buffer.from([1, 2]))
  fromPve.push(challenge)
  fromPve.push(Buffer.from([0, 0, 0, 0]))
  await clientHandshake(fromPve, b => sent.push(b), 'OneTime1')
  assert.equal(sent[0].toString(), 'RFB 003.008\n')
  assert.deepEqual(sent[1], Buffer.from([2]))
  assert.deepEqual(sent[2], vncAuthResponse(challenge, 'OneTime1'))

  const refused = new ByteQueue()
  refused.push(Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1, 2]), challenge, Buffer.from([0, 0, 0, 1, 0, 0, 0, 3]), Buffer.from('bad')]))
  await assert.rejects(clientHandshake(refused, () => {}, 'x'), /refused HyperProx's one-time password \(bad\)/)

  // the browser's side
  const fromBrowser = new ByteQueue(), toBrowser: Buffer[] = []
  fromBrowser.push(Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1]), Buffer.from([0]), fbur]))
  const rest = await serverHandshake(fromBrowser, b => toBrowser.push(b))
  assert.deepEqual(toBrowser, [Buffer.from('RFB 003.008\n'), Buffer.from([1, 1]), Buffer.from([0, 0, 0, 0])])
  assert.deepEqual(rest, fbur, 'what followed ClientInit is handed on')
})

// -- A fake Proxmox: vncproxy over HTTP, then a VNC server on the vncwebsocket ------------------------------------

const sframe = (op: number, body: Buffer) => Buffer.concat([Buffer.from([0x80 | op, body.length < 126 ? body.length : 126]), body.length < 126 ? Buffer.alloc(0) : Buffer.from([body.length >> 8, body.length & 255]), body])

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
      buf = buf.subarray(off + 4 + len)
      onFrame(2, body)
    }
  }
}

function fakePve() {
  const seen = { auth: '', proto: '', query: '', fromClient: [] as Buffer[], clientInit: null as Buffer | null }
  const challenge = Buffer.alloc(16, 3)
  const srv = http.createServer((_q, r) => { r.writeHead(404); r.end() })
  srv.on('upgrade', (req, socket) => {
    seen.auth = String(req.headers.authorization); seen.proto = String(req.headers['sec-websocket-protocol']); seen.query = new URL(req.url!, 'http://x').search
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: binary\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.write(sframe(2, Buffer.from('RFB 003.008\n')))
    let step = 0
    socket.on('data', readFrames((_op, body) => {
      if (step === 0) { step = 1; socket.write(sframe(2, Buffer.from([1, 2]))) }               // version -> types
      else if (step === 1) { step = 2; socket.write(sframe(2, challenge)) }                   // chose 2 -> challenge
      else if (step === 2) {
        step = 3
        const ok = body.equals(vncAuthResponse(challenge, 'PWD12345'))
        socket.write(sframe(2, Buffer.from([0, 0, 0, ok ? 0 : 1])))
      } else if (step === 3) { step = 4; seen.clientInit = body; socket.write(sframe(2, Buffer.from('SERVERINIT'))) }
      else seen.fromClient.push(body)
    }))
  })
  return new Promise<{ port: number; seen: typeof seen; close: () => void }>(r => srv.listen(0, '127.0.0.1', () => r({ port: (srv.address() as any).port, seen, close: () => { srv.closeAllConnections(); srv.close() } })))
}

function fakeClient(port: number, running = true) {
  const calls: string[] = []
  return {
    calls,
    pve: () => ({
      fetchStrict: async (path: string, method = 'GET', body?: string) => {
        calls.push(`${method} ${path}${body ? ` ${body}` : ''}`)
        if (path.startsWith('/cluster/resources')) return [{ type: 'lxc', vmid: 238, node: 'pve2', name: 'web-1', status: running ? 'running' : 'stopped' }]
        if (path.endsWith('/vncproxy')) return { port: 5901, ticket: 'PWD12345:PVEVNC:ABCDEF::sig', user: 'hyperprox@pve!api' }
        throw new Error('unexpected')
      },
      websocketTarget: (p: string) => ({ url: new URL(`http://127.0.0.1:${port}/api2/json${p}`), headers: { Authorization: 'PVEAPIToken=hyperprox@pve!api=TOKEN-SECRET' }, agent: undefined as any }),
    }) as any,
  }
}

test('openPveConsole: vncproxy, token-authenticated websocket, VNC sign-in with the one-time password, shared ClientInit', async () => {
  const pve = await fakePve()
  const c = fakeClient(pve.port)
  try {
    const got: Buffer[] = []
    const link = await openPveConsole({ cluster: 'home', kind: 'lxc', vmid: 238 }, { onData: d => got.push(d), onClose: () => {} },
      { pve: c.pve, open: (u, h, hd, o) => import('../src/lib/meshcentral/socket').then(m => m.openMeshSocket(new URL(u.href.replace('https:', 'http:')), h, hd, { ...o, agent: undefined })) })
    assert.deepEqual(c.calls, ['GET /cluster/resources?type=vm', 'POST /nodes/pve2/lxc/238/vncproxy websocket=1'])
    assert.equal(pve.seen.auth, 'PVEAPIToken=hyperprox@pve!api=TOKEN-SECRET')
    assert.equal(pve.seen.proto, 'binary')
    assert.equal(new URLSearchParams(pve.seen.query).get('port'), '5901')
    link.start()
    await new Promise(r => setTimeout(r, 50))
    assert.deepEqual(pve.seen.clientInit, Buffer.from([1]), 'shared, so a Proxmox console already open stays open')
    assert.equal(Buffer.concat(got).toString(), 'SERVERINIT')
    link.close()
    await assert.rejects(openPveConsole({ cluster: 'home', kind: 'lxc', vmid: 238 }, { onData: () => {}, onClose: () => {} }, { pve: fakeClient(pve.port, false).pve, open: async () => { throw new Error('no') } }), /not running/)
  } finally { pve.close() }
})

// -- Routes and the socket --------------------------------------------------------------------------------------------

async function app(session: any, opts: { apiToken?: any; running?: boolean; tags?: string; exclusions?: () => Promise<string[]> } = {}) {
  const audits: Array<[string, any]> = []
  const sessions = new DesktopSessions()
  const toPve: Buffer[] = []
  let started = 0
  const deps = {
    sessions, audit: (a: string, d: any) => { audits.push([a, d]) }, now: () => Date.now(),
    guest: async () => ({ name: 'web-1', running: opts.running !== false, tags: opts.tags ?? '' }),
    exclusions: opts.exclusions ?? (async () => []),
    open: async (_t: any, h: any) => {
      return { start: () => { started++; setTimeout(() => h.onData(Buffer.from('SERVERINIT')), 5) }, send: (b: Buffer) => { toPve.push(b) }, close: () => {} }
    },
  }
  const f = Fastify()
  await f.register(websocket)
  f.addHook('onRequest', async req => { (req as any).session = session; if (opts.apiToken) (req as any).apiToken = opts.apiToken })
  await f.register(buildConsoleRoutes(deps), { prefix: '/api/console' })
  await f.register(buildConsoleWs(deps), { prefix: '/ws/console' })
  return { f, audits, sessions, toPve, started: () => started }
}

const OP = { sid: 'S1', email: 'o@example.test', role: 'operator' }

test('console/open: operator only, API tokens refused, Proxmox guests only, a stopped guest refused, audited', async () => {
  assert.equal((await (await app({ ...OP, role: 'viewer' })).f.inject({ method: 'POST', url: '/api/console/open', payload: { target: 'lxc-238' } })).statusCode, 403)
  assert.equal((await (await app(OP, { apiToken: { name: 'ci' } })).f.inject({ method: 'POST', url: '/api/console/open', payload: { target: 'lxc-238' } })).statusCode, 403)
  const a = await app(OP)
  assert.equal((await a.f.inject({ method: 'POST', url: '/api/console/open', payload: { target: 'ssh-router' } })).statusCode, 400)
  assert.equal((await (await app(OP, { running: false })).f.inject({ method: 'POST', url: '/api/console/open', payload: { target: 'lxc-238' } })).statusCode, 409)
  const r = await a.f.inject({ method: 'POST', url: '/api/console/open', payload: { target: 'lxc-238' } })
  assert.equal(r.statusCode, 200)
  assert.equal(r.json().data.mode, 'view')
  assert.deepEqual(a.audits[0], ['console.open', { by: 'o@example.test', guest: 'web-1', target: 'lxc-238', mode: 'view' }])
})

test('/ws/console: status first, VNC only after start, no authentication offered, input dropped until control', async () => {
  const a = await app(OP)
  await a.f.listen({ port: 0, host: '127.0.0.1' })
  try {
    const id = (await a.f.inject({ method: 'POST', url: '/api/console/open', payload: { target: 'lxc-238' } })).json().data.id
    const port = (a.f.server.address() as any).port
    const text: any[] = [], bin: Buffer[] = []
    const ws = await openMeshSocket(new URL(`http://127.0.0.1:${port}/ws/console/connect?id=${id}`), { 'Sec-WebSocket-Protocol': 'binary', Origin: `http://127.0.0.1:${port}` }, {
      onText: t => text.push(JSON.parse(t)), onBinary: b => bin.push(b),
    })
    const until = async (fn: () => boolean) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(fn()) }
    await until(() => text.some(t => t.state === 'ready'))
    assert.equal(bin.length, 0, 'nothing VNC before the Deck says start')
    ws.sendText(JSON.stringify({ t: 'start' }))
    await until(() => bin.length >= 1)
    assert.equal(bin[0].toString(), 'RFB 003.008\n')
    ws.sendBinary(Buffer.from('RFB 003.008\n'))
    await until(() => bin.length >= 2)
    assert.deepEqual(bin[1], Buffer.from([1, 1]), 'only "no authentication" is offered')
    ws.sendBinary(Buffer.from([1])); ws.sendBinary(Buffer.from([0]))
    await until(() => a.started() === 1 && bin.some(b => b.toString() === 'SERVERINIT'))
    ws.sendBinary(Buffer.concat([kb(1, 65), fbur]))
    await until(() => a.toPve.length === 1)
    assert.deepEqual(a.toPve[0], fbur, 'the key press was dropped in view mode')
    a.sessions.setMode(id, 'S1', 'control')
    await until(() => text.some(t => t.t === 'mode' && t.mode === 'control'))
    ws.sendBinary(kb(1, 65))
    await until(() => a.toPve.length === 2)
    assert.deepEqual(a.toPve[1], kb(1, 65))
    ws.close()
    await until(() => a.audits.some(x => x[0] === 'console.close'))
  } finally { await a.f.close() }
})

test('/ws/console: a second claim, another sign-in or a viewer is refused', async () => {
  const a = await app(OP)
  const id = (await a.f.inject({ method: 'POST', url: '/api/console/open', payload: { target: 'lxc-238' } })).json().data.id
  assert.equal(a.sessions.claim(id, 'S2'), null)
  assert.ok(a.sessions.claim(id, 'S1'))
  assert.equal(a.sessions.claim(id, 'S1'), null)
})


test('console/open: a guest HyperProx leaves alone (hyperprox-ignore, the exclusion list) has no console; an unreadable list refuses', async () => {
  const tagged = await app(OP, { tags: 'web;HyperProx-Ignore' })
  const r1 = await tagged.f.inject({ method: 'POST', url: '/api/console/open', payload: { target: 'lxc-238' } })
  assert.equal(r1.statusCode, 409); assert.equal(r1.json().code, 'excluded'); assert.match(r1.json().error, /hyperprox-ignore/)
  const listed = await app(OP, { exclusions: async () => ['lxc-238'] })
  const r2 = await listed.f.inject({ method: 'POST', url: '/api/console/open', payload: { target: 'lxc-238' } })
  assert.equal(r2.statusCode, 409); assert.equal(r2.json().code, 'excluded')
  const unknown = await app(OP, { exclusions: async () => { throw new Error('db down') } })
  assert.equal((await unknown.f.inject({ method: 'POST', url: '/api/console/open', payload: { target: 'lxc-238' } })).statusCode, 503)
  for (const a of [tagged, listed, unknown]) assert.equal(a.audits.length, 0, 'no session was opened')
})

async function connectWs(headers: (port: number) => Record<string, string>) {
  const a = await app(OP)
  await a.f.listen({ port: 0, host: '127.0.0.1' })
  const id = (await a.f.inject({ method: 'POST', url: '/api/console/open', payload: { target: 'lxc-238' } })).json().data.id
  const port = (a.f.server.address() as any).port
  const text: any[] = []
  let closed = false
  const ws = await openMeshSocket(new URL(`http://127.0.0.1:${port}/ws/console/connect?id=${id}`), { 'Sec-WebSocket-Protocol': 'binary', ...headers(port) }, {
    onText: t => text.push(JSON.parse(t)), onBinary: () => {}, onClose: () => { closed = true },
  } as any)
  const until = async (fn: () => boolean) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(fn()) }
  return { a, ws, text, until, closed: () => closed }
}

test('/ws/console: a page on another site (or no Origin) is refused before anything opens', async () => {
  for (const headers of [() => ({ Origin: 'https://evil.example' }), () => ({})]) {
    const c = await connectWs(headers)
    try {
      await c.until(() => c.text.some(t => t.state === 'closed'))
      assert.match(c.text.find(t => t.state === 'closed').detail, /only be opened from HyperProx/)
      assert.equal(c.a.started(), 0)
    } finally { await c.a.f.close() }
  }
})

test('/ws/console: too much sent before the handshake closes the console', async () => {
  const c = await connectWs(port => ({ Origin: `http://127.0.0.1:${port}` }))
  try {
    await c.until(() => c.text.some(t => t.state === 'ready'))
    c.ws.sendBinary(Buffer.alloc(PRE_HANDSHAKE_MAX_BYTES + 1))
    await c.until(() => c.text.some(t => t.state === 'closed'))
    assert.match(c.text.find(t => t.state === 'closed').detail, /too much before the console was ready/)
    await c.until(() => c.a.audits.some(x => x[0] === 'console.close'))
  } finally { await c.a.f.close() }
})
