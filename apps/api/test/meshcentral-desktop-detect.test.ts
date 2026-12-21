// A desktop is only offered where one exists: MeshCentral's agent capabilities (cached), a VM's display, a container.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { capabilitiesOf, capsCache, parseFleet } from '../src/lib/meshcentral/fleet'
import { allowedGroups, buildMeshcentralRoutes, connection, createdByHyperProx, meshDeviceUrl, NO_DESKTOP } from '../src/routes/meshcentral'
import { httpOnLanOnly, settingsChangeProblem } from '../src/lib/plugin-host'
import { requiredRole } from '../src/lib/roles'
import { findPlugin } from '../src/plugins'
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
const OTHER = 'mesh//OtherGroupAbCdEf12', OUTSIDE = 'node//Outside1AbCdEf'
const fleet = { at: 1, groups: [
  { id: MESH, name: 'Lab', total: 2, online: 2, consent: 0, creator: 'user//hyperprox' },
  { id: OTHER, name: 'Client', total: 1, online: 1, consent: 0, creator: 'user//someone' },
], devices: [
  { id: HEADLESS, name: 'web-1', os: 'Debian', osFamily: 'linux' as const, online: true, group: 'Lab', groupId: MESH, lastSeen: null, hostname: null, macs: [], consent: 0, desktop: 'no' as const, terminal: true, files: true },
  { id: NOFILES, name: 'kiosk', os: 'Windows', osFamily: 'windows' as const, online: true, group: 'Lab', groupId: MESH, lastSeen: null, hostname: null, macs: [], consent: 0, desktop: 'yes' as const, terminal: false, files: false },
  { id: OUTSIDE, name: 'client-pc', os: 'Windows', osFamily: 'windows' as const, online: true, group: 'Client', groupId: OTHER, lastSeen: null, hostname: null, macs: [], consent: 0, desktop: 'yes' as const, terminal: true, files: true },
] }

/** A stored allowlist of just the Lab group unless `extra` says otherwise; `installed` false = plug-in absent. */
async function meshApp(session: any, apiToken?: any, extra: Record<string, string | undefined> = { desktop_groups: MESH }, opts: { installed?: boolean; confirm?: boolean } = {}) {
  const audits: Array<[string, any]> = []
  const store: Record<string, string> = { public_url: 'https://mesh.example.test', login_user: '~t:abc', login_pass: 'SECRET-PASS' }
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) store[k] = v
  const saves: string[][] = []
  const f = Fastify()
  f.addHook('onRequest', async req => { (req as any).session = session; if (apiToken) (req as any).apiToken = apiToken })
  await f.register(buildMeshcentralRoutes({
    settings: async () => ({ ...store }),
    read: async () => fleet as any, audit: (a, d) => { audits.push([a, d]) }, now: () => Date.now(), sessions: new DesktopSessions(),
    saveAllowlist: async ids => { saves.push(ids); store.desktop_groups = ids.join(',') },
    installed: async () => opts.installed ?? true,
    account: { confirm: async (_req: any, reply: any) => { if (opts.confirm === false) { reply.status(403).send({ ok: false, code: 'confirm_required' }); return false } return true } } as any,
  }))
  return { f, audits, saves, store }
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
  assert.doesNotMatch(r.body, /SECRET-PASS|~t:abc/)
  assert.deepEqual(audits.map(a => a[0]), ['meshcentral.terminal.link'])
  assert.doesNotMatch(JSON.stringify(audits), /SECRET-PASS/)
})

