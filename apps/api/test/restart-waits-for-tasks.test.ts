// A node's restart cuts off whatever Proxmox is doing on it or with it: a restore, a move, a clone, a disk copy. These pin
// that every restart waits for it or is put off with the task named, on a pretend cluster. Nothing here touches a real one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { UpdatesRunner } from '../src/lib/updates/runner'
import { MemoryStore } from '../src/lib/updates/store'
import { productionExecutor, clusterBound } from '../src/lib/updates/executor'
import * as handoff from '../src/lib/updates/handoff'
import * as tasks from '../src/lib/pve/tasks'
import { alertReason } from '../src/lib/updates/alert-words'
import type { NotifyEventInput } from '../src/lib/notify/types'
import { FakeCluster, node, guest, policyLoad, FAST } from './updates-fake'
import { standaloneServer } from './updates-remote-fake'

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR
const POLICY = `
nodes:
  default: { upgrade: upgrade, reboot: auto }
guests:
  default: { reboot: auto }
self: { vmid: 150 }
`
const NEWER = ['proxmox-kernel-7.0.1-1-pve-signed', 'proxmox-kernel-7.0.2-1-pve-signed']
const cluster = () => new FakeCluster({
  nodes: [node('node-a', { pending: [] }), node('node-b', { pending: [], kernelPkgs: [...NEWER] }), node('node-c', { pending: [] })],
  guests: [guest(101, 'node-a', { pending: [] })],
})
function setup(fake: FakeCluster, yaml = POLICY, timing = FAST) {
  const store = new MemoryStore(), events: NotifyEventInput[] = []
  const runner = new UpdatesRunner({ store, exec: fake, loadPolicy: policyLoad(yaml), timing, hostname: 'not-a-guest', publish: async e => { events.push(e) } })
  return { runner, store, events }
}
/** One automatic restart of node-b in a 3-hour window; its step, and when the node went down. */
async function restart(fake: FakeCluster, o: { nodes?: string[]; guests?: number[] } = {}, timing = FAST) {
  const x = setup(fake, POLICY, timing)
  const job = await x.runner.startRebootRun({ kind: 'window', windowEnd: fake.t + 3 * HOUR, quiet: true, nodes: ['node-b'], guests: [], ...o })
  await x.runner.idle(); await x.runner.idle()
  const step = (await x.store.getSteps(job.id)).find(s => /reboot/.test(s.action) || s.action === 'self')!
  return { ...x, step, at: fake.calls.find(c => c.cmd === 'systemctl reboot')?.t }
}

for (const [type, where, words] of [
  ['vzrestore', 'node-b', 'a restore'], ['qmrestore', 'node-a', 'a restore'], ['qmigrate', 'node-a', 'a move to another node'], ['vzmtunnel', 'node-b', 'a move from another cluster'],
  ['qmclone', 'node-b', 'a clone'], ['qmcreate', 'node-b', 'the creation of a guest'], ['move_volume', 'node-b', 'a disk move'], ['resize', 'node-b', 'a disk resize'],
  ['download', 'node-b', 'a download'], ['somethingnew', 'node-b', 'a Proxmox task (somethingnew)'],
] as const) {
  test(`a node's restart waits for a running ${type}, on ${where}`, async () => {
    const fake = cluster(), end = fake.t + 40 * MIN
    fake.tasks = () => (fake.t < end ? [{ node: where, type, vmid: 105, since: end - HOUR }] : [])
    const r = await restart(fake)
    assert.equal(r.step.status, 'ok'); assert.ok(r.at! >= end, 'only after it')
    const never = cluster(); never.tasks = () => [{ node: where, type, vmid: 105, since: never.t - 30 * MIN }]
    const n = await restart(never)
    assert.equal(n.at, undefined); assert.equal(never.maintenance.size, 0); assert.equal(never.noout, false)
    assert.equal(n.step.status, 'skipped')
    assert.ok(n.step.reason!.includes(`${words} is running (on ${where}, guest 105, for 30 minutes)`), n.step.reason!)
    assert.match(n.step.reason!, /reboot pending/)
  })
}

