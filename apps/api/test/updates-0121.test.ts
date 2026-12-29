// 0.12.1: a run that HyperProx's own restart or lock interrupts carries on, every wait is seen, limited and can be
// cancelled, and a finished run accounts for every machine. All against the pretend cluster; no real commands.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UpdatesRunner, type RunnerDeps } from '../src/lib/updates/runner'
import { DEFAULT_TIMING } from '../src/lib/updates/runner/shared'
import { UpdatesScheduler } from '../src/lib/updates/scheduler'
import { UpdatesRuntime } from '../src/lib/updates/runtime'
import { MemoryStore, CANCELLING_REASON, jobView } from '../src/lib/updates/store'
import { buildSelectedPlan, targetId } from '../src/lib/updates/targets'
import { FakeCluster, node, guest, pkg, policyLoad, FAST } from './updates-fake'
import type { NotifyEventInput } from '../src/lib/notify/types'
import type { UpdatesInventory } from '@hyperprox/types'

// Never the file of a real deploy on the machine the tests run on.
const dir = fs.mkdtempSync(path.join(process.env.HPX_TEST_TMP_BASE ?? os.tmpdir(), 'upd0121-'))
process.env.HYPERPROX_DEPLOY_LOCK = path.join(dir, 'deploy.lock')
process.env.HYPERPROX_BUSY_DIR = path.join(dir, 'busy')
process.env.HYPERPROX_DEPLOY_FLAG = path.join(dir, 'flag')
const deploying = (phase: string | null) => { const f = path.join(dir, 'deploy.running'); if (phase) fs.writeFileSync(f, `${process.pid} ${phase}\n`); else fs.rmSync(f, { force: true }) }

const POLICY = `
nodes:
  default: { upgrade: upgrade, reboot: auto }
guests:
  default: { reboot: auto }
batch_size: 1
self: { vmid: 150 }
`
const MIN = 60_000
const SELF_FIRST = "Cancelling: finishing HyperProx's own update first"
const HANDOFF_OK = '{"ok":true,"message":"guest 150 upgraded"}'

function cluster(): FakeCluster {
  const f = new FakeCluster({
    nodes: [node('node-a', { pending: [] }), node('node-b', { pending: [] }), node('node-c', { pending: [] })],
    guests: [guest(101, 'node-a'), guest(150, 'node-b'), guest(160, 'node-c'), guest(170, 'node-c')],
  })
  return f
}

function setup(fake: FakeCluster, store = new MemoryStore(), over: Partial<RunnerDeps> = {}) {
  const events: NotifyEventInput[] = []
  const runner = new UpdatesRunner({ store, exec: fake, loadPolicy: policyLoad(POLICY), timing: FAST, hostname: 'not-a-guest', publish: async e => { events.push(e) }, ...over })
  return { runner, store, events }
}
const settle = async (r: UpdatesRunner) => { await r.idle(); await r.idle(); await r.idle() }
const status = async (s: MemoryStore, id: string) => (await s.getJob(id))!
const stepOf = async (s: MemoryStore, id: string, target: string, action: string) => (await s.getSteps(id)).find(x => x.target === target && x.action === action)!
/** The API dies: nothing it was driving moves any more. */
const dead = (fake: FakeCluster) => { const f = fake.sleep.bind(fake); let stopped = false; fake.sleep = async ms => { if (stopped) return new Promise(() => undefined); return f(ms) }; return () => { stopped = true; const g = f; fake.sleep = g } }

// --- 1. Self-interruption ----------------------------------------------------------------------------------------

test("HyperProx's own container is the last step, after guests with a higher number, in a whole run and in a chosen one", async () => {
  const fake = cluster()
  fake.handoffResults.set('*', HANDOFF_OK)
  const { runner, store } = setup(fake)
  const job = await runner.start('run', 'schedule'); await settle(runner)
  const steps = (await store.getSteps(job.id)).filter(s => s.target !== 'cluster')
  assert.equal(steps.at(-1)!.target, '150'); assert.equal(steps.at(-1)!.action, 'self')
  const firstOwn = steps.findIndex(s => s.target === '150'), lastOther = steps.map(s => s.target !== '150').lastIndexOf(true)
  assert.ok(firstOwn > lastOther, 'every other machine is done before anything is done to its own container')
  // Chosen: an app inside its own container comes after the other guests too.
  const inv: any = { refreshedAt: 'x', nodes: [], guests: [101, 150, 160].map(v => ({ vmid: v, type: 'lxc', name: `g${v}`, node: 'node-a', running: true, managed: true, pending: [pkg('sudo', '2')], snapshotCapable: true })) }
  const plan = buildSelectedPlan(inv, policyLoad(POLICY)().policy, { selection: [101, 150, 160].map(v => targetId.guest(v)), selfVmid: 150 } as any)
  assert.deepEqual(plan.steps.map(s => s.target).filter((t, i, a) => a.indexOf(t) === i), ['101', '160', '150'])
})

test("its own upgrade restarts HyperProx: the run is not left paused, and finishes by itself once the result is there", async () => {
  const fake = cluster()
  const store = new MemoryStore()
  const a = setup(fake, store)
  // The API dies while the handoff is out: no result yet, exactly as when apt is still busy one second after the restart.
  const kill = dead(fake)
  const sleep = fake.sleep
  fake.sleep = async ms => { if (fake.ran(/systemd-run --unit=hyperprox-handoff/)) { kill(); return new Promise(() => undefined) } return sleep(ms) }
  const job = await a.runner.start('run', 'schedule')
  for (let i = 0; i < 400 && !fake.ran(/systemd-run --unit=hyperprox-handoff/); i++) await new Promise(r => setImmediate(r))
  await new Promise(r => setTimeout(r, 20))
  assert.equal((await stepOf(store, job.id, '150', 'self')).status, 'running')

  const b = setup(fake, store)
  await b.runner.recoverAfterRestart()
  const held = await status(store, job.id)
  assert.ok(held.plan.hold, 'it is marked to carry on, not to wait for a person')
  assert.match(held.pauseReason!, /carries on by itself in a moment/)
  fake.handoffResults.set('*', HANDOFF_OK)
  assert.equal(await b.runner.continueHeld(), job.id)
  await settle(b.runner)
  const j = await status(store, job.id)
  assert.equal(j.status, 'done', j.pauseReason ?? '')
  assert.equal((await stepOf(store, job.id, '150', 'self')).status, 'ok')
  assert.equal(await store.activeJob(), null, 'the lock is free')
  assert.deepEqual(j.report!.targets!.map(t => `${t.target}:${t.outcome}`), ['101:updated', '160:updated', '170:updated', '150:updated'])
})

test('a restart between two guests: the machines after it are updated without anyone pressing Resume', async () => {
  const fake = cluster(); fake.handoffResults.set('*', HANDOFF_OK)
  const store = new MemoryStore()
  const a = setup(fake, store)
  const job = await a.runner.start('run', 'manual'); await settle(a.runner)
  for (const s of await store.getSteps(job.id)) if (s.target === '101') await store.updateStep(s.id, { status: 'ok' })
  await store.updateJob(job.id, { status: 'running' })
  const b = setup(fake, store)
  await b.runner.recoverAfterRestart()
  assert.equal(await b.runner.continueHeld(), job.id); await settle(b.runner)
  assert.equal((await status(store, job.id)).status, 'done')
  assert.deepEqual(fake.calls.filter(c => c.cmd === 'guest:apt').map(c => c.where), ['160', '170'])
  assert.ok(store.audits.some(x => x.action === 'updates.job.continue'))
})

