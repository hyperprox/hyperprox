// A desktop is only offered where one exists: MeshCentral's agent capabilities (cached), a VM's display, a container.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { capabilitiesOf, capsCache, parseFleet } from '../src/lib/meshcentral/fleet'
import { buildMeshcentralRoutes, meshDeviceUrl, NO_DESKTOP } from '../src/routes/meshcentral'
import { DesktopSessions } from '../src/lib/meshcentral/desktop-sessions'
import { guestDisplay } from '../src/lib/pve-console/display'
import { buildConsoleRoutes } from '../src/routes/pve-console'

const MESH = 'mesh//AbCdEfGhIjKlMnOp1234'
const node = (id: string, caps: unknown, extra: Record<string, unknown> = {}) => ({ _id: id, name: id.slice(7, 13), conn: 1, osdesc: 'Debian GNU/Linux 13 (trixie)', agent: { id: 6, caps }, ...extra })

test('capabilitiesOf: the agent desktop bit decides; unknown until the core reports', () => {
  assert.deepEqual(capabilitiesOf(31), { desktop: 'yes', terminal: true, files: true })
  assert.deepEqual(capabilitiesOf(30), { desktop: 'no', terminal: true, files: true }, 'a headless Linux server')
  assert.deepEqual(capabilitiesOf(24), { desktop: 'unknown', terminal: true, files: false }, 'core not running yet')
  assert.deepEqual(capabilitiesOf(null), { desktop: 'unknown', terminal: true, files: false })
  assert.equal(capabilitiesOf(null, 1).desktop, 'yes', 'Intel AMT has a hardware screen')
})

test('parseFleet: desktop per device, and the last real answer is kept while the agent restarts', () => {
  capsCache.clear()
  const a = 'node//Headless1AbCdEf', b = 'node//Laptop11AbCdEf'
  let f = parseFleet([{ _id: MESH, name: 'Lab' }], { [MESH]: [node(a, 30), node(b, 31)] }, 1000)
  assert.equal(f.devices.find(d => d.id === a)!.desktop, 'no')
  assert.equal(f.devices.find(d => d.id === b)!.desktop, 'yes')
  f = parseFleet([{ _id: MESH, name: 'Lab' }], { [MESH]: [node(a, 24), node(b, undefined)] }, 2000)
  assert.equal(f.devices.find(d => d.id === a)!.desktop, 'no', 'caps 24 (no core) keeps the cached answer')
  assert.equal(f.devices.find(d => d.id === b)!.desktop, 'yes')
  f = parseFleet([{ _id: MESH, name: 'Lab' }], { [MESH]: [node(a, 24)] }, 2000 + 25 * 3600_000)
  assert.equal(f.devices[0].desktop, 'unknown', 'the cache lasts a day')
  capsCache.clear()
})

test('guestDisplay: a container and a VM with vga none or serial have no desktop', () => {
  assert.deepEqual(guestDisplay('lxc', null), { desktop: false, reason: 'container' })
  assert.deepEqual(guestDisplay('qemu', 'none'), { desktop: false, reason: 'no-display' })
  assert.deepEqual(guestDisplay('qemu', 'serial0'), { desktop: false, reason: 'serial' })
  assert.deepEqual(guestDisplay('qemu', 'qxl,memory=32'), { desktop: true })
  assert.deepEqual(guestDisplay('qemu', null), { desktop: true }, 'unset is the default VGA')
})

test('meshDeviceUrl: MeshCentral\'s own page for the device, terminal or files, no login in it', () => {
  assert.equal(meshDeviceUrl('https://mesh.example.test', 'node//Ab$c@d_e-1234', 'terminal'), 'https://mesh.example.test/?gotonode=Ab$c@d_e-1234&viewmode=12')
  assert.equal(meshDeviceUrl('https://mesh.example.test/sub', 'node/dom/AbCdEfGh1234', 'files'), 'https://mesh.example.test/sub/?gotonode=AbCdEfGh1234&viewmode=13')
})

