// The firewall service (lib/firewall/service.ts) against a fake cluster that behaves like Proxmox's firewall API: the
// checks before a change, the guards (token, role, one change at a time, a file that moved since the check), the
// undo (snapshot, the undo armed on the node, the countdown with fake timers, keep, undo now, failure half way, a restart
// with a change waiting), and the roles and confirmation words of every route. Nothing real is contacted; the names
// (alpha, bravo, charlie) and the 10.20.0.x addresses are made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { armScript, appliedScript, disarmScript, forceScript, fwFile } from '../src/lib/firewall/service'
import { FwRefusal, PHRASE } from '../src/lib/firewall/model'
import { needsConfirm, requiredRole } from '../src/lib/roles'
import { describeAction, setConfirmNames } from '../src/lib/confirm-text'
import { remoteRouteAllowed } from '../src/lib/clusters/context'
import { assertSafeScript } from '../src/lib/clusters/script-guard'

import { SELF, ADMIN, actor, C, G101, fakeCluster, memoryStore, harness, ffile, type H } from './firewall-fake'

const dropOn = (port: string, extra: any = {}) => ({ op: 'rule.add', level: C, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: port, ...extra } })
const allow443 = { op: 'rule.add', level: G101, rule: { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '443', comment: 'web' } }
async function refusal(p: Promise<unknown>): Promise<FwRefusal> { try { await p } catch (e: any) { assert.ok(e instanceof FwRefusal, String(e?.stack ?? e)); return e } throw new Error('expected a refusal') }
const apply = (h: H, ops: any[], extra: any = {}, a = actor()) => h.area.preview(a, { ops }).then(p => h.area.apply(a, { previewId: p.previewId, ...extra }))

// ── reading ──────────────────────────────────────────────────────────────────

test('the overview names the nodes and guests, finds HyperProx\'s own address, lists the problems with fixes, and the macros', async () => {
  const h = harness(fakeCluster({ ceph: true }))
  h.c.guests[101].rules = [{ type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '22', enable: 1 }]
  h.c.guests[102] = ffile({ options: { enable: 1 }, rules: [{ type: 'in', action: 'DROP', enable: 1 }] })
  const ov = await h.area.overview()
  assert.equal(ov.clusterName, 'demo'); assert.equal(ov.enabled, true); assert.equal(ov.ceph, true)
  assert.deepEqual(ov.nodes.map(n => [n.node, n.address, n.enabled]), [['alpha', '10.20.0.11', true], ['bravo', '10.20.0.12', true], ['charlie', '10.20.0.13', true]])
  assert.deepEqual(ov.self, { address: SELF, how: 'test' })
  assert.equal(ov.guests.find(g => g.vmid === 101)!.nicFirewall, true)
  assert.equal(ov.guests.find(g => g.vmid === 150)!.ruleCount, 1)
  const nic = ov.problems.find(p => p.code === 'guest_nic_off')!
  assert.match(nic.words, /Guest 102 \(db\).*firewall box unticked/)
  assert.deepEqual(nic.fix, { kind: 'guest_config', vmid: 102, node: 'bravo' })
  assert.equal(ov.macros[0].macro, 'SSH')
  h.c.cluster.options.enable = 0
  const off = await h.area.overview()
  assert.deepEqual(off.problems.find(p => p.code === 'cluster_off')!.fix, { kind: 'enable_cluster' })
})

test('a level answers with the words of every rule; a guest also names the datacenter aliases and groups', async () => {
  const h = harness()
  h.c.cluster.aliases = [{ name: 'office', cidr: '10.20.0.0/24' }]
  h.c.cluster.groups.web = { rules: [{ type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '443', enable: 1 }] }
  h.c.guests[101].rules = [{ type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '22', source: 'office', enable: 1 }, { type: 'group', action: 'web', enable: 1 }]
  const v = await h.area.level({ kind: 'guest', vmid: '101', node: 'alpha', type: 'lxc' })
  assert.deepEqual(v.rules.map(r => r.words), ['Allow TCP 22 from alias office (10.20.0.0/24) to this guest', 'Apply security group web'])
  assert.deepEqual(v.groupNames, ['web']); assert.equal(v.active, true); assert.ok(v.editable.includes('policy_in'))
  const dc = await h.area.level({ kind: 'cluster' })
  assert.equal(dc.groups[0].rules[0].words, 'Allow TCP 443 from anywhere to the machine it is applied to')
  assert.equal((await h.area.level({ kind: 'group', group: 'web' })).rules.length, 1)
  assert.equal((await refusal(h.area.level({ kind: 'group', group: 'nope' }))).status, 404)
  assert.equal((await refusal(h.area.level({ kind: 'guest', vmid: '999', node: 'alpha', type: 'lxc' }))).code, 'no_such_guest')
  assert.equal((await refusal(h.area.level({ kind: 'node', node: 'zulu' }))).status, 404)
})

// ── the guards ───────────────────────────────────────────────────────────────