test('locked after the restart: it says so, waits, and carries on after the sign-in', async () => {
  const fake = cluster(); fake.handoffResults.set('*', HANDOFF_OK)
  const store = new MemoryStore()
  const a = setup(fake, store)
  const job = await a.runner.start('run', 'manual'); await settle(a.runner)
  await store.updateJob(job.id, { status: 'running' })
  let open = false
  const b = setup(fake, store, { isUnlocked: () => open })
  await b.runner.recoverAfterRestart()
  assert.match((await status(store, job.id)).pauseReason!, /HyperProx is locked, so this run is waiting. It carries on by itself when somebody signs in/)
  assert.equal(await b.runner.continueHeld(), null)
  assert.equal(fake.calls.filter(c => c.cmd === 'guest:apt').length, 0, 'nothing runs while locked')
  open = true
  assert.equal(await b.runner.continueHeld(), job.id); await settle(b.runner)
  assert.equal((await status(store, job.id)).status, 'done')
})

test('apt cut off in the middle of a guest still pauses for a person; an unconfirmed plan never carries on', async () => {
  const fake = cluster()
  const store = new MemoryStore()
  const a = setup(fake, store)
  const job = await a.runner.start('run', 'manual'); await settle(a.runner)
  await store.updateStep((await stepOf(store, job.id, '101', 'apt')).id, { status: 'running', startedAt: new Date() })
  await store.updateJob(job.id, { status: 'running' })
  const b = setup(fake, store)
  await b.runner.recoverAfterRestart()
  const j = await status(store, job.id)
  assert.equal(j.status, 'paused'); assert.equal(j.plan.hold ?? null, null)
  assert.match(j.pauseReason!, /check the last step, then press Resume/)
  assert.equal(await b.runner.continueHeld(), null)
  // Steps written, but the job has no plan yet: the restart hit between the two writes, before anyone confirmed.
  const s2 = new MemoryStore()
  const j2 = await s2.createJob({ trigger: 'manual', status: 'running', plan: { steps: [], warnings: [] } })
  await s2.addSteps(j2.id, [{ seq: 1, target: 'cluster', action: 'preflight', status: 'ok' }, { seq: 2, target: 'cluster', action: 'refresh', status: 'ok' }, { seq: 3, target: '101', action: 'apt' }])
  await setup(fake, s2).runner.recoverAfterRestart()
  assert.equal((await status(s2, j2.id)).status, 'failed')
})

test('two guests with the network card of the machine HyperProx runs in: neither is upgraded as an ordinary guest', async () => {
  const config = { net0: 'name=eth0,hwaddr=BC:24:11:00:00:01' }
  const fake = new FakeCluster({ nodes: [node('node-a', { pending: [] })], guests: [guest(101, 'node-a', { config }), guest(102, 'node-a', { config }), guest(103, 'node-a')] })
  const { runner, store } = setup(fake, undefined, { local: { macs: ['bc:24:11:00:00:01'], ips: [] }, loadPolicy: policyLoad('nodes:\n  default: { upgrade: upgrade }\n') })
  const job = await runner.start('run', 'schedule'); await settle(runner)
  assert.deepEqual(fake.calls.filter(c => c.cmd === 'guest:apt').map(c => c.where), ['103'])
  assert.match((await stepOf(store, job.id, '101', 'apt')).reason!, /could not check whether it runs in 101 itself/)
  assert.equal((await stepOf(store, job.id, '101', 'apt')).status, 'skipped'); assert.equal((await store.getJob(job.id))!.status, 'done', 'a run by itself does not stop for it')
  assert.ok((await store.getJob(job.id))!.plan.warnings.some(x => /could not check whether it runs in guest 101, 102 itself .*same address/.test(x)))
})

// --- 2. Resume ----------------------------------------------------------------------------------------------------

test('Resume goes on with every machine that is left, one that was busy with a plug-in job included', async () => {
  const fake = cluster(); fake.handoffResults.set('*', HANDOFF_OK)
  let busy = true
  fake.inject = (w, c) => (w === '160' && c === 'guest:apt' && busy ? { code: 100, output: 'E: no space', timedOut: false } : undefined)
  const guards = async () => ({ guestBusy: (v: number) => (busy && v === 101 ? '101 is busy (a database repair); nothing in it is updated until that finishes' : null) })
  const { runner, store } = setup(fake, undefined, { guards: guards as any })
  const job = await runner.start('run', 'schedule'); await settle(runner)
  assert.equal((await status(store, job.id)).status, 'paused')
  busy = false
  await runner.resume(job.id); await settle(runner)
  const j = await status(store, job.id)
  assert.equal(j.status, 'done', j.pauseReason ?? '')
  assert.deepEqual(j.report!.targets!.map(t => `${t.target}:${t.outcome}`).sort(), ['101:updated', '150:updated', '160:updated', '170:updated'])
})

test('the option "restart guests that need it" survives a restart of HyperProx', async () => {
  const fake = cluster(); fake.handoffResults.set('*', HANDOFF_OK)
  fake.guests.find(g => g.vmid === 160)!.rebootAfterUpgrade = true
  const store = new MemoryStore()
  const a = setup(fake, store)
  const job = await a.runner.start('run', 'manual', 'x', 'all', [], undefined, { restartGuests: true }); await settle(a.runner)
  assert.equal((await status(store, job.id)).plan.restartGuests, true)
  await store.updateJob(job.id, { status: 'running' })
  const b = setup(fake, store)
  await b.runner.recoverAfterRestart(); await b.runner.continueHeld(); await settle(b.runner)
  assert.match((await stepOf(store, job.id, '160', 'apt')).output!, /restarted/)
})

// --- 3. Restarting everything: each blocker, and Cancel in each wait -----------------------------------------------

const rolling = (r: UpdatesRunner, fake: FakeCluster, over: object = {}) =>
  r.startRebootRun({ kind: 'now', windowEnd: fake.t + 120 * MIN, quiet: true, nodes: ['node-a', 'node-b', 'node-c'], guests: [101], forceNodes: true, ...over })
/** Run `fn` once, the first time the job is seen waiting. */
function whenWaiting(fake: FakeCluster, store: MemoryStore, fn: (id: string, words: string) => void) {
  const f = fake.sleep.bind(fake); let done = false
  fake.sleep = async ms => {
    const j = await store.activeJob()
    const w = j ? jobView(j).waiting : null
    if (w && !done) { done = true; fn(j!.id, w) }
    return f(ms)
  }
  return () => done
}

