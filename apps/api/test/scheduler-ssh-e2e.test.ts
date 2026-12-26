// A scheduled run while HyperProx is locked, end to end: the vault locked, the sealed credential, a real SSH login with its
// key (ssh2 on both ends), the real gate deciding on every command. The first version of this credential passed every
// test and failed every night, because no test ever gave its key to the library that logs in with it.
import { opensshPublicKey } from '../src/lib/ssh-keypair'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCipheriv, generateKeyPairSync, randomBytes } from 'node:crypto'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-sshe2e-'))
process.env.HYPERPROX_DATA_DIR = path.join(tmp, 'data')
process.env.HYPERPROX_SEAL_DIR = path.join(tmp, 'seal')
fs.mkdirSync(process.env.HYPERPROX_DATA_DIR, { recursive: true })

import { utils } from 'ssh2'
import * as sc from '../src/lib/scheduler-credential'
import { UpdatesRuntime } from '../src/lib/updates/runtime'
import { MemoryAutoInstall, MemoryAutoRun } from '../src/lib/updates/auto-install'
import { MemoryRebootState, defaultRebootSettings } from '../src/lib/updates/reboots'
import { MemoryStore } from '../src/lib/updates/store'
import type { NotifyEventInput } from '../src/lib/notify/types'
import { proveSchedulerCredential, unlockLog } from '../src/lib/scheduler-credential/setup'
import { NODE_SERVICES_COMMAND } from '../src/lib/updates/commands'
import { isUnlocked } from '../src/lib/vault/state'
import { FakeCluster, node, guest, pkg, policyLoad, FAST } from './updates-fake'
import { sshNodes, type FakeMaintPolicy, type SshNodes } from './scheduler-nodes-fake'

const NEWER = ['proxmox-kernel-7.0.1-1-pve-signed', 'proxmox-kernel-7.0.2-1-pve-signed']
const POLICY = `
nodes:
  default: { upgrade: upgrade, reboot: auto }
guests:
  default: { reboot: never }
  "160": { reboot: auto }
  "161": { reboot: auto }
self: { vmid: 999 }
`
const pkcs8Pair = () => { const { publicKey, privateKey } = generateKeyPairSync('ed25519'); return { privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, publicKey: opensshPublicKey(publicKey, 'hyperprox-scheduler') } }
const bundle = (ssh: { privateKey: string; publicKey: string }, nodes?: SshNodes): sc.SchedulerBundle => ({
  v: 1, createdAt: '2027-01-01T00:00:00Z',
  proxmox: { host: '192.0.2.10', port: 8006, tokenId: `${sc.SCHEDULER_USER}!${sc.SCHEDULER_TOKEN}`, secret: 'not-a-real-secret' },
  ssh: { username: 'root', port: nodes?.port ?? 22, ...ssh }, ...(nodes ? { hostKeys: nodes.hostKeys } : {}),
})
/** Put a bundle on disk as the earlier version sealed it, whatever this version thinks of its key. */
function sealAsBefore(b: sc.SchedulerBundle) {
  sc.sealBundle(bundle(sc.newSshKey()))
  const file = path.join(process.env.HYPERPROX_DATA_DIR!, 'scheduler-credential.sealed')
  const key = fs.readFileSync(path.join(process.env.HYPERPROX_SEAL_DIR!, 'seal.key'))
  let id = Buffer.alloc(0); try { id = Buffer.from(fs.readFileSync('/etc/machine-id', 'utf8').trim()) } catch { /* none */ }
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv); c.setAAD(id)
  const ct = Buffer.concat([c.update(JSON.stringify(b), 'utf8'), c.final()])
  fs.writeFileSync(file, JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') }))
}
beforeEach(() => { sc.forgetBundle() })