test('an API token is refused by name, a non-admin is refused, and both are audited without touching Proxmox', async () => {
  const h = harness()
  const p = await h.area.preview(actor(), { ops: [allow443] })
  const w0 = h.c.writes.length
  for (const a of [actor({ token: 'ci' }), actor({ role: 'operator' }), actor({ role: 'viewer' })]) {
    assert.equal((await refusal(h.area.preview(a, { ops: [allow443] }))).status, 403)
    assert.equal((await refusal(h.area.apply(a, { previewId: p.previewId }))).status, 403)
    assert.equal((await refusal(h.area.keep(a, 'x'))).status, 403)
    assert.equal((await refusal(h.area.undo(a, 'x'))).status, 403)
  }
  assert.equal((await refusal(h.area.apply(actor({ token: 'ci' }), { previewId: p.previewId }))).code, 'token_forbidden')
  assert.equal(h.c.writes.length, w0)
  assert.ok(h.audits.some(a => a.d.result === 'refused:token_forbidden' && a.d.via === 'api:ci'))
  assert.ok(h.audits.some(a => a.d.result === 'refused:forbidden'))
  assert.equal(h.live().length, 0)
})

test('a check that is gone, someone else\'s, or never made is refused; and the apply never trusts a made-up plan', async () => {
  const h = harness()
  assert.equal((await refusal(h.area.apply(actor(), { previewId: 'ffffffffffffffff' }))).code, 'plan_gone')
  assert.equal((await refusal(h.area.apply(actor(), {}))).code, 'plan_gone')
  const p = await h.area.preview(actor(), { ops: [allow443] })
  assert.equal((await refusal(h.area.apply(actor({ sid: 'other' }), { previewId: p.previewId }))).code, 'plan_gone')
  h.clock.t += 601_000
  assert.equal((await refusal(h.area.apply(actor(), { previewId: p.previewId }))).code, 'plan_gone')
  assert.equal(h.c.writes.length, 0)
})

test('a hard problem is refused even with every box ticked; nothing is written', async () => {
  const h = harness()
  const p = await h.area.preview(actor(), { ops: [dropOn('8006')] })
  assert.deepEqual(p.check.hard.map(f => f.id), ['hyperprox-web'])
  const e = await refusal(h.area.apply(actor(), { previewId: p.previewId, overrides: ['hyperprox-web', 'admin-web', 'hyperprox-ssh', 'admin-ssh', 'cluster-traffic'] }))
  assert.equal(e.code, 'would_lock_out'); assert.equal(e.status, 422)
  assert.equal(h.c.writes.length, 0); assert.equal(h.execs.length, 0)
  assert.ok(h.audits.some(a => a.d.result === 'refused:would_lock_out'))
})

test('a soft problem needs its box ticked, by id, and the check is made again at apply (never the old answer)', async () => {
  const h = harness()
  const ctx = { adminIp: ADMIN }
  const p = await h.area.preview(actor(), { ops: [dropOn('22', { source: ADMIN })] }, ctx)
  assert.deepEqual(p.check.soft.map(f => f.id), ['admin-ssh'])
  assert.equal(p.check.hard.length, 0)
  const e = await refusal(h.area.apply(actor(), { previewId: p.previewId }, ctx))
  assert.equal(e.code, 'needs_override')
  assert.equal((await refusal(h.area.apply(actor(), { previewId: p.previewId, overrides: ['hyperprox-web', 'nonsense'] }, ctx))).code, 'needs_override', 'a box that is not the problem does not count')
  assert.equal(h.c.writes.length, 0)
  const ok = await h.area.apply(actor(), { previewId: p.previewId, overrides: ['admin-ssh', 'nonsense'] }, ctx)
  assert.equal(ok.pending.state, 'armed')
  assert.equal(h.c.cluster.rules.length, 1)
})

test('turning the datacenter firewall on needs the exact phrase; a wrong phrase changes nothing', async () => {
  const h = harness(); h.c.cluster.options = {}
  const p = await h.area.preview(actor(), { ops: [{ op: 'options.set', level: C, set: { enable: 1, policy_in: 'DROP' }, delete: [] }] })
  assert.equal(p.needsPhrase, true); assert.equal(p.phrase, PHRASE); assert.deepEqual(p.check.hard, [])
  for (const phrase of [undefined, '', 'Turn On The Firewall', 'turn on the firewall ']) assert.equal((await refusal(h.area.apply(actor(), { previewId: p.previewId, phrase }))).code, 'phrase_needed')
  assert.equal(h.c.writes.length, 0)
  const ok = await h.area.apply(actor(), { previewId: p.previewId, phrase: PHRASE })
  assert.equal(h.c.cluster.options.enable, 1)
  assert.ok(ok.pending.summary[0].includes('firewall on'))
})

