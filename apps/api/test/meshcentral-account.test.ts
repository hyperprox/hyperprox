// MeshCentral "Connect automatically": HyperProx's own `hyperprox` account, made (full or limited rights) or, when it
// exists, kept with only a new password, with MeshCentral's own tool as MeshCentral's user; its login kept in the vault
// and never shown. The exec layer is mocked for the routes; the script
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
  ACCOUNT_USER, DEVICE_DETAILS_PRELOAD, FULL_RIGHTS, GROUP_RIGHTS_FLAGS, MeshAccountError, PASSWORD_PRELOAD, accountScript, groupsScript,
  parseAccount, rightsProblem, serviceUser, type MeshServerTarget,
} from '../src/lib/meshcentral/account'
import type { MeshServer } from '../src/lib/meshcentral/account-servers'
import { memStore } from './fakes/mesh-store'
import { tokenForbidden } from '../src/lib/api-tokens'
import { requiredRole } from '../src/lib/roles'

const GROUP = 'mesh//AbCdEfGh12345678'
const ADDRESS_OUT = 'HPX_IP 10.20.0.5\nHPX_FP AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'
const PINNED = 'AABBCCDDEEFF00112233445566778899AABBCCDDEEFF00112233445566778899'.match(/.{2}/g)!.join(':')
const PASS = 'Zx9-fakePasswordValue_0123456789ab'
const TARGET: MeshServerTarget = { dir: '/opt/meshsvc', dataDir: '/opt/meshsvc/meshcentral-data', user: 'meshsvc', port: 4430, tls: true, nodeBin: 'node' }
const SERVER: MeshServer = { guest: { vmid: 150, type: 'lxc', node: 'node-a', name: 'mesh-test' }, target: TARGET }

const OTHER = 'mesh//Other1234567890'
const THIRD = 'mesh//Third1234567890'
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64')
const goodCheck = { found: true, siteadmin: 0, links: { [GROUP]: 8 | 512 | 1024 | 2048 | 8192 | 0x100000 } }
const fullCheck = { found: true, siteadmin: 0, links: { [GROUP]: FULL_RIGHTS, [OTHER]: FULL_RIGHTS } }
const okOutput = (o: { kept?: boolean; check?: unknown } = {}) => [
  ...(o.kept ? ['HPX_KEPT'] : [`HPX_GROUPS ${b64([{ id: GROUP, name: 'Office' }, { id: OTHER, name: 'Lab' }])}`]),
  `HPX_CHECK ${b64(o.check ?? goodCheck)}`,
  `HPX_PASS ${PASS}`,
].join('\n')

async function app(session: any, opts: { apiToken?: any; output?: string; confirm?: boolean; servers?: MeshServer[]; exists?: boolean; noAddress?: boolean } = {}) {
  const audits: Array<[string, any]> = []
  const runs: string[] = []
  const { io, store } = memStore()
  const summaries: string[] = []
  const account: MeshAccountDeps = {
    servers: async () => opts.servers ?? [SERVER],
    run: async (_s, script) => {
      if (/HPX_IP/.test(script)) return { code: 0, output: opts.noAddress ? '' : ADDRESS_OUT }
      runs.push(script)
      if (/AddUser |EditUser /.test(script)) return { code: 0, output: opts.output ?? okOutput() }
      return { code: 0, output: `HPX_GROUPS ${b64([{ id: GROUP, name: 'Office' }])}\nHPX_CHECK ${b64(opts.exists ? { found: true, siteadmin: 0, links: {} } : { found: false })}` }
    },
    confirm: async (_req, reply, summary) => {
      summaries.push(summary)
      if (opts.confirm === false) { reply.status(403).send({ ok: false, code: 'confirm_required', error: summary }); return false }
      return true
    },
  }
  const f = Fastify()
  f.addHook('onRequest', async req => { (req as any).session = session; if (opts.apiToken) (req as any).apiToken = opts.apiToken })
  await f.register(buildMeshcentralRoutes({
    settings: async () => ({ public_url: 'https://mesh.example.test' }), store, audit: (a, d) => { audits.push([a, d]) }, account, read: async () => ({ at: 1, groups: [], devices: [] }),
  }))
  return { f, audits, runs, store, io, summaries }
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

test('groups: read inside the guest as MeshCentral\'s user, with whether hyperprox exists; several servers are offered to pick from', async () => {
  const a = await app(admin)
  const res = await a.f.inject({ method: 'POST', url: '/account/groups', payload: {} })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json().data.groups, [{ id: GROUP, name: 'Office' }])
  assert.equal(res.json().data.exists, false)
  assert.deepEqual(res.json().data.server, { vmid: 150, name: 'mesh-test', node: 'node-a', known: false })
  assert.match(a.runs[0], /runuser -u "\$U" -- bash -s/)
  assert.match(a.runs[0], /^U='meshsvc'$/m)
  assert.match(a.runs[0], /ListDeviceGroups --json/)
  assert.match(a.runs[0], /ListUsers --json/)
  assert.doesNotMatch(a.runs[0], /AddUser|RemoveUser|EditUser/, 'read only')
  const kept = await app(admin, { exists: true })
  assert.equal((await kept.f.inject({ method: 'POST', url: '/account/groups', payload: {} })).json().data.exists, true)
  const two = await app(admin, { servers: [SERVER, { ...SERVER, guest: { ...SERVER.guest, vmid: 151, name: 'mesh-two' } }] })
  const r2 = (await two.f.inject({ method: 'POST', url: '/account/groups', payload: {} })).json()
  assert.deepEqual(r2.data.servers.map((s: any) => s.vmid), [150, 151])
  assert.equal(two.runs.length, 0, 'nothing is run until a server is picked')
})

