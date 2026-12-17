// Cancel on a running Updates run: it says so at once, finishes only the step in progress, never starts a reboot
// afterwards, turns a failure on the way into "cancelled" (not paused), skips the rest and lets go of the lock.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UpdatesRunner } from '../src/lib/updates/runner'
import { MemoryStore, CANCELLING_REASON, jobView } from '../src/lib/updates/store'
import { FakeCluster, node, guest, pkg, policyLoad, FAST } from './updates-fake'
import type { UpdatesWsPayload } from '../src/lib/updates/types'

const POLICY = `
nodes:
  default: { upgrade: dist-upgrade, reboot: auto }
guests:
  default: { reboot: if-required }
batch_size: 1
self: { vmid: 150 }
`
const KERNEL = pkg('proxmox-kernel-7.0.2-1-pve-signed', '7.0.2-1', null)

function cluster(): FakeCluster {
  return new FakeCluster({
    nodes: [node('node-a'), node('node-b', { pending: [pkg('curl', '8.1-2'), KERNEL] })],
    guests: [guest(101, 'node-a'), guest(102, 'node-b')],
  })
}

function setup(fake: FakeCluster) {
  const events: UpdatesWsPayload[] = []
  const store = new MemoryStore()
  const runner = new UpdatesRunner({ store, exec: fake, loadPolicy: policyLoad(POLICY), emit: e => events.push(e), timing: FAST, hostname: 'not-a-guest' })
  return { runner, store, events }
}
async function settle(r: UpdatesRunner) { await r.idle(); await r.idle() }

test('Cancel while a step runs: the job says it is cancelling, the step finishes, the rest is skipped (cancelled), no reboot starts', async () => {
  const fake = cluster()
  const { runner, store, events } = setup(fake)
  let jobId = '', during: ReturnType<typeof jobView> | null = null
  fake.inject = (w, c) => {
    if (w === '101' && c === 'guest:apt') void runner.cancel(jobId, 'owner@example.com').then(async () => { during = jobView((await store.getJob(jobId))!) })
    return undefined
  }
  const job = await runner.start('run', 'schedule'); jobId = job.id
  await settle(runner)
  const j = (await store.getJob(jobId))!
  assert.equal(j.status, 'cancelled')
  assert.ok(during, 'the cancel request was answered while the step was still running')
  assert.equal((during as any).status, 'running')
  assert.equal((during as any).cancelling, true)
  assert.equal((during as any).pauseReason, CANCELLING_REASON)
  const steps = await store.getSteps(jobId)
  const apt = steps.find(s => s.target === '101' && s.action === 'apt')!
  assert.equal(apt.status, 'ok', 'the step in progress was finished, not cut off')
  const left = steps.filter(s => !['cluster'].includes(s.target) && s.target !== '101')
  assert.ok(left.length > 0)
  for (const s of left) { assert.equal(s.status, 'skipped', `${s.target}:${s.action}`); assert.equal(s.reason, 'cancelled') }
  assert.equal(fake.ran(/systemctl reboot/), false, 'no reboot after Cancel')
  assert.equal(fake.noout, false); assert.equal(fake.maintenance.size, 0)
  assert.equal(await store.activeJob(), null, 'the run lock was released')
  assert.equal(store.lock, null)
  assert.equal(jobView(j).cancelling, undefined, 'a finished job is not "cancelling"')
  const a = store.audits.find(x => x.action === 'updates.job.cancel')!
  assert.equal(a.details?.by, 'owner@example.com')
  assert.equal(a.details?.finishing, 'apt on 101')
  assert.ok(events.some(e => e.kind === 'job' && (e.job as any).cancelling === true), 'the page was told live')
})

test('a step that fails while cancelling ends the run as cancelled, not paused', async () => {
  const fake = cluster()
  const { runner, store } = setup(fake)
  let jobId = ''
  fake.inject = (w, c) => {
    if (w === '101' && c === 'guest:apt') { void runner.cancel(jobId, 'owner@example.com'); return { code: 100, output: 'E: dpkg was interrupted', timedOut: false } }
    return undefined
  }
  const job = await runner.start('run', 'manual'); jobId = job.id
  await settle(runner)
  // A manual run waits for confirmation first.
  assert.equal((await store.getJob(jobId))!.status, 'awaiting-confirm')
  await runner.confirm(jobId, 'owner@example.com'); await settle(runner)
  const j = (await store.getJob(jobId))!
  assert.equal(j.status, 'cancelled', j.pauseReason ?? '')
  assert.equal(await store.activeJob(), null)
  assert.equal((await store.getSteps(jobId)).find(s => s.target === '101' && s.action === 'apt')!.status, 'failed', 'what happened to the step is kept')
})

test('Cancel before the run has started a step: cancelled at once, lock released', async () => {
  const fake = cluster()
  const { runner, store } = setup(fake)
  const job = await runner.start('run', 'manual'); await settle(runner)
  assert.equal((await store.getJob(job.id))!.status, 'awaiting-confirm')
  const r = await runner.cancel(job.id, 'owner@example.com')
  assert.equal(r.status, 'cancelled')
  assert.equal(store.lock, null)
})

test('Cancel on a finished run is refused', async () => {
  const fake = cluster()
  const { runner } = setup(fake)
  const job = await runner.start('run', 'schedule'); await settle(runner)
  await assert.rejects(runner.cancel(job.id, 'owner@example.com'), /already finished/)
})