test("restart-all: the other nodes, then the guests, then HyperProx's own node as the very last step", async () => {
  const fake = cluster(); fake.handoffResults.set('*', '{"ok":true,"message":"node-b rebooted"}')
  fake.inject = (w, c) => (w === '101' && c === 'guest:other' ? { code: 0, output: 'HP_REBOOT_REQUIRED', timedOut: false } : undefined)
  const { runner, store } = setup(fake)
  const job = await rolling(runner, fake); await settle(runner)
  const j = await status(store, job.id)
  assert.equal(j.status, 'done', j.pauseReason ?? '')
  assert.deepEqual((await store.getSteps(job.id)).slice(1).map(s => `${s.target}:${s.action}`), ['node-a:node-reboot', 'node-c:node-reboot', '101:guest-reboot', 'node-b:self'])
})

test('restart-all, somebody watching: the reason and the time it gives up are on the job, and it ends saying nothing was restarted', async () => {
  const fake = cluster(); fake.plex = [2]
  const { runner, store, events } = setup(fake)
  let seen = ''
  whenWaiting(fake, store, (_id, w) => { seen = w })
  const t0 = fake.t
  const job = await rolling(runner, fake, { guests: [] }); await settle(runner)
  assert.match(seen, /^2 Plex streams active, so node-a is not restarted yet \(HyperProx cannot tell whether playback depends on it: where Plex runs is not known\)\. Next check \d\d:\d\d; it gives up at \d\d:\d\d$/)
  const j = await status(store, job.id)
  assert.ok(fake.t - t0 <= 125 * MIN, 'never past its window')
  assert.equal(j.status, 'done')
  assert.equal(fake.ran(/systemctl reboot/), false)
  assert.match(j.report!.summary, /Restart ended, nothing was restarted: 0 restarted, 3 not restarted, 0 failed/)
  assert.deepEqual(j.report!.targets!.map(t => t.outcome), ['skipped', 'skipped', 'skipped'])
  assert.ok(j.report!.targets!.every(t => t.reason))
  assert.match(events.at(-1)!.title, /nothing was restarted/)
  assert.equal(j.pauseReason, null)
})

test('restart-all, Cancel while somebody is watching: over within seconds', async () => {
  const fake = cluster(); fake.plex = [2]
  const { runner, store } = setup(fake)
  let at = 0
  whenWaiting(fake, store, id => { at = fake.t; void runner.cancel(id, 'owner@example.com') })
  const job = await rolling(runner, fake); await settle(runner)
  assert.equal((await status(store, job.id)).status, 'cancelled')
  assert.ok(at && fake.t - at <= 10_000, `took ${(fake.t - at) / 1000} s`)
  assert.equal(await store.activeJob(), null)
})

test('restart-all, HyperProx locks while it waits: held with the reason, carries on after the sign-in, never read as viewers', async () => {
  const fake = cluster(); fake.plex = [1]
  fake.handoffResults.set('*', '{"ok":true,"message":"node-b rebooted"}')
  let open = true
  const { runner, store } = setup(fake, undefined, { isUnlocked: () => open })
  whenWaiting(fake, store, () => { open = false })
  const job = await rolling(runner, fake, { guests: [] }); await settle(runner)
  let j = await status(store, job.id)
  assert.equal(j.status, 'paused'); assert.equal(j.plan.hold?.kind, 'locked')
  assert.match(j.pauseReason!, /HyperProx is locked, so this run is waiting\. It carries on by itself when somebody signs in by \d\d:\d\d/)
  assert.equal((await stepOf(store, job.id, 'node-a', 'node-reboot')).status, 'pending')
  assert.equal(fake.noout, false); assert.equal(fake.maintenance.size, 0)
  open = true; fake.plex = [0]
  assert.equal(await runner.continueHeld(), job.id); await settle(runner)
  j = await status(store, job.id)
  assert.equal(j.status, 'done', j.pauseReason ?? '')
  assert.deepEqual(j.report!.targets!.map(t => t.outcome), ['restarted', 'restarted', 'restarted'])
})

test('restart-all that stays locked past its window stops, lists what was not done, and frees the lock; Cancel works meanwhile', async () => {
  for (const how of ['limit', 'cancel']) {
    const fake = cluster(); fake.plex = [1]
    let open = true
    const { runner, store } = setup(fake, undefined, { isUnlocked: () => open })
    whenWaiting(fake, store, () => { open = false })
    const job = await rolling(runner, fake); await settle(runner)
    if (how === 'cancel') await runner.cancel(job.id, 'owner@example.com')
    else {
      assert.equal(await runner.continueHeld(), null, 'not yet')
      fake.t += 121 * MIN
      assert.equal(await runner.continueHeld(), job.id)
      // Even after a sign-in in the morning: a restart asked for last night does not begin then.
      open = true; assert.equal(await runner.continueHeld(), null)
    }
    const j = await status(store, job.id)
    assert.equal(j.status, how === 'cancel' ? 'cancelled' : 'failed')
    if (how === 'limit') assert.match(j.pauseReason!, /stayed locked until \d\d:\d\d, so the run stopped/)
    assert.equal(j.report!.targets!.length, 4); assert.ok(j.report!.targets!.every(t => t.outcome === 'skipped' && t.reason))
    assert.equal(j.plan.reboots!.leftOn ?? null, null, 'it does not claim something was left on')
    assert.equal(await store.activeJob(), null)
    assert.equal(fake.ran(/systemctl reboot/), false)
  }
})

test('a node is not taken down when the idle lock is due before it would be back; the lock is left alone', async () => {
  const fake = cluster(); fake.plex = [0]
  fake.handoffResults.set('*', '{"ok":true,"message":"node-b rebooted"}')
  let due = fake.t + 10 * MIN
  const { runner, store } = setup(fake, undefined, { isUnlocked: () => true, lockOutlook: () => ({ at: due, idleMs: 60 * MIN }) })
  const job = await rolling(runner, fake, { guests: [] }); await settle(runner)
  const j = await status(store, job.id)
  assert.equal(j.plan.hold?.kind, 'lock-soon')
  assert.match(j.pauseReason!, /about to lock itself, too soon to restart node-a and check it is back/)
  assert.equal(fake.noout, false, 'no flag was set'); assert.equal(fake.ran(/systemctl reboot/), false)
  assert.equal(await runner.continueHeld(), null, 'still too soon')
  due = fake.t + 300 * MIN
  assert.equal(await runner.continueHeld(), job.id); await settle(runner)
  assert.equal((await status(store, job.id)).status, 'done')
})

test('restart-all, the cluster does not settle: what it waits for is shown, it gives up after its limit, and Cancel ends it', async () => {
  for (const cancel of [false, true]) {
    const fake = cluster(); fake.plex = [0]
    const { runner, store } = setup(fake)
    // Healthy at the first look; after node-a is back, a guest keeps moving.
    const real = fake.nodeExec.bind(fake)
    fake.nodeExec = async (n, c, l) => { const r = await real(n, c, l); if (/node-maintenance disable 'node-a'/.test(c)) fake.haServices = [{ sid: 'ct:101', node: 'node-c', state: 'migrate' }]; return r }
    let seen = '', at = 0
    whenWaiting(fake, store, (id, w) => { seen = w; at = fake.t; if (cancel) void runner.cancel(id, 'owner@example.com') })
    const job = await rolling(runner, fake, { guests: [] }); await settle(runner)
    assert.match(seen, /the cluster to settle \(.*ct:101 migrate.*\); gives up at \d\d:\d\d/)
    const j = await status(store, job.id)
    assert.equal(j.status, cancel ? 'cancelled' : 'failed', j.pauseReason ?? '')
    if (cancel) assert.ok(fake.t - at <= 15_000, `took ${(fake.t - at) / 1000} s`)
    else assert.ok(fake.t - at <= 25 * MIN)
    assert.equal(await store.activeJob(), null)
  }
})