test('existing account: links and rights survive; only the password is renewed, and the vault gets the new login', async () => {
  const a = await app(admin, { output: okOutput({ kept: true, check: fullCheck }) })
  const res = await a.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, existing: true, mode: 'limited', groupId: GROUP } })
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json().data, { user: 'hyperprox', mode: 'kept', server: { vmid: 150, name: 'mesh-test', node: 'node-a' }, publicUrl: true, connection: { id: 'default', name: 'mesh-test' } })
  assert.match(a.summaries[0], /"hyperprox" already exists on mesh-test: it keeps its rights and device groups, HyperProx renews its password/)
  const kept = await a.store.settings('default')
  assert.equal(kept.login_user, 'hyperprox'); assert.equal(kept.login_pass, PASS)
  assert.equal(kept.public_url, 'https://10.20.0.5:4430')
  assert.equal(kept.tls_fingerprint, PINNED, 'the certificate read inside the guest is pinned')
  assert.notEqual(kept.insecure_tls, 'true')
  const script = a.runs[0]
  assert.doesNotMatch(script, /RemoveUser|AddUser|AddUserToDeviceGroup|RemoveUserFromDeviceGroup|--fullrights|--siteadmin|--rights\b/, 'no account, group or rights change')
  assert.match(script, /EXTRA="\$T\/passwd\.js" MC EditUser --userid user\/\/hyperprox --pass @HPX_PASS@ /)
  assert.ok(script.includes(PASSWORD_PRELOAD))
  assert.match(PASSWORD_PRELOAD, /action:"changeuserpass",userid:"user\/\/hyperprox",pass:pw,removeMultiFactor:false/)
  assert.doesNotMatch(PASSWORD_PRELOAD, /siteadmin|links|meshadmin/, 'the request carries only the password')
  assert.match(script, /\[ "\$S" != 7 \] \|\| \{ echo "HPX_ERR siteadmin"/, 'an account with site rights is refused before any change')
  const connects = a.audits.filter(x => x[0] === 'meshcentral.account.connect')
  assert.equal(connects.length, 1)
  assert.equal(connects[0][1].mode, 'kept')
  assert.ok(!JSON.stringify(a.audits).includes(PASS) && !res.body.includes(PASS))
})

test('new account: full control of the groups the admin account created is the default, with --fullrights, never siteadmin', async () => {
  const a = await app(admin, { output: okOutput({ check: fullCheck }) })
  const res = await a.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, existing: false } })
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json().data, { user: 'hyperprox', mode: 'full', groups: 2, server: { vmid: 150, name: 'mesh-test', node: 'node-a' }, publicUrl: true, connection: { id: 'default', name: 'mesh-test' } })
  assert.match(a.summaries[0], /create its own MeshCentral account "hyperprox" on mesh-test with full control of the device groups the admin account created \(not groups other MeshCentral users made, and not a site administrator\)/)
  const script = a.runs[0]
  assert.match(script, /while IFS= read -r G; do MC AddUserToDeviceGroup --id "\$G" --userid hyperprox --fullrights /)
  assert.match(script, /IDS=\$\(HPX_CREATOR="\$ADMINID" "\$NODE" "\$T\/ids\.js"/, 'only the admin account\'s groups')
  assert.match(script, /MC AddUser --user hyperprox --pass @HPX_PASS@ /)
  assert.doesNotMatch(script, /RemoveUser|devdetails|--siteadmin|--rights\b/, 'no reset, no Device details bit on full rights, no site rights')
  assert.match(script, /\[ "\$S" != 0 \] && \[ "\$S" != 7 \] \|\| \{ echo "HPX_ERR exists"/, 'an account that appeared meanwhile is never replaced')
  const kept = await a.store.settings('default')
  assert.equal(kept.login_user, 'hyperprox'); assert.equal(kept.login_pass, PASS)
  assert.equal(kept.public_url, 'https://10.20.0.5:4430')
  assert.equal(kept.tls_fingerprint, PINNED, 'the certificate read inside the guest is pinned')
  assert.notEqual(kept.insecure_tls, 'true')
  assert.deepEqual({ mode: a.audits[0][1].mode, groups: a.audits[0][1].groups }, { mode: 'full', groups: 2 })
  // Short of full rights on any listed group is refused.
  const short = await app(admin, { output: okOutput({ check: { found: true, siteadmin: 0, links: { [GROUP]: FULL_RIGHTS } } }) })
  const r2 = await short.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, existing: false, mode: 'full' } })
  assert.equal(r2.statusCode, 502)
  assert.match(r2.json().error, /full control of 1 of the 2 device groups/)
  assert.equal((await short.store.list()).length, 0)
  const extra = await app(admin, { output: okOutput({ check: { found: true, siteadmin: 0, links: { ...fullCheck.links, [THIRD]: FULL_RIGHTS } } }) })
  const r3 = await extra.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, existing: false } })
  assert.equal(r3.statusCode, 502)
  assert.match(r3.json().error, /did not create/)
})

