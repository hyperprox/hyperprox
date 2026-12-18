// "Send a file to my screen" and the viewers' server side against a REAL SSH host. Skipped unless these are set:
//   HPX_LIVE_HOST (target address), HPX_LIVE_PASSWORD (its root password). The host needs heif-enc (libheif-examples) and
//   exiftool (libimage-exiftool-perl) for the HEIC and EXIF checks.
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
const SCRATCH = `/tmp/hpx-live-files-${process.pid}`
import jpeg from 'jpeg-js'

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
  await asOwner(() => sh(`rm -rf ${SCRATCH} /root/.cache/hpx-offers /usr/local/bin/hpx /usr/local/bin/hpx-open /usr/local/bin/hpx-get /usr/local/bin/hpx-edit /root/.local/bin/hpx /root/.local/bin/hpx-open /root/.local/bin/hpx-get /root/.local/bin/hpx-edit; true`).catch(() => undefined))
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


const shOut = async (cmd: string) => (await asOwner(() => sh(cmd))).output
const pic = (w: number, h: number) => { const d = Buffer.alloc(w * h * 4); for (let i = 0; i < d.length; i += 4) { d[i] = (i / 4) % w; d[i + 1] = 90; d[i + 2] = 160; d[i + 3] = 255 } return Buffer.from(jpeg.encode({ data: d, width: w, height: h }, 85).data) }

test('live: install the helper as root into /usr/local/bin; a login shell finds it; it runs and explains how it is installed', { skip }, async () => {
  assert.equal((await call('POST', 'mkdir', { path: SCRATCH })).statusCode, 200)
  const r = await call('POST', 'helper')
  assert.equal(r.statusCode, 200, r.body)
  assert.deepEqual(r.json().data.files, ['/usr/local/bin/hpx', '/usr/local/bin/hpx-open', '/usr/local/bin/hpx-get', '/usr/local/bin/hpx-edit'])
  assert.equal(r.json().data.verified, true, r.body)
  const out = await shOut("ls -l /usr/local/bin/hpx; bash -lc 'command -v hpx'; hpx help")
  assert.match(out, /-rwxr-xr-x.*hpx/); assert.match(out, /^\/usr\/local\/bin\/hpx$/m); assert.match(out, /Usage: hpx open\|edit\|get \[-v\] FILE/)
  assert.match(out, /More \(\.\.\.\) > Install hpx on this host/)
  const st = (await call('GET', 'helper')).json().data
  assert.deepEqual([st.installed, st.current, st.found], [true, true, '/usr/local/bin'])
  assert.ok(rows.some(x => x.action === 'deck.sftp.helper_install'))
})

test('live: an hpx open offer is taken once, names the file, and a made-up or stale one is refused', { skip }, async () => {
  assert.equal((await upload('report.pdf', '%PDF-1.4 test')).statusCode, 200)
  const out = await shOut(`cd ${SCRATCH} && setsid -w /usr/local/bin/hpx open report.pdf 2>/dev/null | od -An -c | tr -d ' \\n'`)
  const nonce = /5113;hpx;v=1;n=([0-9a-f]{32})/.exec(out)?.[1]
  assert.ok(nonce, out)
  const ok = await call('POST', 'offer', { nonce })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.deepEqual(ok.json().data, { action: 'open', path: `${SCRATCH}/report.pdf`, name: 'report.pdf', size: 13 })
  assert.equal((await call('POST', 'offer', { nonce })).statusCode, 404, 'used up')
  assert.equal((await call('POST', 'offer', { nonce: 'f'.repeat(32) })).statusCode, 404, 'made up')
  assert.equal((await call('POST', 'offer', { nonce: '../../etc/passwd' })).statusCode, 400)
  const stale = 'a'.repeat(32)
  await shOut(`printf 'open\\n${SCRATCH}/report.pdf\\n' > /root/.cache/hpx-offers/${stale}; touch -d '20 minutes ago' /root/.cache/hpx-offers/${stale}`)
  assert.equal((await call('POST', 'offer', { nonce: stale })).statusCode, 410)
  const link = 'b'.repeat(32)
  await shOut(`ln -s /etc/hostname /root/.cache/hpx-offers/${link}`)
  assert.equal((await call('POST', 'offer', { nonce: link })).statusCode, 404, 'a link is not an offer')
  assert.ok(rows.some(x => x.action === 'deck.sftp.offer'))
})

