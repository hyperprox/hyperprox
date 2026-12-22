// 0.12.1: a run that HyperProx's own restart or lock interrupts carries on, every wait is seen, limited and can be
// cancelled, and a finished run accounts for every machine. All against the pretend cluster; no real commands.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UpdatesRunner, type RunnerDeps } from '../src/lib/updates/runner'
import { UpdatesScheduler } from '../src/lib/updates/scheduler'
import { UpdatesRuntime } from '../src/lib/updates/runtime'
import { MemoryStore, CANCELLING_REASON, jobView } from '../src/lib/updates/store'
import { buildSelectedPlan, targetId } from '../src/lib/updates/targets'
import { FakeCluster, node, guest, pkg, policyLoad, FAST } from './updates-fake'
import type { NotifyEventInput } from '../src/lib/notify/types'
import type { UpdatesInventory } from '../src/lib/updates/types'

// Never the file of a real deploy on the machine the tests run on.
const dir = fs.mkdtempSync(path.join(process.env.HPX_TEST_TMP_BASE ?? os.tmpdir(), 'upd0121-'))
process.env.HYPERPROX_DEPLOY_LOCK = path.join(dir, 'deploy.lock')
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

test('two guests with the name of the machine HyperProx runs in: neither is upgraded as an ordinary guest', async () => {
  const fake = new FakeCluster({ nodes: [node('node-a', { pending: [] })], guests: [guest(101, 'node-a', { name: 'hp' }), guest(102, 'node-a', { name: 'hp' }), guest(103, 'node-a')] })
  const { runner, store } = setup(fake, undefined, { hostname: 'hp', loadPolicy: policyLoad('nodes:\n  default: { upgrade: upgrade }\n') })
  const job = await runner.start('run', 'schedule'); await settle(runner)
  assert.deepEqual(fake.calls.filter(c => c.cmd === 'guest:apt').map(c => c.where), ['103'])
  assert.match((await stepOf(store, job.id, '101', 'apt')).reason!, /cannot tell which one is itself/)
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
  assert.match(seen, /^2 Plex streams active, so node-a is not restarted yet\. Next check \d\d:\d\d; it gives up at \d\d:\d\d$/)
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

test('Cancel ends a run nobody is driving (HyperProx restarted under it and is still locked)', async () => {
  const fake = cluster()
  const store = new MemoryStore()
  const a = setup(fake, store)
  const job = await rolling(a.runner, fake); await settle(a.runner)
  const self = await stepOf(store, job.id, 'node-b', 'self')
  await store.updateStep(self.id, { status: 'running', detail: `${self.detail} · handoff@node-a`, startedAt: new Date(fake.t) })
  await store.updateJob(job.id, { status: 'running', finishedAt: null }); store.lock = job.id
  const b = setup(fake, store, { isUnlocked: () => false })
  await b.runner.recoverAfterRestart()
  const j = await b.runner.cancel(job.id, 'owner@example.com')
  assert.equal(j.status, 'cancelled'); assert.notEqual(j.pauseReason, CANCELLING_REASON)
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
  const fake = cluster(); fake.plex = [0]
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