test('new account, limited: one group with the old flags plus Device details', async () => {
  const a = await app(admin)
  const res = await a.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, existing: false, mode: 'limited', groupId: GROUP, groupName: 'Office' } })
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json().data, { user: 'hyperprox', mode: 'limited', group: 'Office', server: { vmid: 150, name: 'mesh-test', node: 'node-a' }, publicUrl: true, connection: { id: 'default', name: 'mesh-test' } })
  const got = await a.store.settings('default')
  assert.deepEqual([got.login_user, got.login_pass], ['hyperprox', PASS], 'kept where the plug-in reads its login')
  const [action, details] = a.audits[0]
  assert.equal(action, 'meshcentral.account.connect')
  assert.deepEqual({ by: details.by, user: details.user, mode: details.mode, group: details.group }, { by: 'a@example.test', user: 'hyperprox', mode: 'limited', group: 'Office' })
  assert.ok(!JSON.stringify(a.audits).includes(PASS), 'the password is not in the audit log')
  assert.ok(!res.body.includes(PASS), 'the password is not in the answer')

  const script = a.runs[0]
  assert.match(script, /^U='meshsvc'$/m)
  assert.match(script, /runuser -u "\$U" -- bash -s <<'HPX_INNER'/)
  assert.match(script, /\[ "\$\(id -u "\$U"\)" != 0 \] \|\| \{ echo "HPX_ERR root"/, 'refuses to run as root')
  assert.match(script, new RegExp(`AddUserToDeviceGroup --id "\\$GROUP" --userid hyperprox ${GROUP_RIGHTS_FLAGS.join(' ')} `))
  assert.match(script, /^GROUP='mesh\/\/AbCdEfGh12345678'$/m)
  assert.ok(script.includes(DEVICE_DETAILS_PRELOAD), 'the Device details preload')
  assert.ok(DEVICE_DETAILS_PRELOAD.includes('v.meshadmin|=0x100000'))
  assert.match(script, /EXTRA="\$T\/devdetails\.js" MC AddUserToDeviceGroup/)
  assert.match(script, /NODE_OPTIONS="--require \$T\/secrets\.js\$\{EXTRA:\+ --require \$EXTRA\}"/)
  assert.match(script, /T=\$\(mktemp -d\)\ntrap 'rm -rf "\$T"' EXIT/)
  assert.match(script, /--pass @HPX_PASS@/, 'a placeholder on the command line, never the password')
  assert.match(script, /--loginkey @HPX_KEY@/)
  assert.doesNotMatch(script, /RemoveUser/, 'nothing is removed')
  assert.doesNotMatch(script, /--siteadmin|--fullrights|--managedevices|--manageusers|--editgroup|--rights\b/i, 'no admin or management flags')
  assert.match(script, /--url wss:\/\/127\.0\.0\.1:4430/)
  assert.match(script, /MCU UserInfo --json/, 'the new login is proved by signing in with it')
})

test('connect: nothing runs without the in-page confirmation, which says what will happen; bad input is refused', async () => {
  for (const [payload, said] of [
    [{ vmid: 150, existing: false, mode: 'limited', groupId: GROUP, groupName: 'Office' }, /"hyperprox" on mesh-test, allowed only remote control of the machines in "Office" \(no terminal, files or admin rights\)/],
    [{ vmid: 150, existing: false }, /with full control of the device groups the admin account created/],
    [{ vmid: 150, existing: true }, /keeps its rights and device groups, HyperProx renews its password/],
  ] as const) {
    const a = await app(admin, { confirm: false })
    const res = await a.f.inject({ method: 'POST', url: '/account/auto', payload })
    assert.equal(res.statusCode, 403)
    assert.match(res.json().error, said)
    assert.equal(a.runs.length, 0)
  }
  const a = await app(admin, { confirm: false })
  assert.equal((await a.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, existing: false, mode: 'limited', groupId: 'Office; reboot' } })).statusCode, 400)
  assert.equal((await a.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, existing: false, mode: 'siteadmin' } })).statusCode, 400)
  assert.equal((await a.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150 } })).statusCode, 400, 'existing must be said')
  assert.equal((await a.f.inject({ method: 'POST', url: '/account/auto', payload: { existing: false } })).statusCode, 400)
  assert.throws(() => accountScript(TARGET, { mode: 'limited', groupId: "mesh//x'; id" }), MeshAccountError)
  assert.throws(() => accountScript(TARGET, { mode: 'siteadmin' } as any), MeshAccountError)
})