test('only one change at a time: a second apply while one waits is a 409 that says who and when; keeping it frees the lock', async () => {
  const h = harness()
  const p2 = await h.area.preview(actor(), { ops: [{ op: 'rule.add', level: G101, rule: { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '80' } }] })
  const first = await apply(h, [allow443])
  const e = await refusal(h.area.apply(actor(), { previewId: p2.previewId }))
  assert.equal(e.code, 'busy'); assert.equal(e.status, 409)
  assert.match(e.message, /admin@example.test changed the firewall at \d\d:\d\d UTC/)
  assert.equal((e.extra.pending as any).id, first.pending.id)
  await h.area.keep(actor(), first.pending.id)
  const again = await h.area.preview(actor(), { ops: [{ op: 'rule.add', level: G101, rule: { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '80' } }] })
  assert.equal((await h.area.apply(actor(), { previewId: again.previewId })).pending.state, 'armed')
})

test('a file that moved since the check is a 409 "changed" and nothing is written', async () => {
  const h = harness()
  const p = await h.area.preview(actor(), { ops: [allow443] })
  h.c.guests[101].rules.push({ type: 'in', action: 'DROP', proto: 'udp', enable: 1 })   // someone edited it in Proxmox
  const e = await refusal(h.area.apply(actor(), { previewId: p.previewId }))
  assert.equal(e.code, 'changed'); assert.equal(e.status, 409)
  assert.equal(h.c.writes.length, 0)
})

test('a step that cannot apply (a position past the end, a missing alias) is refused when checked', async () => {
  const h = harness()
  assert.match((await refusal(h.area.preview(actor(), { ops: [{ op: 'rule.delete', level: C, pos: 4 }] }))).message, /no rule at position 4/)
  assert.equal((await refusal(h.area.preview(actor(), { ops: [{ op: 'alias.delete', level: C, name: 'ghost' }] }))).code, 'no_such_alias')
  assert.equal((await refusal(h.area.preview(actor(), { ops: [{ op: 'rule.add', level: C, rule: { type: 'group', action: 'nogroup' } }] }))).code, 'bad_input')
})

// ── apply, keep, undo ────────────────────────────────────────────────────────

