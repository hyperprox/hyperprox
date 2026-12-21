// MeshCentral v2 part 4: device group and user management from the plug-in. Rights detection (full / partial / none site
// administrator; a Catalogue server with and without its administrator login in the vault), roles (admin, operator,
// viewer, API token), confirms, audit entries (and the administrator login's use recorded), changeuserpass sending no
// reply, and passwords kept in the vault and returned once. Names and addresses are made up.
//   cd apps/api && node --import tsx --test test/meshcentral-manage.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { buildMeshcentralRoutes, type MeshAccountDeps } from '../src/routes/meshcentral'
import { MeshCommandError, openMeshControl, type MeshControl } from '../src/lib/meshcentral/control'
import { DesktopSessions } from '../src/lib/meshcentral/desktop-sessions'
import { manageInfo, presetOf, rightsFrom, RIGHTS_PRESETS, newPassword, SITE_FULL } from '../src/lib/meshcentral/manage'
import { requiredRole } from '../src/lib/roles'
import { tokenForbidden } from '../src/lib/api-tokens'
import { memStore } from './fakes/mesh-store'

const GA = 'mesh//GroupAaaaaaaaaa1234', GB = 'mesh//GroupBbbbbbbbbb1234'
const admin = { sid: 'S1', email: 'a@example.test', role: 'admin' }
const operator = { sid: 'S2', email: 'o@example.test', role: 'operator' }
const viewer = { sid: 'S3', email: 'v@example.test', role: 'viewer' }
const ADMIN_PASS = 'CATALOGUE-ADMIN-PASS'

/** A small MeshCentral: its users and groups, answering the control channel's commands the way the server does. */
function fakeMesh(o: { siteadmin?: number; silent?: boolean; passchange?: boolean; refuse?: string; unreachable?: boolean; event?: boolean } = {}) {
  const users: Record<string, any> = {
    'user//hyperprox': { _id: 'user//hyperprox', name: 'hyperprox', siteadmin: o.siteadmin ?? SITE_FULL, ...(o.passchange === false ? {} : { passchange: 100 }) },
    'user//admin': { _id: 'user//admin', name: 'admin', siteadmin: SITE_FULL, ...(o.passchange === false ? {} : { passchange: 100 }) },
    'user//dana': { _id: 'user//dana', name: 'dana', email: 'dana@example.test', siteadmin: 0, otpsecret: 1, otphkeys: 1, ...(o.passchange === false ? {} : { passchange: 100 }) },
  }
  const meshes: Record<string, any> = {
    [GA]: { _id: GA, name: 'Alpha', desc: '', links: { 'user//hyperprox': { name: 'hyperprox', rights: SITE_FULL }, 'user//dana': { name: 'dana', rights: 1800 } } },
    [GB]: { _id: GB, name: 'Beta', desc: 'lab', links: { 'user//hyperprox': { name: 'hyperprox', rights: SITE_FULL } } },
  }
  const sent: Array<{ as: string; cmd: any }> = []
  const opened: string[] = []
  let n = 0
  const control = async (c: { user: string; pass: string }): Promise<MeshControl> => {
    if (o.unreachable) throw new MeshCommandError('unreachable', 'MeshCentral could not be reached.')
    opened.push(c.user)
    const me = users[`user//${c.user}`]
    return {
      user: me ? { ...me } : null,
      close() {},
      async send(cmd, opts) {
        sent.push({ as: c.user, cmd })
        const now = 1_000_000 + n++
        const ok = { action: cmd.action, result: 'ok' }
        if (o.refuse && cmd.action === o.refuse) return { action: cmd.action, result: 'Access denied' }
        switch (cmd.action) {
          case 'users': return { action: 'users', users: Object.values(users).map(u => ({ ...u })) }
          case 'meshes': return { action: 'meshes', meshes: Object.values(meshes).map(g => ({ ...g, links: { ...g.links } })) }
          case 'createmesh': { const id = `mesh//NewGroup${String(n).padStart(10, '0')}`; meshes[id] = { _id: id, name: cmd.meshname, desc: cmd.desc ?? '', links: { [`user//${c.user}`]: { name: c.user, rights: SITE_FULL } } }; return { ...ok, meshid: id } }
          case 'editmesh': meshes[cmd.meshid].name = cmd.meshname; return o.silent ? null : ok
          case 'deletemesh': delete meshes[cmd.meshid]; return ok
          case 'adduser': users[`user//${cmd.username}`] = { _id: `user//${cmd.username}`, name: cmd.username, siteadmin: 0 }; return ok
          case 'deleteuser': delete users[cmd.userid]; return ok
          case 'addmeshuser': meshes[cmd.meshid].links[cmd.userid] = { name: cmd.userid.split('/')[2], rights: cmd.meshadmin }; return { action: 'addmeshuser', result: 'Added user dana', success: 1, failed: 0 }
          case 'removemeshuser': delete meshes[cmd.meshid].links[cmd.userid]; return o.silent ? null : ok
          case 'changeuserpass': {
            // MeshCentral sends nothing back on success; a quiet send resolves null.
            assert.equal(typeof cmd.removeMultiFactor, 'boolean')
            const u = users[cmd.userid]
            if (cmd.removeMultiFactor) for (const k of ['otpsecret', 'otphkeys', 'otpkeys', 'otpekey', 'otpduo', 'otpdev']) delete u[k]
            assert.equal(opts?.quiet, true, 'changeuserpass is sent quiet')
            if (o.event) {
              // As MeshCentral 1.3.2 words it: userid is who made the change, account is the changed user. passchange is in
              // seconds, so a change in the same second as the account was made does not move it.
              const ev = { action: 'event', event: { action: 'accountchange', msgid: 75, userid: `user//${c.user}`, account: { _id: cmd.userid, name: u.name } } }
              return opts?.match?.(ev) ? ev : null
            }
            if (cmd.pass && o.passchange !== false) u.passchange = Math.floor(Date.now() / 1000)
            return null
          }
        }
        return null
      },
    }
  }
  return { users, meshes, sent, opened, control }
}

