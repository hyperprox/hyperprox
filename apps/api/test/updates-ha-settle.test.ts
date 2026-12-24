// Upgrading a node restarts its HA services, and for some seconds its guests are "starting". A run waits for that; a real
// problem still stops it. And a scheduled run that paused does not hold later ones back for good. Pretend cluster only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UpdatesRunner, type RunnerDeps } from '../src/lib/updates/runner'
import { UpdatesRuntime } from '../src/lib/updates/runtime'
import { haSettling, type HaStatus } from '../src/lib/updates/executor'
import { MemoryStore, jobView, type JobRecord } from '../src/lib/updates/store'
import { runAsScheduler, type SchedulerBundle } from '../src/lib/scheduler-credential'
import { FakeCluster, node, guest, pkg, policyLoad, FAST } from './updates-fake'
import type { NotifyEventInput } from '../src/lib/notify/types'

const MIN = 60_000
const POLICY = 'nodes:\n  default: { upgrade: upgrade, reboot: manual }\n'
const REMOTE = { id: 'c0123456789', name: 'Remote server', kind: 'remote' as const }

class HaFake extends FakeCluster {
  settling: string[] = []
  async haStatus(): Promise<HaStatus> { return { ...await super.haStatus(), settling: [...this.settling] } }
}
const three = () => new HaFake({ nodes: ['node-a', 'node-b', 'node-c'].map(n => node(n, { pending: [pkg('sudo', '2')] })), guests: [guest(120, 'node-a')] })

function setup(fake: HaFake, over: Partial<RunnerDeps> = {}, store = new MemoryStore()) {
  const events: NotifyEventInput[] = [], waits: string[] = []
  const runner = new UpdatesRunner({ store, exec: fake, loadPolicy: policyLoad(POLICY), timing: FAST, hostname: 'not-a-guest', publish: async e => { events.push(e) }, ...over })
  // The store's clock is the real one; the pretend cluster has its own.
  const create = store.createJob.bind(store)
  store.createJob = async i => store.updateJob((await create(i)).id, { startedAt: new Date(fake.t) })
  // What the page shows, at every sleep of the run.
  const sleep = fake.sleep.bind(fake)
  fake.sleep = async ms => {
    const j = await store.activeJob(), w = j && jobView(j).waiting
    if (w && w !== waits.at(-1)) waits.push(w)
    return sleep(ms)
  }
  return { runner, store, events, waits }
}
const settle = async (r: UpdatesRunner) => { await r.idle(); await r.idle(); await r.idle() }
const get = async (s: MemoryStore, id: string): Promise<JobRecord> => { const j = await s.getJob(id); assert.ok(j); return j }
const upgraded = (fake: HaFake) => fake.calls.filter(c => /with-new-pkgs$/.test(c.cmd)).map(c => c.where)

/** As it happened: node-a's upgrade restarts its HA services, and two guests on it are "starting" for `ms`. */
function restartsHa(fake: HaFake, ms: number, state = 'starting') {
  let until: number | null = null
  fake.inject = (w, c) => {
    if (w === 'node-a' && /with-new-pkgs$/.test(c)) {
      until = fake.t + ms
      fake.haServices = [120, 121].map(v => ({ sid: `ct:${v}`, node: 'node-a', state }))
      fake.settling = ["node-a's HA manager is waiting for its lock", 'no HA master elected yet']
    }
    return undefined
  }
  const read = fake.haStatus.bind(fake)
  fake.haStatus = async () => {
    if (until !== null && fake.t >= until) { until = null; fake.settling = []; fake.haServices.forEach(s => { s.state = 'started' }) }
    return read()
  }
}