test('apply: snapshot, the undo armed on the node, the change made through the API, a countdown on the server, all audited', async () => {
  const h = harness()
  const before = h.c.snapshot()
  const r = await apply(h, [allow443, { op: 'alias.add', level: G101, name: 'office', cidr: '10.20.0.0/24', comment: 'hq' }])
  const p = r.pending
  assert.equal(p.state, 'armed'); assert.equal(p.deadline - p.at, 180_000); assert.equal(p.scope, 'guest:101'); assert.equal(p.by, 'admin@example.test')
  assert.deepEqual(p.fallback, { armed: true, node: 'alpha' })
  assert.equal(h.c.guests[101].rules[0].dport, '443'); assert.equal(h.c.guests[101].aliases[0].name, 'office')
  assert.ok(h.c.writes.every(w => /\/nodes\/alpha\/lxc\/101\/firewall\//.test(w)), 'only the guest\'s own firewall was written')
  assert.ok(!h.c.writes[0].includes('pos='), 'Proxmox ignores pos on a post: a new rule always goes to the top')
  assert.equal(h.execs.length, 2)
  assert.equal(h.execs[0].node, 'alpha')
  assert.match(h.execs[0].script, /systemd-run --quiet --unit=hpx-fw-revert-[a-f0-9]{16} --on-active=240s/)
  assert.match(h.execs[0].script, /F=\/etc\/pve\/firewall\/101\.fw/)
  assert.match(h.execs[1].script, /applied\.sha/)
  assert.equal(h.live().length, 1); assert.equal(h.live()[0].at, h.clock.t + 180_000)
  const saved = h.store.raw().pending!
  assert.equal(saved.id, p.id); assert.deepEqual(saved.snapshot.rules, [], 'the snapshot is what the file was')
  assert.ok(h.audits.some(a => a.d.action === 'apply' && a.d.result === 'applied' && a.d.scope === 'guest:101' && a.d.changes.length === 2))
  const answer = await h.area.pendingAnswer()
  assert.equal(answer.pending!.id, p.id); assert.equal(answer.pending!.now, h.clock.t); assert.ok(!('snapshot' in (answer.pending as any)), 'the snapshot never leaves the server')
  assert.notDeepEqual(h.c.snapshot(), before)
})

test('apply without a login on the node still works, and says the on-node undo is not armed and why', async () => {
  for (const mode of ['none', 'fail-arm'] as const) {
    const h = harness(fakeCluster(), { exec: mode })
    const r = await apply(h, [allow443], { overrides: ['no-undo-timer'] })   // without its own override this is refused (firewall-review.test.ts)
    assert.equal(r.pending.fallback.armed, false)
    assert.match(r.pending.fallback.why!, /could not be armed/)
    assert.deepEqual(r.pending.overrides, ['no-undo-timer'])
    assert.equal(h.live().length, 1)
  }
})

test('keep: proves Proxmox answers, switches the on-node undo off, cancels the countdown, frees the lock', async () => {
  const h = harness()
  const { pending } = await apply(h, [allow443])
  const a = await h.area.keep(actor({ email: 'second@example.test' }), pending.id)
  assert.equal(a.pending, null); assert.equal(a.last!.outcome, 'kept'); assert.match(a.last!.words, /Kept by second@example.test/)
  assert.match(h.execs.at(-1)!.script, /systemctl stop "\$T\.timer"/)
  assert.equal(h.live().length, 0); assert.equal(h.store.raw().pending, null)
  assert.ok(h.c.guests[101].rules.length === 1, 'kept: the rule stays')
  await h.advance(600_000)
  assert.equal(h.c.guests[101].rules.length, 1, 'nothing reverts after a keep')
  assert.equal((await refusal(h.area.keep(actor(), pending.id))).status, 404)
})

test('keep is refused, and the undo stays, when Proxmox cannot be reached, when the node undo cannot be switched off, and after the deadline', async () => {
  const h = harness()
  const { pending } = await apply(h, [allow443])
  h.c.st.failVersion = true
  assert.equal((await refusal(h.area.keep(actor(), pending.id))).code, 'unreachable')
  h.c.st.failVersion = false; h.mode.exec = 'fail-disarm'
  const e = await refusal(h.area.keep(actor(), pending.id)); assert.equal(e.code, 'disarm_failed'); assert.equal(e.status, 502)
  assert.equal(h.live().length, 1, 'the countdown still runs'); assert.equal((await h.area.pendingAnswer()).pending!.state, 'armed')
  h.mode.exec = 'ok'; h.clock.t += 181_000
  assert.equal((await refusal(h.area.keep(actor(), pending.id))).code, 'expired')
})

test('nobody presses Keep: at the deadline the server puts back EXACTLY the old state, whatever the change touched', async () => {
  const h = harness()
  h.c.cluster.aliases = [{ name: 'office', cidr: '10.20.0.0/24' }]
  h.c.cluster.ipset.trusted = { entries: [{ cidr: '10.20.0.5' }, { cidr: '10.20.0.6', nomatch: 1 }] }
  h.c.cluster.groups.web = { rules: [{ type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '443', enable: 1 }] }
  h.c.cluster.rules = [{ type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '22', source: 'office', enable: 1, comment: 'ssh' }, { type: 'group', action: 'web', enable: 1 }]
  const before = h.c.snapshot()
  await apply(h, [
    { op: 'alias.add', level: C, name: 'extra', cidr: '10.20.0.99' }, { op: 'alias.update', level: C, name: 'office', cidr: '10.21.0.0/24', comment: 'new' }, { op: 'alias.delete', level: C, name: 'extra' },
    { op: 'ipset.entry.delete', level: C, name: 'trusted', cidr: '10.20.0.5' }, { op: 'ipset.entry.add', level: C, name: 'trusted', cidr: '10.20.0.7' }, { op: 'ipset.add', level: C, name: 'more' }, { op: 'ipset.entry.add', level: C, name: 'more', cidr: '10.20.1.0/24', comment: 'x' },
    { op: 'group.add', group: 'blk' }, { op: 'rule.add', level: { kind: 'group', group: 'blk' }, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '23' } }, { op: 'rule.add', level: { kind: 'group', group: 'web' }, rule: { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '80' } },
    { op: 'rule.update', level: C, pos: 0, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '22', source: 'office' } }, { op: 'rule.move', level: C, pos: 0, to: 1 }, { op: 'rule.add', level: C, pos: 0, rule: { type: 'in', action: 'ACCEPT', macro: 'HTTPS' } },
    { op: 'options.set', level: C, set: { policy_in: 'ACCEPT', policy_out: 'DROP' }, delete: [] },
  ], { overrides: ['admin-ssh'] })
  assert.notDeepEqual(h.c.snapshot(), before)
  await h.advance(179_000)
  assert.notDeepEqual(h.c.snapshot(), before, 'still waiting one second before the deadline')
  assert.ok(h.audits.every(a => a.d.action !== 'revert'))
  await h.advance(1_000)
  assert.deepEqual(h.c.snapshot(), before)
  const a = await h.area.pendingAnswer()
  assert.equal(a.pending, null); assert.equal(a.last!.outcome, 'timed_out'); assert.match(a.last!.words, /Nobody pressed Keep, so it was undone at \d\d:\d\d UTC/)
  assert.match(h.execs.at(-1)!.script, /systemctl stop/, 'the on-node undo is switched off after the server did it')
  assert.ok(h.audits.some(x => x.d.action === 'revert' && x.d.reason === 'timeout' && x.d.result === 'reverted'))
  assert.equal(h.store.raw().pending, null)
})

