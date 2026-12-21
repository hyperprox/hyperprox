// The security-review fixes of the firewall area, one test each: the hard flows compared pair by pair and failing closed, the
// undo timer that must be armed (or its own override), Proxmox digests on every write, an undo that never erases someone
// else's edit, the keep/timeout race, real guest levels, the script guard, and the audit and the words. A fake Proxmox
// (firewall-fake.ts); names (alpha, bravo, charlie) and 10.20.0.x addresses are made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FwRefusal, applyOps, cleanOps, emptyState, withDigest, type ScopeState } from '../src/lib/firewall/model'
import { simulate, worldWith, type NodeInfo, type World } from '../src/lib/firewall/simulate'
import { requiredRole } from '../src/lib/roles'
import { describeAction, setConfirmNames } from '../src/lib/confirm-text'
import { assertSafeScript } from '../src/lib/clusters/script-guard'
import { actor, C, G101, fakeCluster, harness, type H } from './firewall-fake'
import { isDigestConflict, restoreCalls, runCalls, StateConflict } from '../src/lib/firewall/pveops'
import type { Pve } from '../src/lib/pbs/guest-backups/context'

async function refusal(p: Promise<unknown>): Promise<FwRefusal> { try { await p } catch (e: any) { assert.ok(e instanceof FwRefusal, String(e?.stack ?? e)); return e } throw new Error('expected a refusal') }
const dropUdp = (port: string, extra: any = {}) => ({ op: 'rule.add', level: C, rule: { type: 'in', action: 'DROP', proto: 'udp', dport: port, ...extra } })
const dropOn = (port: string, extra: any = {}) => ({ op: 'rule.add', level: C, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: port, ...extra } })
const allow443 = { op: 'rule.add', level: G101, rule: { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '443', comment: 'web' } }
const apply = (h: H, ops: any[], extra: any = {}, a = actor()) => h.area.preview(a, { ops }).then(p => h.area.apply(a, { previewId: p.previewId, ...extra }))

// ── HIGH 1: the hard flows ──────────────────────────────────────────────────

const st = (scope: ScopeState['scope'], o: Partial<ScopeState> = {}): ScopeState => withDigest({ ...emptyState(scope), ...o })
const mkNodes = (iface: string | null): NodeInfo[] => ['alpha', 'bravo', 'charlie'].map((n, i) => ({ node: n, address: `10.20.0.1${i + 1}`, online: true, netCidr: iface ? '10.20.0.0/24' : null, iface, tailscale: null }))
function world(cluster: Partial<ScopeState> = {}, iface: string | null = 'vmbr0'): World {
  const nodes = mkNodes(iface)
  return { cluster: st('cluster', { options: { enable: 1 }, ...cluster }), nodes, hosts: Object.fromEntries(nodes.map(n => [n.node, st(`node:${n.node}`)])), guests: {}, self: '10.20.0.50', admin: null, ceph: false, hpxGuest: null, webPort: 443 }
}
const check = (w: World, raw: any[]) => simulate(w, worldWith(w, applyOps(w.cluster, cleanOps(raw).ops)))
const withRules = (rules: any[]): Partial<ScopeState> => ({ rules: rules.map((r, i) => ({ type: 'in', enable: 1, ...r, pos: i })) })

test('cluster traffic is compared node pair by node pair: cutting one pair is refused although another pair was already uncertain', () => {
  // Before: one pair (from alpha) is uncertain because of a rule naming an alias nobody can resolve; the other pairs are fine.
  const w = world(withRules([{ action: 'DROP', proto: 'udp', dport: '5405', source: '10.20.0.11', dest: '+nosuchset' }]))
  const before = simulate(w, w)
  assert.equal(before.flows.find(f => f.id === 'cluster-traffic')!.after, 'unsure', 'the uncertain pair is what an aggregate would have shown')
  // The change cuts the pairs from bravo. An aggregate would compare "unsure" with "block" and let it through.
  const r = check(w, [dropUdp('5405', { source: '10.20.0.12' })])
  assert.deepEqual(r.hard.map(f => f.id), ['cluster-traffic'])
  assert.match(r.hard[0].because, /^bravo to /)
  assert.equal(r.hard[0].before, 'allow'); assert.equal(r.hard[0].after, 'block')
  assert.equal(r.ok, false)
})