const HEADLESS = 'node//Headless1AbCdEf', NOFILES = 'node//NoFiles1AbCdEf'
const fleet = { at: 1, groups: [], devices: [
  { id: HEADLESS, name: 'web-1', os: 'Debian', osFamily: 'linux' as const, online: true, group: 'Lab', groupId: MESH, lastSeen: null, hostname: null, macs: [], consent: 0, desktop: 'no' as const, terminal: true, files: true },
  { id: NOFILES, name: 'kiosk', os: 'Windows', osFamily: 'windows' as const, online: true, group: 'Lab', groupId: MESH, lastSeen: null, hostname: null, macs: [], consent: 0, desktop: 'yes' as const, terminal: false, files: false },
] }

async function meshApp(session: any, apiToken?: any) {
  const audits: Array<[string, any]> = []
  const f = Fastify()
  f.addHook('onRequest', async req => { (req as any).session = session; if (apiToken) (req as any).apiToken = apiToken })
  await f.register(buildMeshcentralRoutes({
    settings: async () => ({ public_url: 'https://mesh.example.test', login_user: 'hyperprox', login_pass: 'SECRET-PASS' }),
    read: async () => fleet as any, audit: (a, d) => { audits.push([a, d]) }, now: () => Date.now(), sessions: new DesktopSessions(),
  }))
  return { f, audits }
}

const op = { sid: 'S1', email: 'op@example.test', role: 'operator' }

test('desktop/open refuses a machine with no desktop, with the one-line reason', async () => {
  const { f, audits } = await meshApp(op)
  const r = await f.inject({ method: 'POST', url: '/desktop/open', payload: { deviceId: HEADLESS } })
  assert.equal(r.statusCode, 409)
  assert.equal(r.json().code, 'no_desktop')
  assert.equal(r.json().error, NO_DESKTOP)
  assert.equal(audits.length, 0)
})

test('devices/link: operator only, capability checked, audited, never the login', async () => {
  const viewer = await meshApp({ ...op, role: 'viewer' })
  assert.equal((await viewer.f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: HEADLESS, view: 'terminal' } })).statusCode, 403)
  const tok = await meshApp(op, { id: 't' })
  assert.equal((await tok.f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: HEADLESS, view: 'terminal' } })).statusCode, 403)
  const { f, audits } = await meshApp(op)
  assert.equal((await f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: HEADLESS, view: 'desktop' } })).statusCode, 400)
  assert.equal((await f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: 'node//Nope1AbCdEfGh12', view: 'terminal' } })).statusCode, 404)
  assert.equal((await f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: NOFILES, view: 'files' } })).statusCode, 409)
  const r = await f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: HEADLESS, view: 'terminal' } })
  assert.equal(r.statusCode, 200)
  assert.equal(r.json().data.url, 'https://mesh.example.test/?gotonode=Headless1AbCdEf&viewmode=12')
  assert.doesNotMatch(r.body, /SECRET-PASS|hyperprox/)
  assert.deepEqual(audits.map(a => a[0]), ['meshcentral.terminal.link'])
  assert.doesNotMatch(JSON.stringify(audits), /SECRET-PASS/)
})

test('console /display: container and VM display read once, then cached', async () => {
  let reads = 0
  const f = Fastify()
  f.addHook('onRequest', async req => { (req as any).session = op })
  await f.register(buildConsoleRoutes({ now: () => 1000, vga: async t => { reads++; return t.vmid === 5 ? 'serial0' : 'std' } } as any), { prefix: '/api/console' })
  const get = async (t: string) => (await f.inject({ method: 'GET', url: `/api/console/display?target=${t}` })).json()
  assert.deepEqual(await get('lxc-101'), { success: true, data: { desktop: false, reason: 'container', message: 'A container has no desktop — open its terminal.' } })
  assert.equal((await get('qemu-5')).data.desktop, false)
  assert.equal((await get('qemu-6')).data.desktop, true)
  await get('qemu-5')
  assert.equal(reads, 2, 'cached, and a container is never read')
  assert.equal((await f.inject({ method: 'GET', url: '/api/console/display?target=host-x' })).statusCode, 400)
})