test('connect: siteadmin is never accepted, and a failed step keeps no login and leaks no secret', async () => {
  for (const [payload, kept] of [[{ vmid: 150, existing: true }, true], [{ vmid: 150, existing: false }, false], [{ vmid: 150, existing: false, mode: 'limited', groupId: GROUP }, false]] as const) {
    const a = await app(admin, { output: okOutput({ kept, check: { ...fullCheck, siteadmin: 0xFFFFFFFF } }) })
    const r = await a.f.inject({ method: 'POST', url: '/account/auto', payload })
    assert.equal(r.statusCode, 502)
    assert.match(r.json().error, /site administrator/)
    assert.equal((await a.store.list()).length, 0)
    assert.equal(a.audits[0][0], 'meshcentral.account.failed')
    assert.ok(!r.body.includes(PASS) && !JSON.stringify(a.audits).includes(PASS))
  }
  for (const mode of ['kept', 'full', 'limited'] as const) {
    const plan = mode === 'limited' ? { mode, groupId: GROUP } : { mode }
    assert.doesNotMatch(accountScript(TARGET, plan), /--siteadmin|--rights\b/, `${mode}: nothing asks for site rights`)
  }

  const failed = await app(admin, { output: `HPX_KEPT\nHPX_ERR login\nsome tool noise ${PASS}` })
  const r2 = await failed.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, existing: true } })
  assert.equal(r2.statusCode, 502)
  assert.match(r2.json().error, /did not accept the new hyperprox password/)
  assert.ok(!r2.body.includes(PASS) && !r2.body.includes('noise'), 'raw output is never returned')
  assert.equal((await failed.store.list()).length, 0)
  assert.equal(failed.audits[0][1].mode, 'kept')
})

test('rights check: kept demands only no site rights; full demands full on exactly the admin-created groups; limited keeps the old rules', () => {
  const kept = { mode: 'kept' } as const
  assert.equal(rightsProblem(fullCheck, kept), null, 'the owner\'s full rights are fine')
  assert.equal(rightsProblem({ found: true, siteadmin: 0, links: {} }, kept), null)
  assert.match(rightsProblem({ ...fullCheck, siteadmin: 0xFFFFFFFF }, kept)!, /site administrator/)
  assert.equal(rightsProblem(fullCheck, { mode: 'full' }, [GROUP, OTHER]), null)
  assert.equal(rightsProblem({ found: true, siteadmin: 0, links: { [GROUP]: -1 } }, { mode: 'full' }, [GROUP]), null, 'stored as -1 is still full')
  assert.match(rightsProblem(fullCheck, { mode: 'full' }, [])!, /no device groups/)
  assert.match(rightsProblem(fullCheck, { mode: 'full' }, [GROUP])!, /did not create/, 'no group beyond the admin\'s')
  const lim = { mode: 'limited', groupId: GROUP } as const
  assert.equal(rightsProblem(goodCheck, lim), null)
  assert.match(rightsProblem({ found: true, siteadmin: 0, links: { [GROUP]: 8 } }, lim)!, /device details/)
  assert.match(rightsProblem({ found: true, siteadmin: 0, links: { [GROUP]: 8 | 4 | 0x100000 } }, lim)!, /management rights/)
  assert.match(rightsProblem({ found: true, siteadmin: 0, links: { [GROUP]: goodCheck.links[GROUP], [OTHER]: 8 } }, lim)!, /exactly the one/)
  assert.match(rightsProblem({ found: false }, kept)!, /does not list/)
  assert.equal(parseAccount('HPX_PASS short'), null)
})

test('the service user: the unit\'s User=, else the directory owner; root is refused', () => {
  assert.equal(serviceUser({ unitUser: 'meshsvc', owner: 'other' }), 'meshsvc')
  assert.equal(serviceUser({ unitUser: null, owner: 'meshowner' }), 'meshowner')
  assert.throws(() => serviceUser({ unitUser: 'root', owner: 'meshowner' }), /runs as root/)
  assert.throws(() => serviceUser({ unitUser: null, owner: 'root' }), /runs as root/)
  assert.throws(() => groupsScript({ ...TARGET, user: 'root' }), MeshAccountError)
})

