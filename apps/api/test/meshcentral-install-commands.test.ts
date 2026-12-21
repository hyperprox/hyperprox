// MeshCentral v2 part 3: copy-paste install commands. The commands built from MeshCentral's own installers, the expiring
// invite and its fallback, roles (admin, operator, viewer, API token), the audit entries, and serverId with several
// servers. Names and addresses are made up.
//   cd apps/api && node --import tsx --test test/meshcentral-install-commands.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { buildMeshcentralRoutes, type ServerEntry } from '../src/routes/meshcentral'
import { installCommands, reachableFromAnywhere } from '../src/lib/meshcentral/install-commands'
import { MeshCommandError } from '../src/lib/meshcentral/control'
import { DesktopSessions } from '../src/lib/meshcentral/desktop-sessions'
import { requiredRole } from '../src/lib/roles'
import { tokenForbidden } from '../src/lib/api-tokens'
import { memStore } from './fakes/mesh-store'

const FP = 'AB'.repeat(32).match(/.{2}/g)!.join(':')
const GA = 'mesh//GroupAaaa$aaaa@1234', GB = 'mesh//GroupBbbbbbbbbb1234'
const fleetFor = (url: string) => url.includes('mesh-a')
  ? { at: 1, groups: [{ id: GA, name: 'Alpha', total: 0, online: 0, consent: 0, creator: null }], devices: [] }
  : { at: 2, groups: [{ id: GB, name: 'Beta', total: 0, online: 0, consent: 0, creator: null }], devices: [] }
const admin = { sid: 'S1', email: 'a@example.test', role: 'admin' }
const operator = { sid: 'S2', email: 'o@example.test', role: 'operator' }
const viewer = { sid: 'S3', email: 'v@example.test', role: 'viewer' }
const COOKIE = 'INVITE-COOKIE-0123456789'

async function two() {
  const m = memStore()
  await m.store.create({ name: 'Alpha site', url: 'https://mesh-a.example.com', user: 'u-a', pass: 'p-a' })
  await m.store.create({ name: 'Beta site', url: 'https://mesh-b.example.com', user: 'u-b', pass: 'p-b', fingerprint: FP })
  return m
}
const one = () => memStore({ meshcentral: { public_url: 'https://mesh-a.example.com', login_user: 'u', login_pass: 'SECRET-PASS' } })

async function app(session: any, opts: { m?: ReturnType<typeof memStore>; servers?: () => Promise<ServerEntry[]>; apiToken?: any; answer?: (cmd: any) => any } = {}) {
  const audits: Array<[string, any]> = [], requests: Array<{ url: string; cmd: any }> = []
  const m = opts.m ?? one()
  const f = Fastify()
  f.addHook('onRequest', async req => { (req as any).session = session; if (opts.apiToken) (req as any).apiToken = opts.apiToken })
  await f.register(buildMeshcentralRoutes({
    store: m.store, ...(opts.servers ? { servers: opts.servers } : {}), sessions: new DesktopSessions(),
    audit: (a, d) => { audits.push([a, d]) }, now: () => 1_000,
    read: async c => fleetFor(c.url) as any,
    request: async (c, cmd) => { requests.push({ url: c.url, cmd }); return opts.answer ? opts.answer(cmd) : { action: cmd.action, cookie: COOKIE } },
    installed: async () => true,
  }))
  return { f, audits, requests }
}

const get = (f: any, q: string) => f.inject({ method: 'GET', url: `/install-commands${q}` })
const copied = (f: any, payload: any) => f.inject({ method: 'POST', url: '/install-commands/copied', payload })

// ---- the commands ----