test('the same exactness for a node file and for turning the firewall on (options last on, first off)', async () => {
  const h = harness(); h.c.cluster.options = {}
  const before = h.c.snapshot()
  await apply(h, [{ op: 'options.set', level: C, set: { enable: 1, policy_in: 'DROP', policy_out: 'ACCEPT' }, delete: [] }], { phrase: PHRASE })
  await h.advance(180_000)
  assert.deepEqual(h.c.snapshot(), before)
  const h2 = harness()
  const b2 = h2.c.snapshot()
  await apply(h2, [{ op: 'rule.add', level: { kind: 'node', node: 'bravo' }, rule: { type: 'in', action: 'ACCEPT', macro: 'Ping' } }, { op: 'options.set', level: { kind: 'node', node: 'bravo' }, set: { nosmurfs: 1 }, delete: [] }])
  assert.equal(h2.execs[0].node, 'bravo'); assert.match(h2.execs[0].script, /F=\/etc\/pve\/nodes\/bravo\/host\.fw/)
  await h2.area.undo(actor(), (await h2.area.pendingAnswer()).pending!.id)
  assert.deepEqual(h2.c.snapshot(), b2)
})

test('the order of an undo: turning the firewall off is the first call, turning it on is the last', async () => {
  const h = harness()   // cluster firewall on
  await apply(h, [{ op: 'options.set', level: C, set: { enable: 0 }, delete: [] }])
  const w0 = h.c.writes.length
  await h.area.undo(actor(), (await h.area.pendingAnswer()).pending!.id)
  assert.match(h.c.writes[w0], /PUT \/cluster\/firewall\/options enable=1/, 'the snapshot has it on: options are the last write... and the only one')
  const h2 = harness(); h2.c.cluster.options = {}
  await apply(h2, [{ op: 'options.set', level: C, set: { enable: 1 }, delete: [] }, { op: 'rule.add', level: C, rule: { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '9000' } }], { phrase: PHRASE })
  const n = h2.c.writes.length
  await h2.area.undo(actor(), (await h2.area.pendingAnswer()).pending!.id)
  const back = h2.c.writes.slice(n)
  assert.match(back[0], /PUT \/cluster\/firewall\/options delete=enable/, 'the firewall is switched off first on the way back, then the rules go')
  assert.ok(back.some(x => /DELETE \/cluster\/firewall\/rules\/0/.test(x)))
})

test('undo now: the same restore, by a person, and a second undo finds nothing', async () => {
  const h = harness(); const before = h.c.snapshot()
  const { pending } = await apply(h, [allow443])
  const a = await h.area.undo(actor({ email: 'undo@example.test' }), pending.id)
  assert.equal(a.pending, null); assert.equal(a.last!.outcome, 'undone'); assert.match(a.last!.words, /Undone by undo@example.test/)
  assert.deepEqual(h.c.snapshot(), before); assert.equal(h.live().length, 0)
  assert.equal((await refusal(h.area.undo(actor(), pending.id))).status, 404)
  assert.equal((await refusal(h.area.undo(actor(), 'someotherid'))).status, 404)
})

test('a step that fails half way puts everything back at once, and says so', async () => {
  const h = harness(); const before = h.c.snapshot()
  h.c.st.failWrite = n => n === 3
  const e = await refusal(apply(h, [allow443, { op: 'alias.add', level: G101, name: 'a1', cidr: '10.20.0.1' }, { op: 'alias.add', level: G101, name: 'a2', cidr: '10.20.0.2' }, { op: 'alias.add', level: G101, name: 'a3', cidr: '10.20.0.3' }]))
  assert.equal(e.code, 'apply_failed'); assert.equal(e.status, 502); assert.match(e.message, /Everything was put back/)
  assert.deepEqual(h.c.snapshot(), before)
  assert.equal(h.live().length, 0); assert.equal((await h.area.pendingAnswer()).pending, null)
  assert.match(h.execs.at(-1)!.script, /systemctl stop/, 'the on-node undo is switched off')
  assert.equal((await h.area.pendingAnswer()).last!.outcome, 'failed')
  assert.ok(h.audits.some(a => a.d.action === 'apply' && a.d.result === 'failed'))
  h.c.st.failWrite = null
  const again = await apply(h, [allow443]); assert.equal(again.pending.state, 'armed')
})

test('when the undo itself fails it is retried every 30 seconds, up to ten times, and the lock stays until it works', async () => {
  const h = harness(); const before = h.c.snapshot()
  const { pending } = await apply(h, [allow443])
  h.c.st.failAll = true
  await h.advance(180_000)
  let a = await h.area.pendingAnswer()
  assert.equal(a.pending!.state, 'revert_failed'); assert.equal(a.pending!.tries, 1)
  assert.equal((await refusal(h.area.apply(actor(), { previewId: (await h.area.preview(actor(), { ops: [allow443] })).previewId }))).code, 'busy')
  for (let i = 0; i < 3; i++) await h.advance(30_000)
  assert.equal((await h.area.pendingAnswer()).pending!.tries, 4)
  assert.ok(h.audits.some(x => x.d.action === 'revert' && x.d.result === 'failed'))
  h.c.st.failAll = false
  await h.advance(30_000)
  a = await h.area.pendingAnswer()
  assert.equal(a.pending, null); assert.deepEqual(h.c.snapshot(), before)
  const h2 = harness(); await apply(h2, [allow443]); h2.c.st.failAll = true
  await h2.advance(180_000); for (let i = 0; i < 15; i++) await h2.advance(30_000)
  assert.equal((await h2.area.pendingAnswer()).pending!.tries, 10, 'it gives up at ten, and keeps the record')
  assert.equal(h2.live().length, 0)
  void pending
})