// The part that runs as MeshCentral's user, for real, against a stand-in meshctrl.js that records what it was given and
// keeps users, links and passwords in a state file.
function standIn(users: unknown[]) {
  const root = mkdtempSync(join(tmpdir(), 'hpx-mesh-acct-'))
  const dir = join(root, 'mesh'); const data = join(dir, 'meshcentral-data'); const tmp = join(root, 'tmp')
  mkdirSync(join(dir, 'node_modules', 'meshcentral'), { recursive: true }); mkdirSync(data); mkdirSync(tmp)
  const log = join(root, 'calls.log'); const state = join(root, 'state.json')
  writeFileSync(join(data, 'meshcentral.db'), [
    JSON.stringify({ _id: 'LoginCookieEncryptionKey', key: 'FAKEKEY0123456789' }),
    JSON.stringify({ _id: 'user//owner', type: 'user', name: 'owner', domain: '', siteadmin: 0xFFFFFFFF }),
  ].join('\n') + '\n')
  writeFileSync(state, JSON.stringify({ users }))
  writeFileSync(join(dir, 'node_modules', 'meshcentral', 'meshctrl.js'), `
const fs=require('fs');const st=JSON.parse(fs.readFileSync(${JSON.stringify(state)},'utf8'));const a=process.argv.slice(2)
const cmd=a.find(x=>/^(List|Add|Remove|Edit|User)[A-Za-z]+$/.test(x));const val=k=>a[a.indexOf(k)+1];const me=id=>st.users.find(u=>u._id===id)
const rec={cmd,args:a,cmdline:fs.readFileSync('/proc/self/cmdline','utf8').split('\\0'),envKey:process.env.HPX_MC_KEY||null,envPass:process.env.HPX_MC_PASS||null}
const done=()=>{fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(rec)+'\\n');fs.writeFileSync(${JSON.stringify(state)},JSON.stringify(st))}
if(cmd==='ListDeviceGroups')console.log(JSON.stringify([{_id:'${GROUP}',name:'Office',creatorid:'user//Owner',creatorname:'owner'},{_id:'${OTHER}',name:'Lab',creatorid:'user//someone',creatorname:'someone'},{_id:'${THIRD}',name:'Shop',creatorid:'user//owner',creatorname:'owner'}]))
if(cmd==='ListUsers')console.log(JSON.stringify(st.users.map(({pass,...u})=>u),null,2))
if(cmd==='UserInfo'){const u=a.includes('--loginkey')?null:me('user//'+val('--loginuser'));if(u&&u.pass===val('--loginpass'))console.log(JSON.stringify({_id:u._id},null,2));else console.log('Authentication failed')}
if(cmd==='RemoveUser'||cmd==='RemoveUserFromDeviceGroup')st.users=st.users.filter(u=>u._id!==val('--userid'))
if(cmd==='AddUser'){rec.pass=val('--pass');const op=JSON.parse(JSON.stringify({action:'adduser',username:val('--user'),pass:val('--pass')}));rec.sent=op;st.users.push({_id:'user//'+op.username,pass:op.pass})}
if(cmd==='EditUser'){const op=JSON.parse(JSON.stringify({action:'edituser',userid:val('--userid'),responseid:'meshctrl'}));rec.sent=op
  if(op.action==='changeuserpass'){me(op.userid).pass=op.pass;done();JSON.parse(JSON.stringify({action:'event',event:{action:'accountchange',account:{_id:op.userid}}}));return}}
if(cmd==='AddUserToDeviceGroup'){let perm=0;if(a.includes('--fullrights'))perm=0xFFFFFFFF;if(a.includes('--remotecontrol'))perm|=8;if(a.includes('--noterminal'))perm|=512;if(a.includes('--nofiles'))perm|=1024;if(a.includes('--noamt'))perm|=2048;if(a.includes('--limitedevents'))perm|=8192
const sent=JSON.parse(JSON.stringify({action:'addmeshuser',usernames:[val('--userid')],meshadmin:perm}));rec.sent=sent
const u=me('user//'+val('--userid'));u.links={...(u.links||{}),[val('--id')]:{rights:sent.meshadmin}}}
done()
`)
  const run = (plan: Parameters<typeof accountScript>[1]) => {
    const full = accountScript({ ...TARGET, dir, dataDir: data, nodeBin: process.execPath }, plan)
    const inner = full.slice(full.indexOf("<<'HPX_INNER'\n") + 14, full.lastIndexOf('\nHPX_INNER'))
    const r = spawnSync('bash', ['-s'], { input: inner, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmp } })
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    return { ...r, calls, state: JSON.parse(readFileSync(state, 'utf8')), tmp }
  }
  return { run, cleanup: () => { if (existsSync(root)) rmSync(root, { recursive: true, force: true }) } }
}

function noSecrets(calls: any[], pass: string, stderr: string, tmp: string) {
  for (const c of calls) {
    assert.ok(!c.cmdline.includes('FAKEKEY0123456789') && !c.cmdline.join(' ').includes(pass), `no secret on the ${c.cmd} command line`)
    if (c.cmd === 'UserInfo') {
      assert.ok(c.cmdline.includes('@HPX_PASS@') && !c.cmdline.includes('@HPX_KEY@'), 'signs in as hyperprox with a placeholder')
      assert.equal(c.args[c.args.indexOf('--loginuser') + 1], 'hyperprox')
    } else {
      assert.ok(c.cmdline.includes('@HPX_KEY@'))
      assert.equal(c.args[c.args.indexOf('--loginkey') + 1], 'FAKEKEY0123456789', 'meshctrl itself reads the real key')
      assert.equal(c.args[c.args.indexOf('--loginuser') + 1], 'owner', 'signs in as a full administrator from meshcentral.db')
    }
    assert.equal(c.envKey, null, 'the preload removed it from the environment')
    assert.equal(c.envPass, null)
  }
  assert.deepEqual(readdirSync(tmp), [], 'the private preload directory is removed')
  assert.ok(!stderr.includes(pass))
}