function rig(fake: FakeCluster, nodes: SshNodes, yaml = POLICY) {
  const direct: NotifyEventInput[] = [], bus: NotifyEventInput[] = [], logs: string[] = []
  const store = new MemoryStore(), autoRun = new MemoryAutoRun(), state = new MemoryRebootState()
  const autoInstall = new MemoryAutoInstall(); autoInstall.save({ enabled: true })
  const rt = new UpdatesRuntime({
    store, exec: nodes.exec, loadPolicy: policyLoad(yaml), timing: FAST, hostname: 'not-a-guest', guards: async () => ({}),
    isUnlocked, autoInstall, autoRun, rebootState: state, now: () => fake.t, seedPolicy: false,
    publish: async e => { bus.push(e) }, failedAlert: async e => { direct.push(e); return 'sent' }, log: m => { logs.push(m) },
  })
  /** The scheduler's look at 08:00 on that day, as its timer makes it. */
  const at8 = async () => {
    const s = (rt as any).scheduler, day = new Date(fake.t); day.setHours(8, 0, 10, 0)
    fake.t = day.getTime(); s.deps.now = () => new Date(fake.t); s.deps.tz = () => undefined; s.last = new Date(fake.t - 60_000)
    const r = await s.tick()
    await rt.runner.idle(); await rt.runner.idle()
    return r
  }
  return { rt, store, autoRun, state, direct, bus, logs, at8 }
}

async function nodesFor(fake: FakeCluster, old = false, policy: FakeMaintPolicy = {}) {
  const key = old ? pkcs8Pair() : sc.newSshKey()
  const nodes = await sshNodes(fake, key.publicKey, policy)
  const b = bundle(key, nodes)
  if (old) sealAsBefore(b); else sc.sealBundle(b)
  return { nodes, key }
}
const failures = async (store: MemoryStore, id: string) => (await store.getSteps(id)).filter(s => s.status === 'failed').map(s => `${s.action} ${s.target}: ${s.reason}`)

test('the key: ssh2 itself reads a new credential\'s key, and it is the pair the nodes authorise', () => {
  const k = sc.newSshKey()
  const p = utils.parseKey(k.privateKey)
  assert.ok(!(p instanceof Error), String(p))
  assert.equal(p.type, 'ssh-ed25519'); assert.equal(p.isPrivateKey(), true)
  assert.equal(p.getPublicSSH().toString('base64'), k.publicKey.split(' ')[1])
  const pub = utils.parseKey(k.publicKey); assert.ok(!(pub instanceof Error))
  assert.equal(pub.verify(Buffer.from('x'), p.sign(Buffer.from('x')) as Buffer), true)
})

test('the key: every one of many new keys is readable (a writer that is wrong for one in a few hundred would show here)', () => {
  for (let i = 0; i < 3000; i++) { const k = sc.newSshKey(); assert.equal(sc.bundleProblem(bundle(k)), null) }
})

test('the key: a credential sealed by the earlier version (PKCS8) opens with the same pair, in the format ssh2 reads', () => {
  const old = pkcs8Pair()
  assert.ok(utils.parseKey(old.privateKey) instanceof Error, 'what every scheduled run tripped over')
  sealAsBefore(bundle(old))
  const b = sc.openBundle()!
  assert.ok(b, 'nobody has to set it up again')
  assert.equal(b.ssh.publicKey, old.publicKey)
  const p = utils.parseKey(b.ssh.privateKey)
  assert.ok(!(p instanceof Error), String(p))
  assert.equal(p.getPublicSSH().toString('base64'), old.publicKey.split(' ')[1])
})

test('the key: a pair whose halves do not match, or a key ssh2 cannot read, is not sound', () => {
  const a = sc.newSshKey(), b = sc.newSshKey()
  assert.match(sc.bundleProblem(bundle({ privateKey: a.privateKey, publicKey: b.publicKey }))!, /does not belong/)
  assert.match(sc.bundleProblem(bundle(pkcs8Pair()))!, /cannot be parsed \(Unsupported key format\)/)
})

