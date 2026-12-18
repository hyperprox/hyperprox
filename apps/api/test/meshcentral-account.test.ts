// MeshCentral "Connect automatically": HyperProx's own limited `hyperprox` account, made with MeshCentral's own tool as
// MeshCentral's user, its login kept in the vault and never shown. The exec layer is mocked for the routes; the script
// itself is run for real against a stand-in meshctrl.js. Invented names only.
//   cd apps/api && node --import tsx --test test/meshcentral-account.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { buildMeshcentralRoutes, type MeshAccountDeps } from '../src/routes/meshcentral'
import {
  ACCOUNT_USER, DEVICE_DETAILS_PRELOAD, GROUP_RIGHTS_FLAGS, MeshAccountError, accountScript, groupsScript, parseAccount, rightsProblem,
  serviceUser, type MeshServerTarget,
} from '../src/lib/meshcentral/account'
import type { MeshServer } from '../src/lib/meshcentral/account-servers'
import { tokenForbidden } from '../src/lib/api-tokens'
import { requiredRole } from '../src/lib/roles'

const GROUP = 'mesh//AbCdEfGh12345678'
const PASS = 'Zx9-fakePasswordValue_0123456789ab'
const TARGET: MeshServerTarget = { dir: '/opt/meshsvc', dataDir: '/opt/meshsvc/meshcentral-data', user: 'meshsvc', port: 4430, tls: true, nodeBin: 'node' }
const SERVER: MeshServer = { guest: { vmid: 150, type: 'lxc', node: 'node-a', name: 'mesh-test' }, target: TARGET }

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64')
const goodCheck = { found: true, siteadmin: 0, links: { [GROUP]: 8 | 512 | 1024 | 2048 | 8192 | 0x100000 } }
const okOutput = (o: { reset?: boolean; check?: unknown } = {}) => [
  `HPX_GROUPS ${b64([{ id: GROUP, name: 'Office' }, { id: 'mesh//Other1234567890', name: 'Lab' }])}`,
  ...(o.reset ? ['HPX_RESET'] : []),
  `HPX_CHECK ${b64(o.check ?? goodCheck)}`,
  `HPX_PASS ${PASS}`,
].join('\n')

async function app(session: any, opts: { apiToken?: any; output?: string; confirm?: boolean; servers?: MeshServer[] } = {}) {
  const audits: Array<[string, any]> = []
  const runs: string[] = []
  const saved: Array<Record<string, string>> = []
  const account: MeshAccountDeps = {
    servers: async () => opts.servers ?? [SERVER],
    run: async (_s, script) => { runs.push(script); return { code: 0, output: script.includes('AddUser ') ? (opts.output ?? okOutput()) : `HPX_GROUPS ${b64([{ id: GROUP, name: 'Office' }])}` } },
    save: async v => { saved.push(v) },
    confirm: async (_req, reply, summary) => {
      if (opts.confirm === false) { reply.status(403).send({ ok: false, code: 'confirm_required', error: summary }); return false }
      return true
    },
  }
  const f = Fastify()
  f.addHook('onRequest', async req => { (req as any).session = session; if (opts.apiToken) (req as any).apiToken = opts.apiToken })
  await f.register(buildMeshcentralRoutes({
    settings: async () => ({ public_url: 'https://mesh.example.test' }), audit: (a, d) => { audits.push([a, d]) }, account,
  }))
  return { f, audits, runs, saved }
}

const admin = { sid: 'S1', email: 'a@example.test', role: 'admin' }

test('admin only: viewers and operators are refused, API tokens are refused even as admin; the gate agrees', async () => {
  for (const role of ['viewer', 'operator']) {
    const a = await app({ sid: 'S2', email: 'x@example.test', role })
    for (const url of ['/account/groups', '/account/auto']) {
      const res = await a.f.inject({ method: 'POST', url, payload: { vmid: 150, groupId: GROUP } })
      assert.equal(res.statusCode, 403, `${role} ${url}`)
    }
    assert.equal(a.runs.length, 0)
  }
  const tok = await app(admin, { apiToken: { name: 'ci' } })
  const res = await tok.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, groupId: GROUP } })
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().code, 'token_forbidden')
  assert.equal(tok.runs.length, 0)
  for (const p of ['/api/plugins/meshcentral/account/groups', '/api/plugins/meshcentral/account/auto']) {
    assert.equal(requiredRole('POST', p), 'admin', p)
    assert.equal(tokenForbidden('POST', p), true, p)
  }
})