async function app(session: any, o: {
  mesh?: ReturnType<typeof fakeMesh>; origin?: 'catalogue' | 'external'; vaultLogin?: boolean; confirm?: boolean; apiToken?: any
} = {}) {
  const mesh = o.mesh ?? fakeMesh()
  const m = memStore()
  const meta = await m.store.create({ name: 'Office', url: 'https://mesh-a.example.com', user: 'hyperprox', pass: 'HPX-PASS', origin: o.origin ?? 'external', ...(o.origin === 'catalogue' ? { vmid: 120 } : {}) })
  const audits: Array<[string, any]> = [], confirms: string[] = []
  const account: MeshAccountDeps = {
    servers: async () => [], run: async () => ({ code: 0, output: '' }),
    confirm: async (_q, reply, summary) => {
      confirms.push(summary)
      if (o.confirm === false) { reply.status(403).send({ code: 'confirm_required', error: summary }); return false }
      return true
    },
  }
  const f = Fastify()
  f.addHook('onRequest', async req => { (req as any).session = session; if (o.apiToken) (req as any).apiToken = o.apiToken })
  await f.register(buildMeshcentralRoutes({
    store: m.store, account, sessions: new DesktopSessions(), audit: (a, d) => { audits.push([a, d]) }, now: () => Date.now(),
    read: async () => ({ at: 1, groups: [], devices: [] }) as any, installed: async () => true,
    control: c => mesh.control(c),
    adminLogin: async vmid => (vmid === 120 && o.vaultLogin !== false ? { user: 'admin', pass: ADMIN_PASS } : null),
  }))
  return { f, mesh, audits, confirms, io: m.io, id: meta.id }
}
const get = (f: any, url: string) => f.inject({ method: 'GET', url })
const post = (f: any, url: string, payload: any) => f.inject({ method: 'POST', url, payload })

const WRITES: Array<[string, any]> = [
  ['/manage/groups', { name: 'Kiosks' }],
  ['/manage/groups/rename', { groupId: GB, name: 'Lab' }],
  ['/manage/groups/delete', { groupId: GB }],
  ['/manage/users', { username: 'erin' }],
  ['/manage/users/remove', { userId: 'user//dana' }],
  ['/manage/users/password', { userId: 'user//dana' }],
  ['/manage/users/2fa/remove', { userId: 'user//dana' }],
  ['/manage/members', { groupId: GA, userId: 'user//dana', preset: 'desktop' }],
  ['/manage/members/remove', { groupId: GA, userId: 'user//dana' }],
]