test('restart-all, HA cannot empty the node: limited; Cancel during it clears the flags and never reboots', async () => {
  const fake = cluster(); fake.plex = [0]
  fake.haSids = ['ct:101']; fake.haServices = [{ sid: 'ct:101', node: 'node-a', state: 'started' }]
  const { runner, store } = setup(fake)
  let id = ''
  const real = fake.nodeExec.bind(fake)
  fake.nodeExec = async (n, c, l) => {
    const r = await real(n, c, l)
    if (/node-maintenance enable/.test(c)) { fake.haServices = [{ sid: 'ct:101', node: 'node-a', state: 'started' }]; void runner.cancel(id, 'owner@example.com') }
    return r
  }
  const t0 = fake.t
  const job = await rolling(runner, fake, { guests: [] }); id = job.id; await settle(runner)
  assert.equal((await status(store, job.id)).status, 'cancelled')
  assert.ok(fake.t - t0 <= 2 * MIN)
  assert.equal(fake.ran(/systemctl reboot/), false)
  assert.equal(fake.noout, false); assert.equal(fake.maintenance.size, 0)
  assert.match((await stepOf(store, job.id, 'node-a', 'node-reboot')).reason!, /cancelled before the reboot started/)
})

test('restart-all, another restart holds the cluster reboot lock: it ends at once and says who', async () => {
  const fake = cluster(); fake.plex = [0]
  fake.inject = (_w, c) => (c.includes('hyperprox-reboot.lock') ? { code: 1, output: 'hp-reboot-lock-held by node-c', timedOut: false } : undefined)
  const { runner, store } = setup(fake)
  const job = await rolling(runner, fake, { guests: [] }); await settle(runner)
  const j = await status(store, job.id)
  assert.equal(j.status, 'failed')
  assert.match(j.pauseReason!, /another reboot holds the cluster reboot lock/)
  assert.equal(j.report!.targets!.length, 3)
  assert.equal(await store.activeJob(), null)
})

test('a run resumed the moment it paused is still seen as driven: Cancel waits for the step in progress', async () => {
  const fake = cluster()
  let fail = true
  const store = new MemoryStore()
  const box: { r?: UpdatesRunner; id?: string } = {}
  // Resume arrives while the pause is still being announced.
  const { runner } = setup(fake, store, { publish: async e => { if (/paused/i.test(e.title) && fail) { fail = false; await box.r!.resume(box.id!) } } })
  box.r = runner
  let during = ''
  fake.inject = (w, c) => {
    if (w === '101' && c === 'guest:apt' && fail) return { code: 100, output: 'E: no', timedOut: false }
    if (w === '101' && c === 'guest:apt') void runner.cancel(box.id!, 'owner@example.com').then(j => { during = j.status })
    return undefined
  }
  const job = await runner.start('run', 'manual'); box.id = job.id; await settle(runner)
  await runner.confirm(job.id); await settle(runner)
  assert.equal(during, 'running', 'not ended under a running apt')
  assert.equal((await status(store, job.id)).status, 'cancelled')
  assert.equal((await stepOf(store, job.id, '101', 'apt')).status, 'ok')
})

test('Cancel on a kept run whose own-node restart is out: it holds its lock until the hour that script can take is over', async () => {
  const fake = cluster(); fake.handoffResults.set('*', '{"ok":true,"message":"node-b rebooted"}')
  const store = new MemoryStore()
  const a = setup(fake, store)
  const job = await rolling(a.runner, fake); await settle(a.runner)
  const self = await stepOf(store, job.id, 'node-b', 'self')
  await store.updateStep(self.id, { status: 'running', detail: `${self.detail} · handoff@node-a`, startedAt: new Date(fake.t) })
  await store.updateJob(job.id, { status: 'running', finishedAt: null }); store.lock = job.id
  const b = setup(fake, store, { isUnlocked: () => false })
  await b.runner.recoverAfterRestart()
  const said = await b.runner.cancel(job.id, 'owner@example.com')
  assert.equal(said.pauseReason, SELF_FIRST); assert.equal(jobView(said).cancelling, true)
  assert.equal((await store.activeJob())?.id, job.id, 'the lock is kept')
  assert.equal(await b.runner.expireStrandedRebootRun(1), null, 'nothing else ends it either')
  assert.equal(await b.runner.continueHeld(), null)
  fake.t += 61 * MIN
  assert.equal(await b.runner.continueHeld(), job.id); await settle(b.runner)
  assert.equal((await status(store, job.id)).status, 'cancelled')
  assert.equal(await store.activeJob(), null)
  assert.match((await stepOf(store, job.id, 'node-b', 'self')).reason!, /ended before the result of this step was read/)
})

// --- 4. The idle lock and a package run ------------------------------------------------------------------------------

test('HyperProx locks during a package run: the guest in progress is finished, the rest waits and is done after the sign-in', async () => {
  const fake = cluster(); fake.handoffResults.set('*', HANDOFF_OK)
  let open = true
  fake.inject = (w, c) => { if (w === '101' && c === 'guest:apt') open = false; return undefined }
  const { runner, store } = setup(fake, undefined, { isUnlocked: () => open })
  const job = await runner.start('run', 'schedule'); await settle(runner)
  let j = await status(store, job.id)
  assert.equal(j.status, 'paused'); assert.equal(j.plan.hold?.kind, 'locked')
  assert.equal((await stepOf(store, job.id, '101', 'apt')).status, 'ok')
  assert.equal((await stepOf(store, job.id, '160', 'apt')).status, 'pending')
  open = true
  assert.equal(await runner.continueHeld(), job.id); await settle(runner)
  j = await status(store, job.id)
  assert.equal(j.status, 'done'); assert.ok(j.report!.targets!.every(t => t.outcome === 'updated'))
})

test('the runtime takes a held run up again by itself', async () => {
  const fake = cluster(); fake.handoffResults.set('*', HANDOFF_OK)
  const store = new MemoryStore()
  const a = setup(fake, store)
  const job = await a.runner.start('run', 'manual'); await settle(a.runner)
  await store.updateJob(job.id, { status: 'running', plan: { ...(await status(store, job.id)).plan, cluster: { id: 'home', name: 'Home cluster', kind: 'home' } } })
  let open = false
  const rt = new UpdatesRuntime({ store, exec: fake, loadPolicy: policyLoad(POLICY), timing: FAST, hostname: 'not-a-guest', isUnlocked: () => open, lockedCredential: () => null, log: () => undefined, publish: async () => undefined, inventorySnapshots: null } as any)
  await rt.recover()
  assert.equal(await rt.continueHeld(), null)
  open = true
  assert.equal(await rt.continueHeld(), job.id); await settle(rt.runner)
  assert.equal((await status(store, job.id)).status, 'done')
})

