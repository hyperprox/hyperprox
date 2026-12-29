// Which guest HyperProx itself runs in. "Could not tell" is never taken for "none of them": a VPN change is refused, a power action
// says so, an Updates run does not restart that guest and takes its node last. "Certainly none" is an ordinary answer.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findOwn, OwnGuestUnknown, type ClusterAccess } from '../src/lib/guest-resolve'
import { isOwnGuest, powerSentence } from '../src/lib/power-confirm'
import { RemoteAccessService } from '../src/lib/remote/service'
import { ProxmoxClient } from '../src/lib/proxmox-client'
import { runInCluster } from '../src/lib/clusters/context'
import { HOME_ID, setClusterStore } from '../src/lib/clusters/registry'
import { MemoryClusterStore } from '../src/lib/clusters/store'
import { selfMachineId } from '../src/routes/remote'
import { MemoryRemoteStore } from '../src/lib/remote/store'
import type { Machine } from '../src/lib/remote/types'
import { readInventory } from '../src/lib/updates/inventory'
import { readSelf, selfVmidOf, unsureOf } from '../src/lib/updates/self-guest'
import { buildPlan, orderNodes } from '../src/lib/updates/planner'
import { buildSelectedPlan } from '../src/lib/updates/targets'
import { rebootTargets } from '../src/lib/updates/reboots'
import { restartPlan } from '../src/lib/updates/restart-plan'
import { UpdatesRunner } from '../src/lib/updates/runner'
import { MemoryStore } from '../src/lib/updates/store'
import { FakeCluster, FAST, guest, node, policyLoad } from './updates-fake'

const ME = { macs: ['bc:24:11:00:00:09'], ips: ['192.0.2.9'] }
const CARD = { net0: 'name=eth0,hwaddr=BC:24:11:00:00:09' }
const YAML = 'nodes:\n  default: { upgrade: upgrade, reboot: auto }\nguests:\n  default: { reboot: auto }\nbatch_size: 1\n'
const policy = policyLoad(YAML)().policy

// --- the one look --------------------------------------------------------------------------------------------------

const row = (vmid: number, o: object = {}) => ({ type: 'lxc' as const, vmid, node: 'n1', name: `g${vmid}`, running: true, tags: [], template: false, raw: {}, ...o })
const at = (rows: ReturnType<typeof row>[], config: ClusterAccess['config']) => ({ guests: async () => rows, config })
test('who it could be is part of "could not tell"; "none of them" is an answer', async () => {
  const boom = async () => { throw new Error('595') }
  await assert.rejects(findOwn(at([row(1), row(2), row(3)], async g => (g.vmid === 2 ? null : {})), ME), (e: OwnGuestUnknown) => e.could(2) && !e.could(1) && !e.could(3))
  await assert.rejects(findOwn(at([row(1), row(2), row(3)], async g => (g.vmid === 3 ? {} : CARD)), ME), (e: OwnGuestUnknown) => e.could(1) && e.could(2) && !e.could(3))
  await assert.rejects(findOwn(at([row(1), row(2), row(3)], async g => (g.vmid === 3 ? {} : { net0: 'name=eth0,hwaddr=BC:24:11:00:00:55,ip=192.0.2.9/24' })), ME), (e: OwnGuestUnknown) => e.could(1) && e.could(2) && !e.could(3), 'two with this address')
  await assert.rejects(findOwn({ guests: boom, config: async () => ({}) }, ME), (e: OwnGuestUnknown) => e instanceof OwnGuestUnknown && e.could(1))
  await assert.rejects(findOwn(at([row(1)], async () => ({})), { macs: [], ips: [] }), (e: OwnGuestUnknown) => e.could(1))
  assert.equal(await findOwn(at([row(1), row(2)], async () => ({ net0: 'name=eth0,hwaddr=BC:24:11:00:00:77' })), ME), null, 'a machine of its own, or another cluster')
  assert.equal(await findOwn(at([row(1), row(2, { running: false, node: 'off' })], async g => { if (g.vmid === 2) throw new Error('595'); return {} }), ME), null, 'a node that is off: what is on it does not run, so it is not HyperProx')
  assert.equal(await findOwn(at([row(1), row(2)], async g => (g.vmid === 2 ? CARD : null)), ME), 2)
})