// ---- pure helpers ----

test('presets map to MeshCentral\'s meshadmin bits and back; raw values are bounded', () => {
  assert.equal(rightsFrom('full', undefined), 0xFFFFFFFF)
  assert.equal(rightsFrom('desktop', undefined), 8 | 512 | 1024)
  assert.equal(rightsFrom('view', undefined), 8 | 256 | 512 | 1024)
  assert.equal(rightsFrom(undefined, 12), 12)
  assert.equal(rightsFrom(undefined, '4294967295'), 0xFFFFFFFF)
  for (const bad of [0, -1, 1.5, 4294967296, 'x', null]) assert.equal(rightsFrom(undefined, bad), null, String(bad))
  assert.equal(rightsFrom('owner', undefined), null)
  for (const p of RIGHTS_PRESETS) assert.equal(presetOf(p.rights), p.id)
  assert.equal(presetOf(12), 'custom')
  const a = newPassword(), b = newPassword()
  assert.notEqual(a, b); assert.match(a, /[A-Z]/); assert.match(a, /[a-z]/); assert.match(a, /\d/); assert.match(a, /[^A-Za-z0-9]/)
})

test('rights detection: full site admin, partial, none; Catalogue with and without its administrator login', () => {
  const base = { server: 'Office', user: 'hyperprox', origin: 'external' as const, catalogueLogin: null }
  const full = manageInfo({ ...base, siteadmin: SITE_FULL })
  assert.deepEqual([full.available, full.via], [true, 'siteadmin'])
  const partial = manageInfo({ ...base, siteadmin: 2 | 16 | 64 })
  assert.deepEqual([partial.available, partial.via], [false, null])
  assert.match(partial.reason, /only some server rights on Office \(manage users, server updates\)/)
  assert.match(partial.next!.text, /Full Administrator/)
  const none = manageInfo({ ...base, siteadmin: 0 })
  assert.match(none.reason, /no server-wide rights/)
  assert.equal(none.next!.fix, 'login')
  const cat = manageInfo({ ...base, origin: 'catalogue', siteadmin: 0, catalogueLogin: 'admin' })
  assert.deepEqual([cat.available, cat.via, cat.account], [true, 'catalogue-admin', 'admin'])
  const catNo = manageInfo({ ...base, origin: 'catalogue', siteadmin: 0, catalogueLogin: null })
  assert.equal(catNo.available, false)
  assert.match(catNo.reason, /no longer in the vault/)
  assert.match(full.limits.force2fa, /cannot require two-factor sign-in for one user.*force2factor/)
})

// ---- roles and tokens ----

test('roles: every /manage route is admin, reads included, and refused to API tokens', () => {
  for (const p of ['/manage', '/manage/overview', ...WRITES.map(w => w[0])]) {
    const url = `/api/plugins/meshcentral${p}`
    for (const method of ['GET', 'POST']) assert.equal(requiredRole(method, url), 'admin', `${method} ${p}`)
    assert.equal(tokenForbidden('GET', url), true, p)
    assert.equal(tokenForbidden('POST', url), true, p)
  }
})

test('the routes refuse operators, viewers and API tokens themselves, before touching MeshCentral', async () => {
  for (const [who, opt] of [[operator, {}], [viewer, {}], [admin, { apiToken: { id: 't1' } }]] as const) {
    const { f, mesh } = await app(who, opt)
    for (const u of ['/manage', '/manage/overview']) {
      const r = await get(f, u)
      assert.equal(r.statusCode, 403, `${who.role} GET ${u}`)
      assert.equal(r.json().code, 'apiToken' in opt ? 'token_forbidden' : 'forbidden')
    }
    for (const [u, body] of WRITES) assert.equal((await post(f, u, body)).statusCode, 403, `${who.role} ${u}`)
    assert.equal(mesh.sent.length + mesh.opened.length, 0)
  }
})

// ---- rights detection through the route ----