test('the script, run, existing account: only the password changes; its links and rights survive exactly, no group added', () => {
  const links = { [GROUP]: { rights: 0xFFFFFFFF }, [OTHER]: { rights: 8 } }
  const m = standIn([{ _id: 'user//owner', siteadmin: 0xFFFFFFFF }, { _id: 'user//hyperprox', siteadmin: 0, links, pass: 'old-password-value' }])
  try {
    const r = m.run({ mode: 'kept' })
    assert.equal(r.status, 0, r.stderr + r.stdout)
    const got = parseAccount(r.stdout)
    assert.ok(got, r.stdout)
    assert.equal(got!.kept, true)
    assert.equal(rightsProblem(got!.check, { mode: 'kept' }), null, JSON.stringify(got!.check))
    assert.deepEqual(r.calls.map(c => c.cmd), ['ListUsers', 'EditUser', 'UserInfo', 'ListUsers'], 'no RemoveUser, AddUser or device-group command')
    const hp = r.state.users.find((u: any) => u._id === 'user//hyperprox')
    assert.deepEqual(hp.links, links, 'the links and rights are untouched; the admin\'s other group is not added')
    assert.equal(hp.siteadmin, 0)
    assert.equal(hp.pass, got!.pass, 'MeshCentral holds the new password the vault will get')
    const edit = r.calls.find(c => c.cmd === 'EditUser')
    assert.deepEqual(Object.keys(edit.sent).sort(), ['action', 'pass', 'removeMultiFactor', 'responseid', 'userid'])
    assert.equal(edit.sent.action, 'changeuserpass')
    assert.ok(edit.cmdline.includes('@HPX_PASS@'))
    noSecrets(r.calls, got!.pass, r.stderr, r.tmp)
  } finally { m.cleanup() }
})

test('the script, run, existing account with site rights: refused before anything changes', () => {
  const m = standIn([{ _id: 'user//owner', siteadmin: 0xFFFFFFFF }, { _id: 'user//hyperprox', siteadmin: 0xFFFFFFFF, pass: 'old-password-value' }])
  try {
    const r = m.run({ mode: 'kept' })
    assert.match(r.stdout, /^HPX_ERR siteadmin$/m)
    assert.deepEqual(r.calls.map(c => c.cmd), ['ListUsers'])
    assert.equal(r.state.users[1].pass, 'old-password-value')
  } finally { m.cleanup() }
})

test('the script, run, new account: full rights only on the groups the admin account created, never siteadmin, login proved', () => {
  const m = standIn([{ _id: 'user//owner', siteadmin: 0xFFFFFFFF }])
  try {
    const r = m.run({ mode: 'full' })
    assert.equal(r.status, 0, r.stderr + r.stdout)
    const got = parseAccount(r.stdout)
    assert.ok(got, r.stdout)
    assert.equal(got!.kept, false)
    assert.equal(rightsProblem(got!.check, { mode: 'full' }, got!.groups.map(g => g.id)), null, JSON.stringify(got!.check))
    assert.deepEqual(got!.groups.map(g => g.id), [GROUP, THIRD], 'only the admin account\'s groups')
    assert.deepEqual(got!.check!.links, { [GROUP]: FULL_RIGHTS, [THIRD]: FULL_RIGHTS }, 'the group another user created is not linked')
    assert.equal(got!.check!.siteadmin, 0)
    assert.deepEqual(r.calls.map(c => c.cmd), ['ListUsers', 'ListDeviceGroups', 'AddUser', 'AddUserToDeviceGroup', 'AddUserToDeviceGroup', 'ListUsers', 'UserInfo', 'ListUsers'])
    assert.ok(r.calls.filter(c => c.cmd === 'AddUserToDeviceGroup').every(c => c.args.includes('--fullrights')))
    assert.equal(r.calls.find(c => c.cmd === 'AddUser').sent.siteadmin, undefined, 'no site rights asked for')
    noSecrets(r.calls, got!.pass, r.stderr, r.tmp)
  } finally { m.cleanup() }
})

test('the script, run, new account limited: the old flags plus Device details; an account that appeared is never replaced', () => {
  const m = standIn([{ _id: 'user//owner', siteadmin: 0xFFFFFFFF }])
  try {
    const r = m.run({ mode: 'limited', groupId: GROUP })
    assert.equal(r.status, 0, r.stderr + r.stdout)
    const got = parseAccount(r.stdout)
    assert.ok(got, r.stdout)
    assert.equal(rightsProblem(got!.check, { mode: 'limited', groupId: GROUP }), null, JSON.stringify(got!.check))
    assert.equal(got!.check!.links![GROUP] & 0x100000, 0x100000, 'Device details added by the preload')
    assert.deepEqual(r.calls.map(c => c.cmd), ['ListUsers', 'ListDeviceGroups', 'AddUser', 'AddUserToDeviceGroup', 'ListUsers', 'UserInfo', 'ListUsers'])
    const add = r.calls.find(c => c.cmd === 'AddUser')
    assert.equal(add.pass, got!.pass)
    assert.ok(add.cmdline.includes('@HPX_PASS@'))
    assert.ok(GROUP_RIGHTS_FLAGS.every(f => r.calls.find(c => c.cmd === 'AddUserToDeviceGroup').args.includes(f)))
    noSecrets(r.calls, got!.pass, r.stderr, r.tmp)
    assert.equal(ACCOUNT_USER, 'hyperprox')
    // Run again: the account now exists, so a "new" plan stops before any change.
    const again = m.run({ mode: 'full' })
    assert.match(again.stdout, /^HPX_ERR exists$/m)
    assert.deepEqual(again.calls.slice(r.calls.length).map(c => c.cmd), ['ListUsers'])
  } finally { m.cleanup() }
})