// --- 5. Honest results ----------------------------------------------------------------------------------------------

test('a finished run lists every machine once, a chosen one that was refused included, and names the ones it was not for', async () => {
  const fake = cluster()
  fake.guests.push(guest(180, 'node-a', { pending: [] }))
  const inventory: { inv: UpdatesInventory | null } = { inv: null }
  const { runner, store } = setup(fake, undefined, { cachedInventory: () => inventory.inv, onInventory: r => { inventory.inv = r.inventory } })
  const job = await runner.start('run', 'manual', 'x', 'all', [], [targetId.guest(101), targetId.guest(180)]); await settle(runner)
  await runner.confirm(job.id); await settle(runner)
  const j = await status(store, job.id)
  assert.equal(j.status, 'done', j.pauseReason ?? '')
  assert.deepEqual(j.report!.targets!.map(t => [t.target, t.name, t.outcome]), [['101', 'guest-101', 'updated'], ['180', 'guest-180', 'skipped']])
  assert.match(j.report!.targets![1].reason!, /no packages pending/)
  assert.deepEqual(j.report!.notInRun!.map(x => x.target).sort(), ['150', '160', '170'])
  assert.match(j.report!.summary, /Not part of this run, updates still wait on guest-150, guest-160, guest-170/)
})

test('a run says whether it installs or only restarts', async () => {
  const fake = cluster(); fake.plex = [0]; fake.handoffResults.set('*', HANDOFF_OK)
  const { runner, store } = setup(fake)
  const up = await runner.start('run', 'manual'); await settle(runner)
  assert.equal(jobView(await status(store, up.id)).kind, 'update')
  await runner.cancel(up.id)
  const re = await rolling(runner, fake); await settle(runner)
  assert.equal(jobView(await status(store, re.id)).kind, 'restart')
  const one = await runner.rebootNode('node-a'); await settle(runner)
  assert.equal(jobView(await status(store, one.id)).kind, 'restart')
})

// --- 8. A deploy that is running -----------------------------------------------------------------------------------

test('while deploy.sh runs no new run starts, and it says why; one that exists can be finished until the build begins', async () => {
  const fake = cluster(); fake.plex = [0]
  const { runner, store } = setup(fake)
  try {
    deploying('waiting')
    await assert.rejects(runner.start('run', 'manual'), /HyperProx itself is being updated right now.*Nothing was started/)
    await assert.rejects(rolling(runner, fake), /HyperProx itself is being updated/)
    await assert.rejects(runner.rebootNode('node-a'), /HyperProx itself is being updated/)
    assert.equal(store.jobs.size, 0)
    deploying(null)
    const job = await runner.start('run', 'manual'); await settle(runner)
    deploying('building')
    await assert.rejects(runner.confirm(job.id), /HyperProx itself is being updated/)
    deploying('waiting')
    fake.handoffResults.set('*', HANDOFF_OK)
    await runner.confirm(job.id); await settle(runner)
    assert.equal((await status(store, job.id)).status, 'done')
  } finally { deploying(null) }
})

test('a scheduled run that comes due during a deploy starts when the deploy is over', async () => {
  let now = new Date('2026-11-02T07:59:30Z'), busy = true
  const started: string[] = []
  const s = new UpdatesScheduler({ runner: { start: async () => { started.push(now.toISOString()); return { id: 'j' } as any } }, loadPolicy: policyLoad('schedule: { enabled: true, cron: "0 * * * *" }\n'), isUnlocked: () => true, now: () => now, deploying: () => busy })
  now = new Date('2026-11-02T08:00:10Z'); assert.equal(await s.tick(), 'busy')
  now = new Date('2026-11-02T08:08:00Z'); assert.equal(await s.tick(), 'busy')
  busy = false
  now = new Date('2026-11-02T08:09:00Z'); assert.equal(await s.tick(), 'started')
  now = new Date('2026-11-02T08:09:30Z'); assert.equal(await s.tick(), 'idle')
  assert.equal(started.length, 1)
})

// --- Review of 0.12.1 -------------------------------------------------------------------------------------------------

/** A package run whose own-container handoff is out, in a HyperProx that restarted. */
async function ownUpdateOut(over: Partial<RunnerDeps> = {}) {
  const fake = cluster(), store = new MemoryStore()
  const a = setup(fake, store)
  const job = await a.runner.start('run', 'manual', 'owner@example.com'); await settle(a.runner)
  for (const s of await store.getSteps(job.id)) if (s.action !== 'self') await store.updateStep(s.id, { status: 'ok' })
  const self = await stepOf(store, job.id, '150', 'self')
  await store.updateStep(self.id, { status: 'running', startedAt: new Date(fake.t), detail: `${self.detail} · handoff@node-b` })
  await store.updateJob(job.id, { status: 'running' })
  return { fake, store, job, ...setup(fake, store, over) }
}

test("Cancel while HyperProx's own container is being upgraded: the run keeps its lock until apt there has ended", async () => {
  let open = false
  const { fake, store, job, runner } = await ownUpdateOut({ isUnlocked: () => open })
  await runner.recoverAfterRestart()
  assert.equal((await status(store, job.id)).status, 'paused')
  const j = await runner.cancel(job.id, 'owner@example.com')
  assert.equal(j.status, 'running', 'it counts as busy, so no deploy starts'); assert.equal(j.pauseReason, SELF_FIRST)
  fake.t += 100 * MIN
  assert.equal(await runner.continueHeld(), null, 'locked: nobody can tell that it ended')
  assert.equal(store.lock, job.id)
  await assert.rejects(runner.start('run', 'manual'), /already active/)
  open = true
  const real = fake.sleep.bind(fake); let polls = 0
  fake.sleep = async ms => { assert.equal((await status(store, job.id)).status, 'running'); assert.equal(store.lock, job.id); if (++polls === 300) fake.handoffResults.set('*', HANDOFF_OK); return real(ms) }
  assert.equal(await runner.continueHeld(), job.id); await settle(runner)
  assert.ok(polls >= 300, 'followed for longer than 40 minutes')
  assert.equal((await status(store, job.id)).status, 'cancelled')
  assert.equal((await stepOf(store, job.id, '150', 'self')).status, 'ok', 'what really happened is kept')
  assert.equal(store.lock, null)
})

test("Cancel pressed while the run itself follows the handoff, then the restart it causes: still not let go", async () => {
  const { fake, store, job } = await ownUpdateOut()
  await store.updateJob(job.id, { pauseReason: CANCELLING_REASON })
  const c = setup(fake, store)
  await c.runner.recoverAfterRestart()
  assert.equal((await status(store, job.id)).pauseReason, SELF_FIRST); assert.equal(store.lock, job.id)
  fake.handoffResults.set('*', HANDOFF_OK)
  assert.equal(await c.runner.continueHeld(), job.id); await settle(c.runner)
  assert.equal((await status(store, job.id)).status, 'cancelled')
  // Live: Cancel in the middle of the polling.
  const fake2 = cluster(); const live = setup(fake2)
  const f = fake2.sleep.bind(fake2); let id = '', n = 0
  fake2.sleep = async ms => { if (fake2.ran(/systemd-run/) && ++n === 3) assert.equal((await live.runner.cancel(id)).pauseReason, SELF_FIRST); if (n === 6) { assert.equal(live.store.lock, id); fake2.handoffResults.set('*', HANDOFF_OK) } return f(ms) }
  const j2 = await live.runner.start('run', 'schedule'); id = j2.id; await settle(live.runner)
  assert.ok(n >= 6); assert.equal((await stepOf(live.store, id, '150', 'self')).status, 'ok')
})