test('on a hard flow, a move from unsure to block is a violation too, not only a move from allow', () => {
  // The nodes' interfaces cannot be told, so a rule naming an interface is only "maybe": cluster traffic is "unsure" before.
  const w = world(withRules([{ action: 'DROP', proto: 'udp', iface: 'vmbr9' }]), null)
  const base = simulate(w, w)
  assert.equal(base.flows.find(f => f.id === 'cluster-traffic')!.before, 'unsure')
  assert.ok(base.ok, 'a flow that was already uncertain is a note, not a refusal, when nothing changes')
  const r = check(w, [dropUdp('5405')])
  assert.ok(r.hard.some(f => f.id === 'cluster-traffic'), 'a new rule dropping UDP 5405 is refused')
  assert.equal(r.hard.find(f => f.id === 'cluster-traffic')!.before, 'unsure'); assert.equal(r.hard.find(f => f.id === 'cluster-traffic')!.after, 'block')
  // ... and so is SSH from HyperProx to the nodes (hard too): a maybe must not become a certain cut. A soft flow would stay a note.
  const soft = check(world(withRules([{ action: 'DROP', proto: 'tcp', dport: '22', iface: 'vmbr9' }]), null), [dropOn('22')])
  assert.ok(soft.hard.some(f => f.id === 'hyperprox-ssh'), 'unsure to block on HyperProx\'s own SSH is counted, and cannot be overridden'); assert.deepEqual(soft.soft, [])
})

test('through the service: that same refusal, with a real apply attempt that writes nothing', async () => {
  const c = fakeCluster(); c.st.hideNet = true   // no node's interface can be found
  c.cluster.rules = [{ type: 'in', action: 'DROP', proto: 'udp', iface: 'vmbr9', enable: 1 }]
  const h = harness(c)
  const p = await h.area.preview(actor(), { ops: [dropUdp('5405')] })
  const hard = p.check.hard.find(f => f.id === 'cluster-traffic')!
  assert.equal(hard.before, 'unsure'); assert.equal(hard.after, 'block')
  const e = await refusal(h.area.apply(actor(), { previewId: p.previewId, overrides: ['cluster-traffic'] }))
  assert.equal(e.code, 'would_lock_out'); assert.equal(c.writes.length, 0)
})

test('the check and the apply are refused when the node list cannot be read, is empty, or lacks an address (naming the node)', async () => {
  const c = fakeCluster(); const h = harness(c)
  const p = await h.area.preview(actor(), { ops: [allow443] })
  c.st.failStatus = true
  const a = await refusal(h.area.preview(actor(), { ops: [allow443] }))
  assert.equal(a.code, 'cluster_unreadable'); assert.match(a.message, /list of nodes/)
  assert.equal((await refusal(h.area.apply(actor(), { previewId: p.previewId }))).code, 'cluster_unreadable')
  assert.equal(c.writes.length, 0); assert.equal(h.execs.length, 0, 'nothing was armed')
  c.st.failStatus = false; c.st.emptyStatus = true
  const b = await refusal(h.area.preview(actor(), { ops: [allow443] }))
  assert.equal(b.code, 'cluster_unreadable'); assert.match(b.message, /no list of nodes/)
  assert.equal((await refusal(h.area.apply(actor(), { previewId: p.previewId }))).code, 'cluster_unreadable')
  c.st.emptyStatus = false; c.st.noIp = 'bravo'
  const d = await refusal(h.area.preview(actor(), { ops: [allow443] }))
  assert.equal(d.code, 'cluster_unreadable'); assert.match(d.message, /no address for node bravo/)
  assert.equal((await refusal(h.area.apply(actor(), { previewId: p.previewId }))).code, 'cluster_unreadable')
  c.st.noIp = null; c.st.failNet = 'charlie'
  const f = await refusal(h.area.preview(actor(), { ops: [allow443] }))
  assert.match(f.message, /network of node charlie failed/)
  assert.equal(c.writes.length, 0)
  c.st.failNet = null
  assert.equal((await h.area.apply(actor(), { previewId: p.previewId })).pending.state, 'armed', 'everything readable again: it goes through')
})

// ── MEDIUM 2: the undo on the node ──────────────────────────────────────────