test('Catalogue install: the address it wires up, then Connect automatically, activates the plug-in and seeds the group list', async () => {
  // What the Catalogue's wire-up leaves (lib/catalogue-installer.ts wireUp): the plug-in's public_url, no login yet.
  const { store: conns } = memStore({ meshcentral: { public_url: 'https://mesh.example.test' } })
  const audits: Array<[string, any]> = []
  const seeded: string[][] = []
  const NODE = 'node//CatalogueDev1234'
  const fleet = { at: 1, groups: [{ id: GROUP, name: 'Office', total: 1, online: 1, consent: 0, creator: 'user//admin' }, { id: OTHER, name: 'Lab', total: 0, online: 0, consent: 0, creator: 'user//hyperprox' }],
    devices: [{ id: NODE, name: 'pc', os: 'Windows', osFamily: 'windows' as const, online: true, group: 'Office', groupId: GROUP, lastSeen: null, hostname: null, macs: [], consent: 0, desktop: 'yes' as const, terminal: true, files: true }] }
  const account: MeshAccountDeps = {
    servers: async () => [SERVER],
    run: async (_s, script) => /HPX_IP/.test(script) ? { code: 0, output: ADDRESS_OUT } : /AddUser |EditUser /.test(script)
      ? { code: 0, output: okOutput({ check: fullCheck }) }
      : { code: 0, output: `HPX_GROUPS ${b64([{ id: GROUP, name: 'Office' }])}\nHPX_CHECK ${b64({ found: false })}` },
    confirm: async () => true,
  }
  const f = Fastify()
  f.addHook('onRequest', async req => { (req as any).session = { sid: 'S1', email: 'a@example.test', role: 'admin' } })
  await f.register(buildMeshcentralRoutes({
    store: conns, audit: (a, d) => { audits.push([a, d]) }, account,
    read: async () => fleet as any, now: () => Date.now(),
    saveAllowlist: async (ids, server) => { seeded.push(ids); await conns.saveAllowlist(server, ids) },
    // As the real check: set up (an address) and connected (a login).
    installed: async () => (await conns.all()).some(e => !!e.settings.public_url && !!e.settings.login_user && !!e.settings.login_pass),
  }))
  const before = await f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: NODE, view: 'terminal' } })
  assert.equal(before.statusCode, 404, 'installed but not connected counts as absent')
  const r = await f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, existing: false, mode: 'full' } })
  assert.equal(r.statusCode, 200, r.body)
  const added = r.json().data.connection.id
  assert.equal((await conns.settings(added)).login_user, 'hyperprox')
  assert.deepEqual(seeded, [[GROUP, OTHER]], 'seeded on that first connect, with every group the login sees')
  assert.ok(audits.some(a => a[0] === 'meshcentral.groups.seeded'))
  const after = await f.inject({ method: 'POST', url: '/devices/link', payload: { deviceId: NODE, view: 'terminal', serverId: added } })
  assert.equal(after.statusCode, 200, 'active and connected: the machine opens')
})

test("Device details preload: adds 0x100000 to hyperprox's addmeshuser whether meshctrl sends usernames (1.1.x) or userids", () => {
  const run = (op: any) => {
    const saved = JSON.stringify
    try {
      new Function(DEVICE_DETAILS_PRELOAD)()
      return JSON.parse(JSON.stringify(op))
    } finally { JSON.stringify = saved }
  }
  assert.equal(run({ action: "addmeshuser", usernames: ["hyperprox"], meshadmin: 8 }).meshadmin, 8 | 0x100000)
  assert.equal(run({ action: "addmeshuser", userids: ["user//hyperprox"], meshadmin: 8 }).meshadmin, 8 | 0x100000)
  assert.equal(run({ action: "addmeshuser", usernames: ["someone"], meshadmin: 8 }).meshadmin, 8)
})

// ── No address HyperProx can reach: the login it made waits in the vault, and the admin's address finishes it ──

const ADDRESS = '/account/address'