test('GET /manage: full site admin is available via siteadmin, cached 30 s; fresh=1 reads again', async () => {
  const { f, mesh } = await app(admin)
  const r = await get(f, '/manage')
  assert.equal(r.statusCode, 200, r.body)
  const d = r.json().data
  assert.deepEqual([d.manage.available, d.manage.via, d.server.name], [true, 'siteadmin', 'Office'])
  assert.equal(d.presets.length, 3)
  await get(f, '/manage')
  assert.equal(mesh.opened.length, 1, 'cached')
  await get(f, '/manage?fresh=1')
  assert.equal(mesh.opened.length, 2)
  assert.ok(!r.body.includes('HPX-PASS'))
})

test('GET /manage: partial and no rights are unavailable with the reason and the next step; writes get 409 manage_unavailable', async () => {
  for (const siteadmin of [2, 0]) {
    const { f, mesh } = await app(admin, { mesh: fakeMesh({ siteadmin }) })
    const d = (await get(f, '/manage')).json().data
    assert.equal(d.manage.available, false)
    assert.equal(d.manage.via, null)
    assert.ok(d.manage.next.text)
    const w = await post(f, '/manage/groups', { name: 'Kiosks' })
    assert.equal(w.statusCode, 409)
    assert.equal(w.json().code, 'manage_unavailable')
    assert.ok(w.json().manage.next)
    assert.ok(!mesh.sent.some(s => s.cmd.action === 'createmesh'))
  }
})

test('GET /manage: unreachable is unavailable with Check again, and is not cached', async () => {
  const { f, mesh } = await app(admin, { mesh: fakeMesh({ unreachable: true }) })
  const d = (await get(f, '/manage')).json().data
  assert.equal(d.manage.available, false)
  assert.equal(d.manage.next.fix, 'retest')
  assert.equal(mesh.opened.length, 0)
})

test('Catalogue server: HyperProx\'s login is not an admin, so the vault\'s administrator login is used; without it, unavailable', async () => {
  const a = await app(admin, { origin: 'catalogue', mesh: fakeMesh({ siteadmin: 0 }) })
  const d = (await get(a.f, '/manage')).json().data
  assert.deepEqual([d.manage.available, d.manage.via, d.manage.account], [true, 'catalogue-admin', 'admin'])
  assert.ok(!JSON.stringify(d).includes(ADMIN_PASS))
  assert.equal(a.audits.length, 0, 'checking for the login is not using it')

  const b = await app(admin, { origin: 'catalogue', vaultLogin: false, mesh: fakeMesh({ siteadmin: 0 }) })
  const e = (await get(b.f, '/manage')).json().data
  assert.equal(e.manage.available, false)
  assert.match(e.manage.reason, /no longer in the vault/)
  assert.equal((await get(b.f, '/manage/overview')).statusCode, 409)

  const c = await app(admin, { origin: 'catalogue', mesh: fakeMesh({ siteadmin: SITE_FULL }) })
  assert.equal((await get(c.f, '/manage')).json().data.manage.via, 'siteadmin', 'a full admin login needs no elevation')
})

// ---- the overview ----

test('overview (site admin): groups with members and presets, users with 2FA; HyperProx\'s own account protected; no confirm', async () => {
  const { f, confirms, audits } = await app(admin)
  const r = await get(f, '/manage/overview')
  assert.equal(r.statusCode, 200, r.body)
  const d = r.json().data
  assert.deepEqual(d.groups.map((g: any) => g.name), ['Alpha', 'Beta'])
  const dana = d.groups[0].members.find((x: any) => x.userId === 'user//dana')
  assert.deepEqual([dana.rights, dana.preset], [1800, 'view'])
  assert.equal(d.groups[0].members.find((x: any) => x.userId === 'user//hyperprox').protected, true)
  const users = Object.fromEntries(d.users.map((u: any) => [u.name, u]))
  assert.equal(users.dana.twoFactor, true)
  assert.equal(users.hyperprox.protected, true)
  assert.equal(users.admin.protected, false)
  assert.equal(confirms.length, 0)
  assert.equal(audits.length, 0)
  assert.ok(!r.body.includes('HPX-PASS'))
})