for (const old of [false, true]) {
  test(`locked, 08:00, ${old ? 'a credential from the earlier version' : 'a new credential'}: the run logs in, passes the preflight and updates the machines; the gate refuses nothing it sends`, async () => {
    assert.equal(isUnlocked(), false)
    const fake = new FakeCluster({ nodes: [node('node-a'), node('node-b'), node('node-c')], guests: [guest(101, 'node-a'), guest(102, 'node-b')] })
    const { nodes } = await nodesFor(fake, old)
    try {
      const { store, at8, direct, autoRun } = rig(fake, nodes)
      assert.equal(await at8(), 'started')
      const job = (await store.listJobs(1))[0]
      assert.equal(job.status, 'done', `${job.pauseReason}\n${(await failures(store, job.id)).join('\n')}`)
      assert.deepEqual(nodes.refused(), [])
      assert.equal(nodes.badLogins, 0)
      const steps = await store.getSteps(job.id)
      assert.equal(steps.find(s => s.action === 'preflight')!.status, 'ok')
      for (const n of fake.nodes) assert.equal(n.pending.length, 0, n.name)
      for (const g of fake.guests) assert.equal(g.pending.length, 0, String(g.vmid))
      assert.match(steps.find(s => s.action === 'snapshot')!.reason!, /no snapshot right/)
      assert.equal(direct.length, 0); assert.equal(autoRun.load().failing, undefined)
    } finally { nodes.close() }
  })
}

test('locked, with work only a signed-in run can do: it is left out with the reason, and the rest is updated', async () => {
  const fake = new FakeCluster({ nodes: [node('node-a'), node('node-b', { pending: [pkg('ceph-common', '19.2.7'), pkg('curl', '8.1-2', '8.1-1')] }), node('node-c')],
    guests: [guest(101, 'node-a', { compose: [{ dir: '/opt/app', images: [] }] }), guest(999, 'node-c', { name: 'hyperprox' })] })
  const { nodes } = await nodesFor(fake)
  try {
    const { store, at8 } = rig(fake, nodes, `
nodes: { default: { upgrade: upgrade, reboot: auto } }
guests:
  "101": { docker: auto, compose_dirs: [/opt/app], check: "http://127.0.0.1/" }
self: { vmid: 999 }
`)
    assert.equal(await at8(), 'started')
    const job = (await store.listJobs(1))[0]
    const steps = await store.getSteps(job.id)
    assert.equal(job.status, 'done', `${job.pauseReason}\n${(await failures(store, job.id)).join('\n')}`)
    assert.deepEqual(nodes.refused().filter(x => !/HP_IMAGES|docker/.test(x)), [])
    const why = (t: string, a: string) => steps.find(s => s.target === t && s.action === a)?.reason ?? ''
    assert.match(why('101', 'docker'), /containers were not updated: this run started while HyperProx was locked/)
    assert.match(why('999', 'self'), /own machine was not updated/)
    assert.match(why('node-b', 'node-upgrade'), /Ceph packages are waiting/)
    assert.equal(fake.nodes[0].pending.length, 0); assert.equal(fake.guests[0].pending.length, 0)
  } finally { nodes.close() }
})