test('console /display: container and VM display read once, then cached', async () => {
  let reads = 0
  const f = Fastify()
  f.addHook('onRequest', async req => { (req as any).session = op })
  await f.register(buildConsoleRoutes({ now: () => 1000, exclusions: async () => ['qemu-9'], guest: async t => ({ name: `g${t.vmid}`, running: true, tags: t.vmid === 8 ? 'hyperprox-ignore' : '' }), vga: async t => { reads++; return t.vmid === 5 ? 'serial0' : 'std' } } as any), { prefix: '/api/console' })
  const get = async (t: string) => (await f.inject({ method: 'GET', url: `/api/console/display?target=${t}` })).json()
  assert.deepEqual(await get('lxc-101'), { success: true, data: { desktop: false, reason: 'container', message: 'A container has no desktop — open its terminal.' } })
  assert.equal((await get('qemu-5')).data.desktop, false)
  assert.equal((await get('qemu-6')).data.desktop, true)
  await get('qemu-5')
  assert.equal(reads, 2, 'cached, and a container is never read')
  assert.equal((await f.inject({ method: 'GET', url: '/api/console/display?target=host-x' })).statusCode, 400)
})

test('meshDeviceUrl refuses an address that is not http(s); devices/link answers 409', async () => {
  assert.throws(() => meshDeviceUrl('javascript:alert(1)', 'node//AbCdEfGh1234', 'terminal'))
  assert.throws(() => meshDeviceUrl('not a url', 'node//AbCdEfGh1234', 'terminal'))
  const { f, audits } = await meshApp(op, undefined, { public_url: 'ftp://mesh.example.test', desktop_groups: MESH })
  const r = await f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: HEADLESS, view: 'terminal' } })
  assert.equal(r.statusCode, 409)
  assert.equal(audits.length, 0)
})


test('desktop/open and devices/link refuse machines outside the allowed groups; the list marks them', async () => {
  const { f, audits } = await meshApp(op)
  for (const [url, payload] of [['/desktop/open', { deviceId: OUTSIDE }], ['/devices/link', { deviceId: OUTSIDE, view: 'terminal' }]] as const) {
    const r = await f.inject({ method: 'POST', url, payload })
    assert.equal(r.statusCode, 403, url)
    assert.equal(r.json().code, 'group_not_allowed')
  }
  assert.equal(audits.length, 0)
  const list = (await f.inject({ method: 'GET', url: '/devices' })).json().data
  assert.equal(list.devices.find((x: any) => x.id === OUTSIDE).openable, false)
  assert.equal(list.devices.find((x: any) => x.id === HEADLESS).openable, true)
  assert.ok(list.groups.every((g: any) => !('creator' in g)), 'creator ids stay on the server')
  const allowed = await meshApp(op, undefined, { desktop_groups: `${MESH},${OTHER}` })
  assert.equal((await allowed.f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: OUTSIDE, view: 'terminal' } })).statusCode, 200)
})

test('console /display: operator only, excluded guests refused before their display is read', async () => {
  let reads = 0
  const mk = async (session: any, apiToken?: any) => {
    const f = Fastify()
    f.addHook('onRequest', async req => { (req as any).session = session; if (apiToken) (req as any).apiToken = apiToken })
    await f.register(buildConsoleRoutes({ now: () => 1000, exclusions: async () => ['qemu-9'], guest: async t => ({ name: `g${t.vmid}`, running: true, tags: t.vmid === 8 ? 'hyperprox-ignore' : '' }), vga: async () => { reads++; return 'std' } } as any), { prefix: '/api/console' })
    return f
  }
  assert.equal((await (await mk({ ...op, role: 'viewer' })).inject({ method: 'GET', url: '/api/console/display?target=qemu-6' })).statusCode, 403)
  assert.equal((await (await mk(op, { id: 't' })).inject({ method: 'GET', url: '/api/console/display?target=qemu-6' })).statusCode, 403)
  const f = await mk(op)
  assert.equal((await f.inject({ method: 'GET', url: '/api/console/display?target=qemu-9' })).statusCode, 409)
  assert.equal((await f.inject({ method: 'GET', url: '/api/console/display?target=qemu-8' })).statusCode, 409)
  assert.equal(reads, 0)
})