test('overview (Catalogue): confirmed first, signs in as the administrator, the use is audited, the login is never returned', async () => {
  const { f, mesh, confirms, audits } = await app(admin, { origin: 'catalogue', mesh: fakeMesh({ siteadmin: 0 }) })
  const r = await get(f, '/manage/overview')
  assert.equal(r.statusCode, 200, r.body)
  assert.match(confirms[0], /Read the users and device groups of Office\. HyperProx signs in to Office as its administrator "admin"/)
  assert.deepEqual(audits[0], ['meshcentral.manage.elevated', { by: 'a@example.test', server: 'Office', account: 'admin', action: 'read' }])
  assert.ok(mesh.sent.every(s => s.as === 'admin'))
  assert.ok(!r.body.includes(ADMIN_PASS))
  assert.equal(r.json().data.users.find((u: any) => u.name === 'admin').protected, true, 'the administrator login is protected too')
  const no = await app(admin, { origin: 'catalogue', confirm: false, mesh: fakeMesh({ siteadmin: 0 }) })
  assert.equal((await get(no.f, '/manage/overview')).statusCode, 403)
  assert.equal(no.audits.length, 0)
  assert.ok(!no.mesh.opened.includes('admin'), 'not used without the confirm')
})

// ---- writes ----

test('every write needs the confirm: refused, nothing is sent to MeshCentral and nothing is audited', async () => {
  for (const [u, body] of WRITES) {
    const { f, mesh, audits, confirms } = await app(admin, { confirm: false })
    const r = await post(f, u, body)
    assert.equal(r.statusCode, 403, u)
    assert.equal(r.json().code, 'confirm_required')
    assert.equal(confirms.length, 1, u)
    assert.ok(!mesh.sent.some(s => !['users', 'meshes'].includes(s.cmd.action)), u)
    assert.equal(audits.length, 0, u)
  }
})

test('groups: create, rename, delete; confirmed in plain words, audited', async () => {
  const { f, mesh, audits, confirms } = await app(admin)
  const c = await post(f, '/manage/groups', { name: 'Kiosks', desc: 'front desk' })
  assert.equal(c.statusCode, 200, c.body)
  assert.match(c.json().data.id, /^mesh\/\/NewGroup/)
  assert.deepEqual(mesh.sent.find(s => s.cmd.action === 'createmesh')!.cmd, { action: 'createmesh', meshname: 'Kiosks', meshtype: 2, desc: 'front desk' })
  assert.equal(confirms[0], 'Create the device group "Kiosks" on Office')
  assert.deepEqual(audits.at(-1), ['meshcentral.manage.group.create', { by: 'a@example.test', server: 'Office', group: 'Kiosks', elevated: false }])

  assert.equal((await post(f, '/manage/groups/rename', { groupId: GB, name: 'Lab' })).statusCode, 200)
  assert.equal(mesh.meshes[GB].name, 'Lab')
  assert.deepEqual(audits.at(-1), ['meshcentral.manage.group.rename', { by: 'a@example.test', server: 'Office', group: 'Beta', to: 'Lab', elevated: false }])

  assert.equal((await post(f, '/manage/groups/delete', { groupId: GB })).statusCode, 200)
  assert.equal(mesh.meshes[GB], undefined)
  assert.match(confirms.at(-1)!, /remove every machine in it from MeshCentral/)
  assert.equal(audits.at(-1)![0], 'meshcentral.manage.group.delete')

  assert.equal((await post(f, '/manage/groups', { name: '' })).statusCode, 400)
  assert.equal((await post(f, '/manage/groups/rename', { groupId: 'nope', name: 'x' })).statusCode, 400)
  assert.equal((await post(f, '/manage/groups/delete', { groupId: 'mesh//Missingggggggg1234' })).statusCode, 404)
})

test('a write MeshCentral answers with nothing is checked by reading again (editmesh, removemeshuser)', async () => {
  const { f, mesh } = await app(admin, { mesh: fakeMesh({ silent: true }) })
  assert.equal((await post(f, '/manage/groups/rename', { groupId: GB, name: 'Lab' })).statusCode, 200)
  assert.equal((await post(f, '/manage/members/remove', { groupId: GA, userId: 'user//dana' })).statusCode, 200)
  assert.equal(mesh.meshes[GA].links['user//dana'], undefined)
})

test('a refusal from MeshCentral is 409 mesh_refused with its reason, and not audited as done', async () => {
  const { f, audits } = await app(admin, { mesh: fakeMesh({ refuse: 'deletemesh' }) })
  const r = await post(f, '/manage/groups/delete', { groupId: GB })
  assert.equal(r.statusCode, 409)
  assert.equal(r.json().code, 'mesh_refused')
  assert.match(r.json().error, /Access denied/)
  assert.ok(!audits.some(a => a[0] === 'meshcentral.manage.group.delete'))
})

