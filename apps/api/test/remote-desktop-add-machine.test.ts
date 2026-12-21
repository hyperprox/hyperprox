import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { requiredRole } from '../src/lib/roles'
import { installBase, installGroupKey, installLog, linuxInstallScript, findInstalled, installTransportProblem } from '../src/lib/meshcentral/install'
import { InstallJobs, InstallRefusal, type ResolvedMachine } from '../src/lib/meshcentral/install-jobs'
import { CONSENT, devicePrivacy, privacyOf, withPrivacy, privacyRefusalText } from '../src/lib/meshcentral/privacy'
import { parseMachineTarget, targetId } from '../src/lib/machine-target'
import { parseFleet, type Fleet } from '../src/lib/meshcentral/fleet'
import { agentNotice } from '../src/lib/meshcentral/desktop'
import { buildMeshcentralRoutes } from '../src/routes/meshcentral'
import { DesktopSessions } from '../src/lib/meshcentral/desktop-sessions'

const GROUP = 'mesh//AbCdEfGhIjKlMnOp1234'
const OTHER = 'mesh//ZyXwVuTsRqPoNm9876'

// -- Install script ---------------------------------------------------------------------------------------------------

test('linuxInstallScript: MeshCentral\'s own installer for the group, values validated and single-quoted', () => {
  const s = linuxInstallScript({ url: 'https://remote.example.test/', groupId: GROUP })
  assert.match(s, /^SERVER='https:\/\/remote\.example\.test'$/m)
  assert.match(s, /^GROUP='AbCdEfGhIjKlMnOp1234'$/m)
  assert.match(s, /"\$SERVER\/meshagents\?script=1"/)
  assert.match(s, /bash \.\/meshinstall\.sh "\$SERVER" "\$GROUP"/)
  assert.ok(!s.includes('--no-check-certificate'), 'certificates are checked unless the owner said otherwise')
  assert.doesNotMatch(s, /--no-check-certificate|curl[^\n]* -k\b|rejectUnauthorized/)
  assert.match(s, /wget -q --https-only /)
  assert.match(s, /curl -fsS --proto =https /)
  // The installer runs as root: never fetched over http, never with certificate checks off.
  assert.throws(() => linuxInstallScript({ url: 'https://remote.example.test', groupId: GROUP, insecureTLS: true }), /skip certificate checks/)
  assert.throws(() => linuxInstallScript({ url: 'http://remote.example.test', groupId: GROUP }), /https:\/\//)
  assert.equal(installTransportProblem({ url: 'https://remote.example.test' }), null)
  assert.throws(() => linuxInstallScript({ url: "https://x.test/'; rm -rf /; '", groupId: GROUP }))
  assert.throws(() => linuxInstallScript({ url: 'https://user:pw@x.test', groupId: GROUP }), /must not carry a login/)
  assert.throws(() => linuxInstallScript({ url: 'ftp://x.test', groupId: GROUP }))
  assert.throws(() => installGroupKey("mesh//abc'def$(id)"))
  assert.equal(installBase('https://remote.example.test/sub/'), 'https://remote.example.test/sub')
})

test('installLog: last lines only, escapes stripped, the group key masked', () => {
  const lines = installLog('one\r\n\u001b[32mtwo\u001b[0m\nusing AbCdEfGhIjKlMnOp1234\n', GROUP)
  assert.deepEqual(lines, ['one', 'two', 'using <group>'])
  assert.equal(installLog(Array.from({ length: 50 }, (_, i) => `l${i}`).join('\n')).length, 30)
})

const dev = (over: Partial<Fleet['devices'][number]>): Fleet['devices'][number] => ({
  id: 'node//Dev1AbCdEfGh1234', name: 'web-1', os: 'Debian', osFamily: 'linux', online: true, group: 'Lab', groupId: GROUP,
  lastSeen: null, hostname: null, macs: [], consent: 0, ...over,
})

test('findInstalled: a network card wins, then a new device with the name, then the only new device', () => {
  const before = { devices: [dev({ id: 'node//Old1AbCdEfGh1234', name: 'old' })] }
  const mac = dev({ id: 'node//Mac1AbCdEfGh1234', name: 'renamed', macs: ['BC:24:11:00:00:01'] })
  assert.equal(findInstalled(before, { devices: [...before.devices, mac] }, GROUP, { name: 'web-1', macs: ['bc:24:11:00:00:01'] })?.id, mac.id)
  const a = dev({ id: 'node//New1AbCdEfGh1234', name: 'web-1' }), b = dev({ id: 'node//New2AbCdEfGh1234', name: 'db-1' })
  assert.equal(findInstalled(before, { devices: [a, b] }, GROUP, { name: 'WEB-1.lan' })?.id, a.id)
  assert.equal(findInstalled(before, { devices: [b] }, GROUP, { name: 'web-1' })?.id, b.id, 'the only new device in the group')
  assert.equal(findInstalled(before, { devices: [a, b] }, GROUP, { name: 'other' }), null, 'two new strangers: not guessed')
  assert.equal(findInstalled(before, { devices: [dev({ groupId: OTHER })] }, GROUP, { name: 'web-1' }), null, 'another group does not count')
  assert.equal(findInstalled(before, { devices: [dev({ online: false })] }, GROUP, { name: 'web-1' }), null, 'offline does not count')
})

// -- Machine targets --------------------------------------------------------------------------------------------------

test('parseMachineTarget: Deck ids for guests (home, remote) and hand-added hosts; never nodes', () => {
  assert.deepEqual(parseMachineTarget('lxc-238'), { cluster: 'home', kind: 'lxc', vmid: 238 })
  assert.deepEqual(parseMachineTarget('qemu-340'), { cluster: 'home', kind: 'qemu', vmid: 340 })
  assert.deepEqual(parseMachineTarget('rc-c0123456789-lxc-101'), { cluster: 'c0123456789', kind: 'lxc', vmid: 101 })
  assert.deepEqual(parseMachineTarget('ssh-router'), { cluster: 'home', kind: 'host', hostId: 'ssh-router' })
  for (const bad of ['node-pve1', 'rc-c0123456789-node-pve1', 'lxc-0', 'lxc-1;id', 'plugin-mikrotik', '', null, 42]) assert.equal(parseMachineTarget(bad), null, String(bad))
  assert.equal(targetId(parseMachineTarget('rc-c0123456789-qemu-7')!), 'rc-c0123456789-qemu-7')
})

// -- Privacy (MeshCentral consent flags) ------------------------------------------------------------------------------

test('privacy: invisible by default; ask and notice set only the desktop bits', () => {
  assert.deepEqual(privacyOf(0), { ask: false, notice: false })
  const terminalPrompt = 0x10, filesNotify = 0x04
  const f = withPrivacy(terminalPrompt | filesNotify, { ask: true, notice: true })
  assert.equal(f & CONSENT.DESKTOP_PROMPT, CONSENT.DESKTOP_PROMPT)
  assert.equal(f & CONSENT.DESKTOP_NOTIFY, CONSENT.DESKTOP_NOTIFY)
  assert.equal(f & CONSENT.DESKTOP_PRIVACYBAR, CONSENT.DESKTOP_PRIVACYBAR)
  assert.equal(f & (terminalPrompt | filesNotify), terminalPrompt | filesNotify, 'terminal and files flags kept')
  assert.equal(withPrivacy(f, { ask: false, notice: false }), terminalPrompt | filesNotify)
  assert.deepEqual(devicePrivacy(0, CONSENT.DESKTOP_PROMPT), { ask: false, notice: false, group: { ask: true, notice: false } })
  assert.match(privacyRefusalText('Access Denied'), /Manage devices/)
})

test('parseFleet: reads device and group consent flags', () => {
  const f = parseFleet([{ _id: GROUP, name: 'Lab', consent: 8 }], { [GROUP]: [{ _id: 'node//Dev1AbCdEfGh1234', name: 'a', conn: 1, consent: 65 }] })
  assert.equal(f.devices[0].consent, 65)
  assert.equal(f.groups[0].consent, 8)
})

test('agentNotice: only the agent\'s console line, cleaned', () => {
  assert.equal(agentNotice('{"ctrlChannel":"102938","type":"console","msg":"Waiting for user to grant access..."}'), 'Waiting for user to grant access...')
  assert.equal(agentNotice('{"ctrlChannel":"102938","type":"console","msg":"<b>x</b>\\u0007"}'), 'b x /b')
  assert.equal(agentNotice('{"ctrlChannel":"102938","type":"pong"}'), null)
  assert.equal(agentNotice('not json'), null)
})

// -- Install jobs -----------------------------------------------------------------------------------------------------

function machine(over: Partial<ResolvedMachine> = {}, result = { code: 0, output: 'ok\nHPX-MESH-INSTALLED\n', timedOut: false }) {
  const scripts: string[] = []
  const m: ResolvedMachine = { name: 'web-1', macs: [], running: true, windows: false, run: async (s, o) => { scripts.push(s); o.onData?.(result.output); return result }, ...over }
  return { m, scripts }
}

function jobs(m: ResolvedMachine, fleets: Fleet[], conn: { url: string; insecureTLS?: boolean } = { url: 'https://remote.example.test' }) {
  let t = 0, reads = 0
  const audits: string[] = []
  const j = new InstallJobs({
    readFleet: async () => fleets[Math.min(reads++, fleets.length - 1)],
    resolve: async () => m,
    conn: async () => conn,
    audit: a => { audits.push(a) },
    now: () => t,
    sleep: async ms => { t += ms },
  })
  return { j, audits }
}

const settle = async (j: InstallJobs, id: string) => { for (let i = 0; i < 200; i++) { const s = j.get(id, 'S1')!; if (s.state === 'done' || s.state === 'failed') return s; await new Promise(r => setImmediate(r)) } throw new Error('did not settle') }
const fleetOf = (devices: Fleet['devices']): Fleet => ({ at: 0, groups: [{ id: GROUP, name: 'Lab', total: 0, online: 0, consent: 0 }], devices })

test('InstallJobs: runs the group\'s installer, waits for the device, shows it; owner only', async () => {
  const { m, scripts } = machine()
  const { j, audits } = jobs(m, [fleetOf([]), fleetOf([]), fleetOf([dev({})])])
  const job = await j.start({ owner: 'S1', by: { by: 'o@example.test' }, groupId: GROUP, target: 'lxc-238' })
  const done = await settle(j, job.id)
  assert.equal(done.state, 'done')
  assert.equal(done.device?.name, 'web-1')
  assert.match(scripts[0], /GROUP='AbCdEfGhIjKlMnOp1234'/)
  assert.deepEqual(audits, ['meshcentral.install', 'meshcentral.install.done'])
  assert.equal(j.get(job.id, 'S2'), null, 'another sign-in cannot see it')
  assert.ok(!done.log.includes('HPX-MESH-INSTALLED'))
})

test('InstallJobs: refuses unknown groups, Windows and stopped machines before running anything', async () => {
  const { m, scripts } = machine({ windows: true })
  await assert.rejects(jobs(m, [fleetOf([])]).j.start({ owner: 'S1', by: {}, groupId: OTHER, target: 'qemu-1' }), (e: any) => e instanceof InstallRefusal && e.code === 'no_group')
  await assert.rejects(jobs(m, [fleetOf([])]).j.start({ owner: 'S1', by: {}, groupId: GROUP, target: 'qemu-1' }), (e: any) => e.code === 'windows')
  await assert.rejects(jobs(machine({ running: false }).m, [fleetOf([])]).j.start({ owner: 'S1', by: {}, groupId: GROUP, target: 'lxc-1' }), (e: any) => e.code === 'stopped')
  assert.equal(scripts.length, 0)
})

test('InstallJobs: an http MeshCentral or one with certificate checks off is refused; nothing runs, nothing audited', async () => {
  for (const conn of [{ url: 'http://remote.example.test' }, { url: 'https://remote.example.test', insecureTLS: true }]) {
    const { m, scripts } = machine()
    const { j, audits } = jobs(m, [fleetOf([])], conn)
    await assert.rejects(j.start({ owner: 'S1', by: {}, groupId: GROUP, target: 'lxc-238' }), (e: any) => e instanceof InstallRefusal && e.code === 'insecure_transport')
    assert.equal(scripts.length, 0)
    assert.deepEqual(audits, [])
  }
})

test('InstallJobs: a failed installer is reported with its last lines; one that never appears times out', async () => {
  const bad = jobs(machine({}, { code: 6, output: 'MeshCentral did not send its install script.', timedOut: false }).m, [fleetOf([])])
  const a = await bad.j.start({ owner: 'S1', by: {}, groupId: GROUP, target: 'lxc-238' })
  const fa = await settle(bad.j, a.id)
  assert.equal(fa.state, 'failed')
  assert.match(fa.detail, /exit code 6/)
  assert.deepEqual(fa.log, ['MeshCentral did not send its install script.'])
  const never = jobs(machine().m, [fleetOf([])])
  const b = await never.j.start({ owner: 'S1', by: {}, groupId: GROUP, target: 'lxc-238' })
  const fb = await settle(never.j, b.id)
  assert.equal(fb.state, 'failed')
  assert.match(fb.detail, /did not come online/)
})

// -- Routes -----------------------------------------------------------------------------------------------------------

async function app(session: any, over: Record<string, any> = {}, apiToken?: any) {
  const audits: Array<[string, any]> = []
  const requests: any[] = []
  const f = Fastify()
  f.addHook('onRequest', async req => { (req as any).session = session; if (apiToken) (req as any).apiToken = apiToken })
  await f.register(buildMeshcentralRoutes({
    settings: async () => ({ public_url: 'https://remote.example.test', login_user: 'hyperprox', login_pass: 'SECRET-PASS', desktop_groups: GROUP }),
    installed: async () => true, saveAllowlist: async () => {},
    read: async () => ({ at: 1, groups: [{ id: GROUP, name: 'Lab', total: 1, online: 1, consent: CONSENT.DESKTOP_NOTIFY }], devices: [dev({ consent: 0x10 })] }),
    audit: (a, d) => { audits.push([a, d]) }, now: () => 1_000, sessions: new DesktopSessions(),
    request: async (_c, cmd) => { requests.push(cmd); return over.answer ?? { action: cmd.action, result: 'ok', cookie: 'INVITE-COOKIE-0123456789' } },
    targets: async () => ({ targets: [{ id: 'lxc-238', name: 'web-1', kind: 'lxc', cluster: null, running: true, via: 'x' }], problems: [] }),
    resolve: async () => machine().m,
    // Fake time, so a job started here finishes at once instead of polling for minutes.
    installs: jobs(machine().m, [fleetOf([]), fleetOf([dev({})])]).j,
    ...over,
  }))
  return { f, audits, requests }
}

const OP = { sid: 'S1', email: 'o@example.test', role: 'operator' }
const ADMIN = { ...OP, role: 'admin' }

test('devices: each device carries its own and its group\'s ask/notice setting, never raw flags', async () => {
  const { f } = await app(OP)
  const d = (await f.inject({ method: 'GET', url: '/devices' })).json().data
  assert.deepEqual(d.devices[0].privacy, { ask: false, notice: false, group: { ask: false, notice: true } })
  assert.equal(d.devices[0].consent, undefined)
  assert.equal(d.groups[0].consent, undefined)
})

test('devices/privacy: admin only, sends changedevice with only the desktop bits changed, audited; refusal explained', async () => {
  const viewer = await app({ ...OP, role: 'viewer' })
  assert.equal((await viewer.f.inject({ method: 'POST', url: '/devices/privacy', payload: { deviceId: dev({}).id, ask: true, notice: false } })).statusCode, 403)
  const op = await app(OP)
  const byOp = await op.f.inject({ method: 'POST', url: '/devices/privacy', payload: { deviceId: dev({}).id, ask: false, notice: false } })
  assert.equal(byOp.statusCode, 403, 'an operator cannot change whether the person at the screen is asked')
  assert.equal(op.requests.length, 0)
  assert.equal(requiredRole('POST', '/api/plugins/meshcentral/devices/privacy'), 'admin')
  const tok = await app(ADMIN, {}, { name: 'ci' })
  assert.equal((await tok.f.inject({ method: 'POST', url: '/devices/privacy', payload: { deviceId: dev({}).id, ask: true, notice: false } })).statusCode, 403)
  const { f, requests, audits } = await app(ADMIN)
  const r = await f.inject({ method: 'POST', url: '/devices/privacy', payload: { deviceId: dev({}).id, ask: true, notice: false } })
  assert.equal(r.statusCode, 200)
  assert.deepEqual(requests[0], { action: 'changedevice', nodeid: dev({}).id, consent: 0x10 | CONSENT.DESKTOP_PROMPT })
  assert.deepEqual(r.json().data.privacy, { ask: true, notice: false, group: { ask: false, notice: true } })
  assert.equal(audits.at(-1)![0], 'meshcentral.privacy')
  const denied = await app(ADMIN, { answer: { action: 'changedevice', result: 'Access Denied' } })
  const rd = await denied.f.inject({ method: 'POST', url: '/devices/privacy', payload: { deviceId: dev({}).id, ask: false, notice: true } })
  assert.equal(rd.statusCode, 403)
  assert.match(rd.json().error, /Manage devices/)
  assert.equal((await f.inject({ method: 'POST', url: '/devices/privacy', payload: { deviceId: dev({}).id, ask: 'yes', notice: false } })).statusCode, 400)
})

test('install/link: MeshCentral invite for the group, built on the saved address, hours bounded, audited', async () => {
  const { f, requests, audits } = await app(OP)
  const r = await f.inject({ method: 'POST', url: '/install/link', payload: { groupId: GROUP, hours: 48 } })
  assert.equal(r.statusCode, 200)
  assert.equal(r.json().data.url, 'https://remote.example.test/agentinvite?c=INVITE-COOKIE-0123456789')
  assert.deepEqual(requests[0], { action: 'createInviteLink', meshid: GROUP, expire: 48, flags: 2 })
  assert.deepEqual(audits.at(-1), ['meshcentral.install.link', { by: 'o@example.test', group: 'Lab', hours: 48, server: 'remote.example.test' }])
  assert.equal((await f.inject({ method: 'POST', url: '/install/link', payload: { groupId: GROUP, hours: 500 } })).statusCode, 400)
  assert.equal((await f.inject({ method: 'POST', url: '/install/link', payload: { groupId: OTHER } })).statusCode, 404)
  assert.ok(!r.body.includes('SECRET'))
})


test('install/link: a padded MeshCentral cookie (= at the end, @ and $ inside) is accepted', async () => {
  const cookie = 'O09IPOt4E1OYikc$Z8XsXOmVTHYELXvnM8g@vHglTFW6YxViDR7aOSfm=='
  const { f } = await app(OP, { answer: { action: 'createInviteLink', expire: 2, cookie } } as any)
  const r = await f.inject({ method: 'POST', url: '/install/link', payload: { groupId: GROUP, hours: 2 } })
  assert.equal(r.statusCode, 200)
  assert.equal(r.json().data.url, `https://remote.example.test/agentinvite?c=${encodeURIComponent(cookie)}`)
})
test('install: operator starts a job and follows it; bad input refused', async () => {
  const { f } = await app(OP)
  assert.equal((await f.inject({ method: 'POST', url: '/install', payload: { groupId: 'nope', target: 'lxc-238' } })).statusCode, 400)
  const r = await f.inject({ method: 'POST', url: '/install', payload: { groupId: GROUP, target: 'lxc-238' } })
  assert.equal(r.statusCode, 200)
  const id = r.json().data.id
  assert.equal(r.json().data.owner, undefined)
  const g = await f.inject({ method: 'GET', url: `/install/jobs/${id}` })
  assert.equal(g.statusCode, 200)
  assert.equal(g.json().data.owner, undefined, 'the sign-in id is not echoed back')
  assert.equal((await f.inject({ method: 'GET', url: '/install/targets' })).json().data.targets[0].id, 'lxc-238')
})