// ── a restart ────────────────────────────────────────────────────────────────

test('a change waiting when the server stops is armed again with the time that is left, or undone at once when the time is up', async () => {
  const store = memoryStore(), clock = { t: 1_800_000_000_000 }
  const c = fakeCluster()
  const h1 = harness(c, { store, clock }); const before = c.snapshot()
  const { pending } = await apply(h1, [allow443])
  // the server restarts 100 seconds later: a new service on the same stored file
  clock.t += 100_000
  const h2 = harness(c, { store, clock })
  assert.equal((await h2.area.pendingAnswer()).pending!.id, pending.id)
  await h2.area.resume()
  assert.equal(h2.live().length, 1); assert.equal(h2.live()[0].at, clock.t + 80_000)
  await h2.advance(79_000); assert.notDeepEqual(c.snapshot(), before)
  await h2.advance(1_000); assert.deepEqual(c.snapshot(), before)
  // and one that was down past its deadline
  const c2 = fakeCluster(), s2 = memoryStore(), k2 = { t: 1_800_000_000_000 }
  const a1 = harness(c2, { store: s2, clock: k2 }); const b2 = c2.snapshot()
  await apply(a1, [allow443]); k2.t += 400_000
  const a2 = harness(c2, { store: s2, clock: k2 })
  await a2.area.resume(); await a2.flush()
  assert.deepEqual(c2.snapshot(), b2); assert.equal((await a2.area.pendingAnswer()).pending, null)
  assert.ok(a2.audits.some(a => a.d.reason === 'startup'))
})

test('each cluster has its own service, its own pending change and its own lock', async () => {
  const mk = () => harness(fakeCluster())
  const home = mk(), remote = mk()
  await apply(home, [allow443])
  assert.ok((await home.area.pendingAnswer()).pending)
  assert.equal((await remote.area.pendingAnswer()).pending, null)
  assert.equal((await apply(remote, [allow443])).pending.state, 'armed', 'the remote is not blocked by the home change')
  const { firewallArea, setFirewallArea } = await import('../src/lib/firewall')
  const { clusterContext } = await import('../src/lib/clusters/context')
  setFirewallArea('home', home.area); setFirewallArea('cr1', remote.area)
  assert.equal(firewallArea(), home.area)
  assert.equal(clusterContext.run({ id: 'cr1', kind: 'remote' }, () => firewallArea()), remote.area)
  setFirewallArea('home', null); setFirewallArea('cr1', null)
})

// ── the scripts, the roles, the words ────────────────────────────────────────

test('the scripts sent to a node are fixed text, name only the three firewall files, and pass the remote-cluster script guard', () => {
  const tok = 'a1b2c3d4e5f60718'
  for (const scope of ['cluster', 'node:bravo', 'guest:101'] as const) {
    for (const s of [armScript(tok, scope, 240), appliedScript(tok, scope), disarmScript(tok)]) assert.doesNotThrow(() => assertSafeScript(s), `${scope}`)
    assert.match(armScript(tok, scope, 240), new RegExp(fwFile(scope).replace(/[./]/g, '\\$&')))
  }
  assert.equal(fwFile('cluster'), '/etc/pve/firewall/cluster.fw'); assert.equal(fwFile('guest:101'), '/etc/pve/firewall/101.fw'); assert.equal(fwFile('node:bravo'), '/etc/pve/nodes/bravo/host.fw')
  assert.throws(() => armScript('nothex', 'cluster', 240)); assert.throws(() => armScript(tok, 'node:../x' as any, 240)); assert.throws(() => armScript(tok, 'guest:1;rm' as any, 240)); assert.throws(() => disarmScript('x; rm -rf /'))
  assert.throws(() => assertSafeScript('cat /etc/pve/firewall/other.fw'), /\/etc\/pve/)
  assert.throws(() => assertSafeScript('cat /etc/pve/nodes/x/qemu-server/100.conf'), /\/etc\/pve/)
  assert.doesNotMatch(armScript(tok, 'cluster', 240), /corosync|pve-cluster|pmxcfs/)
  assert.match(armScript(tok, 'cluster', 240), /exit 0|restore\.sh/)
})

test('roles: reading is operator, what is waiting is operator too, checking and every change are admin, and the three changes are confirmed', () => {
  for (const p of ['/api/firewall/overview', '/api/firewall/level']) assert.equal(requiredRole('GET', p), 'operator', p)
  assert.equal(requiredRole('GET', '/api/firewall/pending'), 'operator')
  const writes: Array<[string, string]> = [['POST', '/api/firewall/preview'], ['POST', '/api/firewall/apply'], ['POST', '/api/firewall/pending/abc123/keep'], ['POST', '/api/firewall/pending/abc123/undo']]
  for (const [m, p] of writes) assert.equal(requiredRole(m, p), 'admin', p)
  for (const [m, p] of writes.slice(1)) assert.equal(needsConfirm(m, p), true, `${p} is confirmed`)
  assert.equal(needsConfirm('POST', '/api/firewall/preview'), false)
  assert.equal(needsConfirm('GET', '/api/firewall/overview'), false)
  assert.equal(needsConfirm('POST', '/api/firewall/pending/abc/other'), false)
})