test('a change is refused when the undo on the node could not be armed, unless its own override is given, which is audited', async () => {
  for (const mode of ['none', 'fail-arm'] as const) {
    const h = harness(fakeCluster(), { exec: mode })
    const p = await h.area.preview(actor(), { ops: [allow443] })
    const e = await refusal(h.area.apply(actor(), { previewId: p.previewId }))
    assert.equal(e.code, 'no_undo_timer'); assert.equal(e.status, 422); assert.deepEqual(e.extra.needs, ['no-undo-timer'])
    assert.match(e.message, /nothing puts the old rules back/); assert.match(e.message, /apply without the undo on the node/)
    assert.equal(h.c.writes.length, 0, 'not one write'); assert.equal(h.live().length, 0, 'no countdown'); assert.equal((await h.area.pendingAnswer()).pending, null)
    assert.ok(h.audits.some(a => a.d.action === 'apply' && a.d.result === 'refused:no_undo_timer'))
    if (mode === 'fail-arm') assert.match(h.execs.at(-1)!.script, /systemctl stop/, 'a half-armed timer is switched off')
    const ok = await h.area.apply(actor(), { previewId: p.previewId, overrides: ['no-undo-timer'] })
    assert.equal(ok.pending.state, 'armed'); assert.deepEqual(ok.pending.overrides, ['no-undo-timer'])
    const done = h.audits.find(a => a.d.action === 'apply' && a.d.result === 'applied')!
    assert.deepEqual(done.d.overrides, ['no-undo-timer'])
  }
})

// ── MEDIUM 3: digests and the undo that never erases someone's edit ─────────

test('every write carries Proxmox\'s digest, in an apply and in an undo', async () => {
  const h = harness()
  await apply(h, [allow443, { op: 'alias.add', level: G101, name: 'a1', cidr: '10.20.0.9' }, { op: 'rule.add', level: G101, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '9999' } }])
  assert.ok(h.c.writes.length >= 3)
  await h.advance(180_000)
  assert.equal((await h.area.pendingAnswer()).last!.outcome, 'timed_out')
  assert.deepEqual(h.c.st.undigested, [], 'no write went without a digest')
})

test('a file changed by someone else between the check and the first write: Proxmox refuses it, nothing is erased', async () => {
  const h = harness()
  const p = await h.area.preview(actor(), { ops: [dropOn('9999')] })
  h.mode.onExec = script => { if (/systemd-run/.test(script)) { h.mode.onExec = null; h.c.cluster.rules.unshift({ type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '1234', enable: 1, comment: 'theirs' }) } }
  const e = await refusal(h.area.apply(actor(), { previewId: p.previewId }))
  assert.equal(e.code, 'changed'); assert.equal(e.status, 409)
  assert.equal(h.c.cluster.rules.length, 1); assert.equal(h.c.cluster.rules[0].comment, 'theirs', 'their rule is still there')
  assert.equal((await h.area.pendingAnswer()).pending, null); assert.equal(h.live().length, 0)
  assert.match(h.execs.at(-1)!.script, /systemctl stop/, 'the undo on the node is switched off')
})

