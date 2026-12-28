// The scheduler credential: sealed on the host, scoped by its role, used only inside the scheduler context, and the
// old skip-and-alert behaviour when the setting is off. Names and addresses are invented.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-sc-'))
process.env.HYPERPROX_DATA_DIR = path.join(tmp, 'data')
process.env.HYPERPROX_SEAL_DIR = path.join(tmp, 'seal')
fs.mkdirSync(process.env.HYPERPROX_DATA_DIR, { recursive: true })

import * as sc from '../src/lib/scheduler-credential'
import { homePve } from '../src/lib/pve-env'
import { nodeCredential } from '../src/lib/node-exec'
import { UpdatesScheduler } from '../src/lib/updates/scheduler'
import { parsePolicy } from '../src/lib/updates/policy'
import { autoOutlook } from '../src/lib/updates/auto-install'

const bundle = (): sc.SchedulerBundle => ({
  v: 1, createdAt: '2026-12-14T00:00:00Z',
  proxmox: { host: '192.0.2.10', port: 8006, tokenId: `${sc.SCHEDULER_USER}!${sc.SCHEDULER_TOKEN}`, secret: 'not-a-real-secret' },
  ssh: { username: 'root', port: 22, ...sc.newSshKey() },
})

test('sealed: round trip, root-only files, ciphertext holds no secret, another host key cannot open it', () => {
  assert.equal(sc.openBundle(), null)
  const b = bundle(); sc.sealBundle(b)
  assert.deepEqual(sc.openBundle(), b)
  const blob = path.join(process.env.HYPERPROX_DATA_DIR!, 'scheduler-credential.sealed')
  assert.equal(fs.statSync(blob).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.join(process.env.HYPERPROX_SEAL_DIR!, 'seal.key')).mode & 0o777, 0o600)
  assert.ok(!fs.readFileSync(blob, 'utf8').includes('not-a-real-secret'))
  const keyFile = path.join(process.env.HYPERPROX_SEAL_DIR!, 'seal.key'), good = fs.readFileSync(keyFile)
  fs.writeFileSync(keyFile, Buffer.alloc(32, 7))      // a different host's key
  assert.equal(sc.openBundle(), null)
  fs.writeFileSync(keyFile, good)
  assert.deepEqual(sc.openBundle(), b)
})

test('the public half lies beside it for the uninstaller, holds nothing else, and goes with it', () => {
  const b = bundle(), f = path.join(process.env.HYPERPROX_DATA_DIR!, 'scheduler-key.pub')
  sc.sealBundle(b)
  assert.equal(fs.readFileSync(f, 'utf8'), `${b.ssh.publicKey}\n`)
  sc.forgetBundle()
  assert.equal(fs.existsSync(f), false)
})

test('sealed: not stored with or derived from the vault: the module imports nothing of the vault or the credential store', () => {
  const src = ['index.ts', 'setup.ts'].map(f => fs.readFileSync(path.join(__dirname, '../src/lib/scheduler-credential', f), 'utf8'))
  assert.doesNotMatch(src[0], /from '\.\.\/(credentials|vault\/(broker|state|snapshot|native|bw-crypto|keyholder))'/)
  assert.doesNotMatch(src[0], /masterKey|deriveKey|pbkdf|scrypt/i)
  // setup.ts is the only file that touches the admin's own session, and it never reads a vault item.
  assert.doesNotMatch(src[1], /getCredential|broker|cachedSecret/)
})

test('role: exactly the privileges the jobs need, none of the dangerous ones, nothing that reaches users or permissions', () => {
  assert.deepEqual(sc.SCHEDULER_PRIVS_LIST, ['Datastore.Audit', 'Sys.Audit', 'VM.Audit'])
  for (const p of sc.SCHEDULER_PRIVS_ABSENT) assert.ok(!sc.SCHEDULER_PRIVS_LIST.includes(p), p)
  assert.ok(!sc.SCHEDULER_PRIVS_LIST.some(p => /^(Permissions|User|Realm|Pool|SDN)\./.test(p)))
})

test('provision: creates the role, a privilege-separated token, gives user and token the same role at /, seals it', async () => {
  sc.forgetBundle()
  const calls: { path: string; method: string; body?: string }[] = []
  const admin = { async fetchStrict(p: string, method = 'GET', body?: string): Promise<any> {
    calls.push({ path: p, method, body })
    if (method === 'GET') throw new Error('404')
    return p.includes('/token/') ? { value: 'generated-secret' } : null
  } }
  let authorized = ''
  const b = await sc.provisionSchedulerCredential({ admin: admin as any, host: '192.0.2.10', port: 8006, authorizeKey: async k => { authorized = k } })
  const role = calls.find(c => c.path === '/access/roles' && c.method === 'POST')!
  assert.equal(new URLSearchParams(role.body).get('privs'), sc.SCHEDULER_PRIVS_LIST.join(','))
  assert.match(calls.find(c => c.path.endsWith('/token/maintenance') && c.method === 'POST')!.body!, /privsep=1/)
  const acl = new URLSearchParams(calls.find(c => c.path === '/access/acl')!.body)
  assert.equal(acl.get('roles'), sc.SCHEDULER_ROLE); assert.equal(acl.get('path'), '/')
  assert.equal(acl.get('users'), sc.SCHEDULER_USER); assert.equal(acl.get('tokens'), b.proxmox.tokenId)
  assert.match(authorized, /^ssh-ed25519 AAAA/)
  assert.equal(sc.openBundle()?.proxmox.secret, 'generated-secret')
  assert.ok(calls.every(c => !/Administrator|\/access\/password|\/vault/.test(c.path + (c.body ?? ''))))
})