test('users: add with a generated password kept in the vault first, returned once, never audited; remove', async () => {
  const { f, mesh, audits, io, id } = await app(admin)
  const r = await post(f, '/manage/users', { username: 'erin', email: 'erin@example.test' })
  assert.equal(r.statusCode, 200, r.body)
  const { password, shownOnce } = r.json().data
  assert.equal(shownOnce, true)
  const add = mesh.sent.find(s => s.cmd.action === 'adduser')!.cmd
  assert.equal(add.pass, password)
  assert.equal(io.data.get(`meshcentral.users-${id}`)!.get('erin'), password)
  assert.ok(!JSON.stringify(audits).includes(password))
  assert.deepEqual(audits.at(-1), ['meshcentral.manage.user.add', { by: 'a@example.test', server: 'Office', user: 'erin', elevated: false }])
  assert.equal((await post(f, '/manage/users', { username: 'erin' })).json().code, 'user_exists')
  assert.equal((await post(f, '/manage/users', { username: '../x' })).statusCode, 400)
  assert.equal((await post(f, '/manage/users/remove', { userId: 'user//erin' })).statusCode, 200)
  assert.equal(mesh.users['user//erin'], undefined)
  assert.equal(audits.at(-1)![0], 'meshcentral.manage.user.remove')
})

test('HyperProx\'s own sign-in account is not removed, reset, stripped of 2FA or re-righted from here', async () => {
  const { f, mesh } = await app(admin)
  for (const [u, body] of [
    ['/manage/users/remove', { userId: 'user//hyperprox' }], ['/manage/users/password', { userId: 'user//hyperprox' }],
    ['/manage/users/2fa/remove', { userId: 'user//hyperprox' }], ['/manage/members', { groupId: GA, userId: 'user//hyperprox', preset: 'view' }],
    ['/manage/members/remove', { groupId: GA, userId: 'user//hyperprox' }],
  ] as const) {
    const r = await post(f, u, body)
    assert.equal(r.statusCode, 409, u)
    assert.equal(r.json().code, 'protected_account')
  }
  assert.ok(!mesh.sent.some(s => ['deleteuser', 'changeuserpass', 'addmeshuser', 'removemeshuser'].includes(s.cmd.action)))
})

test('password reset: changeuserpass sends no reply, so success is read back from passchange; vault first; shown once', async () => {
  const { f, mesh, audits, io, id } = await app(admin)
  const r = await post(f, '/manage/users/password', { userId: 'user//dana', mustChange: true })
  assert.equal(r.statusCode, 200, r.body)
  const d = r.json().data
  assert.equal(d.verified, true)
  const cmd = mesh.sent.find(s => s.cmd.action === 'changeuserpass')!.cmd
  assert.deepEqual(cmd, { action: 'changeuserpass', userid: 'user//dana', pass: d.password, removeMultiFactor: false, resetNextLogin: true })
  assert.equal(io.data.get(`meshcentral.users-${id}`)!.get('dana'), d.password)
  assert.ok(!JSON.stringify(audits).includes(d.password))
  assert.deepEqual(audits.at(-1), ['meshcentral.manage.user.password', { by: 'a@example.test', server: 'Office', user: 'dana', mustChange: true, verified: true, elevated: false }])
})

test('password reset on a server that keeps no passchange: no error counts as success, and says it could not check', async () => {
  const { f } = await app(admin, { mesh: fakeMesh({ passchange: false }) })
  const r = await post(f, '/manage/users/password', { userId: 'user//dana' })
  assert.equal(r.statusCode, 200, r.body)
  assert.equal(r.json().data.verified, false)
  assert.match(r.json().data.note, /does not confirm a password change/)
})

test('password reset: MeshCentral\'s accountchange event names the changed user in account._id (userid is the actor) and confirms it', async () => {
  const { f } = await app(admin, { mesh: fakeMesh({ event: true }) })
  const r = await post(f, '/manage/users/password', { userId: 'user//dana' })
  assert.equal(r.statusCode, 200)
  assert.equal(r.json().data.verified, true)
})

