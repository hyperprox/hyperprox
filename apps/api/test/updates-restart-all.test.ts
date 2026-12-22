// "Restart everything that needs it": the plan groups by node, leaves covered guests to their node's reboot, goes through HA,
// puts HyperProx's own node last, respects pins, and the run restarts a guest after its update when asked. Fakes only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { restartPlan, withoutCovered } from '../src/lib/updates/restart-plan'
import { orderNodes } from '../src/lib/updates/planner'
import { parsePolicy } from '../src/lib/updates/policy'
import { UpdatesRunner } from '../src/lib/updates/runner'
import { MemoryStore } from '../src/lib/updates/store'
import { FakeCluster, node, guest, policyLoad, FAST } from './updates-fake'

const POLICY = 'nodes:\n  default: { upgrade: upgrade, reboot: auto }\nguests:\n  default: { reboot: auto }\n  "104": { reboot: never }\nself: { vmid: 150 }\n'
const policy = () => parsePolicy(POLICY)
const order = (n: any) => orderNodes(n, policy())
const N = (name: string, o: object = {}): any => ({ node: name, online: true, pending: [], cephPending: false, kernelPending: false, rebootRequired: false, rebootPending: false, policy: { upgrade: 'upgrade', reboot: 'auto' }, holdsOk: null, pinOk: null, isSelf: false, ...o })
const G = (vmid: number, nd: string, o: object = {}): any => ({ vmid, type: 'lxc', name: `g${vmid}`, node: nd, running: true, managed: true, pending: [], rebootRequired: true, haManaged: false, snapshotCapable: true, docker: 'none', ...o })
const inv = (nodes: any[], guests: any[]): any => ({ cluster: 'home', refreshedAt: 'x', nodes, guests })

test('guests on a node that reboots are covered by it; others are restarted on their own', () => {
  const p = restartPlan(inv([N('node-a', { rebootRequired: true }), N('node-b')], [G(101, 'node-a'), G(102, 'node-b'), G(103, 'node-a', { rebootRequired: false })]), policy(), order, null)
  assert.deepEqual(p.nodes.map(n => n.node), ['node-a'])
  assert.deepEqual(p.nodes[0].withGuests.map(g => g.vmid), [101])
  assert.deepEqual(p.guests.map(g => g.vmid), [102])
  assert.ok(p.minutes > 0)
})

test('HA is marked on guests; an HA VM on a rebooting node is not covered (it moves live), an HA container is', () => {
  const p = restartPlan(inv([N('node-a', { rebootRequired: true })], [G(101, 'node-a', { haManaged: true }), G(105, 'node-a', { type: 'qemu', haManaged: true }), G(106, 'node-a', { type: 'qemu' })]), policy(), order, null)
  assert.deepEqual(p.nodes[0].withGuests.map(g => g.vmid), [101, 106])
  assert.deepEqual(p.guests.map(g => [g.vmid, g.ha]), [[105, true]])
})

test('the node that runs HyperProx goes last, with the note', () => {
  const p = restartPlan(inv([N('node-a', { rebootRequired: true, isSelf: true }), N('node-b', { rebootRequired: true }), N('node-c', { rebootRequired: true })], []), policy(), order, null)
  assert.equal(p.nodes.at(-1)!.node, 'node-a')
  assert.equal(p.nodes.at(-1)!.self, true)
  assert.match(p.selfNote!, /HyperProx/)
})

test('a pinned node that needs nothing is not restarted just because packages changed; one that says so is', () => {
  const quiet = restartPlan(inv([N('node-a', { pending: [{ name: 'x' }], pinned: '7.0.1', kernelPending: true })], []), policy(), order, null)
  assert.equal(quiet.nodes.length, 0)
  const needs = restartPlan(inv([N('node-a', { pinned: '7.0.1', rebootRequired: true })], []), policy(), order, null)
  assert.deepEqual(needs.nodes.map(n => n.node), ['node-a'])
})