test('context: inside it the Proxmox client and node login are the scheduler\'s; outside there is no scheduler credential', async () => {
  const b = bundle()
  assert.equal(sc.currentScheduler(), undefined)
  assert.equal(sc.schedulerPve(), null); assert.equal(sc.schedulerNodeCredential(), null)
  await sc.runAsScheduler(b, async () => {
    await new Promise(r => setTimeout(r, 5))                       // survives async hops, as a whole job does
    assert.equal(homePve(), sc.schedulerPve())
    const c = await nodeCredential('node-a')
    assert.equal(c?.privateKey, b.ssh.privateKey); assert.equal(c?.password, undefined)
  })
  assert.throws(() => homePve(), /locked/)                         // no PROXMOX_* here and no context: the vault path, as before
})

function scheduler(unlocked: boolean, cred: sc.SchedulerBundle | null | 'default') {
  const records: any[] = [], alerts: Date[] = []; const started: (string | undefined)[] = []
  const policy = parsePolicy('schedule:\n  enabled: true\n  cron: "0 8 * * *"\n')
  const s = new UpdatesScheduler({
    runner: { start: async () => { started.push(sc.currentScheduler()?.proxmox.tokenId); return { id: 'job1' } as any } },
    isUnlocked: () => unlocked, ...(cred === 'default' ? {} : { lockedCredential: () => cred }),
    loadPolicy: () => ({ loaded: true, path: '/t', policy }), now: () => new Date(2026, 11, 14, 8, 0, 20), tz: () => undefined,
    record: r => records.push(r), onSkippedLocked: at => alerts.push(at),
  })
  ;(s as any).last = new Date(2026, 11, 14, 7, 59, 0)
  return { s, records, alerts, started }
}

test('locked + the schedule fires: the job starts with the scoped token and is recorded as started', async () => {
  const { s, records, alerts, started } = scheduler(false, bundle())
  assert.equal(await s.tick(), 'started')
  assert.deepEqual(started, [`${sc.SCHEDULER_USER}!${sc.SCHEDULER_TOKEN}`])
  assert.equal(records[0].outcome, 'started'); assert.equal(alerts.length, 0)
})

test('unlocked: the vault path, no scheduler credential', async () => {
  const { s, started } = scheduler(true, bundle())
  assert.equal(await s.tick(), 'started'); assert.deepEqual(started, [undefined])
})

test('setting off: the old skip-and-alert behaviour, even with a sealed credential', async () => {
  sc.sealBundle(bundle()); sc.setRunsWhileLocked(false)
  assert.equal(sc.canRunWhileLocked(), false)
  const { s, records, alerts, started } = scheduler(false, 'default')
  assert.equal(await s.tick(), 'locked')
  assert.equal(started.length, 0); assert.equal(records[0].outcome, 'skipped-locked'); assert.equal(alerts.length, 1)
  assert.match(sc.schedulerStatus().text, /Runs while locked: off/)
  sc.setRunsWhileLocked(true)
  assert.equal(sc.canRunWhileLocked(), true); assert.equal(sc.schedulerStatus().text, 'Runs while locked: on')
})

test('on but not yet set up: skipped and alerted, said honestly', async () => {
  sc.forgetBundle(); sc.setRunsWhileLocked(true)
  const { s, alerts } = scheduler(false, 'default')
  assert.equal(await s.tick(), 'locked'); assert.equal(alerts.length, 1)
  assert.match(sc.schedulerStatus().text, /set up the next time an admin unlocks/)
})

test('outlook: with it on, the next install is certain whatever the lock does', () => {
  const o = { unlocked: false, keyholder: false, idleMinutes: 30, idleLocksAt: null }
  assert.equal(autoOutlook(o, new Date(), true).certain, true)
  assert.equal(autoOutlook(o, new Date(), false).certain, false)
})

test('a bundle with an empty or unreadable key is never sealed or opened', () => {
  const { bundleProblem } = sc
  const good = bundle()
  assert.equal(bundleProblem(good), null)
  assert.match(bundleProblem({ ...good, ssh: { ...good.ssh, privateKey: '' } })!, /private key is empty/)
  assert.match(bundleProblem({ ...good, ssh: { ...good.ssh, privateKey: 'not a key' } })!, /cannot be parsed/)
  assert.match(bundleProblem({ ...good, ssh: { ...good.ssh, publicKey: '' } })!, /public key/)
  assert.match(bundleProblem({ ...good, proxmox: { ...good.proxmox, secret: ' ' } })!, /token secret/)
  assert.throws(() => sc.sealBundle({ ...good, ssh: { ...good.ssh, privateKey: '' } }), /not sealed/)
})