test('groups: read inside the guest as MeshCentral\'s user; several servers are offered to pick from', async () => {
  const a = await app(admin)
  const res = await a.f.inject({ method: 'POST', url: '/account/groups', payload: {} })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json().data.groups, [{ id: GROUP, name: 'Office' }])
  assert.deepEqual(res.json().data.server, { vmid: 150, name: 'mesh-test', node: 'node-a' })
  assert.match(a.runs[0], /runuser -u "\$U" -- bash -s/)
  assert.match(a.runs[0], /^U='meshsvc'$/m)
  assert.match(a.runs[0], /ListDeviceGroups --json/)
  const two = await app(admin, { servers: [SERVER, { ...SERVER, guest: { ...SERVER.guest, vmid: 151, name: 'mesh-two' } }] })
  const r2 = (await two.f.inject({ method: 'POST', url: '/account/groups', payload: {} })).json()
  assert.deepEqual(r2.data.servers.map((s: any) => s.vmid), [150, 151])
  assert.equal(two.runs.length, 0, 'nothing is run until a server is picked')
})

test('connect: confirmed, run as the service user with exactly the rights, login saved, never shown or audited', async () => {
  const a = await app(admin, { output: okOutput({ reset: true }) })
  const res = await a.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, groupId: GROUP, groupName: 'Office' } })
  assert.equal(res.statusCode, 200, res.body)
  const body = res.json()
  assert.deepEqual(body.data, { user: 'hyperprox', group: 'Office', server: { vmid: 150, name: 'mesh-test', node: 'node-a' }, reset: true, publicUrl: true })
  assert.ok(!res.body.includes(PASS), 'the password is not in the answer')
  assert.deepEqual(a.saved, [{ login_user: 'hyperprox', login_pass: PASS }], 'kept where the plug-in reads its login')
  assert.equal(a.audits.length, 1)
  const [action, details] = a.audits[0]
  assert.equal(action, 'meshcentral.account.connect')
  assert.equal(details.by, 'a@example.test')
  assert.equal(details.user, 'hyperprox')
  assert.equal(details.group, 'Office')
  assert.equal(details.reset, true)
  assert.ok(!JSON.stringify(a.audits).includes(PASS), 'the password is not in the audit log')

  const script = a.runs[0]
  assert.match(script, /^U='meshsvc'$/m)
  assert.match(script, /runuser -u "\$U" -- bash -s <<'HPX_INNER'/)
  assert.match(script, /\[ "\$\(id -u "\$U"\)" != 0 \] \|\| \{ echo "HPX_ERR root"/, 'refuses to run as root')
  assert.match(script, new RegExp(`AddUserToDeviceGroup --id "\\$GROUP" --userid user//hyperprox ${GROUP_RIGHTS_FLAGS.join(' ')} `))
  assert.match(script, /^GROUP='mesh\/\/AbCdEfGh12345678'$/m)
  assert.ok(script.includes(DEVICE_DETAILS_PRELOAD), 'the Device details preload')
  assert.ok(DEVICE_DETAILS_PRELOAD.includes('v.meshadmin|=0x100000'))
  assert.match(script, /EXTRA="\$T\/devdetails\.js" MC AddUserToDeviceGroup/)
  assert.match(script, /NODE_OPTIONS="--require \$T\/secrets\.js\$\{EXTRA:\+ --require \$EXTRA\}"/)
  assert.match(script, /T=\$\(mktemp -d\)\ntrap 'rm -rf "\$T"' EXIT/)
  assert.match(script, /--pass @HPX_PASS@/, 'a placeholder on the command line, never the password')
  assert.match(script, /--loginkey @HPX_KEY@/)
  assert.match(script, /MC RemoveUser --userid user\/\/hyperprox/, 'an existing account is reset')
  assert.doesNotMatch(script, /--siteadmin|--fullrights|--managedevices|--manageusers|--editgroup|--rights\b/i, 'no admin or management flags')
  assert.match(script, /--url wss:\/\/127\.0\.0\.1:4430/)
})