test('installCommands: MeshCentral\'s own installers, single-quoted, the id escaped in query strings', () => {
  const c = installCommands('https://mesh-a.example.com/', GA)
  const key = 'GroupAaaa$aaaa@1234', q = 'GroupAaaa%24aaaa%401234'
  assert.equal(c.linux, `(curl -fsSL 'https://mesh-a.example.com/meshagents?script=1' -o ./meshinstall.sh || wget -q 'https://mesh-a.example.com/meshagents?script=1' -O ./meshinstall.sh) && chmod 755 ./meshinstall.sh && (sudo -E ./meshinstall.sh 'https://mesh-a.example.com' '${key}' || ./meshinstall.sh 'https://mesh-a.example.com' '${key}')`)
  assert.match(c.windows, new RegExp(`Invoke-WebRequest -UseBasicParsing 'https://mesh-a\\.example\\.com/meshagents\\?id=4&meshid=${q}&installflags=2' -OutFile \\$f; & \\$f -fullinstall$`))
  assert.equal(c.macDownload, `https://mesh-a.example.com/meshosxagent?id=10005&meshid=${q}`)
  assert.match(c.mac, /^cd ~\/Downloads && curl -fLOJ '/)
  assert.throws(() => installCommands("https://x.test/'; id; '", GA))
  assert.throws(() => installCommands('https://x.test', "mesh//abc'def$(id)"))
})

test('reachableFromAnywhere: private, loopback and bare names are not', () => {
  for (const u of ['https://mesh.example.com', 'https://203.0.113.5:8443']) assert.equal(reachableFromAnywhere(u), true, u)
  for (const u of ['https://10.20.0.15', 'https://172.16.0.2', 'https://192.168.0.2', 'https://meshbox', 'https://localhost', 'https://[fd00::1]', 'https://mesh.lan']) assert.equal(reachableFromAnywhere(u), false, u)
})

// ---- the route ----

test('install-commands: the groups, then commands for one group plus an expiring invite; audited, no login in the answer', async () => {
  const { f, audits, requests } = await app(operator)
  const list = await get(f, '')
  assert.equal(list.statusCode, 200, list.body)
  assert.deepEqual(list.json().data.groups, [{ id: GA, name: 'Alpha' }])
  assert.equal(list.json().data.commands, undefined)
  assert.equal(requests.length, 0, 'listing the groups makes no invite')
  assert.equal(audits.length, 0)

  const r = await get(f, `?groupId=${encodeURIComponent(GA)}&hours=168`)
  assert.equal(r.statusCode, 200, r.body)
  const d = r.json().data
  assert.equal(d.sentence, 'Running this on a computer adds it to the Alpha group on mesh-a.example.com.')
  assert.deepEqual(d.invite, { url: `https://mesh-a.example.com/agentinvite?c=${COOKIE}`, hours: 168, expires: 1_000 + 168 * 3600_000 })
  assert.equal(d.fallback, null)
  assert.match(d.commands.linux, /meshagents\?script=1/)
  assert.match(d.commands.windows, /-fullinstall/)
  assert.match(d.commands.mac, /meshosxagent/)
  assert.equal(d.reachable, true)
  assert.equal(d.warning, null)
  assert.deepEqual(requests[0].cmd, { action: 'createInviteLink', meshid: GA, expire: 168, flags: 2 })
  assert.deepEqual(audits.at(-1), ['meshcentral.install.commands', { by: 'o@example.test', server: 'mesh-a.example.com', group: 'Alpha', invite: 168 }])
  assert.ok(!r.body.includes('SECRET-PASS'))
})

test('install-commands: hours default to a day, are bounded, and never 0 (never-expiring)', async () => {
  const { f, requests } = await app(admin)
  assert.equal((await get(f, `?groupId=${encodeURIComponent(GA)}`)).statusCode, 200)
  assert.equal(requests[0].cmd.expire, 24)
  for (const h of ['0', '169', '1.5', 'x']) assert.equal((await get(f, `?groupId=${encodeURIComponent(GA)}&hours=${h}`)).statusCode, 400, h)
  assert.equal((await get(f, '?groupId=nope')).statusCode, 400)
  assert.equal((await get(f, `?groupId=${encodeURIComponent(GB)}`)).statusCode, 404, 'a group this server does not show')
  assert.ok(requests.every(x => x.cmd.expire !== 0))
})

test('install-commands: MeshCentral\'s real cookie (@ and $ for + and /, = padding, as 1.3.2 sends it) makes the invite', async () => {
  const cookie = 'NLvfh7Kh914LNN$S3SkTmFIC4Xk@ojyvSuhLGnKqU8aecrhIIxHaRw7UKWiccCu5@bIw=='
  const { f } = await app(admin, { answer: cmd => ({ action: cmd.action, meshid: GA, url: `https://10.20.0.41:443/agentinvite?c=${cookie}`, expire: 5, cookie }) })
  const d = (await get(f, `?groupId=${encodeURIComponent(GA)}&hours=5`)).json().data
  assert.equal(d.invite.url, `https://mesh-a.example.com/agentinvite?c=${encodeURIComponent(cookie)}`)
  assert.equal(d.fallback, null)
})

test('install-commands: when MeshCentral will not make an invite, the group\'s download addresses instead, and it says so', async () => {
  for (const answer of [
    () => ({ action: 'createInviteLink', result: 'Not allowed' }),
    () => ({ action: 'createInviteLink' }),
    () => { throw new MeshCommandError('protocol', 'MeshCentral did not answer in time') },
  ]) {
    const { f, audits } = await app(operator, { answer })
    const r = await get(f, `?groupId=${encodeURIComponent(GA)}`)
    assert.equal(r.statusCode, 200, r.body)
    const d = r.json().data
    assert.equal(d.invite, null)
    assert.match(d.fallback.reason, /invite link/)
    assert.match(d.fallback.windows, /^https:\/\/mesh-a\.example\.com\/meshagents\?id=4&meshid=/)
    assert.match(d.fallback.mac, /^https:\/\/mesh-a\.example\.com\/meshosxagent\?id=10005&meshid=/)
    assert.match(d.fallback.note, /do not expire/)
    assert.ok(d.commands.linux, 'the commands still come')
    assert.equal(audits.at(-1)![1].invite, 'unavailable')
  }
  const refused = await app(operator, { answer: () => ({ action: 'createInviteLink', result: 'Not allowed' }) })
  assert.match((await get(refused.f, `?groupId=${encodeURIComponent(GA)}`)).json().data.fallback.reason, /Edit device group/)
})

test('install-commands: roles — admin and operator yes; viewer and API tokens 403 and never reach MeshCentral', async () => {
  for (const s of [admin, operator]) {
    const { f } = await app(s)
    assert.equal((await get(f, `?groupId=${encodeURIComponent(GA)}`)).statusCode, 200, s.role)
    assert.equal((await copied(f, { groupId: GA, kind: 'linux' })).statusCode, 200, s.role)
  }
  for (const [s, tok] of [[viewer, undefined], [admin, { name: 'ci' }], [operator, { name: 'ci' }]] as const) {
    const { f, requests, audits } = await app(s, { apiToken: tok })
    const g = await get(f, `?groupId=${encodeURIComponent(GA)}`)
    assert.equal(g.statusCode, 403)
    assert.equal(g.json().code, tok ? 'token_forbidden' : 'forbidden')
    assert.equal((await copied(f, { groupId: GA, kind: 'invite' })).statusCode, 403)
    assert.equal(requests.length, 0); assert.equal(audits.length, 0)
  }
  // The role matrix: MeshCentral's operator rights cover these, nothing less; a token is refused before any route.
  assert.equal(requiredRole('GET', '/api/plugins/meshcentral/install-commands?groupId=x'), 'operator')
  assert.equal(requiredRole('POST', '/api/plugins/meshcentral/install-commands/copied'), 'operator')
  assert.equal(requiredRole('POST', '/api/plugins/meshcentral/install-commands'), 'admin', 'an unlisted method falls to admin')
  assert.equal(tokenForbidden('GET', '/api/plugins/meshcentral/install-commands'), true)
  assert.equal(tokenForbidden('POST', '/api/plugins/meshcentral/install-commands/copied'), true)
})

test('install-commands/copied: audited with the kind; bad kind or group refused', async () => {
  const { f, audits } = await app(operator)
  for (const kind of ['linux', 'windows', 'mac', 'invite']) assert.equal((await copied(f, { groupId: GA, kind })).statusCode, 200, kind)
  assert.deepEqual(audits.map(a => a[1].kind), ['linux', 'windows', 'mac', 'invite'])
  assert.deepEqual(audits[0], ['meshcentral.install.copied', { by: 'o@example.test', server: 'mesh-a.example.com', group: 'Alpha', kind: 'linux' }])
  assert.equal((await copied(f, { groupId: GA, kind: 'bsd' })).statusCode, 400)
  assert.equal((await copied(f, { groupId: 'nope', kind: 'linux' })).statusCode, 400)
  assert.equal((await copied(f, { groupId: GB, kind: 'linux' })).statusCode, 404)
  assert.equal(audits.length, 4)
})

test('install-commands: with several servers serverId is required (400), unknown is 404, and each server uses its own address', async () => {
  const m = await two()
  const ids = (await m.store.all()).map(e => e.meta.id)
  const { f, requests, audits } = await app(operator, { m })
  const miss = await get(f, `?groupId=${encodeURIComponent(GA)}`)
  assert.equal(miss.statusCode, 400); assert.equal(miss.json().code, 'server_required')
  assert.equal((await copied(f, { groupId: GA, kind: 'linux' })).json().code, 'server_required')
  const nope = await get(f, '?serverId=mffffffff')
  assert.equal(nope.statusCode, 404); assert.equal(nope.json().code, 'no_server')

  const b = await get(f, `?serverId=${ids[1]}&groupId=${encodeURIComponent(GB)}&hours=1`)
  assert.equal(b.statusCode, 200, b.body)
  assert.equal(b.json().data.server.name, 'Beta site')
  assert.match(b.json().data.commands.linux, /mesh-b\.example\.com/)
  assert.match(b.json().data.warning, /Only HyperProx trusts Beta site's certificate/, 'a pinned certificate is one a machine will refuse')
  assert.equal(requests.at(-1)!.url, 'https://mesh-b.example.com')
  assert.equal((await get(f, `?serverId=${ids[0]}&groupId=${encodeURIComponent(GB)}`)).statusCode, 404, 'a group is only found on its own server')
  assert.equal((await copied(f, { serverId: ids[1], groupId: GB, kind: 'windows' })).statusCode, 200)
  assert.equal(audits.at(-1)![1].server, 'Beta site')
})

test('install-commands: no public address is a 409 with the fix to set it; a private one is flagged', async () => {
  const servers = async (): Promise<ServerEntry[]> => [{ meta: { id: 'default', name: 'Lab mesh', origin: 'external' }, settings: { login_user: 'u', login_pass: 'p' } }]
  const { f, requests } = await app(admin, { servers })
  const r = await get(f, '')
  assert.equal(r.statusCode, 409)
  assert.equal(r.json().code, 'no_address')
  assert.deepEqual(r.json().fix, { id: 'address', label: 'Set the address' })
  assert.match(r.json().error, /Lab mesh has no public address/)
  assert.equal(requests.length, 0)
  const lan = async (): Promise<ServerEntry[]> => [{ meta: { id: 'default', name: 'Lab mesh', origin: 'catalogue' }, settings: { public_url: 'https://10.20.0.15', login_user: 'u', login_pass: 'p' } }]
  const l = await app(admin, { servers: lan })
  const d = (await get(l.f, '')).json().data
  assert.equal(d.reachable, false)
})