test('a held run whose own-container update is out is not ended by its time limit while locked', async () => {
  let open = false
  const { fake, store, job, runner } = await ownUpdateOut({ isUnlocked: () => open })
  await runner.recoverAfterRestart()
  fake.t += 30 * 60 * MIN
  assert.equal(await runner.continueHeld(), null)
  assert.equal(store.lock, job.id); assert.equal((await stepOf(store, job.id, '150', 'self')).status, 'running')
  open = true; fake.handoffResults.set('*', HANDOFF_OK)
  assert.equal(await runner.continueHeld(), job.id); await settle(runner)
  assert.equal((await status(store, job.id)).status, 'done')
})

test('a 30 minute idle lock: no node restart begins with 15 minutes left; a lock shorter than a restart is refused, saying so', async () => {
  for (const [idle, left] of [[30, 15], [30, 26], [28, 26], [27, 26], [15, 15]]) {
    const fake = cluster(); fake.plex = [0]
    const { runner, store } = setup(fake, undefined, { isUnlocked: () => true, lockOutlook: () => ({ at: fake.t + left * MIN, idleMs: idle * MIN }) })
    const job = await rolling(runner, fake, { guests: [] }); await settle(runner)
    const j = await status(store, job.id)
    if (idle >= 28) assert.equal(j.plan.hold?.kind, 'lock-soon')
    else { assert.equal(j.status, 'failed'); assert.ok(j.pauseReason!.includes(`locks itself after ${idle} minutes without use, and restarting node-a may take 28`), j.pauseReason!) }
    assert.equal(fake.ran(/noout|node-maintenance enable|systemctl reboot/), false)
  }
})

test('the default idle lock of 30 minutes, last used 3 seconds ago: a node restart begins', async () => {
  const fake = cluster(); fake.plex = [0]
  const { runner, store } = setup(fake, undefined, { timing: DEFAULT_TIMING, isUnlocked: () => true, lockOutlook: () => ({ at: fake.t + 30 * MIN - 3_000, idleMs: 30 * MIN }) })
  const job = await rolling(runner, fake, { guests: [] }); await settle(runner)
  assert.ok(fake.ran(/systemctl reboot/), (await status(store, job.id)).pauseReason ?? '')
  assert.notEqual((await status(store, job.id)).plan.hold?.kind, 'lock-soon')
})

test('OSD restarts stop between two OSDs when the idle lock is near, with noout off, and go on with the rest later', async () => {
  const fake = new FakeCluster({ nodes: ['node-a', 'node-b', 'node-c'].map(n => node(n, { pending: n === 'node-a' ? [pkg('ceph-osd', '19.2.7-pve1')] : [] })) })
  let due = Infinity
  const real = fake.nodeExec.bind(fake)
  fake.nodeExec = async (n, c, l) => { if (/restart ceph-osd@0/.test(c)) due = fake.t + 5 * MIN; return real(n, c, l) }
  const { runner, store } = setup(fake, undefined, { isUnlocked: () => true, lockOutlook: () => ({ at: due, idleMs: 30 * MIN }) })
  const job = await runner.start('run', 'manual'); await settle(runner); await runner.confirm(job.id); await settle(runner)
  assert.equal((await status(store, job.id)).plan.hold?.kind, 'lock-soon', (await status(store, job.id)).pauseReason ?? '')
  assert.deepEqual(fake.restartedOsds, [0]); assert.equal(fake.noout, false)
  due = Infinity
  assert.equal(await runner.continueHeld(), job.id); await settle(runner)
  assert.equal((await status(store, job.id)).status, 'done', (await status(store, job.id)).pauseReason ?? '')
  assert.deepEqual(fake.restartedOsds, [0, 1], 'the first is not restarted again')
})

async function scheduledHeld(over: Partial<RunnerDeps> = {}) {
  const fake = cluster(); fake.handoffResults.set('*', HANDOFF_OK)
  let open = true
  fake.inject = (w, c) => { if (w === '101' && c === 'guest:apt') open = false; return undefined }
  const s = setup(fake, undefined, { isUnlocked: () => open, ...over })
  const job = await s.runner.start('run', 'schedule'); await settle(s.runner)
  assert.equal((await status(s.store, job.id)).plan.hold?.kind, 'locked')
  return { fake, job, unlock: () => { open = true }, ...s }
}

test('a scheduled run held past its window does nothing more: it ends, and lists what was not done', async () => {
  const { fake, store, job, runner, unlock } = await scheduledHeld()
  fake.t += 5 * 60 * MIN   // the policy window is 4 hours
  unlock()
  await runner.continueHeld(); await settle(runner)
  const j = await status(store, job.id)
  assert.equal(j.status, 'failed')
  assert.deepEqual(fake.calls.filter(c => c.cmd === 'guest:apt').map(c => c.where), ['101'])
  assert.deepEqual(j.report!.targets!.map(t => `${t.target}:${t.outcome}`), ['101:updated', '160:skipped', '170:skipped', '150:skipped'])
})

test('a held run that waited for a restore until its limit says so, not that HyperProx stayed locked', async () => {
  for (const [type, words] of [['vzrestore', 'A restore'], ['vzdump', 'A backup']]) {
    const { fake, store, job, runner, unlock } = await scheduledHeld()
    fake.tasks = () => [{ node: 'node-c', type, vmid: 160, since: fake.t }]
    unlock()
    assert.equal(await runner.continueHeld(), null)
    fake.t += 5 * 60 * MIN
    await runner.continueHeld(); await settle(runner)
    const j = await status(store, job.id)
    assert.equal(j.status, 'failed')
    assert.match(j.pauseReason!, new RegExp(`^${words} was running \\(on node-c, guest 160\\) until .+, so the run stopped`))
  }
})

test('before a held run carries on: a running backup makes it wait, and a check that fails stops it', async () => {
  const a = await scheduledHeld()
  let running = true
  a.fake.backupTasks = async () => (running ? [{ node: 'node-c', at: a.fake.t, ok: null, vmid: 160 }] as any : [])
  a.unlock()
  assert.equal(await a.runner.continueHeld(), null)
  assert.match((await status(a.store, a.job.id)).pauseReason!, /A backup is running \(on node-c, guest 160\).*carries on by itself when it has finished/)
  running = false
  assert.equal(await a.runner.continueHeld(), a.job.id); await settle(a.runner)
  assert.equal((await status(a.store, a.job.id)).status, 'done')

  const b = await scheduledHeld()
  b.fake.haServices = [{ sid: 'ct:101', node: 'node-a', state: 'error' }]
  b.unlock(); await b.runner.continueHeld(); await settle(b.runner)
  const j = await status(b.store, b.job.id)
  assert.equal(j.status, 'paused'); assert.match(j.pauseReason!, /Before carrying on: HA not settled/)
  assert.deepEqual(b.fake.calls.filter(c => c.cmd === 'guest:apt').map(c => c.where), ['101'])
})