test('the timer finds the file changed since HyperProx applied: it does NOT restore, marks a conflict, alerts and audits', async () => {
  const h = harness()
  const { pending } = await apply(h, [allow443])
  const mine = JSON.stringify(h.c.guests[101])
  h.c.guests[101].rules.push({ type: 'in', action: 'DROP', proto: 'tcp', dport: '23', enable: 1, comment: 'theirs' })   // someone else's edit
  const writesBefore = h.c.writes.length
  await h.advance(180_000)
  assert.equal(h.c.writes.length, writesBefore, 'not one write: nothing was restored')
  assert.notEqual(JSON.stringify(h.c.guests[101]), mine); assert.equal(h.c.guests[101].rules.length, 2, 'their rule and HyperProx\'s are both still there')
  const a = await h.area.pendingAnswer()
  assert.equal(a.pending!.state, 'conflict'); assert.match(a.pending!.conflict!, /changed by someone else/); assert.match(a.pending!.conflict!, /did NOT undo/); assert.match(a.pending!.conflict!, /I have looked/)
  assert.equal(h.live().length, 0, 'no retry timer')
  assert.equal(h.alerts.length, 1); assert.equal(h.alerts[0].type, 'firewall.conflict'); assert.match(h.alerts[0].title, /not undone/)
  assert.ok(h.audits.some(x => x.d.action === 'revert' && x.d.result === 'conflict' && x.d.reason === 'timeout'))
  assert.match(h.execs.at(-1)!.script, /systemctl stop/, 'the on-node undo is switched off as well')
  assert.equal(h.store.raw().pending!.state, 'conflict', 'saved')
  // it blocks a second change, in words; a person cannot "undo" it; pressing the one button closes it
  const p2 = await h.area.preview(actor(), { ops: [allow443] })
  const busy = await refusal(h.area.apply(actor(), { previewId: p2.previewId })); assert.equal(busy.code, 'busy'); assert.match(busy.message, /needs a look first/)
  const un = await refusal(h.area.undo(actor(), pending.id)); assert.equal(un.code, 'conflict'); assert.equal(h.c.writes.length, writesBefore)
  const closed = await h.area.keep(actor(), pending.id)
  assert.equal(closed.pending, null); assert.equal(closed.last!.outcome, 'conflict'); assert.match(closed.last!.words, /left as they were found/)
  assert.ok(h.audits.some(x => x.d.action === 'keep' && x.d.result === 'conflict_closed'))
  assert.equal((await h.area.apply(actor(), { previewId: p2.previewId })).pending.state, 'armed', 'free again')
})

test('Undo now by a person meets the same conflict', async () => {
  const h = harness()
  const { pending } = await apply(h, [allow443])
  h.c.guests[101].aliases.push({ name: 'theirs', cidr: '10.20.0.77' })
  const w = h.c.writes.length
  const e = await refusal(h.area.undo(actor(), pending.id))
  assert.equal(e.code, 'conflict'); assert.equal(e.status, 409); assert.equal(h.c.writes.length, w)
  assert.equal(h.c.guests[101].aliases.length, 1)
  assert.ok(h.audits.some(x => x.d.action === 'undo' && x.d.result === 'refused:conflict'))
})