test('connect: nothing runs without the in-page confirmation; a bad group or guest id is refused', async () => {
  const a = await app(admin, { confirm: false })
  const res = await a.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, groupId: GROUP, groupName: 'Office' } })
  assert.equal(res.statusCode, 403)
  assert.match(res.json().error, /"hyperprox" on mesh-test .*"Office" \(no terminal, files or admin rights\)/)
  assert.equal(a.runs.length, 0)
  assert.equal((await a.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, groupId: 'Office; reboot' } })).statusCode, 400)
  assert.equal((await a.f.inject({ method: 'POST', url: '/account/auto', payload: { groupId: GROUP } })).statusCode, 400)
  assert.throws(() => accountScript(TARGET, "mesh//x'; id"), MeshAccountError)
})

test('connect: wrong rights or a failed step keep no login, and no secret leaks into the answer or audit', async () => {
  const admins = await app(admin, { output: okOutput({ check: { found: true, siteadmin: 0xFFFFFFFF, links: goodCheck.links } }) })
  const r1 = await admins.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, groupId: GROUP } })
  assert.equal(r1.statusCode, 502)
  assert.match(r1.json().error, /site administrator/)
  assert.equal(admins.saved.length, 0)
  assert.equal(admins.audits[0][0], 'meshcentral.account.failed')
  assert.ok(!r1.body.includes(PASS) && !JSON.stringify(admins.audits).includes(PASS))

  const failed = await app(admin, { output: `HPX_RESET\nHPX_ERR add_group\nsome tool noise ${PASS}` })
  const r2 = await failed.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, groupId: GROUP } })
  assert.equal(r2.statusCode, 502)
  assert.match(r2.json().error, /did not add it to the device group.*old hyperprox account was removed/)
  assert.ok(!r2.body.includes(PASS) && !r2.body.includes('noise'), 'raw output is never returned')
  assert.equal(failed.saved.length, 0)
})

test('rights check: one group, remote control and device details, nothing that manages', () => {
  assert.equal(rightsProblem(goodCheck, GROUP), null)
  assert.match(rightsProblem({ found: true, siteadmin: 0, links: { [GROUP]: 8 } }, GROUP)!, /device details/)
  assert.match(rightsProblem({ found: true, siteadmin: 0, links: { [GROUP]: 8 | 4 | 0x100000 } }, GROUP)!, /management rights/)
  assert.match(rightsProblem({ found: true, siteadmin: 0, links: { [GROUP]: goodCheck.links[GROUP], 'mesh//Other1234567890': 8 } }, GROUP)!, /exactly the one/)
  assert.match(rightsProblem({ found: false }, GROUP)!, /does not list/)
  assert.equal(parseAccount('HPX_PASS short'), null)
})

test('the service user: the unit\'s User=, else the directory owner; root is refused', () => {
  assert.equal(serviceUser({ unitUser: 'meshsvc', owner: 'other' }), 'meshsvc')
  assert.equal(serviceUser({ unitUser: null, owner: 'meshowner' }), 'meshowner')
  assert.throws(() => serviceUser({ unitUser: 'root', owner: 'meshowner' }), /runs as root/)
  assert.throws(() => serviceUser({ unitUser: null, owner: 'root' }), /runs as root/)
  assert.throws(() => groupsScript({ ...TARGET, user: 'root' }), MeshAccountError)
})