test('the pause that a node upgrade itself causes is waited out, and shown', async () => {
  const fake = three(); restartsHa(fake, 90_000)
  const { runner, store, waits, events } = setup(fake)
  const job = await runner.start('run', 'schedule'); await settle(runner)
  const j = await get(store, job.id)
  assert.equal(j.status, 'done', j.pauseReason ?? '')
  assert.deepEqual(upgraded(fake), ['node-a', 'node-b', 'node-c'])
  assert.match(waits.join('\n'), /the cluster to settle \(HA not settled: ct:120 starting, ct:121 starting, node-a's HA manager is waiting for its lock, no HA master elected yet\); gives up at \d\d:\d\d/)
  assert.equal(events.some(e => e.type === 'updates.job.paused'), false)
})

test('the same while HyperProx is locked, with the scheduler credential', async () => {
  const fake = three(); restartsHa(fake, 90_000)
  const { runner, store } = setup(fake, { isUnlocked: () => false })
  const job = await runAsScheduler({} as SchedulerBundle, async () => { const j = await runner.start('run', 'schedule'); await settle(runner); return j })
  const j = await get(store, job.id)
  assert.equal(j.status, 'done', j.pauseReason ?? '')
})

test('not settled when the limit ends: the run stops with the reason, after 10 minutes', async () => {
  const fake = three(); restartsHa(fake, 24 * 60 * MIN); fake.settling = []
  const { runner, store } = setup(fake)
  const t0 = fake.t
  const job = await runner.start('run', 'schedule'); await settle(runner)
  const j = await get(store, job.id)
  assert.equal(j.status, 'paused')
  assert.match(j.pauseReason ?? '', /^Gate failed before node-upgrade on node-b: HA not settled: ct:120 starting, ct:121 starting/)
  assert.ok(fake.t - t0 >= 10 * MIN && fake.t - t0 < 12 * MIN, `${(fake.t - t0) / MIN} min`)
})

test("the wait never goes past the run's own window", async () => {
  const fake = three(); restartsHa(fake, 24 * 60 * MIN)
  const { runner, store } = setup(fake, { loadPolicy: policyLoad(`${POLICY}schedule: { window_hours: 0.05 }\n`) })
  const t0 = fake.t
  const job = await runner.start('run', 'schedule'); await settle(runner)
  assert.equal((await get(store, job.id)).status, 'paused')
  assert.ok(fake.t - t0 <= 3 * MIN, `${(fake.t - t0) / MIN} min`)
})

for (const [what, break_] of [
  ['a guest in error', (f: HaFake) => { f.haServices.push({ sid: 'ct:122', node: 'node-a', state: 'error' }) }],
  ['a guest being fenced', (f: HaFake) => { f.haServices.push({ sid: 'ct:122', node: 'node-a', state: 'fence' }) }],
  ['maintenance somebody else turned on', (f: HaFake) => { f.maintenance.add('node-c') }],
  ['a node that went offline', (f: HaFake) => { f.nodes[2].online = false }],
] as [string, (f: HaFake) => void][]) {
  test(`${what} stops the run at once, also beside guests that are starting`, async () => {
    const fake = three(); restartsHa(fake, 24 * 60 * MIN)
    const inject = fake.inject
    fake.inject = (w, c) => { const r = inject(w, c); if (w === 'node-a' && /with-new-pkgs$/.test(c)) break_(fake); return r }
    const { runner, store } = setup(fake)
    const t0 = fake.t
    const job = await runner.start('run', 'schedule'); await settle(runner)
    const j = await get(store, job.id)
    assert.equal(j.status, 'paused'); assert.match(j.pauseReason ?? '', /HA not settled|offline/)
    assert.ok(fake.t - t0 < MIN)
    assert.deepEqual(upgraded(fake), ['node-a'])
  })
}

test('Cancel ends the wait within seconds, also in the checks a run begins with', async () => {
  for (const atStart of [false, true]) {
    const fake = three()
    if (atStart) fake.haServices = [{ sid: 'ct:120', node: 'node-a', state: 'starting' }]
    else restartsHa(fake, 24 * 60 * MIN)
    const { runner, store } = setup(fake)
    const sleep = fake.sleep; let at = 0
    fake.sleep = async ms => { const j = await store.activeJob(); if (!at && j && jobView(j).waiting) { at = fake.t; await runner.cancel(j.id) } return sleep(ms) }
    const job = await runner.start('run', 'schedule'); await settle(runner)
    const j = await get(store, job.id)
    assert.ok(at, `it waited (atStart ${atStart}): ${j.status} ${j.pauseReason}`); assert.equal(j.status, 'cancelled'); assert.ok(fake.t - at <= 10_000)
  }
})

test('the checks before a run wait too, at home and on a remote cluster; a dry run only looks', async () => {
  for (const remote of [false, true]) {
    const fake = three()
    fake.haServices = [{ sid: 'ct:120', node: 'node-a', state: 'request_start' }]
    const t0 = fake.t, read = fake.haStatus.bind(fake)
    fake.haStatus = async () => { if (fake.t - t0 >= 2 * MIN) fake.haServices[0].state = 'started'; return read() }
    const { runner, store } = setup(fake, remote ? { remote: true, cluster: REMOTE } : {})
    const dry = await runner.start('dry-run', 'manual'); await settle(runner)
    assert.match((await get(store, dry.id)).report?.summary ?? '', /preflight would stop the run: .*ct:120 request_start/)
    assert.equal(fake.t, t0)
    const job = await runner.start('run', 'manual'); await settle(runner)
    const j = await get(store, job.id)
    assert.equal(j.status, 'awaiting-confirm', j.pauseReason ?? ''); assert.equal(j.pauseReason, null)
  }
})

test('a node restart waits for HA to settle before it, and a rolling restart stops waiting when its window closes', async () => {
  const fake = three()
  fake.haServices = [{ sid: 'ct:120', node: 'node-b', state: 'starting' }]
  const t0 = fake.t, read = fake.haStatus.bind(fake)
  fake.haStatus = async () => { if (fake.t - t0 >= 2 * MIN) fake.haServices[0].state = 'started'; return read() }
  const a = setup(fake)
  const one = await a.runner.rebootNode('node-a'); await settle(a.runner)
  assert.equal((await get(a.store, one.id)).status, 'done')

  const stuck = three(); stuck.haServices = [{ sid: 'ct:120', node: 'node-b', state: 'starting' }]
  const b = setup(stuck), t1 = stuck.t
  const roll = await b.runner.startRebootRun({ kind: 'window', windowEnd: stuck.t + 4 * MIN, quiet: false, nodes: ['node-a'], guests: [], forceNodes: true }); await settle(b.runner)
  const j = await get(b.store, roll.id)
  assert.equal(j.status, 'failed'); assert.match(j.pauseReason ?? '', /HA not settled: ct:120 starting/)
  assert.ok(stuck.t - t1 <= 5 * MIN); assert.equal(stuck.ran(/systemctl reboot/), false)
})

/** After node-a's upgrade a Ceph monitor is away for 3 minutes; one minute in, `change` happens, and `back` 4 minutes later. */
function cephBusyThen(fake: HaFake, change: () => void, back?: () => void) {
  let t0: number | null = null, changed = false
  fake.inject = (w, c) => { if (w === 'node-a' && /with-new-pkgs$/.test(c)) { t0 = fake.t; assert.ok(fake.ceph); fake.ceph.checks = ['MON_DOWN'] } return undefined }
  const sleep = fake.sleep.bind(fake)
  fake.sleep = async ms => {
    await sleep(ms)
    if (t0 === null) return
    if (!changed && fake.t - t0 >= MIN) { changed = true; change() }
    if (fake.t - t0 >= 3 * MIN && fake.ceph) fake.ceph.checks = []
    if (fake.t - t0 >= 5 * MIN) back?.()
  }
}

test('what changes while Ceph is waited for is seen: everything is read together once more before the next node', async () => {
  for (const change of [(f: HaFake) => { f.haServices = [{ sid: 'ct:120', node: 'node-a', state: 'error' }] }, (f: HaFake) => { f.nodes[2].online = false }]) {
    const fake = three(); cephBusyThen(fake, () => change(fake))
    const { runner, store } = setup(fake)
    const job = await runner.start('run', 'schedule'); await settle(runner)
    assert.equal((await get(store, job.id)).status, 'paused'); assert.deepEqual(upgraded(fake), ['node-a'])
  }
})

test('a pause that begins while Ceph is waited for is waited out too, within the same limit', async () => {
  for (const ends of [true, false]) {
    const fake = three()
    cephBusyThen(fake, () => { fake.haServices = [{ sid: 'ct:120', node: 'node-a', state: 'starting' }] }, ends ? () => { fake.haServices[0].state = 'started' } : undefined)
    let last = 0; const read = fake.haStatus.bind(fake), t0 = fake.t
    fake.haStatus = async () => { if (upgraded(fake).length === 2 && !last) last = fake.t; return read() }
    const { runner, store } = setup(fake)
    const job = await runner.start('run', 'schedule'); await settle(runner)
    const j = await get(store, job.id)
    assert.equal(j.status, ends ? 'done' : 'paused', j.pauseReason ?? '')
    if (ends) assert.ok(last - t0 >= 5 * MIN, 'node-b waited for the guest')
    else { assert.match(j.pauseReason ?? '', /HA not settled: ct:120 starting/); assert.ok(fake.t - t0 < 11 * MIN, `${(fake.t - t0) / MIN} min`) }
  }
})

test('no restart begins once the window closed while the checks before it waited', async () => {
  // The wait is in the checks before the step, or in the ones right before the restart itself.
  for (const at of [/node-maintenance disable 'node-a'/, /^/]) {
    const fake = three(), end = fake.t + 60 * MIN
    fake.inject = (w, c) => { if (at.test(c) && (at.source !== '^' || (w === 'node-b' && /HP_FENCE/.test(c))) && fake.ceph) fake.ceph.checks = ['MON_CLOCK_SKEW']; return undefined }
    const sleep = fake.sleep.bind(fake)
    fake.sleep = async ms => { await sleep(ms); if (fake.t > end + MIN && fake.ceph) fake.ceph.checks = [] }
    const { runner, store } = setup(fake, { timing: { ...FAST, transientWaitMs: 90 * MIN }, loadPolicy: policyLoad('nodes:\n  default: { upgrade: upgrade, reboot: auto }\n') })
    const job = await runner.startRebootRun({ kind: 'window', windowEnd: end, quiet: false, nodes: ['node-a', 'node-b'], guests: [], forceNodes: true }); await settle(runner)
    const j = await get(store, job.id), step = (await store.getSteps(job.id)).find(x => x.target === 'node-b')
    assert.ok(fake.t > end, 'it waited past the end')
    assert.deepEqual(fake.calls.filter(c => /systemctl reboot/.test(c.cmd)).map(c => c.where), ['node-a'])
    assert.equal(j.status, 'done', j.pauseReason ?? ''); assert.equal(step?.status, 'skipped'); assert.match(step?.reason ?? '', /the reboot window closed; it waits for the next window/)
  }
})

test("HA's own services as Proxmox words them", () => {
  const on = [{ sid: 'ct:120', node: 'node-a', state: 'started' }]
  const rows = (lrm: string, master = 'node-b (active, Thu Dec 24 08:02:20 2026)') => [{ type: 'quorum', node: 'node-b', status: 'OK' }, { type: 'master', node: 'node-b', status: master }, { type: 'lrm', node: 'node-a', status: `node-a (${lrm}, Thu Dec 24 08:02:20 2026)` }]
  assert.deepEqual(haSettling(rows('active'), on), [])
  assert.deepEqual(haSettling(rows('idle'), on), [])
  assert.deepEqual(haSettling(rows('wait_for_agent_lock'), on), ["node-a's HA manager is waiting for its lock"])
  assert.deepEqual(haSettling(rows('restart mode'), on), ["node-a's HA manager is restarting"])
  assert.deepEqual(haSettling(rows('active', 'node-b (old timestamp - dead?, Thu Dec 24 08:01:20 2026)'), on), ['no HA master elected yet'])
  // Everything else is never taken for settled, known or not.
  for (const st of ['lost_agent_lock', 'startup', 'old timestamp - dead?', 'detected time drift!', 'unknown', 'something new', 'freeze mode']) assert.equal(haSettling(rows(st), on).length, 1, st)
  for (const st of ['old timestamp - dead?', 'detected time drift!', 'something new']) assert.equal(haSettling(rows('active', `node-b (${st}, x)`), on).length, 1, `master ${st}`)
  const unread = { type: 'lrm', node: 'node-a', status: 'node-a (unable to read lrm status)' }
  assert.equal(haSettling([unread], on).length, 1)
  assert.equal(haSettling([], on).length, 1, 'no word from the node its guest is on')
  for (const st of ['maintenance', 'maintenance mode', 'disarm mode']) assert.deepEqual(haSettling(rows(st), on), [], `${st} is judged elsewhere`)
  // A node HA has no running guest on, with its HA services off: as before, no reason to wait. One that is up but unwell is.
  const elsewhere = [{ sid: 'ct:120', node: 'node-b', state: 'started' }], b = { type: 'lrm', node: 'node-b', status: 'node-b (active, x)' }
  assert.deepEqual(haSettling([...rows('old timestamp - dead?'), b], elsewhere), [])
  assert.deepEqual(haSettling([unread, b], elsewhere), [])
  assert.equal(haSettling([...rows('lost_agent_lock'), b], elsewhere).length, 1)
  // HA looks after nothing that runs: its services do not matter.
  assert.deepEqual(haSettling(rows('old timestamp - dead?', 'node-b (old timestamp - dead?, x)'), [{ sid: 'ct:120', node: 'node-a', state: 'ignored' }]), [])
})

// --- A paused scheduled run -----------------------------------------------------------------------------------------

async function paused(trigger: 'schedule' | 'manual' = 'schedule') {
  const fake = three()
  fake.inject = (w, c) => { if (w === 'node-a' && /with-new-pkgs$/.test(c)) fake.haServices = [{ sid: 'ct:120', node: 'node-a', state: 'error' }]; return undefined }
  const s = setup(fake)
  const job = await s.runner.start('run', trigger); await settle(s.runner)
  if (trigger === 'manual') { await s.runner.confirm(job.id, 'admin@example.com'); await settle(s.runner) }
  assert.equal((await get(s.store, job.id)).status, 'paused')
  return { fake, ...s, id: job.id }
}

test('a paused scheduled run ends by itself when its window is over, keeps its reason, and is not announced twice', async () => {
  const p = await paused()
  const told = p.events.length
  assert.equal(await p.runner.expirePausedSchedule(), null, 'its window is still open')
  p.fake.t += 4 * 60 * MIN
  assert.equal(await p.runner.expirePausedSchedule(), p.id)
  const j = await get(p.store, p.id)
  assert.equal(j.status, 'failed')
  assert.match(j.pauseReason ?? '', /^Gate failed before node-upgrade on node-b: HA not settled: ct:120 error\. Nobody pressed Resume or Cancel/)
  assert.equal(p.events.length, told); assert.equal(await p.store.activeJob(), null)
  p.fake.inject = () => undefined; p.fake.haServices = []
  const next = await p.runner.start('run', 'schedule'); await settle(p.runner)
  assert.equal((await get(p.store, next.id)).status, 'done')
})

test('it keeps waiting for a person when a person started or resumed it, or a step is half-done', async () => {
  const manual = await paused('manual')
  manual.fake.t += 48 * 60 * MIN
  assert.equal(await manual.runner.expirePausedSchedule(), null)

  const resumed = await paused()
  await resumed.runner.resume(resumed.id, 'admin@example.com'); await settle(resumed.runner)
  resumed.fake.t += 48 * 60 * MIN
  assert.equal(await resumed.runner.expirePausedSchedule(), null)

  for (const [action, status] of [['node-upgrade', 'failed'], ['node-upgrade', 'running'], ['apt', 'pending']] as const) {
    const p = await paused()
    p.fake.t += 48 * 60 * MIN
    const s = (await p.store.getSteps(p.id)).find(x => x.action === action); assert.ok(s)
    await p.store.updateStep(s.id, { status })
    assert.equal(await p.runner.expirePausedSchedule(), null, `${action} ${status}`)
  }
})

test('the runtime ends it, also while HyperProx is locked', async () => {
  const p = await paused()
  p.fake.t += 5 * 60 * MIN
  await p.store.updateJob(p.id, { plan: { ...(await get(p.store, p.id)).plan, cluster: { id: 'home', name: 'Home cluster', kind: 'home' } } })
  const rt = new UpdatesRuntime({ store: p.store, exec: p.fake, loadPolicy: policyLoad(POLICY), timing: FAST, hostname: 'not-a-guest', isUnlocked: () => false, lockedCredential: () => null, log: () => undefined, publish: async () => undefined, inventorySnapshots: null } as unknown as ConstructorParameters<typeof UpdatesRuntime>[0])
  assert.equal(await rt.expireWaitingPlans(), p.id)
})