test('locked, in the restart window: two nodes restart one after the other, each through maintenance, 30 minutes apart as the gate asks', async () => {
  const fake = new FakeCluster({ nodes: [node('node-a', { pending: [] }), node('node-b', { pending: [], kernelPkgs: [...NEWER] }), node('node-c', { pending: [], kernelPkgs: [...NEWER] })],
    guests: [guest(101, 'node-b', { pending: [] }), guest(102, 'node-b', { pending: [], config: { onboot: 1 } })] })
  fake.haSids = ['ct:102']; fake.haServices = [{ sid: 'ct:102', node: 'node-b', state: 'started' }]
  fake.t = Date.parse('2027-01-15T03:05:00Z')
  const { nodes } = await nodesFor(fake)
  try {
    const { rt, store, state } = rig(fake, nodes)
    state.set('home', { settings: { ...defaultRebootSettings('UTC'), nodes: true } })
    assert.equal(await rt.reboots.tick(), 'started')
    await rt.runner.idle(); await rt.runner.idle()
    const job = (await store.listJobs(1))[0]
    assert.equal(job.status, 'done', `${job.pauseReason}\n${(await failures(store, job.id)).join('\n')}\n${nodes.refused().join('\n')}`)
    assert.deepEqual(nodes.refused(), [])
    const boots = fake.calls.filter(c => c.cmd === 'systemctl reboot')
    assert.deepEqual(boots.map(c => c.where), ['node-b', 'node-c'])
    assert.ok(boots[1].t - boots[0].t >= 30 * 60_000)
    assert.equal(fake.maintenance.size, 0); assert.equal(fake.noout, false)
    assert.ok(fake.guests.every(g => g.running), 'a guest outside HA that was running is started again')
    assert.ok(fake.ran(/^pct start 101$/))
    assert.deepEqual((await rt.reboots.status('home')).windows!.map(w => [w.outcome, w.jobId]), [['started', job.id]])
  } finally { nodes.close() }
})

test('locked, guests that ask for a restart: an HA guest through ha-manager, another with pct; the gate stops only guests the policy lets restart', async () => {
  const fake = new FakeCluster({ nodes: [node('node-a', { pending: [] }), node('node-b', { pending: [] }), node('node-c', { pending: [] })], guests: [guest(160, 'node-a', { pending: [] }), guest(161, 'node-a', { pending: [] })] })
  fake.haSids = ['ct:161']; fake.haServices = [{ sid: 'ct:161', node: 'node-a', state: 'started' }]
  fake.inject = (_w, c) => (c === 'guest:other' ? { code: 0, output: 'HP_REBOOT_REQUIRED', timedOut: false } : undefined)
  const { nodes } = await nodesFor(fake, false, { rebootGuests: [160, 161] })
  try {
    const { rt, store } = rig(fake, nodes)
    const job = await sc.runAsScheduler(sc.openBundle()!, () => rt.runner.startRebootRun({ kind: 'window', windowEnd: fake.t + 3 * 3_600_000, quiet: true, nodes: [], guests: [160, 161] }))
    await rt.runner.idle(); await rt.runner.idle()
    assert.equal((await store.getJob(job.id))!.status, 'done', `${(await failures(store, job.id)).join('\n')}\n${nodes.refused().join('\n')}`)
    assert.ok(fake.ran(/ha-manager set 'ct:161' --state stopped/)); assert.ok(fake.ran(/ha-manager set 'ct:161' --state started/)); assert.ok(fake.ran(/^pct reboot 160$/))
  } finally { nodes.close() }
})

test('host keys: without the sealed copy nothing is sent and the message says what to do; a changed key is refused', async () => {
  const fake = new FakeCluster({ nodes: [node('node-a')], guests: [] })
  const { nodes, key } = await nodesFor(fake)
  try {
    const { hostKeys: _none, ...bare } = bundle(key, nodes)
    await sc.runAsScheduler(bare, () => assert.rejects(nodes.exec.nodeExec('node-a', 'x'), /no confirmed host key for 127\.0\.0\.11:\d+.*Sign in to HyperProx once/s))
    const wrong = { ...bundle(key, nodes), hostKeys: Object.fromEntries(Object.keys(nodes.hostKeys).map(k => [k, `SHA256:${'A'.repeat(43)}`])) }
    await sc.runAsScheduler(wrong, () => assert.rejects(nodes.exec.nodeExec('node-a', 'x')))
    assert.equal(nodes.log.length, 0); assert.equal(nodes.badLogins, 0, 'no login was offered')
  } finally { nodes.close() }
})