test('every route works for a remote cluster, and nothing else under /api/firewall does', () => {
  for (const p of ['/api/firewall/overview', '/api/firewall/level', '/api/firewall/pending']) assert.equal(remoteRouteAllowed('GET', p), true, p)
  for (const p of ['/api/firewall/preview', '/api/firewall/apply', '/api/firewall/pending/abc123/keep', '/api/firewall/pending/abc123/undo']) assert.equal(remoteRouteAllowed('POST', p), true, p)
  assert.equal(remoteRouteAllowed('POST', '/api/firewall/overview'), false); assert.equal(remoteRouteAllowed('DELETE', '/api/firewall/pending/abc'), false); assert.equal(remoteRouteAllowed('GET', '/api/firewall/other'), false)
})

test('the confirmation words: the apply sentence comes from the checked plan the server holds, never from the request', async () => {
  const h = harness()
  setConfirmNames({ firewallPlan: id => h.area.planWords(id) })
  const say = (p: string, b: any = {}) => describeAction('POST', p, p, {}, b)
  const pv = await h.area.preview(actor(), { ops: [allow443, { op: 'rule.add', level: G101, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '23' } }] })
  assert.equal(say('/api/firewall/apply', { previewId: pv.previewId, lines: ['<script>'] }),
    'Apply to the firewall of guest 101: Add to guest 101: Allow TCP 443 from anywhere to this guest (at the top); Add to guest 101: Block TCP 23 from anywhere to this guest (at the top)? It is undone on its own in 3 minutes unless you press Keep.')
  h.c.cluster.options = {}
  const en = await h.area.preview(actor(), { ops: [{ op: 'options.set', level: C, set: { enable: 1 }, delete: [] }] })
  assert.match(say('/api/firewall/apply', { previewId: en.previewId }), /^Apply to the datacenter firewall: On the datacenter, set firewall on\? This turns the datacenter firewall on\. It is undone/)
  assert.equal(say('/api/firewall/apply', { previewId: 'unknown' }), 'Apply the firewall change you checked? It is undone on its own in 3 minutes unless you press Keep.')
  assert.equal(say('/api/firewall/pending/abc/keep'), 'Keep the firewall change? The automatic undo is cancelled.')
  assert.equal(say('/api/firewall/pending/abc/undo'), 'Undo the firewall change now? The rules go back to how they were before it.')
  setConfirmNames({ firewallPlan: undefined })
})

// ── found by running it against a real node ──────────────────────────────────

test('real Proxmox: a posted rule always goes to the top, so a rule added at place N is moved there, and rules come back in their old order', async () => {
  const h = harness()
  h.c.guests[101].rules = ['a', 'b', 'c'].map(x => ({ type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '80', comment: x, enable: 1 }))
  await apply(h, [{ op: 'rule.add', level: G101, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '81', comment: 'n', enable: 1 }, pos: 2 }, { op: 'rule.move', level: G101, pos: 0, to: 3 }, { op: 'rule.move', level: G101, pos: 3, to: 0 }])
  assert.deepEqual(h.c.guests[101].rules.map(r => r.comment), ['a', 'b', 'n', 'c'])
  await h.area.undo(actor(), (await h.area.pendingAnswer()).pending!.id)
  assert.deepEqual(h.c.guests[101].rules.map(r => r.comment), ['a', 'b', 'c'])
})

test('a revert that stops half way tells the node-side undo to put the original back (it would leave a half-reverted file alone)', async () => {
  const h = harness()
  const p = await apply(h, [allow443])
  h.c.st.failAll = true
  await refusal(h.area.undo(actor(), p.pending.id))
  assert.ok(h.execs.some(e => e.script === forceScript(p.pending.fallback.token ?? '0000000000000000') || /rm -f "\$D\/applied.sha"/.test(e.script)))
})

// ── finding HyperProx's own guest (review 12-21) ─────────────────────────────

const G150 = { kind: 'guest', node: 'alpha', vmid: 150, type: 'lxc' }
const dhcp150 = (h: H) => { h.c.meta.find(g => g.vmid === 150)!.config = { net0: 'name=eth0,bridge=vmbr0,hwaddr=BC:24:11:00:01:50,ip=dhcp,firewall=1' } }
/** Guest 150 lets the admin reach HyperProx on 443 only; a change that drops it is a soft problem, but only when the guest is known. */
const drop443FromAdmin = { op: 'rule.add', level: G150, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '443', source: ADMIN } }