test('an undo that Proxmox refuses for a stale digest before its first write is a conflict too', async () => {
  const h = harness()
  await apply(h, [allow443])
  let armedHook = true
  h.c.st.hook = (m, p) => { if (armedHook && m !== 'GET' && /\/firewall\//.test(p)) { armedHook = false; h.c.guests[101].aliases.push({ name: 'late', cidr: '10.20.0.88' }) } }
  await h.advance(180_000)
  const a = await h.area.pendingAnswer()
  assert.equal(a.pending!.state, 'conflict'); assert.equal(h.c.guests[101].aliases.some((x: any) => x.name === 'late'), true)
  assert.equal(h.c.guests[101].rules.length, 1, 'HyperProx\'s rule is also still there: nothing was half undone')
})

test('a step that fails because the file moved, after some steps were made, is a conflict, not a restore', async () => {
  const h = harness()
  const p = await h.area.preview(actor(), { ops: [allow443, { op: 'alias.add', level: G101, name: 'a1', cidr: '10.20.0.1' }, { op: 'alias.add', level: G101, name: 'a2', cidr: '10.20.0.2' }] })
  let n = 0
  h.c.st.hook = (m, path) => { if (m !== 'GET' && /101\/firewall/.test(path) && ++n === 3) h.c.guests[101].aliases.push({ name: 'theirs', cidr: '10.20.0.99' }) }
  const e = await refusal(h.area.apply(actor(), { previewId: p.previewId }))
  assert.equal(e.code, 'apply_conflict'); assert.equal(e.status, 409)
  assert.ok(h.c.guests[101].aliases.some((x: any) => x.name === 'theirs'), 'their alias survives')
  assert.equal((await h.area.pendingAnswer()).pending!.state, 'conflict')
  assert.equal(h.alerts.length, 1)
})

// ── LOW ─────────────────────────────────────────────────────────────────────

test('keep and the timeout racing: a keep that was waiting when the undo started is refused and records nothing', async () => {
  const h = harness()
  const { pending } = await apply(h, [allow443])
  let release!: () => void
  h.c.st.versionGate = new Promise<void>(r => { release = r })
  const keeping = h.area.keep(actor(), pending.id).then(() => null, (e: any) => e)   // waits on /version
  await h.flush()
  h.c.st.versionGate = null
  await h.advance(181_000)                                                          // the countdown ends and the server undoes
  assert.equal((await h.area.pendingAnswer()).last!.outcome, 'timed_out')
  assert.equal(h.c.guests[101].rules.length, 0, 'undone')
  const execsBefore = h.execs.length
  release()
  const e = await keeping
  assert.ok(e instanceof FwRefusal); assert.equal(e.code, 'expired'); assert.equal(e.status, 410)
  assert.equal(h.execs.length, execsBefore, 'it did not go on to switch anything off')
  const a = await h.area.pendingAnswer()
  assert.equal(a.last!.outcome, 'timed_out', 'not overwritten with "kept"'); assert.equal(a.pending, null)
})

test('a guest\'s node and type come from the cluster, not from the request', async () => {
  const h = harness()
  const wrong = { kind: 'guest', node: 'bravo', vmid: 101, type: 'qemu' }
  const p = await h.area.preview(actor(), { ops: [{ op: 'rule.add', level: wrong, rule: { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '443' } }] })
  assert.deepEqual(p.level, G101)
  await h.area.apply(actor(), { previewId: p.previewId })
  const w = h.c.writes.filter(x => /^POST/.test(x))
  assert.ok(w.length > 0); assert.ok(w.every(x => x.startsWith('POST /nodes/alpha/lxc/101/firewall/rules')), w.join('\n'))
  assert.ok(!h.c.writes.some(x => /bravo|qemu/.test(x)))
  assert.equal(h.c.guests[101].rules.length, 1)
})

test('the script guard refuses firewall paths that merely start like the allowed ones', () => {
  const ok = ['cat /etc/pve/firewall/cluster.fw', 'cp /etc/pve/firewall/101.fw "$D/orig"', 'F=/etc/pve/nodes/bravo/host.fw\n', 'mv x /etc/pve/firewall/cluster.fw.hpxtmp', 'F=/etc/pve/firewall/7.fw;', 'cat "/etc/pve/firewall/cluster.fw"']
  for (const s of ok) assert.doesNotThrow(() => assertSafeScript(s), s)
  const bad = [
    '/etc/pve/firewall/cluster.fw.bak', '/etc/pve/firewall/cluster.fw.hpxtmpx', '/etc/pve/firewall/cluster.fwx', '/etc/pve/firewall/cluster.fw/../x', '/etc/pve/firewall/cluster.fw-old', '/etc/pve/firewall/cluster.fw_1',
    '/etc/pve/firewall/101.fwx', '/etc/pve/firewall/101.fw.bak', '/etc/pve/firewall/101.fw/../../x', '/etc/pve/firewall/101.fw.hpxtmp.old', '/etc/pve/firewall/101.fw-',
    '/etc/pve/nodes/bravo/host.fwx', '/etc/pve/nodes/bravo/host.fw.bak', '/etc/pve/nodes/bravo/host.fw-old', '/etc/pve/nodes/bravo/host.fw/..', '/etc/pve/nodes/bravo/host.fw.hpxtmp2',
  ]
  for (const s of bad) assert.throws(() => assertSafeScript(`cat ${s}`), /\/etc\/pve/, s)
})

test('refusals are audited: a rate limit on apply, keep and undo, and an undo with nothing waiting', async () => {
  const h = harness()
  const e = await refusal(h.area.undo(actor(), 'abc')); assert.equal(e.code, 'no_pending')
  assert.ok(h.audits.some(a => a.d.action === 'undo' && a.d.result === 'refused:no_pending'))
  for (let i = 0; i < 19; i++) await refusal(h.area.undo(actor(), 'abc'))
  assert.equal((await refusal(h.area.undo(actor(), 'abc'))).code, 'rate_limited')
  assert.ok(h.audits.some(a => a.d.action === 'undo' && a.d.result === 'refused:rate_limited'))
  for (let i = 0; i < 20; i++) await refusal(h.area.keep(actor(), 'abc'))
  assert.equal((await refusal(h.area.keep(actor(), 'abc'))).code, 'rate_limited')
  assert.ok(h.audits.some(a => a.d.action === 'keep' && a.d.result === 'refused:rate_limited'))
  const p = await h.area.preview(actor(), { ops: [allow443] })
  for (let i = 0; i < 10; i++) await refusal(h.area.apply(actor(), { previewId: 'nope' }))
  assert.equal((await refusal(h.area.apply(actor(), { previewId: p.previewId }))).code, 'rate_limited')
  assert.ok(h.audits.some(a => a.d.action === 'apply' && a.d.result === 'refused:rate_limited'))
})

test('the overrides are audited, and the confirmation sentence lists every one in use', async () => {
  const h = harness(fakeCluster(), { exec: 'none' })
  const ctx = { adminIp: '10.20.0.60' }
  const p = await h.area.preview(actor(), { ops: [dropOn('22', { source: '10.20.0.60' })] }, ctx)
  const ticked = ['admin-ssh', 'no-undo-timer']
  const r = await h.area.apply(actor(), { previewId: p.previewId, overrides: ticked }, ctx)
  assert.deepEqual([...r.pending.overrides].sort(), [...ticked].sort())
  const done = h.audits.find(a => a.d.action === 'apply' && a.d.result === 'applied')!
  assert.deepEqual([...done.d.overrides].sort(), [...ticked].sort())
  // the refused attempt names what was ticked, too
  const h2 = harness()
  const p2 = await h2.area.preview(actor(), { ops: [dropOn('22', { source: '10.20.0.60' })] }, ctx)
  await refusal(h2.area.apply(actor(), { previewId: p2.previewId, overrides: ['hyperprox-web'] }, ctx))
  assert.deepEqual(h2.audits.find(a => a.d.result === 'refused:needs_override')!.d.overrides, ['hyperprox-web'])
  // the words of the confirmation
  setConfirmNames({ firewallPlan: (id, ov) => h2.area.planWords(id, ov) })
  const say = describeAction('POST', '/api/firewall/apply', '/api/firewall/apply', {}, { previewId: p2.previewId, overrides: ['admin-ssh', 'no-undo-timer', 'weird<id>'] })
  assert.match(say, /You are overriding: /)
  assert.match(say, /apply although it would cut off: Your computer \(10\.20\.0\.60\) reaching SSH/)
  assert.match(say, /apply without the undo that waits on the node itself/)
  assert.doesNotMatch(say, /<id>/)
  assert.doesNotMatch(describeAction('POST', '/api/firewall/apply', '/api/firewall/apply', {}, { previewId: p2.previewId }), /overriding/)
  assert.match(describeAction('POST', '/api/firewall/apply', '/api/firewall/apply', {}, { previewId: 'gone', overrides: ['admin-ssh'] }), /override admin-ssh/)
})

test('who may read what is waiting: operator and above', () => {
  assert.equal(requiredRole('GET', '/api/firewall/pending'), 'operator')
  assert.equal(requiredRole('GET', '/api/firewall/overview'), 'operator')
})


// ── Re-review: edits between steps, rollbacks by identity, ordering ─────────

test('an edit made between two steps of an apply is refused, not absorbed; the steps made stay and nothing of theirs is erased', async () => {
  const h = harness()
  const p = await h.area.preview(actor(), { ops: [allow443, { op: 'alias.add', level: G101, name: 'a1', cidr: '10.20.0.1' }, { op: 'alias.add', level: G101, name: 'a2', cidr: '10.20.0.2' }] })
  // Right after the first step, while the file is read back, somebody else adds an alias.
  let done = false
  h.c.st.hook = (m, path) => { if (!done && m === 'GET' && /101\/firewall\/rules$/.test(path) && h.c.writes.length > 0) { done = true; h.c.guests[101].aliases.push({ name: 'theirs', cidr: '10.20.0.99' }) } }
  const e = await refusal(h.area.apply(actor(), { previewId: p.previewId }))
  assert.equal(e.code, 'apply_conflict'); assert.equal(e.status, 409)
  assert.ok(h.c.guests[101].aliases.some((x: any) => x.name === 'theirs'), 'their alias survives')
  assert.ok(!h.c.guests[101].aliases.some((x: any) => x.name === 'a2'), 'the second alias was never written on top of their edit')
  assert.equal((await h.area.pendingAnswer()).pending!.state, 'conflict')
})

/** A bare fake with no digests at all: only what the identity check itself does is under test. */
function bareRules(rules: any[]) {
  const writes: string[] = []
  const pve: Pve = { async fetchStrict<T>(path: string, method = 'GET'): Promise<T> {
    if (method === 'GET') return (path.endsWith('/options') ? {} : rules.map((r, i) => ({ ...r, pos: i }))) as any
    writes.push(`${method} ${path}`); const m = /\/(\d+)(?:\?.*)?$/.exec(path)!; rules.splice(Number(m[1]), 1); return null as any
  } }
  return { pve, writes, rules }
}
const mine = { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '443', enable: 1, comment: 'web' }
const theirs = { type: 'in', action: 'DROP', proto: 'tcp', dport: '23', enable: 1, comment: 'theirs' }
const guestScope = withDigest({ ...emptyState('guest:101'), rules: [{ ...mine, pos: 0 } as any] })

test('the restore deletes a rule by what it says: someone else\'s rule that shifted it is left alone', async () => {
  const b = bareRules([theirs, mine])   // theirs was inserted on top after HyperProx's change
  await runCalls(b.pve, restoreCalls(G101 as any, guestScope, emptyState('guest:101')), G101 as any, {})
  assert.deepEqual(b.writes, ['DELETE /nodes/alpha/lxc/101/firewall/rules/1'], 'place 1, where HyperProx\'s rule now is, not place 0')
  assert.deepEqual(b.rules.map(r => r.comment), ['theirs'])
})

test('the restore stops with a conflict when the rule it must delete is not found exactly once', async () => {
  const gone = bareRules([theirs])
  await assert.rejects(runCalls(gone.pve, restoreCalls(G101 as any, guestScope, emptyState('guest:101')), G101 as any, {}), (e: any) => e instanceof StateConflict && isDigestConflict(e))
  assert.deepEqual(gone.writes, []); assert.equal(gone.rules.length, 1)
  const twice = bareRules([mine, mine])   // another identical rule appeared: which one is HyperProx's cannot be told
  await assert.rejects(runCalls(twice.pve, restoreCalls(G101 as any, guestScope, emptyState('guest:101')), G101 as any, {}), StateConflict)
  assert.deepEqual(twice.writes, []); assert.equal(twice.rules.length, 2)
})

test('an undo through the service: a rule added by someone else while the undo runs is never deleted', async () => {
  const h = harness()
  const { pending } = await apply(h, [allow443, { op: 'alias.add', level: G101, name: 'a1', cidr: '10.20.0.1' }])
  let n = 0
  // The undo's second step is preceded by an edit that puts a rule on top.
  h.c.st.hook = (m, path) => { if (m !== 'GET' && /101\/firewall/.test(path) && ++n === 2) h.c.guests[101].rules.unshift({ ...theirs }) }
  await refusal(h.area.undo(actor(), pending.id))
  assert.ok(h.c.guests[101].rules.some((r: any) => r.comment === 'theirs'), 'their rule is still there')
  h.c.st.hook = null
  const w = h.c.writes.length
  await h.advance(30_000)   // the retry meets the conflict instead of going on
  assert.equal((await h.area.pendingAnswer()).pending!.state, 'conflict'); assert.equal(h.c.writes.length, w)
  assert.ok(h.c.guests[101].rules.some((r: any) => r.comment === 'theirs'))
})

test('keep: the node\'s undo is switched off last, after the final look, and the countdown ending meanwhile does not start the server undo', async () => {
  const h = harness()
  const { pending } = await apply(h, [allow443])
  const order: string[] = []
  h.c.st.hook = (m, path) => { if (path === '/version') order.push('version') }
  h.mode.onExec = script => {
    if (!/systemctl stop/.test(script)) return
    order.push('disarm')
    h.clock.t += 181_000                              // the countdown ends while the node is being asked
    for (const t of h.live()) { t.live = false; t.fn() }
  }
  const w = h.c.writes.length
  const a = await h.area.keep(actor(), pending.id)
  assert.deepEqual(order, ['version', 'disarm']); assert.equal(a.pending, null); assert.equal(a.last!.outcome, 'kept')
  assert.equal(h.c.writes.length, w, 'the server undo did not run over a kept change'); assert.equal(h.c.guests[101].rules.length, 1)
})

test('keep: when the node cannot be asked and the countdown ended meanwhile, the change is not kept and the undo then runs', async () => {
  const h = harness(fakeCluster(), { exec: 'fail-disarm' })
  const { pending } = await apply(h, [allow443])
  h.mode.onExec = script => { if (/systemctl stop/.test(script)) { h.mode.onExec = null; h.clock.t += 181_000; for (const t of h.live()) { t.live = false; t.fn() } } }
  const e = await refusal(h.area.keep(actor(), pending.id))
  assert.equal(e.code, 'disarm_failed')
  await h.flush()
  assert.equal(h.c.guests[101].rules.length, 0, 'undone'); assert.equal((await h.area.pendingAnswer()).last!.outcome, 'timed_out')
})

test('an undo that failed half way meets the conflict check again on its retry; untouched, the retry finishes', async () => {
  for (const edit of [false, true]) {
    const h = harness()
    await apply(h, [allow443, { op: 'alias.add', level: G101, name: 'a1', cidr: '10.20.0.1' }])
    h.c.st.failWrite = (_n, m, p) => m === 'DELETE' && /aliases/.test(p)   // the undo removes the rule, then fails on the alias
    await h.advance(180_000)
    assert.equal((await h.area.pendingAnswer()).pending!.state, 'revert_failed'); assert.equal(h.c.guests[101].rules.length, 0)
    h.c.st.failWrite = null
    if (edit) h.c.guests[101].rules.push({ ...theirs })
    const w = h.c.writes.length
    await h.advance(30_000)
    const a = await h.area.pendingAnswer()
    if (edit) { assert.equal(a.pending!.state, 'conflict'); assert.equal(h.c.writes.length, w, 'no write on the retry'); assert.equal(h.c.guests[101].rules.length, 1) }
    else { assert.equal(a.pending, null); assert.equal(a.last!.outcome, 'timed_out'); assert.equal(h.c.guests[101].aliases.length, 0) }
  }
})

test('a node that cannot record the applied file is not trusted: the change is rolled back through the API and refused in plain words', async () => {
  const h = harness(fakeCluster(), { exec: 'fail-applied' })
  const p = await h.area.preview(actor(), { ops: [allow443] })
  const e = await refusal(h.area.apply(actor(), { previewId: p.previewId }))
  assert.equal(e.code, 'apply_failed'); assert.equal(e.status, 502)
  assert.match(e.message, /could not record/); assert.match(e.message, /put back/); assert.match(e.message, /read-only file system/)
  assert.equal(h.c.guests[101].rules.length, 0, 'rolled back'); assert.equal((await h.area.pendingAnswer()).pending, null)
  assert.equal(h.live().length, 0, 'no countdown'); assert.match(h.execs.at(-1)!.script, /systemctl stop/, 'the node\'s undo is switched off')
  assert.ok(h.audits.some(a => a.d.action === 'apply' && a.d.result === 'failed'))
})

test('only Proxmox\'s own digest refusal counts as a digest conflict', () => {
  assert.equal(isDigestConflict(new Error('HTTP 500 detected modified configuration - file changed by other user? Try again.')), true)
  assert.equal(isDigestConflict(new Error('HTTP 500 detected modified configuration - file changed by other user! Try again.')), true)
  assert.equal(isDigestConflict(new Error("HTTP 400 Parameter verification failed. digest: value may only be 64 characters long")), false)
  assert.equal(isDigestConflict(new Error('HTTP 500 file changed on disk, please look at the digest of your backup')), false)
  assert.equal(isDigestConflict(new Error('connect timeout')), false)
})

test('HyperProx\'s own SSH to the nodes is a hard flow: refused with every box ticked, writes nothing', async () => {
  const h = harness()
  const p = await h.area.preview(actor(), { ops: [dropOn('22', { source: '10.20.0.50' })] })
  assert.deepEqual(p.check.hard.map(f => f.id), ['hyperprox-ssh']); assert.equal(p.check.soft.length, 0)
  const e = await refusal(h.area.apply(actor(), { previewId: p.previewId, overrides: ['hyperprox-ssh', 'admin-ssh'] }))
  assert.equal(e.code, 'would_lock_out'); assert.equal(h.c.writes.length, 0)
})