test('password reset MeshCentral silently ignored (passchange unchanged) is a failure, not a timeout', async () => {
  const mesh = fakeMesh()
  const real = mesh.control
  mesh.control = async c => { const ctl = await real(c); return { ...ctl, user: ctl.user, close() {}, send: async (cmd, o) => cmd.action === 'changeuserpass' ? null : ctl.send(cmd, o) } }
  const { f } = await app(admin, { mesh })
  const r = await post(f, '/manage/users/password', { userId: 'user//dana' })
  assert.equal(r.statusCode, 502)
  assert.equal(r.json().code, 'mesh_unconfirmed')
  assert.match(r.json().error, /did not take the new password/)
})

test('remove 2FA: changeuserpass with an empty password and removeMultiFactor, checked by reading the user again', async () => {
  const { f, mesh, audits } = await app(admin)
  const r = await post(f, '/manage/users/2fa/remove', { userId: 'user//dana' })
  assert.equal(r.statusCode, 200, r.body)
  assert.deepEqual(mesh.sent.find(s => s.cmd.action === 'changeuserpass')!.cmd, { action: 'changeuserpass', userid: 'user//dana', pass: '', removeMultiFactor: true })
  assert.equal(mesh.users['user//dana'].otpsecret, undefined)
  assert.equal(audits.at(-1)![0], 'meshcentral.manage.user.2fa.remove')
  const again = await post(f, '/manage/users/2fa/remove', { userId: 'user//dana' })
  assert.equal(again.statusCode, 409)
  assert.equal(again.json().code, 'no_2fa')
})

test('members: a preset or a raw rights value via addmeshuser; success/failed checked, not result', async () => {
  const { f, mesh, audits } = await app(admin)
  const r = await post(f, '/manage/members', { groupId: GB, userId: 'user//dana', preset: 'desktop' })
  assert.equal(r.statusCode, 200, r.body)
  assert.deepEqual(mesh.sent.find(s => s.cmd.action === 'addmeshuser')!.cmd, { action: 'addmeshuser', meshid: GB, userid: 'user//dana', meshadmin: 1544 })
  assert.deepEqual(audits.at(-1), ['meshcentral.manage.member.set', { by: 'a@example.test', server: 'Office', group: 'Beta', user: 'dana', rights: 1544, preset: 'desktop', elevated: false }])
  const raw = await post(f, '/manage/members', { groupId: GB, userId: 'user//dana', rights: 12 })
  assert.equal(raw.json().data.preset, 'custom')
  assert.equal((await post(f, '/manage/members', { groupId: GB, userId: 'user//dana', preset: 'owner' })).statusCode, 400)
  assert.equal((await post(f, '/manage/members', { groupId: GB, userId: 'user//dana', rights: 0 })).statusCode, 400)
  assert.equal((await post(f, '/manage/members', { groupId: GB, userId: 'user//nobody', preset: 'view' })).statusCode, 404)
  assert.equal((await post(f, '/manage/members/remove', { groupId: GB, userId: 'user//dana' })).statusCode, 200)
  assert.equal(audits.at(-1)![0], 'meshcentral.manage.member.remove')
})

test('Catalogue writes: the summary says the administrator login is used, each use is audited, every command goes as admin', async () => {
  const { f, mesh, audits, confirms } = await app(admin, { origin: 'catalogue', mesh: fakeMesh({ siteadmin: 0 }) })
  for (const [u, body] of WRITES) {
    const before = audits.length
    const r = await post(f, u, body)
    assert.equal(r.statusCode, 200, `${u} ${r.body}`)
    assert.match(confirms.at(-1)!, /HyperProx signs in to Office as its administrator "admin" \(the login the Catalogue kept in the vault\)/, u)
    const mine = audits.slice(before)
    assert.equal(mine[0][0], 'meshcentral.manage.elevated', u)
    assert.equal(mine[0][1].account, 'admin')
    assert.equal(mine.at(-1)![1].elevated, true, u)
    assert.ok(!r.body.includes(ADMIN_PASS), u)
    if (u === '/manage/users/remove') mesh.users['user//dana'] = { _id: 'user//dana', name: 'dana', siteadmin: 0, otpsecret: 1, passchange: 100 }
  }
  assert.ok(mesh.sent.every(s => s.as === 'admin'), 'management never runs as HyperProx\'s own login there')
  assert.ok(!JSON.stringify(audits).includes(ADMIN_PASS))
})

