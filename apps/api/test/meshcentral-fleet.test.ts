import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import Fastify from 'fastify'
import { FleetError, osFamily, parseFleet, readFleet } from '../src/lib/meshcentral/fleet'
import { buildMeshcentralRoutes, connection } from '../src/routes/meshcentral'

const MESH = 'mesh//AbCdEfGhIjKlMnOp1234'
const meshes = [{ _id: MESH, name: 'Office PCs' }]
const nodes = {
  [MESH]: [
    { _id: 'node//Win1AbCdEfGh1234', name: 'front-desk', osdesc: 'Microsoft Windows 11 Pro', conn: 1, lastconnect: 1_700_000_000_000 },
    { _id: 'node//Lin1AbCdEfGh1234', name: 'nas-box', osdesc: 'Ubuntu 24.04', conn: 0 },
    { _id: 'bad id', name: 'skipped' },
  ],
}

const frame = (text: string) => {
  const b = Buffer.from(text)
  const h = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255])
  return Buffer.concat([h, b])
}

/** A MeshCentral stand-in: checks x-meshauth, then answers serverinfo, meshes and nodes. */
function fake(behaviour: 'ok' | 'http401' | 'closeNoAuth' | 'html') {
  const seen: { auth?: string; url?: string } = {}
  const srv = http.createServer((req, res) => { res.writeHead(200); res.end('<html>nope</html>') })
  const open = new Set<import('node:stream').Duplex>()
  srv.on('upgrade', (req, socket) => {
    open.add(socket); socket.on('close', () => open.delete(socket))
    seen.auth = String(req.headers['x-meshauth']); seen.url = req.url
    if (behaviour === 'http401') { socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n'); return }
    if (behaviour === 'html') { socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n'); return }
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    if (behaviour === 'closeNoAuth') { socket.write(frame(JSON.stringify({ action: 'close', cause: 'noauth' }))); return }
    socket.write(frame(JSON.stringify({ action: 'serverinfo', serverinfo: {} })))
    socket.on('data', d => {
      // client frames are masked and several can arrive in one chunk: unmask each to see which action was asked for
      for (let at = 0; at < d.length;) {
        const len = d[at + 1] & 0x7f, off = at + (len === 126 ? 4 : 2), size = len === 126 ? d.readUInt16BE(at + 2) : len
        const mask = d.subarray(off, off + 4), body = Buffer.from(d.subarray(off + 4, off + 4 + size))
        for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4]
        at = off + 4 + size
        const m = JSON.parse(body.toString())
        if (m.action === 'meshes') socket.write(frame(JSON.stringify({ action: 'meshes', meshes })))
        if (m.action === 'nodes') socket.write(frame(JSON.stringify({ action: 'nodes', nodes })))
        if (m.action === 'getnetworkinfo') socket.write(frame(JSON.stringify({ action: 'getnetworkinfo', nodeid: m.nodeid, noinfo: true })))
      }
    })
  })
  return new Promise<{ url: string; seen: typeof seen; close: () => void }>(r => srv.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${(srv.address() as any).port}`, seen, close: () => { for (const x of open) x.destroy(); srv.close() } })))
}

test('parseFleet: groups, online state from the agent bit, OS family, bad rows skipped', () => {
  const f = parseFleet(meshes, nodes, 1_700_000_100_000)
  assert.equal(f.devices.length, 2)
  assert.deepEqual(f.devices.map(d => [d.name, d.online, d.osFamily, d.group]), [['front-desk', true, 'windows', 'Office PCs'], ['nas-box', false, 'linux', 'Office PCs']])
  assert.deepEqual(f.groups, [{ id: MESH, name: 'Office PCs', total: 2, online: 1, consent: 0, creator: null }])
  assert.equal(f.devices[0].lastSeen, 1_700_000_000_000)
  assert.equal(f.devices[1].lastSeen, null)
})

test('parseFleet: garbage in gives an empty fleet, not an exception', () => {
  assert.deepEqual(parseFleet(null, 'x').devices, [])
  assert.equal(osFamily('Windows Server 2022'), 'windows')
  assert.equal(osFamily(undefined), 'other')
})

test('readFleet: logs in with x-meshauth (never in the URL) and returns the fleet', async () => {
  const s = await fake('ok')
  try {
    const f = await readFleet({ url: s.url, user: '~t:tok1', pass: 'p@ss/word', timeoutMs: 5000 })
    assert.equal(f.devices.length, 2)
    assert.equal(s.seen.auth, `${Buffer.from('~t:tok1').toString('base64')},${Buffer.from('p@ss/word').toString('base64')}`)
    assert.ok(!/tok1|p@ss/.test(s.seen.url ?? ''))
  } finally { s.close() }
})

test('readFleet: a refused login is an auth problem, and its text never holds the secret', async () => {
  for (const b of ['http401', 'closeNoAuth'] as const) {
    const s = await fake(b)
    try {
      await assert.rejects(readFleet({ url: s.url, user: '~t:tok1', pass: 'sekret-pass', timeoutMs: 5000 }), (e: any) => {
        assert.ok(e instanceof FleetError); assert.equal(e.id, 'auth'); assert.ok(!/sekret|tok1/.test(e.message)); return true
      })
    } finally { s.close() }
  }
})

test('readFleet: not MeshCentral is a protocol problem; nothing listening is unreachable', async () => {
  const s = await fake('html')
  await assert.rejects(readFleet({ url: s.url, user: 'a', pass: 'b', timeoutMs: 5000 }), (e: any) => e.id === 'protocol')
  s.close()
  await assert.rejects(readFleet({ url: s.url, user: 'a', pass: 'b', timeoutMs: 5000 }), (e: any) => e.id === 'unreachable')
})

test('connection: needs address, token name and password', () => {
  assert.equal((connection({}) as any).id, 'not-connected')
  assert.equal((connection({ public_url: 'https://m.example.test', login_user: '~t:a' }) as any).id, 'not-connected')
  const c = connection({ public_url: 'https://m.example.test, https://other.example.test', login_user: '~t:a', login_pass: 'x', insecure_tls: 'yes' }) as any
  assert.equal(c.url, 'https://m.example.test'); assert.equal(c.insecureTLS, true)
})

async function app(over: Parameters<typeof buildMeshcentralRoutes>[0], role = 'viewer', apiToken = false) {
  const f = Fastify()
  f.addHook('onRequest', async (req: any) => { req.session = { role, email: 'a@example.test' }; req.apiToken = apiToken })
  await f.register(buildMeshcentralRoutes(over), { prefix: '/api/plugins/meshcentral' })
  return f
}

test('route: devices answers a problem as data with fix buttons, and never echoes the login', async () => {
  const f = await app({ settings: async () => ({ public_url: 'https://m.example.test', login_user: '~t:a', login_pass: 'sekret' }), read: async () => { throw new FleetError('auth', 'refused') } })
  const r = await f.inject({ method: 'GET', url: '/api/plugins/meshcentral/devices' })
  const b = r.json()
  assert.equal(b.data.ok, false); assert.equal(b.data.problem.id, 'auth')
  assert.deepEqual(b.data.problem.fixes.map((x: any) => x.id), ['settings', 'retest'])
  assert.ok(!r.body.includes('sekret'))
})

test('route: a locked vault is a not-connected problem, not a 500', async () => {
  const f = await app({ settings: async () => { throw new Error('locked') } })
  const b = (await f.inject({ method: 'GET', url: '/api/plugins/meshcentral/devices' })).json()
  assert.equal(b.data.problem.id, 'not-connected')
})

test('route: test needs operator, refuses an API token, and is audited without values', async () => {
  const audits: any[] = []
  const over = { settings: async () => ({ public_url: 'https://m.example.test', login_user: '~t:a', login_pass: 'sekret' }), read: async () => parseFleet(meshes, nodes), audit: (a: string, d: any) => { audits.push([a, d]) } }
  assert.equal((await (await app(over, 'viewer')).inject({ method: 'POST', url: '/api/plugins/meshcentral/test' })).statusCode, 403)
  assert.equal((await (await app(over, 'operator', true)).inject({ method: 'POST', url: '/api/plugins/meshcentral/test' })).statusCode, 403)
  const r = await (await app(over, 'operator')).inject({ method: 'POST', url: '/api/plugins/meshcentral/test' })
  assert.deepEqual([r.json().data.devices, r.json().data.online], [2, 1])
  assert.equal(audits.length, 1); assert.ok(!JSON.stringify(audits).includes('sekret'))
})