test('a restart of HyperProx does not give the wait for viewers its time again', async () => {
  const fake = new FakeCluster({ nodes: [node('node-a', { pending: [], rebootRequired: true }), node('node-b', { pending: [] }), node('node-c', { pending: [] })], guests: [] })
  fake.plex = [1]
  const store = new MemoryStore()
  const load = policyLoad(POLICY + 'quiet: { plex_streams_block_reboots: true }\n')
  const a = setup(fake, store, { loadPolicy: load })
  const job = await a.runner.start('run', 'manual'); await settle(a.runner)
  const began = fake.t
  await store.updateJob(job.id, { status: 'running', plan: { ...(await status(store, job.id)).plan, runStartedAt: new Date(began).toISOString() } })
  fake.t += 200 * MIN
  const b = setup(fake, store, { loadPolicy: load })
  await b.runner.recoverAfterRestart(); await b.runner.continueHeld(); await settle(b.runner)
  assert.match((await stepOf(store, job.id, 'node-a', 'node-reboot')).reason!, /until the 4 h window closed/)
  assert.ok(fake.t - began <= 245 * MIN, `gave up ${(fake.t - began) / MIN} min after it began`)
})

test('flags are written down only once they are on: a run that was held before that claims nothing, and leaves others\' alone', async () => {
  const fake = cluster(); fake.plex = [0]
  let due = Infinity
  const real = fake.nodeExec.bind(fake)
  // The time runs out after everything was read, right before the first flag.
  fake.nodeExec = async (n, c, l) => { if (/boot_id/.test(c)) due = fake.t + MIN; return real(n, c, l) }
  const { runner, store } = setup(fake, undefined, { isUnlocked: () => true, lockOutlook: () => ({ at: due, idleMs: 60 * MIN }) })
  const job = await rolling(runner, fake, { guests: [] }); await settle(runner)
  assert.equal((await status(store, job.id)).plan.hold?.kind, 'lock-soon')
  assert.equal((await status(store, job.id)).plan.reboots!.results['node-a']?.flags, undefined)
  fake.noout = true   // somebody else's
  fake.t += 121 * MIN
  assert.equal(await runner.continueHeld(), job.id)
  assert.equal((await status(store, job.id)).plan.reboots!.leftOn, null)
  await assert.rejects(runner.makeSafe('owner@example.com'), /No rolling reboot left anything on/)
  assert.equal(fake.noout, true)
})

test('noout turned on by somebody else after the checks is not taken over, and Make safe clears only what the run left', async () => {
  const fake = cluster(); fake.plex = [0]
  const real = fake.nodeExec.bind(fake)
  fake.nodeExec = async (n, c, l) => { if (/boot_id/.test(c)) fake.noout = true; return real(n, c, l) }
  const { runner, store } = setup(fake)
  const job = await rolling(runner, fake, { guests: [] }); await settle(runner)
  const j = await status(store, job.id)
  assert.equal(j.status, 'failed'); assert.match(j.pauseReason!, /noout was turned on by somebody else/)
  assert.equal(fake.noout, true); assert.equal(j.plan.reboots!.leftOn, null)
  assert.equal(fake.ran(/ceph osd unset noout|node-maintenance/), false)
  // The run left maintenance only; noout is somebody else's.
  fake.maintenance.add('node-a')
  await store.updateJob(job.id, { plan: { ...j.plan, reboots: { ...j.plan.reboots!, leftOn: { node: 'node-a', maintenance: true, noout: false } } } })
  assert.deepEqual((await runner.makeSafe('owner@example.com')).cleared, ['HA maintenance on node-a'])
  assert.equal(fake.noout, true)
})

test('the own-node script: its words and its notes name only what it left on', async () => {
  const { handoffLeft, selfNodeRebootScript } = await import('../src/lib/updates/handoff')
  const left = (message: string) => handoffLeft({ ok: false, message })
  assert.deepEqual(left('node-b did not return within 15 minutes; noout and HA maintenance LEFT ON for a person to clear'), { maintenance: true, noout: true })
  assert.deepEqual(left('the reboot was refused: x; node-b was not rebooted; noout and HA maintenance cleared, except: noout (LEFT ON)'), { maintenance: false, noout: true })
  assert.deepEqual(left('could not enable HA maintenance, and noout is LEFT ON'), { maintenance: false, noout: true })
  assert.deepEqual(left('HA did not move every guest off node-b; not rebooted; noout and HA maintenance cleared'), { maintenance: false, noout: false })
  const script = selfNodeRebootScript('j', 's', 'node-b', { ceph: true })
  assert.ok(script.indexOf('noout was on already') < script.indexOf('ceph osd set noout ||'), 'it looks before it sets')
  const r = (await import('node:child_process')).spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
})

test('a run does not carry on by itself for somebody who is no longer an admin; a scheduled one has nobody to ask', async () => {
  let gone: string | null = 'was removed after approving it'
  const asked: string[] = []
  const fake = cluster(); fake.handoffResults.set('*', HANDOFF_OK)
  let open = true
  fake.inject = (w, c) => { if (w === '101' && c === 'guest:apt') open = false; return undefined }
  const { runner, store } = setup(fake, undefined, { isUnlocked: () => open, startedByChanged: async e => { asked.push(e); return gone } })
  const job = await runner.start('run', 'manual', 'first@example.com'); await settle(runner)
  await runner.confirm(job.id, 'second@example.com'); await settle(runner)
  open = true
  assert.equal(await runner.continueHeld(), null)
  const j = await status(store, job.id)
  assert.deepEqual(asked, ['second@example.com'], 'the person who last said yes')
  assert.equal(j.status, 'paused'); assert.equal(j.plan.hold, null); assert.match(j.pauseReason!, /second@example\.com, who started it, was removed/)
  gone = null
  await runner.resume(job.id, 'third@example.com'); await settle(runner)
  assert.equal((await status(store, job.id)).status, 'done')
  const s = await scheduledHeld({ startedByChanged: async () => 'must not be asked' })
  s.unlock(); assert.equal(await s.runner.continueHeld(), s.job.id); await settle(s.runner)

  const { starterCheck } = await import('../src/lib/updates/starter')
  const { MemoryApiTokenStore } = await import('../src/lib/api-tokens')
  const tokens = new MemoryApiTokenStore()
  const check = starterCheck(null, () => tokens, async () => 'person')
  assert.equal(await check('a@example.com', 0), 'person')
  assert.match((await check('token:ci', 0))!, /no longer/)
  const t = await tokens.create({ name: 'ci', role: 'admin', tokenHash: 'h', createdBy: 'x', expiresAt: null } as any)
  assert.equal(await check('token:ci', 0), null)
  await tokens.revoke(t.id, new Date()); assert.equal(await check('token:ci', 0), 'is revoked')
})