test('after seeding, a new group needs an admin tick (confirmed, audited); HyperProx-made groups are added by themselves', async () => {
  const { f, audits, store } = await meshApp({ ...op, role: 'admin' }, undefined, { desktop_groups: '' })
  assert.equal((await f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: OUTSIDE, view: 'terminal' } })).statusCode, 403, 'a new outside group is not opened')
  assert.equal((await f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: HEADLESS, view: 'terminal' } })).statusCode, 200, 'the HyperProx-made group is')
  const g = (await f.inject({ method: 'GET', url: '/groups' })).json().data.groups
  assert.deepEqual(g.map((x: any) => [x.id, x.allowed, x.auto]), [[MESH, true, true], [OTHER, false, false]])
  const save = await f.inject({ method: 'POST', url: '/groups/allowed', payload: { groupIds: [OTHER, 'mesh//NotThereAbCdEf12'] } })
  assert.equal(save.statusCode, 200)
  assert.equal(store.desktop_groups, OTHER, 'unknown ids are dropped')
  assert.ok(audits.some(a => a[0] === 'meshcentral.groups.allowed' && a[1].added.includes('Client')))
  assert.equal((await f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: OUTSIDE, view: 'terminal' } })).statusCode, 200)
  const op2 = await meshApp(op)
  assert.equal((await op2.f.inject({ method: 'GET', url: '/groups' })).statusCode, 403, 'operators cannot see or change the list')
  const cancelled = await meshApp({ ...op, role: 'admin' }, undefined, { desktop_groups: '' }, { confirm: false })
  await cancelled.f.inject({ method: 'POST', url: '/groups/allowed', payload: { groupIds: [OTHER] } })
  assert.equal(cancelled.store.desktop_groups, '', 'nothing saved without the confirm')
})

test('plug-in not installed or not connected: the remote-desktop routes are absent (404), nothing is read or seeded', async () => {
  const { f, audits, saves } = await meshApp({ ...op, role: 'admin' }, undefined, {}, { installed: false })
  for (const [method, url, payload] of [
    ['POST', '/desktop/open', { deviceId: HEADLESS }], ['POST', '/devices/link', { deviceId: HEADLESS, view: 'terminal' }],
    ['GET', '/groups', undefined], ['POST', '/groups/allowed', { groupIds: [] }],
  ] as const) {
    const r = await f.inject({ method, url, ...(payload ? { payload } : {}) })
    assert.equal(r.statusCode, 404, url)
    assert.equal(r.json().code, 'plugin_not_installed')
  }
  assert.equal(saves.length, 0); assert.equal(audits.length, 0)
})

test('loginStored: a plug-in with a user and password login is connected only with both stored', async () => {
  const { loginStored } = await import('../src/routes/plugins')
  const m = { auth: { kind: 'basic', userSetting: 'login_user', passSetting: 'login_pass' } }
  assert.equal(loginStored(m, { public_url: 'https://x.example.test' }), false)
  assert.equal(loginStored(m, { login_user: 'u', login_pass: 'p' }), true)
  assert.equal(loginStored({ auth: { kind: 'none' } }, {}), true)
})

test('createdByHyperProx: only the service account `user/<domain>/hyperprox`, never the configured login', () => {
  assert.equal(createdByHyperProx({ id: MESH, creator: 'user//hyperprox' }), true)
  assert.equal(createdByHyperProx({ id: 'mesh/corp/AbCdEfGh1234', creator: 'user/corp/hyperprox' }), true)
  assert.equal(createdByHyperProx({ id: 'mesh/corp/AbCdEfGh1234', creator: 'user//hyperprox' }), false, 'another domain')
  assert.equal(createdByHyperProx({ id: MESH, creator: 'user//admin' }), false)
  assert.equal(createdByHyperProx({ id: MESH, creator: 'user//hyperprox2' }), false)
  // An external install signed in as its administrator: the admin's groups are not added by themselves.
  const groups = [{ id: MESH, creator: 'user//hyperprox' }, { id: OTHER, creator: 'user//admin' }]
  assert.deepEqual([...allowedGroups({ login_user: 'admin', desktop_groups: '' }, groups)], [MESH])
  assert.deepEqual([...allowedGroups({ desktop_groups: `${OTHER}, junk` }, groups)].sort(), [MESH, OTHER].sort())
  assert.deepEqual([...allowedGroups({}, groups)].sort(), [MESH, OTHER].sort(), 'never stored: every visible group counts')
})