test('serverId: optional with one server, an unknown one is 404 before MeshCentral is asked', async () => {
  const { f, mesh } = await app(admin)
  assert.equal((await get(f, '/manage?serverId=m00000000')).statusCode, 404)
  assert.equal((await post(f, '/manage/groups', { serverId: 'm00000000', name: 'Kiosks' })).statusCode, 404)
  assert.equal(mesh.opened.length, 0)
})

// ---- the control channel itself, against a small websocket stand-in ----

const sframe = (op: number, data: string) => { const b = Buffer.from(data); return Buffer.concat([Buffer.from([0x80 | op, b.length]), b]) }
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
function wsMesh(o: { userinfo?: boolean } = {}) {
  const got: any[] = []
  const srv = http.createServer((_q, r) => { r.writeHead(404); r.end() })
  const open = new Set<import('node:stream').Duplex>()
  srv.on('upgrade', (req, socket) => {
    open.add(socket); socket.on('close', () => open.delete(socket))
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.write(sframe(1, JSON.stringify({ action: 'serverinfo', serverinfo: {} })))
    if (o.userinfo !== false) socket.write(sframe(1, JSON.stringify({ action: 'userinfo', userinfo: { _id: 'user//hyperprox', siteadmin: 4294967295 } })))
    socket.on('data', readFrames((op, body) => {
      if (op !== 1) return
      const m = JSON.parse(body.toString())
      got.push(m)
      // Answered by action alone, the way MeshCentral answers its list reads.
      if (m.action === 'users') socket.write(sframe(1, JSON.stringify({ action: 'users', users: [{ _id: 'user//dana' }] })))
      // No reply, only the account event, as MeshCentral does for a password change.
      if (m.action === 'changeuserpass') socket.write(sframe(1, JSON.stringify({ action: 'event', event: { action: 'accountchange', userid: m.userid } })))
      if (m.action === 'deletemesh') socket.write(sframe(1, JSON.stringify({ action: 'deletemesh', responseid: m.responseid, result: 'ok' })))
    }))
  })
  return new Promise<{ url: string; got: any[]; close: () => void }>(r => srv.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${(srv.address() as any).port}/`, got, close: () => { for (const s of open) s.destroy(); srv.closeAllConnections(); srv.close() } })))
}

test('openMeshControl: captures the pushed userinfo; replies by responseid or by match; a quiet send with no reply resolves null', async () => {
  const m = await wsMesh()
  try {
    const ctl = await openMeshControl({ url: m.url, user: 'hyperprox', pass: 'SECRET-PASS' })
    assert.equal(ctl.user?.siteadmin, 4294967295)
    assert.equal((await ctl.send({ action: 'deletemesh', meshid: 'mesh//x' }))?.result, 'ok')
    const users = await ctl.send({ action: 'users' }, { match: x => x.action === 'users' })
    assert.deepEqual(users?.users, [{ _id: 'user//dana' }])
    const ev = await ctl.send({ action: 'changeuserpass', userid: 'user//dana', pass: 'x', removeMultiFactor: false }, { quiet: true, timeoutMs: 2000, match: x => x.action === 'event' && x.event?.userid === 'user//dana' })
    assert.equal(ev?.event?.action, 'accountchange')
    assert.equal(await ctl.send({ action: 'editmesh', meshid: 'mesh//x' }, { quiet: true, timeoutMs: 150 }), null, 'no reply is not a failure when quiet')
    await assert.rejects(ctl.send({ action: 'editmesh', meshid: 'mesh//x' }, { timeoutMs: 150 }), (e: any) => e instanceof MeshCommandError && e.kind === 'unreachable')
    assert.ok(m.got.every(x => typeof x.responseid === 'string'))
    assert.ok(!JSON.stringify(m.got).includes('SECRET-PASS'))
    ctl.close()
    await assert.rejects(ctl.send({ action: 'users' }), MeshCommandError)
  } finally { m.close() }
})

test('openMeshControl: a server that pushes no userinfo still opens, with user null', async () => {
  const m = await wsMesh({ userinfo: false })
  try {
    const ctl = await openMeshControl({ url: m.url, user: 'hyperprox', pass: 'p' })
    assert.equal(ctl.user, null)
    ctl.close()
  } finally { m.close() }
})