test('live: the viewer streams byte ranges with a sandbox CSP and never serves HTML as HTML', { skip }, async () => {
  const body = Array.from({ length: 1000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join('')
  assert.equal((await upload('a.html', body)).statusCode, 200)
  const r = await call('GET', `view?path=${encodeURIComponent(`${SCRATCH}/a.html`)}&text=1`, undefined, { range: 'bytes=100-199' })
  assert.equal(r.statusCode, 206); assert.equal(r.body, body.slice(100, 200))
  assert.equal(r.headers['content-range'], 'bytes 100-199/1000')
  assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8')
  assert.match(String(r.headers['content-security-policy']), /sandbox/)
  assert.equal((await call('GET', `view?path=${encodeURIComponent(`${SCRATCH}/a.html`)}`)).headers['content-type'], 'application/octet-stream')
  assert.equal((await call('GET', `view?path=${encodeURIComponent(`${SCRATCH}/a.html`)}`, undefined, { range: 'bytes=5000-' })).statusCode, 416)
})

test('live: a HEIC from the host becomes a JPEG preview; a RAW shows its embedded JPEG', { skip }, async () => {
  const src = pic(640, 480)
  // Through the shell, so the bytes are exact.
  await asOwner(() => sh(`echo ${src.toString('base64')} | base64 -d > ${SCRATCH}/p.jpg && heif-enc -q 60 ${SCRATCH}/p.jpg -o ${SCRATCH}/p.heic >/dev/null`))
  const h = await call('GET', `preview?path=${encodeURIComponent(`${SCRATCH}/p.heic`)}`)
  assert.equal(h.statusCode, 200, h.body.slice(0, 200)); assert.equal(h.headers['content-type'], 'image/jpeg')
  const dec = jpeg.decode(h.rawPayload)
  assert.deepEqual([dec.width, dec.height], [640, 480])
  const raw = Buffer.concat([Buffer.from('II*\0'), Buffer.alloc(4000, 7), pic(16, 12), Buffer.alloc(100, 0), src, Buffer.alloc(300, 1)])
  await asOwner(() => sh(`echo ${raw.toString('base64')} | base64 -d > ${SCRATCH}/p.dng`))
  const d = await call('GET', `preview?path=${encodeURIComponent(`${SCRATCH}/p.dng`)}`)
  assert.equal(d.statusCode, 200); assert.equal(Buffer.compare(d.rawPayload, src), 0)
  assert.equal((await call('GET', `preview?path=${encodeURIComponent(`${SCRATCH}/a.html`)}`)).statusCode, 400)
})

test('live: EXIF from a real photo, GPS included when the photo has it', { skip }, async () => {
  await asOwner(() => sh(`cp ${SCRATCH}/p.jpg ${SCRATCH}/gps.jpg && exiftool -q -overwrite_original -Make=Acme -Model=X100 -DateTimeOriginal='2026:09:14 18:42:10' -ISO=200 -GPSLatitude=45.4215 -GPSLatitudeRef=N -GPSLongitude=75.6972 -GPSLongitudeRef=W ${SCRATCH}/gps.jpg`))
  const r = await call('GET', `exif?path=${encodeURIComponent(`${SCRATCH}/gps.jpg`)}`)
  assert.equal(r.statusCode, 200, r.body)
  const x = r.json().data
  assert.equal(x.camera, 'Acme X100'); assert.equal(x.iso, 200)
  assert.deepEqual(x.gps, { lat: 45.4215, lon: -75.6972 })
  const plain = (await call('GET', `exif?path=${encodeURIComponent(`${SCRATCH}/p.jpg`)}`)).json().data
  assert.equal(plain.gps, undefined)
})