test('upgrade: an existing setup with no stored list keeps working, and operator routes never write it', async () => {
  const { f, saves, audits } = await meshApp(op, undefined, {})
  assert.equal((await f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: OUTSIDE, view: 'terminal' } })).statusCode, 200, 'a group HyperProx did not create still opens')
  const list = (await f.inject({ method: 'GET', url: '/devices' })).json().data
  assert.ok(list.devices.every((x: any) => x.openable === true))
  assert.equal(saves.length, 0, 'GET /devices and the operator routes do not seed')
  assert.ok(!audits.some(a => a[0] === 'meshcentral.groups.seeded'))
})

test('seeding: an admin opening the list stores every visible group once, audited with who', async () => {
  const { f, saves, audits } = await meshApp({ ...op, role: 'admin', email: 'admin@example.test' }, undefined, {})
  await f.inject({ method: 'GET', url: '/groups' }); await f.inject({ method: 'GET', url: '/groups' })
  assert.deepEqual(saves, [[MESH, OTHER]])
  const seeded = audits.filter(a => a[0] === 'meshcentral.groups.seeded')
  assert.equal(seeded.length, 1)
  assert.equal(seeded[0][1].groups, 2); assert.equal(seeded[0][1].via, 'settings')
  assert.match(JSON.stringify(seeded[0][1]), /admin@example\.test/)
})

test('external install: a login saved by hand and tested seeds the list on that first connect, with who', async () => {
  const { f, audits, saves } = await meshApp(op, undefined, {})
  assert.equal((await f.inject({ method: 'POST', url: '/test' })).json().data.ok, true)
  assert.deepEqual(saves, [[MESH, OTHER]])
  const seeded = audits.find(a => a[0] === 'meshcentral.groups.seeded')!
  assert.equal(seeded[1].via, 'connect'); assert.match(JSON.stringify(seeded[1]), /op@example\.test/)
})

test('operators may open machine links (role table)', () => {
  assert.equal(requiredRole('POST', '/api/plugins/meshcentral/devices/link'), 'operator')
  assert.equal(requiredRole('POST', '/api/plugins/meshcentral/groups/allowed'), 'admin')
})

test('insecure_tls: turning it on needs the login token entered again in the same save', () => {
  const m = findPlugin('meshcentral')!.manifest
  const stored = { public_url: 'https://mesh.example.test', login_user: '~t:abc', login_pass: 'x', insecure_tls: 'no' }
  assert.match(settingsChangeProblem(m, stored, { ...stored, login_pass: '', insecure_tls: 'yes' }) ?? '', /Turning on "Accept a self-signed certificate.*Login token password/)
  assert.equal(settingsChangeProblem(m, stored, { ...stored, login_pass: 'new', insecure_tls: 'yes' }), null)
  assert.equal(settingsChangeProblem(m, { ...stored, insecure_tls: 'yes' }, { ...stored, login_pass: '', insecure_tls: 'yes' }), null, 'already on')
  assert.equal(settingsChangeProblem(m, stored, { ...stored, login_pass: '', insecure_tls: 'no' }), null)
})

test('plain http only to a private or LAN address; the connection refuses it otherwise', () => {
  for (const ok of ['https://mesh.example.test', 'http://10.0.0.5:4430', 'http://192.0.2.1.nip', 'http://meshbox', 'http://mesh.lan', 'http://localhost:4430', 'http://[fd00::5]'])
    assert.equal(httpOnLanOnly(ok), !ok.includes('nip'), ok)
  assert.equal(httpOnLanOnly('http://mesh.example.test'), false)
  assert.equal(httpOnLanOnly('http://8.8.8.8'), false)
  const c = connection({ public_url: 'http://mesh.example.test', login_user: '~t:abc', login_pass: 'p' })
  assert.ok('fixes' in c && c.id === 'unreachable')
  assert.ok(!('fixes' in connection({ public_url: 'http://10.1.2.3', login_user: '~t:abc', login_pass: 'p' })))
})