test('no address: the account is made, its login kept for the guest (never in the answer), and the reason is plain', async () => {
  const a = await app(admin, { noAddress: true, output: okOutput({ check: fullCheck }) })
  const res = await a.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, existing: false, mode: 'full' } })
  assert.equal(res.statusCode, 409, res.body)
  const body = res.json()
  assert.equal(body.code, 'no_address')
  assert.match(body.error, /HyperProx made the account on mesh-test, but couldn't find an address to reach this server/)
  assert.match(body.error, /enter the address/)
  assert.deepEqual(body.pending, { vmid: 150, server: { vmid: 150, name: 'mesh-test', node: 'node-a' } })
  assert.ok(!res.body.includes(PASS), 'the password is never in the answer')
  assert.deepEqual(await a.store.list(), [], 'no connection yet')
  assert.deepEqual(await a.store.pendingLogins().get(150), { name: 'mesh-test', user: 'hyperprox', pass: PASS })
  assert.deepEqual(a.audits.map(x => x[0]), ['meshcentral.account.pending'])
  assert.ok(!JSON.stringify(a.audits).includes(PASS))
})

test('address: admin only, API tokens refused even as admin; the role and token tables agree', async () => {
  for (const role of ['viewer', 'operator']) {
    const a = await app({ sid: 'S2', email: 'x@example.test', role })
    const res = await a.f.inject({ method: 'POST', url: ADDRESS, payload: { vmid: 150, url: 'https://mesh.example.test' } })
    assert.equal(res.statusCode, 403, role)
    assert.equal(res.json().code, 'forbidden')
  }
  const tok = await app(admin, { apiToken: { name: 'ci' } })
  const res = await tok.f.inject({ method: 'POST', url: ADDRESS, payload: { vmid: 150, url: 'https://mesh.example.test' } })
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().code, 'token_forbidden')
  assert.equal(requiredRole('POST', '/api/plugins/meshcentral/account/address'), 'admin')
  assert.equal(tokenForbidden('POST', '/api/plugins/meshcentral/account/address'), true)
})

test('address: finishes the connection with the waiting login, confirmed (with the pin it trusts) and audited', async () => {
  const a = await app(admin, { noAddress: true, output: okOutput({ check: fullCheck }) })
  await a.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, existing: false, mode: 'full' } })
  const res = await a.f.inject({ method: 'POST', url: ADDRESS, payload: { vmid: 150, url: 'https://10.20.0.40/', fingerprint: PINNED } })
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json().data, { connection: { id: 'default', name: 'mesh-test' } })
  assert.match(a.summaries.at(-1)!, /Connect HyperProx to MeshCentral on mesh-test at https:\/\/10\.20\.0\.40 with the "hyperprox" login it made, trusting only the certificate/)
  const st = await a.store.settings('default')
  assert.deepEqual([st.public_url, st.login_user, st.login_pass, st.tls_fingerprint], ['https://10.20.0.40', 'hyperprox', PASS, PINNED])
  assert.equal((await a.store.get('default'))?.vmid, 150)
  assert.equal(await a.store.pendingLogins().get(150), null, 'the waiting login became the connection')
  const done = a.audits.find(x => x[0] === 'meshcentral.account.connect')!
  assert.deepEqual([done[1].via, done[1].pinned, done[1].vmid, done[1].connection], ['address', true, 150, 'mesh-test'])
  assert.ok(!res.body.includes(PASS) && !JSON.stringify(a.audits).includes(PASS))
  // Used once: a second try has nothing waiting.
  const again = await a.f.inject({ method: 'POST', url: ADDRESS, payload: { vmid: 150, url: 'https://10.20.0.40' } })
  assert.equal(again.statusCode, 404)
  assert.equal(again.json().code, 'no_pending')
})

test('address: nothing changes without the confirmation, a bad address or pin, or no waiting login', async () => {
  const a = await app(admin, { noAddress: true, output: okOutput({ check: fullCheck }), confirm: false })
  await a.store.pendingLogins().save(150, { name: 'mesh-test', user: 'hyperprox', pass: PASS })
  const refused = await a.f.inject({ method: 'POST', url: ADDRESS, payload: { vmid: 150, url: 'https://10.20.0.40' } })
  assert.equal(refused.statusCode, 403)
  assert.equal(refused.json().code, 'confirm_required')
  assert.deepEqual(await a.store.list(), [])
  assert.ok(await a.store.pendingLogins().get(150), 'the login still waits')
  for (const [payload, code] of [
    [{ url: 'https://10.20.0.40' }, 400], [{ vmid: 150, url: 'not an address' }, 400], [{ vmid: 150, url: 'http://mesh.example.com' }, 400],
    [{ vmid: 150, url: 'https://10.20.0.40', fingerprint: 'nope' }, 400], [{ vmid: 151, url: 'https://10.20.0.40' }, 404],
  ] as const) {
    const res = await a.f.inject({ method: 'POST', url: ADDRESS, payload })
    assert.equal(res.statusCode, code, JSON.stringify(payload))
  }
  assert.equal(a.audits.length, 0)
})

test('no address, then Connect automatically finds one later: the waiting login is dropped', async () => {
  const a = await app(admin, { output: okOutput({ check: fullCheck }) })
  await a.store.pendingLogins().save(150, { name: 'mesh-test', user: 'hyperprox', pass: 'an-older-made-up-pass' })
  const res = await a.f.inject({ method: 'POST', url: '/account/auto', payload: { vmid: 150, existing: false, mode: 'full' } })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(await a.store.pendingLogins().get(150), null)
})