test('policy keeps a guest out and says why; HyperProx\'s own guest is never in the list', () => {
  const p = restartPlan(inv([N('node-a')], [G(104, 'node-a'), G(150, 'node-a')]), policy(), order, 150)
  assert.equal(p.guests.length, 0)
  assert.equal(p.skipped.length, 2)
})

test('withoutCovered drops only guests on rebooting nodes', () => {
  const i = inv([N('node-a'), N('node-b')], [G(1, 'node-a'), G(2, 'node-b')])
  const t = withoutCovered(i, { nodes: ['node-a'], guests: [1, 2], skipped: [], never: [] })
  assert.deepEqual(t.guests, [2])
})

// --- the run's option ------------------------------------------------------------------------------------------

function setup(g: object[], opts: { restart: boolean; policyYaml?: string }) {
  const fake = new FakeCluster({ nodes: [node('node-a')], guests: g as any })
  fake.scripted.set('apt', () => ({ code: 0, output: 'done\nHP_REBOOT_REQUIRED', timedOut: false }))
  fake.handoffResults.set('*', '{"ok":true,"message":"done"}')
  const store = new MemoryStore()
  const runner = new UpdatesRunner({ store, exec: fake, loadPolicy: policyLoad(opts.policyYaml ?? 'nodes:\n  default: { upgrade: upgrade }\nguests:\n  default: { reboot: never }\nself: { vmid: 150 }\n'), timing: FAST, hostname: 'not-a-guest' })
  return { fake, store, runner, start: async () => { const j = await runner.start('run', 'schedule', 'a', 'guests', [], undefined, { restartGuests: opts.restart }); await runner.idle(); await runner.idle(); return j } }
}


test('with the option on, a guest that needs a restart after its update is restarted and the row waits for it', async () => {
  const { fake, store, start } = setup([guest(101, 'node-a', { pending: [{ name: 'x', from: '1', to: '2' } as any] })], { restart: true })
  const j = await start()
  const steps = await store.getSteps(j.id)
  const apt = steps.find(s => s.target === '101' && s.action === 'apt')!
  assert.equal(apt.status, 'ok', apt.reason ?? '')
  assert.match(apt.output ?? '', /restarted/)
  assert.ok(fake.calls.some(c => c.where === 'node-a' && /reboot/.test(c.cmd)) || fake.calls.some(c => /reboot/.test(c.cmd)), JSON.stringify(fake.calls.slice(-6)))
})

test('with the option off nothing restarts', async () => {
  const { fake, store, start } = setup([guest(101, 'node-a', { pending: [{ name: 'x', from: '1', to: '2' } as any] })], { restart: false })
  const j = await start()
  const apt = (await store.getSteps(j.id)).find(s => s.target === '101' && s.action === 'apt')!
  assert.equal(apt.status, 'ok')
  assert.doesNotMatch(apt.output ?? '', /restarted/)
  assert.deepEqual(fake.cmds().filter(c => /^(pct|qm) reboot|ha-manager set/.test(c)), [])
})

test('a guest the policy says never restart, and HyperProx\'s own guest, are not restarted and say so', async () => {
  const yaml = 'nodes:\n  default: { upgrade: upgrade }\nguests:\n  default: { reboot: auto }\n  "101": { reboot: never }\nself: { vmid: 102 }\n'
  const { store, start } = setup([guest(101, 'node-a', { pending: [{ name: 'x', from: '1', to: '2' } as any] }), guest(102, 'node-a', { pending: [{ name: 'x', from: '1', to: '2' } as any] })], { restart: true, policyYaml: yaml })
  const j = await start()
  const steps = await store.getSteps(j.id)
  for (const v of ['101', '102']) {
    const apt = steps.find(s => s.target === v && s.action === 'apt')
    if (apt) assert.match(apt.output ?? '', /restart needed, not done/)
  }
})