test('the owner is told the first time an automatic update fails, more strongly the second, and a good run ends the count', async () => {
  const fake = new FakeCluster({ nodes: [node('node-a'), node('node-b'), node('node-c')], guests: [] })
  const { nodes, key } = await nodesFor(fake)
  try {
    const { at8, direct, autoRun, bus } = rig(fake, nodes)
    sc.sealBundle({ ...bundle(key, nodes), hostKeys: {} })   // the nodes cannot be checked: every run fails
    await at8()
    assert.equal(direct.length, 1); assert.equal(direct[0].severity, 'critical')
    assert.match(direct[0].title, /^Automatic updates failed \w{3} \d\d:\d\d$/); assert.match(direct[0].lines.join(' '), /the checks before the run: its SSH identity could not be confirmed/)
    assert.ok(bus.some(e => e.title === 'Automatic updates failed'), 'the report says it was the automatic one')
    fake.t += 86_400_000; await at8()
    assert.equal(direct.length, 2); assert.match(direct[1].title, /have FAILED 2 times in a row/); assert.match(direct[1].lines[0], /look at it today/)
    assert.equal(autoRun.load().failing!.count, 2)
    sc.sealBundle(bundle(key, nodes)); fake.t += 86_400_000; await at8()
    assert.equal(direct.length, 2); assert.equal(autoRun.load().failing, undefined)
  } finally { nodes.close() }
})

test('restart window: nodes that cannot be read are not "nothing to do": the window is written down with the reason, and the owner is told', async () => {
  const fake = new FakeCluster({ nodes: [node('node-a', { pending: [], kernelPkgs: [...NEWER] }), node('node-b', { pending: [] }), node('node-c', { pending: [] })], guests: [] })
  fake.t = Date.parse('2027-01-15T03:05:00Z')
  const { nodes, key } = await nodesFor(fake)
  try {
    const { rt, state, direct, store } = rig(fake, nodes)
    state.set('home', { settings: { ...defaultRebootSettings('UTC'), nodes: true } })
    sc.sealBundle({ ...bundle(key, nodes), hostKeys: {} })
    assert.equal(await rt.reboots.tick(), 'error')
    assert.equal(direct.length, 0, 'the window is still open: it tries again')
    fake.t = Date.parse('2027-01-15T06:00:30Z')
    assert.equal(await rt.reboots.tick(), 'outside')
    const w = (await rt.reboots.status('home')).windows!
    assert.equal(w.length, 1); assert.equal(w[0].outcome, 'failed'); assert.match(w[0].reason!, /could not be read.*node-a/s)
    assert.equal(direct.length, 1); assert.match(direct[0].title, /Automatic restarts failed Fri 03:00/)
    assert.equal((await store.listJobs(5)).length, 0)
    // The next night it can, and it does.
    sc.sealBundle(bundle(key, nodes)); fake.t = Date.parse('2027-01-16T03:05:00Z')
    assert.equal(await rt.reboots.tick(), 'started'); await rt.runner.idle(); await rt.runner.idle()
    assert.equal(state.get('home').failing ?? null, null)
  } finally { nodes.close() }
})

test('at an unlock the credential is tried for real: the status says when it would not work, and stops saying it once it does', async () => {
  const fake = new FakeCluster({ nodes: [node('node-a'), node('node-b')], guests: [] })
  fake.inject = (_w, c) => (c === NODE_SERVICES_COMMAND ? { code: 0, output: 'active', timedOut: false } : undefined)
  const { nodes, key } = await nodesFor(fake)
  try {
    assert.match((await proveSchedulerCredential({ ...bundle(key, nodes), hostKeys: {} }, nodes.exec))!, /node-a: .*no confirmed host key.*node-b: /s)
    assert.match(sc.schedulerStatus().text, /did not work when it was last tried: node-a/)
    assert.match((await proveSchedulerCredential({ ...bundle(sc.newSshKey(), nodes) }, nodes.exec))!, /authentication/i, 'a key the nodes do not know')
    assert.equal(await proveSchedulerCredential(sc.openBundle()!, nodes.exec), null)
    assert.equal(sc.schedulerStatus().text, 'Runs while locked: on')
    assert.ok(!nodes.log.some(l => /apt-get|reboot|set noout|--state/.test(l.cmd)), 'it changes nothing')
  } finally { nodes.close() }
})