// The part that runs as MeshCentral's user, for real, against a stand-in meshctrl.js that records what it was given.
test('the script, run: placeholders on argv, secrets only via the environment, Device details added, preloads removed', () => {
  const root = mkdtempSync(join(tmpdir(), 'hpx-mesh-acct-'))
  try {
    const dir = join(root, 'mesh'); const data = join(dir, 'meshcentral-data'); const tmp = join(root, 'tmp')
    mkdirSync(join(dir, 'node_modules', 'meshcentral'), { recursive: true }); mkdirSync(data); mkdirSync(tmp)
    const log = join(root, 'calls.log'); const state = join(root, 'state.json')
    writeFileSync(join(data, 'meshcentral.db'), [
      JSON.stringify({ _id: 'LoginCookieEncryptionKey', key: 'FAKEKEY0123456789' }),
      JSON.stringify({ _id: 'user//owner', type: 'user', name: 'owner', domain: '', siteadmin: 0xFFFFFFFF }),
      JSON.stringify({ _id: 'user//hyperprox', type: 'user', name: 'hyperprox', domain: '' }),
    ].join('\n') + '\n')
    writeFileSync(state, JSON.stringify({ users: [{ _id: 'user//owner', siteadmin: 0xFFFFFFFF }, { _id: 'user//hyperprox', links: { 'mesh//Old12345678': { rights: 0xFFFFFFFF } } }] }))
    writeFileSync(join(dir, 'node_modules', 'meshcentral', 'meshctrl.js'), `
const fs=require('fs');const st=JSON.parse(fs.readFileSync(${JSON.stringify(state)},'utf8'));const a=process.argv.slice(2)
const cmd=a.find(x=>/^(List|Add|Remove)[A-Za-z]+$/.test(x));const val=k=>a[a.indexOf(k)+1]
const rec={cmd,args:a,cmdline:fs.readFileSync('/proc/self/cmdline','utf8').split('\\0'),envKey:process.env.HPX_MC_KEY||null,envPass:process.env.HPX_MC_PASS||null}
if(cmd==='ListDeviceGroups')console.log(JSON.stringify([{_id:'${GROUP}',name:'Office'}]))
if(cmd==='ListUsers')console.log(JSON.stringify(st.users,null,2))
if(cmd==='RemoveUser')st.users=st.users.filter(u=>u._id!==val('--userid'))
if(cmd==='AddUser'){rec.pass=val('--pass');st.users.push({_id:'user//'+val('--user')})}
if(cmd==='AddUserToDeviceGroup'){let perm=0;if(a.includes('--remotecontrol'))perm|=8;if(a.includes('--noterminal'))perm|=512;if(a.includes('--nofiles'))perm|=1024;if(a.includes('--noamt'))perm|=2048;if(a.includes('--limitedevents'))perm|=8192
const sent=JSON.parse(JSON.stringify({action:'addmeshuser',userids:[val('--userid')],meshadmin:perm}));rec.sent=sent
st.users.find(u=>u._id===val('--userid')).links={[val('--id')]:{rights:sent.meshadmin}}}
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(rec)+'\\n');fs.writeFileSync(${JSON.stringify(state)},JSON.stringify(st))
`)
    const full = accountScript({ ...TARGET, dir, dataDir: data, nodeBin: process.execPath }, GROUP)
    const inner = full.slice(full.indexOf("<<'HPX_INNER'\n") + 14, full.lastIndexOf('\nHPX_INNER'))
    const run = spawnSync('bash', ['-s'], { input: inner, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmp } })
    assert.equal(run.status, 0, run.stderr + run.stdout)
    const got = parseAccount(run.stdout)
    assert.ok(got, run.stdout)
    assert.equal(got!.reset, true, 'the old account was removed first')
    assert.equal(rightsProblem(got!.check, GROUP), null, JSON.stringify(got!.check))
    assert.equal(got!.check!.links![GROUP] & 0x100000, 0x100000, 'Device details added by the preload')
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.deepEqual(calls.map(c => c.cmd), ['ListDeviceGroups', 'ListUsers', 'RemoveUser', 'AddUser', 'AddUserToDeviceGroup', 'ListUsers'])
    for (const c of calls) {
      assert.ok(!c.cmdline.includes('FAKEKEY0123456789') && !c.cmdline.join(' ').includes(got!.pass), 'no secret on any command line')
      assert.ok(c.cmdline.includes('@HPX_KEY@'))
      assert.equal(c.args[c.args.indexOf('--loginkey') + 1], 'FAKEKEY0123456789', 'meshctrl itself reads the real key')
      assert.equal(c.args[c.args.indexOf('--loginuser') + 1], 'owner', 'signs in as a full administrator from meshcentral.db')
      assert.equal(c.envKey, null, 'the preload removed it from the environment')
      assert.equal(c.envPass, null)
    }
    const add = calls.find(c => c.cmd === 'AddUser')
    assert.equal(add.pass, got!.pass)
    assert.ok(add.cmdline.includes('@HPX_PASS@'))
    assert.equal(calls.find(c => c.cmd === 'AddUserToDeviceGroup').sent.meshadmin & 0x100000, 0x100000)
    assert.equal(calls.find(c => c.cmd === 'ListUsers').sent, undefined)
    assert.deepEqual(readdirSync(tmp), [], 'the private preload directory is removed')
    assert.ok(!run.stderr.includes(got!.pass))
    assert.equal(ACCOUNT_USER, 'hyperprox')
  } finally { if (existsSync(root)) rmSync(root, { recursive: true, force: true }) }
})