test('a task that hangs is named with its age, in the reason and in the message', async () => {
  const fake = cluster(); const since = fake.t - 3 * DAY
  fake.tasks = () => [{ node: 'node-c', type: 'vzmigrate', vmid: 105, since }, { node: 'node-a', type: 'imgcopy', vmid: null, since: fake.t }]
  const r = await restart(fake)
  assert.match(r.step.reason!, /a move to another node is running \(on node-c, guest 105, for 3 days: it may hang\)/)
  assert.ok(r.events.some(e => e.lines.some(l => /node-b: not rebooted — a move to another node was running \(on node-c, guest 105, for 3 days: it may hang\)/.test(l))), JSON.stringify(r.events))
  // The scheduled update run says it too.
  const f2 = cluster(); f2.tasks = () => [{ node: 'node-c', type: 'vzmigrate', vmid: 105, since }]
  const b = setup(f2); await b.runner.start('run', 'schedule'); await b.runner.idle(); await b.runner.idle()
  assert.equal(f2.ran(/systemctl reboot/), false)
  assert.ok(b.events.some(e => e.lines.some(l => /^Not done on node-b: a move to another node was running \(on node-c, guest 105, for 3 days: it may hang\)\.$/.test(l))), JSON.stringify(b.events))
})

test('a task list that cannot be read counts as busy', async () => {
  const fake = cluster(); fake.readFail.add('runningTasks')
  const r = await restart(fake)
  assert.equal(r.at, undefined)
  assert.match(r.step.reason!, /its task list could not be read \(.+\).*reboot pending/)
  assert.ok(r.events.some(e => e.lines.some(l => /Proxmox's task list could not be read/.test(l))))
})

test("HA's own moves during the drain do not call the restart off; another task that began then does, and the flags come off", async () => {
  const fake = cluster(); let from = 0
  fake.tasks = () => {
    if (!fake.maintenance.has('node-b')) return []
    from ||= fake.t
    return fake.t < from + 2 * MIN ? [{ node: 'node-b', type: 'qmigrate', vmid: 130, since: from }] : []
  }
  const r = await restart(fake)
  assert.equal(r.step.status, 'ok'); assert.ok(from > 0); assert.ok(r.at! >= from + 2 * MIN)
  const late = cluster(); late.tasks = () => (late.maintenance.has('node-b') ? [{ node: 'node-a', type: 'vzrestore', vmid: 105, since: late.t }] : [])
  const l = await restart(late)
  assert.equal(l.at, undefined); assert.equal(late.maintenance.size, 0); assert.equal(late.noout, false)
  assert.match(l.step.reason!, /a restore is running \(on node-a, guest 105\) \(.*cleared\) — reboot pending/)
})

test("HA's moves and the tasks they leave share one deadline of 10 minutes, with a last look at its end", async () => {
  const S = 1000
  // [HA has emptied the node after, its last task ends after, restarted]
  for (const [drain, task, ok] of [[2 * MIN, 8 * MIN, true], [2 * MIN, HOUR, false], [597 * S, 598 * S, true], [597 * S, HOUR, false], [HOUR, HOUR, false]] as const) {
    const fake = cluster(); let on = 0, off = 0
    fake.inject = (_w, c) => { if (/node-maintenance enable/.test(c)) on = fake.t; if (/node-maintenance disable/.test(c)) off ||= fake.t; return undefined }
    const real = fake.haStatus.bind(fake)
    fake.haStatus = async () => { const h = await real(); return on && !off && fake.t < on + drain ? { ...h, services: [{ sid: 'ct:130', node: 'node-b', state: 'migrate' }] } : h }
    fake.tasks = () => (on && !off && fake.t < on + task ? [{ node: 'node-b', type: 'vzmigrate', vmid: 130, since: on }] : [])
    // A pace that does not end on the deadline by itself.
    const r = await restart(fake, {}, { ...FAST, pollMs: 35 * S })
    const name = `${drain / S} s, ${task / S} s: ${r.step.reason}`
    assert.ok(on > 0, name)
    if (ok) { assert.equal(r.step.status, 'ok', name); assert.ok(r.at! >= on + task && r.at! <= on + 10 * MIN, `${name}: ${(r.at! - on) / S}`) }
    else { flagsOff(fake); assert.equal(off - on, 10 * MIN, name); assert.match(r.step.reason!, drain === HOUR ? /could not move every guest/ : /a move to another node is running.*reboot pending/) }
  }
})

/** node-b in HA maintenance for the first time: `then` runs once, during the wait for HA's own moves or right after it. */
function onceDown(fake: FakeCluster, then: () => void | Promise<void>) {
  let done = false
  const sleep = fake.sleep.bind(fake)
  fake.tasks = () => (fake.maintenance.has('node-b') && !done ? [{ node: 'node-b', type: 'qmigrate', vmid: 130, since: fake.t }] : [])
  fake.sleep = async ms => { if (fake.maintenance.has('node-b') && !done) { done = true; await then() } return sleep(ms) }
}
const flagsOff = (fake: FakeCluster) => { assert.equal(fake.maintenance.size, 0); assert.equal(fake.noout, false); assert.equal(fake.ran(/systemctl reboot/), false) }

test("Cancel during the wait for HA's own moves: no restart, and the flags come off", async () => {
  const fake = cluster(), x = setup(fake)
  onceDown(fake, async () => { await x.runner.cancel((await x.store.activeJob())!.id) })
  const job = await x.runner.startRebootRun({ kind: 'window', windowEnd: fake.t + 3 * HOUR, quiet: true, nodes: ['node-b'], guests: [] })
  await x.runner.idle(); await x.runner.idle()
  assert.ok(fake.ran(/node-maintenance enable/)); flagsOff(fake)
  assert.match((await x.store.getSteps(job.id)).find(s => s.action === 'node-reboot')!.reason!, /^cancelled before the reboot started \(maintenance and noout cleared\) — reboot pending$/)
})

test('a window that closes during that wait: no restart, and the flags come off', async () => {
  const fake = cluster(), end = fake.t + 3 * HOUR
  onceDown(fake, () => { fake.t = end })
  const r = await restart(fake)
  assert.ok(fake.ran(/node-maintenance enable/)); flagsOff(fake)
  assert.equal(r.step.status, 'skipped')
  assert.equal(r.step.reason, 'the reboot window closed; it waits for the next window (maintenance and noout cleared)')
  assert.notEqual(alertReason(r.step.reason), "Ceph's noout flag is set")
})

test('one failed read after the flags are on: they come off again, and the reason is the read', async () => {
  const once = (fake: FakeCluster) => {
    const real = fake.clusterStatus.bind(fake); let failed = false
    fake.clusterStatus = async () => { if (fake.maintenance.has('node-b') && !failed) { failed = true; throw new Error('HTTP 595') } return real() }
  }
  const fake = cluster(); once(fake)
  const r = await restart(fake)
  flagsOff(fake); assert.equal(r.step.status, 'failed')
  assert.equal(r.step.reason, 'HTTP 595; maintenance and noout cleared again; node-b was not rebooted')
  assert.notEqual(alertReason(r.step.reason), "Ceph's noout flag is set", 'it is off again')
  // One that cannot be cleared is named, the other still comes off.
  const stuck = cluster(); once(stuck)
  stuck.inject = (_w, c) => (c === 'ceph osd unset noout' ? { code: 1, output: 'mon down', timedOut: false } : undefined)
  const s = await restart(stuck)
  assert.equal(stuck.maintenance.size, 0); assert.equal(stuck.ran(/systemctl reboot/), false)
  assert.equal(s.step.reason, 'HTTP 595; could not clear Ceph noout — LEFT ON, clear by hand; node-b was not rebooted')
})

test('a restart called off whose flags cannot be cleared says both', async () => {
  const fake = cluster()
  fake.tasks = () => (fake.maintenance.has('node-b') ? [{ node: 'node-a', type: 'vzrestore', vmid: 105, since: fake.t }] : [])
  fake.inject = (_w, c) => (c === 'ceph osd unset noout' ? { code: 1, output: 'mon down', timedOut: false } : undefined)
  const r = await restart(fake)
  assert.equal(r.step.status, 'failed'); assert.equal(fake.ran(/systemctl reboot/), false)
  assert.match(r.step.reason!, /a restore is running \(on node-a, guest 105\) \(could not clear Ceph noout — LEFT ON, clear by hand\)/)
  assert.doesNotMatch(r.step.reason!, /noout cleared/)
})

test('flags that are on although turning them on failed come off again', async () => {
  // Maintenance: the command answers with an error, but did it.
  const fake = cluster()
  fake.inject = (_w, c) => { if (!/node-maintenance enable/.test(c)) return undefined; fake.maintenance.add('node-b'); return { code: 255, output: 'connection lost', timedOut: false } }
  const r = await restart(fake)
  flagsOff(fake); assert.match(r.step.reason!, /connection lost.*; maintenance and noout cleared again; node-b was not rebooted$/)
  // Both on, but the job cannot be written at that moment.
  const f2 = cluster(), x = setup(f2), real = x.store.updateJob.bind(x.store); let failed = false
  x.store.updateJob = async (...a: Parameters<typeof real>) => { if (f2.maintenance.has('node-b') && !failed) { failed = true; throw new Error('database gone') } return real(...a) }
  const job = await x.runner.startRebootRun({ kind: 'window', windowEnd: f2.t + 3 * HOUR, quiet: true, nodes: ['node-b'], guests: [] })
  await x.runner.idle(); await x.runner.idle()
  assert.ok(failed); flagsOff(f2)
  assert.match((await x.store.getSteps(job.id)).find(s => s.action === 'node-reboot')!.reason!, /^database gone; maintenance and noout cleared again/)
})

test('maintenance that shows only 20 seconds after its command failed comes off again too, also when HA cannot be read', async () => {
  const fake = cluster(); let due = Infinity
  fake.inject = (_w, c) => {
    if (/node-maintenance disable/.test(c)) due = Infinity
    if (!/node-maintenance enable/.test(c)) return undefined
    due = fake.t + 20_000; return { code: 255, output: 'connection lost', timedOut: false }
  }
  const real = fake.haStatus.bind(fake)
  fake.haStatus = async () => { if (fake.t >= due) fake.maintenance.add('node-b'); return real() }
  const r = await restart(fake)
  flagsOff(fake); assert.ok(fake.ran(/node-maintenance disable/))
  assert.match(r.step.reason!, /connection lost.*; maintenance and noout cleared again; node-b was not rebooted$/)
  const blind = cluster()
  blind.inject = (_w, c) => { if (!/node-maintenance enable/.test(c)) return undefined; blind.maintenance.add('node-b'); blind.readFail.add('haStatus'); return { code: 255, output: 'connection lost', timedOut: false } }
  await restart(blind); flagsOff(blind)
})

test('flags that are off again although that could not be written down: the reason stays the one that called it off', async () => {
  const fake = cluster(), x = setup(fake), real = x.store.updateJob.bind(x.store); let failed = false
  fake.tasks = () => (fake.maintenance.has('node-b') ? [{ node: 'node-a', type: 'vzrestore', vmid: 105, since: fake.t }] : [])
  x.store.updateJob = async (...a: Parameters<typeof real>) => {
    if (fake.ran(/ceph osd unset noout/) && !failed) { failed = true; throw new Error('database gone') }
    return real(...a)
  }
  const job = await x.runner.startRebootRun({ kind: 'window', windowEnd: fake.t + 3 * HOUR, quiet: true, nodes: ['node-b'], guests: [] })
  await x.runner.idle(); await x.runner.idle()
  assert.ok(failed); flagsOff(fake)
  assert.match((await x.store.getSteps(job.id)).find(s => s.action === 'node-reboot')!.reason!, /a restore is running \(on node-a, guest 105\) \(maintenance and noout cleared\) — reboot pending$/)
})

test("a flag left on by an earlier run is not taken for this one's: somebody else's noout stays", async () => {
  const fake = cluster(), x = setup(fake); let stuck = true, theirs = false
  const go = async () => {
    const job = await x.runner.startRebootRun({ kind: 'window', windowEnd: fake.t + 3 * HOUR, quiet: true, nodes: ['node-b'], guests: [] })
    await x.runner.idle(); await x.runner.idle()
    return (await x.store.getSteps(job.id)).find(s => s.action === 'node-reboot')!.reason!
  }
  fake.tasks = () => (stuck && fake.maintenance.has('node-b') ? [{ node: 'node-a', type: 'vzrestore', vmid: 105, since: fake.t }] : [])
  fake.inject = (_w, c) => {
    if (theirs && /boot_id/.test(c)) fake.noout = true   // right before the first flag
    return stuck && c === 'ceph osd unset noout' ? { code: 1, output: 'mon down', timedOut: false } : undefined
  }
  assert.match(await go(), /could not clear Ceph noout/)
  stuck = false; theirs = true; fake.noout = false   // cleared by hand
  const reason = await go()
  assert.match(reason, /noout was turned on by somebody else just now; node-b was not rebooted$/)
  assert.equal(fake.noout, true, 'theirs is left alone')
})

test('noout whose command failed and that cannot be read then is turned off again', async () => {
  const fake = cluster(); let blind = false
  fake.inject = (_w, c) => {
    if (c === 'ceph osd set noout') { fake.noout = true; blind = true; return { code: 255, output: 'connection lost', timedOut: false } }
    if (blind && /ceph osd dump/.test(c)) { blind = false; return { code: 1, output: '', timedOut: false } }
    return undefined
  }
  const r = await restart(fake)
  assert.equal(blind, false, 'the read after it failed'); flagsOff(fake)
  assert.match(r.step.reason!, /connection lost.*; noout cleared again; node-b was not rebooted$/)
})

/** `then` runs at the first command like `cmd`. */
function atFirst(fake: FakeCluster, cmd: RegExp, then: () => void) {
  let done = false
  fake.inject = (_w, c) => { if (!done && cmd.test(c)) { done = true; then() } return undefined }
}

test('a restore that begins during the last checks is not cut off: a cluster node is put off, a one-node server waits for it', async () => {
  const fake = cluster(); let on = false
  fake.tasks = () => (on ? [{ node: 'node-a', type: 'vzrestore', vmid: 105, since: fake.t }] : [])
  atFirst(fake, /hyperprox-reboot\.lock/, () => { on = true })   // the last check that takes time
  const r = await restart(fake)
  assert.ok(on); flagsOff(fake); assert.equal(r.step.status, 'skipped')
  assert.match(r.step.reason!, /a restore is running \(on node-a, guest 105\) \(maintenance and noout cleared\) — reboot pending$/)
  const one = standaloneServer(); let until = 0
  one.tasks = () => (one.t < until ? [{ node: one.nodes[0].name, type: 'vzrestore', vmid: 105, since: one.t }] : [])
  atFirst(one, /boot_id/, () => { until = one.t + 7 * MIN })
  const s = await standalone(one)
  assert.ok(until > 0); assert.equal(s.status, 'ok', s.reason ?? '')
  assert.ok(one.calls.find(c => c.cmd === 'systemctl reboot')!.t >= until, 'only after it')
})

test('a task seen only at the last look, again and again: asked once a pause, until no restart may begin any more', async () => {
  // Only every `each`th question finds one: the wait before it always sees nothing. Unpaused, the questions run out.
  const flicker = (fake: FakeCluster, each: number) => { const n = { reads: 0 }; fake.tasks = () => (++n.reads > 6000 || n.reads % each === 0 ? [{ node: fake.nodes[0].name, type: 'vzcreate', vmid: 105, since: fake.t }] : []); return n }
  const check = (name: string, fake: FakeCluster, from: number, hours: number, n: { reads: number }, s: { status: string; reason?: string | null }) => {
    assert.ok(n.reads <= 6000, `${name}: ${n.reads} questions`)
    assert.equal(s.status, 'skipped', name); assert.match(s.reason!, /the creation of a guest is running.* until no restart may begin any more/, name)
    assert.equal(fake.ran(/systemctl reboot|systemd-run/), false, name)
    assert.ok(fake.t - from <= hours * HOUR && fake.t - from > (hours - 0.1) * HOUR, `${name}: ${(fake.t - from) / MIN} min`)
  }
  for (const own of [false, true]) {
    const fake = cluster(), from = fake.t; if (own) fake.guests.push(guest(150, 'node-b', { pending: [] }))
    const n = flicker(fake, 3); const r = await restart(fake)
    check(own ? 'own node' : 'node', fake, from, 3, n, r.step)
  }
  const one = standaloneServer(), from = one.t, n = flicker(one, 2)
  check('one node', one, from, 4, n, await standalone(one))
})

test('Cancel in the pause after such a task: no restart', async () => {
  const one = standaloneServer(); let on = false, x: Awaited<ReturnType<typeof standaloneRun>> | null = null
  one.tasks = () => (on ? [{ node: one.nodes[0].name, type: 'vzcreate', vmid: 105, since: one.t }] : [])
  atFirst(one, /boot_id/, () => { on = true })
  const sleep = one.sleep.bind(one)
  one.sleep = async ms => { if (on) { on = false; await x!.runner.cancel(x!.job.id) } return sleep(ms) }
  x = await standaloneRun(one); const s = await x.end()
  assert.equal(one.ran(/systemctl reboot/), false); assert.match(s.reason!, /cancelled while waiting for a Proxmox task to finish/)
})

test("HyperProx's own node waits for a task before its script is started, and is put off when it does not end", async () => {
  for (const ends of [true, false]) {
    const fake = cluster(), end = fake.t + 40 * MIN; let reads = 0
    fake.guests.push(guest(150, 'node-b', { pending: [] }))
    fake.handoffResults.set('*', '{"ok":true,"message":"node-b rebooted (new boot id) and returned"}')
    // It gives up after many reads, so asking again without waiting fails here and does not hang.
    fake.tasks = () => (++reads < 2000 && (!ends || fake.t < end) ? [{ node: 'node-a', type: 'vzrestore', vmid: 105, since: end - HOUR }] : [])
    const r = await restart(fake)
    const started = fake.calls.find(c => /systemd-run --unit=hyperprox-handoff-/.test(c.cmd))
    assert.equal(r.step.action, 'self')
    if (ends) { assert.equal(r.step.status, 'ok'); assert.ok(started!.t >= end, 'only after it') }
    else { assert.equal(started, undefined); assert.equal(r.step.status, 'skipped'); assert.match(r.step.reason!, /a restore is running \(on node-a, guest 105.*reboot pending/) }
  }
})

test('a short task that begins during the checks makes the restart wait again, not give up', async () => {
  const fake = cluster(); let reads = 0, until = 0
  fake.tasks = () => { if (++reads === 3) until = fake.t + 4 * MIN; return fake.t < until ? [{ node: 'node-a', type: 'vzcreate', vmid: 105, since: fake.t }] : [] }
  const r = await restart(fake)
  assert.ok(until > 0); assert.equal(r.step.status, 'ok'); assert.ok(r.at! >= until)
})

/** A restart of a one-node server, asked for by a person; `end` lets it run and gives its step. */
async function standaloneRun(fake: ReturnType<typeof standaloneServer>) {
  const store = new MemoryStore(); fake.nodes[0].kernelPkgs = [...NEWER]
  const runner = new UpdatesRunner({ store, exec: fake, loadPolicy: policyLoad(POLICY), timing: FAST, remote: true, cluster: { id: 'r', name: 'R', kind: 'remote' } })
  const job = await runner.start('run', 'manual', 'admin@example.com', 'all', [], [`node:${fake.nodes[0].name}:reboot`])
  await runner.idle()
  return { runner, job, end: async () => {
    await runner.confirm(job.id, 'admin@example.com').catch(() => undefined); await runner.idle(); await runner.idle()
    return (await store.getSteps(job.id)).find(s => s.action === 'node-reboot')!
  } }
}
const standalone = async (fake: ReturnType<typeof standaloneServer>) => (await standaloneRun(fake)).end()

test('a one-node server waits too', async () => {
  const fake = standaloneServer()
  fake.tasks = () => [{ node: fake.nodes[0].name, type: 'vzrestore', vmid: 105, since: fake.t }]
  const step = await standalone(fake)
  assert.equal(step.status, 'skipped'); assert.match(step.reason!, /a restore is running/)
  assert.equal(fake.ran(/systemctl reboot/), false)
})

test('a guest being restored, moved or cloned is not updated or restarted; one elsewhere does not hold it', async () => {
  for (const [vmid, held] of [[101, true], [999, false]] as const) {
    const fake = cluster(); fake.guests[0].pending = [{ name: 'curl', from: '1', to: '2', security: false } as any]
    fake.tasks = () => [{ node: 'node-c', type: 'vzmigrate', vmid, since: fake.t }]
    // A run of everything, and a run of this guest alone.
    for (const only of [undefined, ['guest:101']]) {
      const { runner, store } = setup(fake)
      const job = await runner.start('run', only ? 'manual' : 'schedule', 'admin@example.com', 'all', [], only as any)
      await runner.idle(); if (only) await runner.confirm(job.id, 'admin@example.com'); await runner.idle(); await runner.idle()
      const s = (await store.getSteps(job.id)).find(x => x.target === '101' && x.action === 'apt')
      if (held) { assert.equal(s!.status, 'skipped'); assert.match(s!.reason!, /^not run: a move to another node is running \(on node-c, guest 101\)/) }
      else if (s) assert.notEqual(s.status, 'skipped')
    }
  }
})

// --- reading Proxmox ----------------------------------------------------------------------------

const UP = [{ type: 'cluster', quorate: 1 }, { type: 'node', name: 'a', online: 1, ip: '10.0.0.1' }, { type: 'node', name: 'b', online: 0 }, { type: 'node', name: 'c', online: 1, ip: '10.0.0.3' }]
const answers = (c: () => any): any => ({ fetchStrict: async (p: string) => {
  if (p === '/cluster/status') return UP
  // As Proxmox answers /nodes/<node>/tasks: a running task has the status RUNNING and no endtime.
  // Without source=active (or all) it answers with finished ones only.
  if (p.startsWith('/nodes/a/tasks')) return [
    { type: 'vzdump', id: '105', starttime: 100, status: 'RUNNING' }, { type: 'vncproxy', id: '105', starttime: 90, status: 'RUNNING' },
    { type: 'vzrestore', id: '106', starttime: 80, status: 'RUNNING' }, { type: 'vzstart', id: '7', starttime: 70, endtime: 71, status: 'OK' },
  ].filter(t => t.endtime || /source=(active|all)/.test(p))
  if (p.startsWith('/nodes/c/tasks')) return c()
  throw new Error(`unexpected ${p}`)
} })

test('a backup Proxmox reports as RUNNING is seen as running', async () => {
  assert.equal(tasks.taskRunning({ status: 'RUNNING' }), true)
  const rows = await productionExecutor(answers(() => [])).backupTasks!()
  assert.equal(rows.find(r => r.vmid === 105)!.ok, null)
})

test('the running tasks of every online node are read, consoles left out; one unreadable node fails the read', async () => {
  const read = (c: () => any) => clusterBound('home', productionExecutor(answers(c))).runningTasks()
  assert.deepEqual(await read(() => [{ type: 'qmigrate', id: '107', starttime: 60 }]), [
    { node: 'a', type: 'vzdump', vmid: 105, since: 100_000 }, { node: 'a', type: 'vzrestore', vmid: 106, since: 80_000 }, { node: 'c', type: 'qmigrate', vmid: 107, since: 60_000 },
  ])
  await assert.rejects(read(() => { throw new Error('HTTP 500') }), /c: HTTP 500/)
  await assert.rejects(read(() => null), /task list/)
})

test("a message passes on the task's name, and nothing else of the reason", () => {
  assert.equal(alertReason('not run: a restore is running (on pve2, guest 105, for 3 hours) (root@10.0.0.9 secret) — reboot pending'), 'a restore was running (on pve2, guest 105, for 3 hours)')
  assert.equal(alertReason('not run: a Proxmox task (x; rm) is running (on pve2)'), 'the reason is on the Updates page')
})

// --- HyperProx's own node: the script asks by itself --------------------------------------------

test("the own node's restart script asks for every task, in the same words", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-tasks-'))
  const now = Math.floor(Date.now() / 1000)
  const ask = (out: string) => {
    fs.writeFileSync(`${dir}/pvesh`, `#!/bin/sh\ncat <<'X'\n${out}\nX\n`, { mode: 0o755 })
    const r = spawnSync('python3', ['-I', '-'], { input: handoff.TASKS_CHECK_PY, env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: 'utf8' })
    return { code: r.status, said: r.stdout.trim() }
  }
  try {
    assert.deepEqual(ask('[]'), { code: 0, said: '' })
    assert.deepEqual(ask(JSON.stringify([{ type: 'vncshell', node: 'a', id: '', starttime: now }, { type: 'vzdump', node: 'a', id: '1', starttime: now, endtime: now, status: 'OK' }])), { code: 0, said: '' })
    for (const t of [{ type: 'vzrestore', id: '105', ago: 3 * 3600 }, { type: 'newthing', id: 'x', ago: 5 }, { type: 'vzdump', id: '', ago: 3 * 86400 }, { type: 'qmigrate', id: '7', ago: 60 }]) {
      const r = ask(JSON.stringify([{ type: 'vzstart', node: 'z', id: '9', starttime: now }, { type: t.type, node: 'pve2', id: t.id, starttime: now - t.ago - 1 }]))
      assert.equal(r.code, 1)
      assert.equal(r.said, tasks.taskInWords({ node: 'pve2', type: t.type, vmid: tasks.taskVmid(t.id), since: 0 }, (t.ago + 1) * 1000))
    }
    for (const bad of ['', 'null', '{"a":1}', 'x']) { const r = ask(bad); assert.equal(r.code, 1, bad); assert.match(r.said, /its task list could not be read/) }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  const s = handoff.selfNodeRebootScript('j', 's', 'node-a', { ceph: false })
  const at = s.indexOf(Buffer.from(handoff.TASKS_CHECK_PY).toString('base64')), boot = s.indexOf('ssh_t systemctl reboot')
  assert.ok(at > s.indexOf('node-maintenance enable') && at < boot)
  assert.match(s.slice(at, boot), /clear_flags\s+result false "skipped for safety: \$busy\./)
  assert.equal(spawnSync('bash', ['-n'], { input: s, encoding: 'utf8' }).status, 0)
})

test("the own node's script waits a few minutes for tasks to end, then gives up with the task named; nothing running goes on at once", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-tasks-')), s = handoff.selfNodeRebootScript('j', 's', 'node-a', { ceph: false })
  // The part between the drain and the last quorum check, with a clock that only sleep moves.
  const from = s.indexOf('settle_end='), part = s.slice(from, s.indexOf('# Right before the reboot'))
  assert.ok(from > 0 && part.includes('done'))
  const run = (busyFor: number) => {
    fs.writeFileSync(`${dir}/pvesh`, `#!/bin/sh\n[ "$(cat ${dir}/t)" -lt ${busyFor} ] && echo '[{"type":"vzmigrate","node":"b","id":"7"}]' || echo '[]'\n`, { mode: 0o755 })
    fs.writeFileSync(`${dir}/t`, '0')
    const r = spawnSync('bash', ['-c', `target=node-a; date() { cat ${dir}/t; }; sleep() { echo $(( $(cat ${dir}/t) + $1 )) > ${dir}/t; }; clear_flags() { echo cleared; }; result() { echo "$@"; }\n${part}\necho goes-on`], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: 'utf8', timeout: 60_000 })
    return { said: r.stdout.trim(), code: r.status, waited: Number(fs.readFileSync(`${dir}/t`, 'utf8')) }
  }
  try {
    assert.deepEqual(run(0), { said: 'goes-on', code: 0, waited: 0 })
    assert.deepEqual(run(60), { said: 'goes-on', code: 0, waited: 60 })
    const never = run(1e9)
    assert.equal(never.code, 1); assert.equal(never.waited, 180)
    assert.match(never.said, /^cleared\nfalse skipped for safety: a move to another node is running \(on b, guest 7\)\. node-a was not rebooted; the reboot is pending$/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test("the own node's script asks once more right before the restart: a task begun during the quorum check holds it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-tasks-')), s = handoff.selfNodeRebootScript('j', 's', 'node-a', { ceph: false })
  const b64 = (t: string) => Buffer.from(t).toString('base64')
  const quorum = b64(handoff.QUORUM_CHECK_PY); assert.ok(s.includes(quorum))
  // From the wait for tasks to the restart itself; the quorum check says yes, and `begins` writes that a task runs.
  const run = (begins: boolean) => {
    fs.writeFileSync(`${dir}/list`, '[]')
    fs.writeFileSync(`${dir}/pvesh`, `#!/bin/sh\ncat ${dir}/list\n`, { mode: 0o755 })
    const yes = b64(`import json\nif ${begins ? 'True' : 'False'}: open('${dir}/list', 'w').write(json.dumps([{'type': 'vzrestore', 'node': 'b', 'id': '7'}]))\n`)
    const part = s.slice(s.indexOf('settle_end='), s.indexOf('sleep 90')).replace(quorum, yes)
    const r = spawnSync('bash', ['-c', `target=node-a; ssh_t() { echo "ssh $*"; }; clear_flags() { echo cleared; }; result() { echo "$@"; }\n${part}`], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: 'utf8', timeout: 60_000 })
    return r.stdout.trim()
  }
  try {
    assert.equal(run(false), 'ssh systemctl reboot')
    assert.equal(run(true), 'cleared\nfalse skipped for safety: a restore is running (on b, guest 7). node-a was not rebooted; the reboot is pending')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('only open consoles are harmless', () => {
  assert.deepEqual([...tasks.HARMLESS_TASKS].sort(), ['spiceproxy', 'spiceshell', 'vncproxy', 'vncshell'])
})