test('refreshing: the host keys and the Plex copy are sealed again, the token and the key stay; what cannot be read is kept', async () => {
  const b = bundle(sc.newSshKey()); sc.sealBundle(b)
  await sc.refreshSealed({ hostKeys: async () => ({ '192.0.2.11:22': 'SHA256:x' }), plex: async () => ({ url: 'http://192.0.2.9', token: 't' }) })
  const c = sc.openBundle()!
  assert.deepEqual([c.ssh, c.proxmox, c.hostKeys, c.plex?.token], [b.ssh, b.proxmox, { '192.0.2.11:22': 'SHA256:x' }, 't'])
  await sc.refreshSealed({ hostKeys: async () => { throw new Error('locked') }, plex: async () => c.plex })
  assert.deepEqual(sc.openBundle()!.hostKeys, { '192.0.2.11:22': 'SHA256:x' })
})

test('an install that cannot start because an earlier run waits for a person counts as failed; one merely busy does not', async () => {
  const fake = new FakeCluster({ nodes: [node('node-a')], guests: [] })
  const { nodes } = await nodesFor(fake)
  try {
    for (const [status, told] of [['running', 0], ['paused', 1]] as const) {
      const { store, at8, direct } = rig(fake, nodes)
      const j = await store.createJob({ trigger: 'manual', status: 'running', plan: { steps: [], warnings: [] } })
      if (status === 'paused') await store.updateJob(j.id, { status })
      assert.equal(await at8(), 'busy'); await new Promise(r => setTimeout(r, 10))
      assert.equal(direct.length, told, status)
      if (told) assert.match(direct[0].lines.join(' '), /an earlier run waits for you to press Resume or Cancel/)
    }
  } finally { nodes.close() }
})

test('locked, a running backup: no node restarts until it is over', async () => {
  const fake = new FakeCluster({ nodes: [node('node-a', { pending: [] }), node('node-b', { pending: [], kernelPkgs: [...NEWER] }), node('node-c', { pending: [] })], guests: [] })
  fake.t = Date.parse('2027-01-15T03:05:00Z')
  const over = fake.t + 45 * 60_000
  fake.backupTasks = async () => [{ node: 'node-c', at: fake.t - 60_000, ok: fake.t < over ? null : true, vmid: 7 }]
  const { nodes } = await nodesFor(fake)
  try {
    const { rt, state } = rig(fake, nodes)
    state.set('home', { settings: { ...defaultRebootSettings('UTC'), nodes: true } })
    assert.equal(await rt.reboots.tick(), 'started'); await rt.runner.idle(); await rt.runner.idle()
    const boot = fake.calls.find(c => c.cmd === 'systemctl reboot')
    assert.ok(boot && boot.t >= over)
  } finally { nodes.close() }
})

test('messages about a failed automatic run carry names, the step and a fixed reason: no address, no command, no output', async () => {
  const secret = 'E: hunter2 at http://198.51.100.7/debian'
  const fake = new FakeCluster({ nodes: [node('node-a'), node('node-b'), node('node-c')], guests: [] })
  const { nodes, key } = await nodesFor(fake)
  try {
    const x = rig(fake, nodes)
    fake.inject = (w, c) => (w === 'node-b' && /upgrade/.test(c) && !/-s /.test(c) ? { code: 100, output: secret, timedOut: false } : undefined)
    await x.at8()
    assert.equal((await x.store.listJobs(1))[0].status, 'paused')
    assert.match(x.direct[0].lines.join(' '), /^Reason: updating node-b: installing or reading packages failed\.$/)
    const y = rig(fake, nodes)
    sc.sealBundle({ ...bundle(key, nodes), hostKeys: {} }); fake.t += 86_400_000; await y.at8()
    fake.t = Date.parse('2027-03-15T03:05:00Z'); fake.nodes[0].kernelPkgs = [...NEWER]
    y.state.set('home', { settings: { ...defaultRebootSettings('UTC'), nodes: true } })
    await y.rt.reboots.tick(); fake.t += 4 * 3_600_000; await y.rt.reboots.tick(); await new Promise(r => setTimeout(r, 20))
    assert.ok(y.direct.some(e => /Automatic restarts failed/.test(e.title)))
    const all = [...x.direct, ...x.bus, ...y.direct, ...y.bus]
    assert.ok(all.length >= 5)
    const text = JSON.stringify(all)
    assert.doesNotMatch(text, /hunter2|\d+\.\d+\.\d+\.\d+|apt-get|systemctl|https?:/)
    assert.match(y.autoRun.load().failing!.reason, /127\.0\.0\.11/, 'the page keeps the whole reason')
  } finally { nodes.close() }
})