test('a DHCP HyperProx guest whose address cannot be read: checking and applying refuse, nothing is written', async () => {
  const h = harness(); dhcp150(h)
  const ctx = { adminIp: ADMIN }
  const e = await refusal(h.area.preview(actor(), { ops: [drop443FromAdmin] }, ctx))
  assert.equal(e.code, 'cluster_unreadable'); assert.equal(e.status, 503)
  assert.match(e.message, /could not tell which guest it runs in/); assert.match(e.message, /150/)
  assert.equal(h.c.writes.length, 0)
  // The pages still open (they never needed HyperProx's guest).
  assert.equal((await h.area.overview()).guests.length, 3)
})

test('a DHCP HyperProx guest is found by the address it really has, or by its MAC, and its firewall is checked', async () => {
  const ctx = { adminIp: ADMIN }
  const byLive = harness(); dhcp150(byLive); byLive.c.st.live[150] = [SELF]
  const p = await byLive.area.preview(actor(), { ops: [drop443FromAdmin] }, ctx)
  assert.deepEqual(p.check.soft.map(f => f.id), ['hyperprox-guest-web'])
  assert.equal((await refusal(byLive.area.apply(actor(), { previewId: p.previewId }, ctx))).code, 'needs_override')
  assert.equal(byLive.c.writes.length, 0)
  const byMac = harness(fakeCluster(), { identity: { macs: ['bc:24:11:00:01:50'], hostname: null } }); dhcp150(byMac)
  const q = await byMac.area.preview(actor(), { ops: [drop443FromAdmin] }, ctx)
  assert.deepEqual(q.check.soft.map(f => f.id), ['hyperprox-guest-web'])
  // A guest that is not running cannot be HyperProx, so it does not stand in the way.
  const stopped = harness(); dhcp150(stopped); stopped.c.meta.find(g => g.vmid === 150)!.status = 'stopped'
  for (const g of stopped.c.meta) if (g.vmid !== 150) g.status = g.status ?? 'running'
  stopped.c.meta.find(g => g.vmid === 102)!.status = 'stopped'
  assert.ok((await stopped.area.preview(actor(), { ops: [dropOn('9999')] }, ctx)).previewId)
})

test('a guest list that times out: checking and applying refuse in strict mode, nothing is written', async () => {
  const h = harness()
  const p = await h.area.preview(actor(), { ops: [dropOn('9999')] })
  h.c.st.failGuests = true
  const e = await refusal(h.area.preview(actor(), { ops: [dropOn('9999')] }))
  assert.equal(e.code, 'cluster_unreadable'); assert.match(e.message, /list of guests/)
  assert.equal((await refusal(h.area.apply(actor(), { previewId: p.previewId }))).code, 'cluster_unreadable')
  assert.equal(h.c.writes.length, 0); assert.equal(h.execs.length, 0)
})

test('behind a reverse proxy, a rule that drops the proxy on the port HyperProx listens on is refused', async () => {
  const h = harness()
  const PROXY = '10.20.0.70'
  h.c.guests[150].rules = [{ type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '3000', enable: 1 }, { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '443', enable: 1 }]
  const ctx = { adminIp: ADMIN, webPort: 443, proxyIp: PROXY, listenPort: 3000 }
  const op = { op: 'rule.add', level: G150, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '3000', source: PROXY } }
  const p = await h.area.preview(actor(), { ops: [op] }, ctx)
  assert.deepEqual(p.check.soft.map(f => f.id), ['hyperprox-guest-proxy'])
  assert.match(p.check.soft[0].words, /10\.20\.0\.70.*port 3000/)
  const e = await refusal(h.area.apply(actor(), { previewId: p.previewId }, ctx))
  assert.equal(e.code, 'needs_override'); assert.equal(h.c.writes.length, 0)
  // Without the proxy hop the same rule touches nothing the check knows about.
  assert.equal((await h.area.preview(actor(), { ops: [op] }, { adminIp: ADMIN })).check.soft.length, 0)
})

test('ctxOf: a forwarded request names the hop and the real listen port; a direct one does not', async () => {
  const { ctxOf } = await import('../src/routes/firewall')
  const req = (o: any) => ({ headers: {}, ip: o.ip, socket: { remoteAddress: o.peer, localPort: o.port }, ...o.extra }) as any
  assert.deepEqual(ctxOf(req({ ip: ADMIN, peer: ADMIN, port: 3000 })), { adminIp: ADMIN, webPort: 443 })
  assert.deepEqual(ctxOf(req({ ip: ADMIN, peer: '::ffff:10.20.0.70', port: 3000 })), { adminIp: ADMIN, webPort: 443, proxyIp: '10.20.0.70', listenPort: 3000 })
  assert.deepEqual(ctxOf(req({ ip: '10.20.0.70', peer: '10.20.0.70', port: 3000, extra: { headers: { 'x-forwarded-for': ADMIN, 'x-forwarded-proto': 'https' } } })), { adminIp: '10.20.0.70', webPort: 443, proxyIp: '10.20.0.70', listenPort: 3000 })
})