// --- VPN -----------------------------------------------------------------------------------------------------------

const PVE: Machine = { id: 'node-pve-a', kind: 'node', name: 'pve-a', node: 'pve-a', running: true }
const ct = (vmid: number): Machine => ({ id: `lxc-${vmid}`, kind: 'lxc', name: `ct${vmid}`, node: 'pve-a', vmid, running: true })
function vpn(selfId: () => Promise<string | null>, more: object = {}) {
  const ran: string[] = [], waited: number[] = [], logs: string[] = []
  const exec: any = {
    listMachines: async () => [PVE, ct(131), ct(132)],
    run: async (m: Machine) => { ran.push(m.id); return { code: 0, output: 'HP_STATUS_BEGIN\n{"BackendState":"Running","Self":{"TailscaleIPs":["100.64.0.9"]}}\nHP_STATUS_END', timedOut: false } },
    lxcConfig: async () => ({}), firewallState: async () => ({ clusterEnabled: false, rules: [] }),
  }
  const svc = new RemoteAccessService({ store: new MemoryRemoteStore(), exec, provider: async () => null, providerSettings: async () => ({ tags: [] }) as any, settleMs: 0, sleep: async ms => { waited.push(ms) }, selfId, log: (m: string) => logs.push(m), ...more } as any)
  const go = async (id: string) => {
    const { id: job } = svc.startJob({ action: 'check', provider: 'tailscale', machineIds: [id] }, 'a')
    for (let i = 0; i < 400 && svc.getJob(job)!.status === 'running'; i++) await new Promise(r => setTimeout(r, 5))
    return svc.getJob(job)!
  }
  return { svc, go, ran, waited, logs }
}
test('VPN: a container that may be HyperProx is refused with the reason, after asking again; the others and the nodes are not', async () => {
  const r = vpn(async () => { throw new OwnGuestUnknown('HyperProx could not tell which guest it runs in: guest 132 could not be read.', [132]) })
  const j = await r.go('lxc-132')
  assert.equal(j.status, 'failed'); assert.match(j.error!, /could not check whether it runs in ct132 itself, so nothing was changed.*Try again in a minute\. \(guest 132 could not be read\)/); assert.deepEqual(r.ran, []); assert.equal(r.waited.length, 2)
  assert.doesNotMatch((await r.go('lxc-131')).error ?? '', /could not check/); assert.ok(r.ran.includes('lxc-131'))
  const all = vpn(async () => { throw new Error('locked') })
  assert.match((await all.go('lxc-131')).error!, /could not check whether it runs in ct131/); assert.deepEqual(all.ran, [])
  assert.doesNotMatch((await all.go('node-pve-a')).error ?? '', /could not check/); assert.ok(all.ran.includes('node-pve-a'))
})
test('VPN: "could not tell" is not kept: asked again within the job, by the next one, and for the page', async () => {
  let fails = 1; const r = vpn(async () => { if (fails-- > 0) throw new Error('locked'); return 'lxc-132' })
  assert.match((await r.go('lxc-132')).error!, /this HyperProx's own container/); assert.deepEqual(r.ran, []); assert.equal(r.waited.length, 1)
  let locked = true; const p = vpn(async () => { if (locked) throw new Error('locked'); return 'lxc-132' })
  p.svc.lookForSelf(); await new Promise(x => setTimeout(x, 5)); assert.match(p.logs.join(), /could not tell which guest is HyperProx: locked/)
  locked = false; p.svc.lookForSelf(); await new Promise(x => setTimeout(x, 5))
  assert.equal((await p.svc.overview()).machines.find(m => m.id === 'lxc-132')!.self, true)
  // Known once: a moment without an answer takes nothing away.
  locked = true; assert.match((await p.go('lxc-132')).error!, /this HyperProx's own container/); assert.doesNotMatch((await p.go('lxc-131')).error ?? '', /could not check/)
  const none = vpn(async () => null); assert.doesNotMatch((await none.go('lxc-132')).error ?? '', /could not check|own container/); assert.ok(none.ran.includes('lxc-132'))
})

test('VPN: the guest that was found is looked up in the list of this page; not in it is not "none of them"', async () => {
  const list = { listMachines: async () => [PVE, ct(131), ct(132)] }
  assert.equal(await selfMachineId(list, async () => 132), 'lxc-132'); assert.equal(await selfMachineId(list, async () => null), null)
  await assert.rejects(selfMachineId(list, async () => 140), /guest 140 is not in the list/); await assert.rejects(selfMachineId(list, async () => { throw new Error('locked') }), /locked/)
})
test('VPN: the page asks by itself until it is known', async () => {
  let n = 0; const r = vpn(async () => { if (++n < 3) throw new Error('locked'); return 'lxc-132' }, { pollEveryMs: 5 })
  r.svc.start(); for (let i = 0; i < 200 && n < 3; i++) await new Promise(x => setTimeout(x, 5)); await r.svc.close(50)
  assert.equal(n, 3)
})

// --- power ---------------------------------------------------------------------------------------------------------

test('power: the sentence says it when HyperProx could not check', () => {
  assert.match(powerSentence('stop', 'web', null), /^Stop web now\?.*HyperProx could not check whether it runs in this one\. If it does, HyperProx goes offline/)
  assert.doesNotMatch(powerSentence('stop', 'web', false), /HyperProx/); assert.match(powerSentence('reboot', 'web', true), /HyperProx itself runs in this guest/)
})

test('power: a guest that could not be read may be HyperProx; one that was ruled out has no warning', async () => {
  const p = ProxmoxClient.prototype as any, was = { list: p.fetchStrict, config: p.getVMConfig }, env = { ...process.env }; setClusterStore(new MemoryClusterStore())
  process.env.PROXMOX_HOST = '192.0.2.1'; process.env.PROXMOX_TOKEN_SECRET = 'x'
  p.fetchStrict = async () => [77, 78].map(vmid => ({ type: 'lxc', vmid, node: 'n1', name: 'x', status: 'running' }))
  p.getVMConfig = async (_n: string, vmid: number) => { if (vmid === 77) throw new Error('HTTP 595'); return { net0: 'name=eth0,hwaddr=BC:24:11:00:00:78' } }
  try {
    assert.equal(await runInCluster(HOME_ID, () => isOwnGuest(77)), null); assert.equal(await runInCluster(HOME_ID, () => isOwnGuest(78)), false)
  } finally { p.fetchStrict = was.list; p.getVMConfig = was.config; for (const k of ['PROXMOX_HOST', 'PROXMOX_TOKEN_SECRET']) if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k] }
})

// --- Updates -------------------------------------------------------------------------------------------------------

/** 101 on node-a, 102 on node-b, 103 on node-c; what is in `bad` cannot be read. */
function cluster(o: { own?: number; bad?: number[] } = {}) {
  const fake = new FakeCluster({ nodes: ['node-a', 'node-b', 'node-c'].map(n => node(n, { pending: [], rebootRequired: true })), guests: [guest(101, 'node-a'), guest(102, 'node-b'), guest(103, 'node-c')].map(g => (g.vmid === o.own ? { ...g, config: { ...g.config, ...CARD } } : g)) })
  const bad = new Set(o.bad ?? []), read = fake.guestConfig.bind(fake)
  fake.guestConfig = async g => { if (bad.has(g.vmid)) throw new Error('HTTP 595'); return read(g) }
  fake.inject = (_w, c) => (c === 'guest:other' ? { code: 0, output: 'HP_REBOOT_REQUIRED', timedOut: false } : undefined)
  const store = new MemoryStore(), runner = new UpdatesRunner({ store, exec: fake, loadPolicy: policyLoad(YAML), timing: FAST, local: ME })
  const settle = async () => { for (let i = 0; i < 3; i++) await runner.idle() }
  const inv = async () => (await readInventory(fake, policy, { self: (l, p) => readSelf(fake, p, l, ME) })).inventory
  const restarted = () => fake.calls.filter(c => /^(pct|qm) reboot|guest-reboot|state (stopped|started)/.test(c.cmd)).map(c => c.cmd)
  return { fake, bad, store, runner, settle, inv, restarted, steps: async (id: string) => (await store.getSteps(id)).map(s => `${s.target}:${s.action}:${s.status}`), step: async (id: string, t: string, a: string) => (await store.getSteps(id)).find(s => s.target === t && s.action === a)! }
}
const order = (n: any) => orderNodes(n, policy)

test('Updates: its own guest is found by the network card, whatever its name; the policy wins; a guest that is not there is no answer to "which"', async () => {
  const w = cluster({ own: 102 }), i = await w.inv()
  assert.deepEqual(i.self, { vmid: 102, unsure: [] }); assert.equal(i.nodes.find(n => n.node === 'node-b')!.isSelf, true); assert.equal(selfVmidOf(i, policy), 102)
  const said = { ...policy, selfVmid: 103 }
  assert.deepEqual(await readSelf(w.fake, said, await w.fake.listGuests(), ME), { vmid: 103, node: 'node-c', unsure: [], unsureNodes: [] })
  assert.equal(selfVmidOf(i, said), 103); assert.deepEqual(unsureOf({ ...i, self: { vmid: null, unsure: [101] } }, said), [])
  const none = await cluster().inv(); assert.deepEqual(none.self, { vmid: null, unsure: [] }); assert.ok(none.nodes.every(n => !n.isSelf && !n.maybeSelf))
})

test('Updates: a guest that may be HyperProx is not restarted, its node comes last, and every plan says so', async () => {
  const w = cluster({ bad: [101] }), i = await w.inv(), say = /could not check whether it runs in guest 101 itself \(guest 101 could not be read\)\. This run does not update or restart it on its own while that is so\. node-a comes last/
  assert.deepEqual(i.self!.unsure, [101]); assert.deepEqual(order(i.nodes).map((n: any) => n.node), ['node-b', 'node-c', 'node-a'])
  assert.ok(buildPlan(i, policy).warnings.some(x => say.test(x)), 'whole plan'); assert.ok(buildSelectedPlan(i, policy, { selection: [] } as any).warnings.some((x: string) => say.test(x)), 'chosen plan')
  const asks = { ...i, guests: i.guests.map(g => ({ ...g, managed: true, rebootRequired: true })) }
  const t = rebootTargets(asks, policy, { nodes: false, guests: true }, order); assert.deepEqual(t.guests, [102, 103]); assert.match(t.skipped.find(x => x.target === '101')!.reason, /could not check whether it runs in this one/)
  assert.match(restartPlan(asks, policy, order, null).selfNote!, say)
  const fine = await cluster().inv(); assert.ok(!buildPlan(fine, policy).warnings.some(x => /could not check/.test(x))); assert.equal(restartPlan(fine, policy, order, null).selfNote, null)
  assert.deepEqual(order(fine.nodes).map((n: any) => n.node), ['node-a', 'node-b', 'node-c'])
})

test('a rolling reboot: the node that may be its own after the others and the guests; the guest itself is left on, and asked about again', async () => {
  const w = cluster({ bad: [101] })
  const j = await w.runner.startRebootRun({ kind: 'now', windowEnd: w.fake.t + 9 * 3_600_000, quiet: false, nodes: ['node-a', 'node-b', 'node-c'], guests: [101, 102] })
  assert.deepEqual(j.plan.steps.map(s => `${s.target}:${s.action}`), ['node-b:node-reboot', 'node-c:node-reboot', '101:guest-reboot', '102:guest-reboot', 'node-a:node-reboot'])
  assert.match(j.plan.warnings.join(), /could not check whether it runs in guest 101/); await w.settle()
  assert.equal((await w.step(j.id, '101', 'guest-reboot')).status, 'skipped'); assert.match((await w.step(j.id, '101', 'guest-reboot')).reason!, /could not check whether it runs in this one/); assert.equal((await w.step(j.id, '102', 'guest-reboot')).status, 'ok')
  // The same runner, when it can be read again.
  w.bad.clear(); const k = await w.runner.startRebootRun({ kind: 'now', windowEnd: w.fake.t + 9 * 3_600_000, quiet: false, nodes: [], guests: [101] }); await w.settle()
  assert.equal((await w.step(k.id, '101', 'guest-reboot')).status, 'ok'); assert.deepEqual(k.plan.warnings, [])
  const own = cluster({ own: 101 }), o = await own.runner.startRebootRun({ kind: 'now', windowEnd: own.fake.t + 9 * 3_600_000, quiet: false, nodes: ['node-a', 'node-b'], guests: [101] })
  assert.equal(o.plan.steps.at(-1)!.action, 'self'); assert.equal(o.plan.steps.at(-1)!.target, 'node-a')
})

test('one node by hand: the plan says that HyperProx may run on it', async () => {
  const w = cluster({ bad: [101] }); const a = await w.runner.rebootNode('node-a'); await w.settle(); assert.match(a.plan.warnings.join(), /could not check whether it runs in guest 101/)
  const b = await w.runner.rebootNode('node-b'); await w.settle(); assert.deepEqual(b.plan.warnings, [])
})

test('after its update a guest that may be HyperProx, or is, is not restarted; a certain answer is kept for ten minutes', async () => {
  for (const [what, words] of [['bad', /could not check whether it runs in this one/], ['own', /this guest runs HyperProx itself/]] as const) {
    const w = cluster(); w.fake.guests.forEach(g => { g.rebootAfterUpgrade = true })
    const long = w.fake.guestExec.bind(w.fake)
    // The update takes long: by its end the answer from before is too old.
    w.fake.guestExec = async (g: any, s: string, ...x: any[]) => { const r = await (long as any)(g, s, ...x); if (g.vmid === 101 && /HP_REBOOT_REQUIRED/.test(r.output) && w.fake.ran(/guest:apt/, '101')) { w.fake.t += 11 * 60_000; if (what === 'bad') w.bad.add(101); else w.fake.guests[0].config = CARD } return r }
    const j = await w.runner.start('run', 'schedule', 'a', 'guests', [], undefined, { restartGuests: true }); await w.settle()
    const s = await w.step(j.id, '101', 'apt'); assert.equal(s.status, 'ok', s.reason ?? ''); assert.match(s.output!, words, what); assert.match((await w.step(j.id, '102', 'apt')).output!, /restarted/)
  }
  const k = cluster(); let reads = 0; const cfg = k.fake.guestConfig; k.fake.guestConfig = async g => { reads++; return cfg(g) }
  const self = () => (k.runner as any).selfNow(policy)
  await self(); const n = reads; await self(); assert.equal(reads, n); k.fake.t += 11 * 60_000; await self(); assert.equal(reads, 2 * n)
})

test('putting an app back on its earlier version: not in a guest that is HyperProx, or may be', async () => {
  for (const [o, words] of [[{ bad: [101] }, /could not check whether it runs in that guest itself, so nothing was changed/], [{ own: 101 }, /inside HyperProx's own container/]] as const) {
    const w = cluster(o as any), r = new UpdatesRunner({ store: w.store, exec: w.fake, loadPolicy: policyLoad(YAML), timing: FAST, local: ME, apps: {} as any })
    await assert.rejects(r.restoreApp(101, 'demoapp', 'a'.repeat(12)), words)
  }
})