// --- Re-review ----------------------------------------------------------------------------------------------------------

test('Cancel after a restart, and the own-node restart left flags on: Make safe is offered, for those flags only', async () => {
  for (const [message, want] of [
    ['node-b did not return within 15 minutes; noout and HA maintenance LEFT ON for a person to clear', { node: 'node-b', maintenance: true, noout: true }],
    ['the reboot was refused: x; node-b was not rebooted; noout and HA maintenance cleared, except: maintenance (LEFT ON)', { node: 'node-b', maintenance: true, noout: false }],
    ['HA did not move every guest off node-b; not rebooted; noout and HA maintenance cleared', null],
  ] as const) {
    const fake = cluster(); fake.handoffResults.set('*', '{"ok":true,"message":"x"}')
    const store = new MemoryStore()
    const a = setup(fake, store)
    const job = await rolling(a.runner, fake); await settle(a.runner)
    const self = await stepOf(store, job.id, 'node-b', 'self')
    await store.updateStep(self.id, { status: 'running', startedAt: new Date(fake.t) })
    await store.updateJob(job.id, { status: 'running', finishedAt: null }); store.lock = job.id
    fake.noout = true; fake.maintenance.add('node-b')   // noout is somebody else's in the second and third case
    fake.handoffResults.set('*', JSON.stringify({ ok: false, message }))
    const b = setup(fake, store)
    await b.runner.recoverAfterRestart()
    await b.runner.cancel(job.id, 'owner@example.com'); await settle(b.runner)
    const j = await status(store, job.id)
    assert.equal(j.status, 'cancelled'); assert.deepEqual(j.plan.reboots!.leftOn, want)
    if (!want) { await assert.rejects(b.runner.makeSafe('owner@example.com'), /left anything on/); continue }
    assert.equal(b.events.at(-1)!.severity, 'critical'); assert.match(b.events.at(-1)!.lines!.join(' '), /Make safe/)
    await b.runner.makeSafe('owner@example.com')
    assert.equal(fake.maintenance.size, 0); assert.equal(fake.noout, !want.noout)
  }
})

test('a scheduled restart with an idle lock that is always too short waits for the lock and runs with the scheduler credential', async () => {
  const { runAsScheduler } = await import('../src/lib/scheduler-credential')
  for (const sealed of [true, false]) {
    const fake = cluster(); fake.plex = [0]; fake.handoffResults.set('*', '{"ok":true,"message":"x"}')
    let open = true
    const { runner, store } = setup(fake, undefined, { isUnlocked: () => open, runsWhileLocked: () => sealed, lockOutlook: () => ({ at: open ? fake.t + 20 * MIN : null, idleMs: 20 * MIN }) })
    const job = await rolling(runner, fake, { kind: 'window', guests: [] }); await settle(runner)
    let j = await status(store, job.id)
    if (!sealed) { assert.equal(j.status, 'failed'); continue }
    assert.equal(j.status, 'paused', j.pauseReason ?? ''); assert.match(j.pauseReason!, /carries on by itself as soon as HyperProx is locked/)
    assert.equal(await runner.continueHeld(), null, 'not while unlocked')
    open = false
    assert.equal(await runAsScheduler({} as any, () => runner.continueHeld()), job.id); await settle(runner)
    j = await status(store, job.id)
    assert.equal(j.status, 'done', j.pauseReason ?? '')
    assert.ok(j.report!.targets!.every(t => t.outcome === 'restarted'))
  }
})

test('a handoff that hangs: Cancel ends the run after the limit, says it is not known to have finished, and nothing else starts until it is over', async () => {
  const { busyJobs } = await import('../src/lib/long-jobs')
  const { fake, store, job, runner } = await ownUpdateOut()
  let apt = 'HP_APT_RUNNING'
  fake.inject = (w, c) => (w === '150' && c === 'guest:other' ? { code: 0, output: apt, timedOut: false } : undefined)
  await runner.recoverAfterRestart()
  const t0 = fake.t
  await runner.cancel(job.id, 'owner@example.com'); await settle(runner)
  const j = await status(store, job.id)
  assert.equal(j.status, 'cancelled'); assert.ok(fake.t - t0 >= 179 * MIN && fake.t - t0 <= 182 * MIN)
  const why = (await stepOf(store, job.id, '150', 'self')).reason!
  assert.match(why, /still running after 3 hours.*NOT known to have finished.*apt or dpkg is still at work.*systemctl status hyperprox-handoff-/)
  assert.equal(j.report!.targets!.find(t => t.target === '150')!.outcome, 'failed')
  assert.equal(store.lock, null)
  const marked = () => busyJobs('updates').filter(x => x.id === `own-update-${job.id}`).length
  assert.equal(marked(), 1, 'a deploy still sees it')
  await assert.rejects(runner.start('run', 'manual'), /may still be running on 150/)
  // The unit was stopped, but dpkg goes on in the container: not over. A HyperProx that restarted knows it too.
  fake.handoffResults.set('*', 'HP_GONE')
  const c = setup(fake, store)
  await assert.rejects(rolling(c.runner, fake), /may still be running on 150/)
  apt = 'nonsense'; assert.ok(await c.runner.checkUnended(), 'not being able to tell is not "over"')
  apt = 'HP_APT_IDLE'
  assert.equal(await c.runner.checkUnended(), null); assert.equal(marked(), 0)
  await c.runner.start('run', 'manual'); await settle(c.runner)
})

test('the script that asks for apt answers, and runs in a plain shell', async () => {
  const { APT_RUNNING_SCRIPT } = await import('../src/lib/updates/handoff')
  const r = (await import('node:child_process')).spawnSync('bash', ['-s'], { input: APT_RUNNING_SCRIPT, encoding: 'utf8' })
  assert.match(r.stdout, /^HP_APT_(IDLE|RUNNING)\n$/, r.stderr)
})

test('OSDs already restarted are not restarted again after a restart of HyperProx', async () => {
  const fake = new FakeCluster({ nodes: ['node-a', 'node-b', 'node-c'].map(n => node(n, { pending: n === 'node-a' ? [pkg('ceph-osd', '19.2.7-pve1')] : [] })) })
  let due = Infinity
  const real = fake.nodeExec.bind(fake)
  fake.nodeExec = async (n, c, l) => { if (/restart ceph-osd@0/.test(c)) due = fake.t + 5 * MIN; return real(n, c, l) }
  const over = { isUnlocked: () => true, lockOutlook: () => ({ at: due, idleMs: 30 * MIN }) }
  const a = setup(fake, undefined, over)
  const job = await a.runner.start('run', 'manual'); await settle(a.runner); await a.runner.confirm(job.id); await settle(a.runner)
  assert.deepEqual(fake.restartedOsds, [0])
  due = Infinity
  const b = setup(fake, a.store, over)
  await b.runner.recoverAfterRestart()
  assert.equal(await b.runner.continueHeld(), job.id); await settle(b.runner)
  assert.equal((await status(a.store, job.id)).status, 'done')
  assert.deepEqual(fake.restartedOsds, [0, 1])
})