test('at an unlock, a credential that does not work is logged as a warning, never as information', () => {
  const said: string[] = []
  const log = unlockLog({ info: m => { said.push(`info ${m}`) }, warn: m => { said.push(`warn ${m}`) } })
  log('a'); log('b', 'warn'); log('c', 'error')
  assert.deepEqual(said, ['info a', 'warn b', 'warn c'])
})

test('a restart put off three windows in a row: one clear warning with the machine and why; one restart ends the count', async () => {
  const fake = new FakeCluster({ nodes: [node('node-a', { pending: [] }), node('node-b', { pending: [], kernelPkgs: [...NEWER] }), node('node-c', { pending: [] })], guests: [] })
  let running = true
  fake.backupTasks = async () => [{ node: 'node-c', at: fake.t - 60_000, ok: running ? null : true, vmid: 7 }]
  const { nodes } = await nodesFor(fake)
  try {
    const { rt, state, direct } = rig(fake, nodes)
    state.set('home', { settings: { ...defaultRebootSettings('UTC'), nodes: true } })
    const night = async (d: number) => { fake.t = Date.parse(`2027-01-${d}T03:05:00Z`); await rt.reboots.tick(); await rt.runner.idle(); await rt.runner.idle(); await new Promise(r => setTimeout(r, 20)) }
    await night(15); await night(16); assert.equal(direct.length, 0)
    await night(17); assert.equal(direct.length, 1)
    assert.equal(direct[0].title, 'Restart still waiting after 3 windows: node-b'); assert.equal(direct[0].severity, 'critical')
    assert.match(direct[0].lines.join(' '), /node-b: a backup was running \(on node-c, guest 7, for 1 minute\)\. The backups and the restart window overlap/)
    await night(18); assert.equal(direct.length, 1, 'not every night')
    running = false; await night(19)
    assert.ok(fake.ran(/^systemctl reboot$/, 'node-b')); assert.deepEqual(state.get('home').postponed, {})
  } finally { nodes.close() }
})

test('windows that never began count too, for the machines that wait', async () => {
  const fake = new FakeCluster({ nodes: [node('node-a', { pending: [] }), node('node-b', { pending: [], kernelPkgs: [...NEWER] })], guests: [] })
  const { nodes } = await nodesFor(fake)
  try {
    const { rt, state, direct, store } = rig(fake, nodes)
    await sc.runAsScheduler(sc.openBundle()!, () => rt.get('home').inventory(true))
    state.set('home', { settings: { ...defaultRebootSettings('UTC'), nodes: true } })
    await store.createJob({ trigger: 'manual', status: 'running', plan: { steps: [], warnings: [] } })
    for (const d of [15, 16, 17]) for (const h of ['03:05', '06:01']) { fake.t = Date.parse(`2027-01-${d}T${h}:00Z`); await rt.reboots.tick() }
    await new Promise(r => setTimeout(r, 20))
    assert.equal(direct.length, 1); assert.match(direct[0].lines[0], /^node-b: another update run was still going\.$/)
  } finally { nodes.close() }
})
