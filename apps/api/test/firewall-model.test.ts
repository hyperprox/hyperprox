// The firewall model and the lock-out check (lib/firewall): the checks on what a page sends, the change language
// (applyOps works the way Proxmox does), the plain-English words, and the simulator. Nothing real is contacted; the
// names (alpha, bravo, charlie) and the 10.20.0.x addresses are made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyOps, cleanOps, describeOp, describeRule, emptyState, withDigest, type Level, type Rule, type ScopeState } from '../src/lib/firewall/model'
import { simulate, worldWith, type NodeInfo, type World } from '../src/lib/firewall/simulate'

const C: Level = { kind: 'cluster' }
const rule = (o: Partial<Rule> & Pick<Rule, 'action'>): any => ({ type: 'in', enable: 1, ...o })
const st = (scope: ScopeState['scope'], o: Partial<ScopeState> = {}): ScopeState => withDigest({ ...emptyState(scope), ...o })
const rs = (...r: any[]): Rule[] => r.map((x, i) => ({ type: 'in', enable: 1, ...x, pos: i }))

// ── what a page sends ────────────────────────────────────────────────────────

test('a change is checked strictly: names, addresses, ports, comments, how many steps, and one file only', () => {
  const bad = (ops: any, re: RegExp) => assert.throws(() => cleanOps(ops), re)
  bad([], /nothing to check/)
  bad('x', /nothing to check/)
  bad(Array.from({ length: 21 }, () => ({ op: 'rule.delete', level: C, pos: 0 })), /at most 20/)
  bad([{ op: 'nope', level: C }], /not one HyperProx makes/)
  bad([{ op: 'rule.add', level: C, rule: { type: 'in', action: 'ALLOW' } }], /ACCEPT/)
  bad([{ op: 'rule.add', level: C, rule: { type: 'in', action: 'ACCEPT', source: '10.20.0.1;rm' } }], /from address/)
  bad([{ op: 'rule.add', level: C, rule: { type: 'in', action: 'ACCEPT', dport: '22' } }], /needs a protocol/)
  bad([{ op: 'rule.add', level: C, rule: { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '22 && x' } }], /destination port/)
  bad([{ op: 'rule.add', level: C, rule: { type: 'in', action: 'ACCEPT', proto: 'Bad Proto' } }], /protocol/)
  bad([{ op: 'rule.add', level: C, rule: { type: 'in', action: 'ACCEPT', iface: 'a b' } }], /interface/)
  bad([{ op: 'rule.add', level: C, rule: { type: 'in', action: 'ACCEPT', comment: 'a\nb' } }], /comment/)
  bad([{ op: 'rule.add', level: C, rule: { type: 'in', action: 'ACCEPT', log: 'loud' } }], /log level/)
  bad([{ op: 'rule.add', level: C, rule: { type: 'group', action: 'nogroup' } }], /no security group/)
  bad([{ op: 'rule.add', level: { kind: 'group', group: 'web' }, rule: { type: 'group', action: 'web' } }, { op: 'group.add', group: 'web' }], /cannot use another/)
  bad([{ op: 'options.set', level: C, set: { enable: 2 } }], /on \(1\) or off/)
  bad([{ op: 'options.set', level: C, set: { log_ratelimit: 'x' } }], /not a setting/)
  bad([{ op: 'options.set', level: C, set: { policy_in: 'MAYBE' } }], /ACCEPT, DROP/)
  bad([{ op: 'options.set', level: { kind: 'node', node: 'alpha' }, set: { policy_in: 'DROP' } }], /not a setting/)
  bad([{ op: 'alias.add', level: C, name: '1bad', cidr: '10.20.0.0/24' }], /alias name/)
  bad([{ op: 'alias.add', level: C, name: 'office', cidr: '10.20.0.0/33' }], /IPv4 or IPv6/)
  bad([{ op: 'alias.add', level: { kind: 'node', node: 'alpha' }, name: 'office', cidr: '10.20.0.0/24' }], /datacenter or to a guest/)
  bad([{ op: 'rule.add', level: C, rule: { type: 'in', action: 'ACCEPT' } }, { op: 'rule.add', level: { kind: 'node', node: 'alpha' }, rule: { type: 'in', action: 'ACCEPT' } }], /one firewall file/)
  bad([{ op: 'rule.add', level: { kind: 'guest', node: 'alpha', vmid: 5, type: 'lxc' }, rule: { type: 'in', action: 'ACCEPT' } }], /guest number/)
  bad([{ op: 'rule.add', level: { kind: 'guest', node: '../x', vmid: 101, type: 'lxc' }, rule: { type: 'in', action: 'ACCEPT' } }], /node name/)
  const ok = cleanOps([{ op: 'group.add', group: 'web' }, { op: 'rule.add', level: C, rule: { type: 'group', action: 'web', enable: 1, junk: 'x' } }, { op: 'rule.add', level: { kind: 'group', group: 'web' }, rule: { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '443', comment: 'https' } }])
  assert.equal(ok.scope, 'cluster')
  assert.deepEqual(Object.keys((ok.ops[1] as any).rule).sort(), ['action', 'enable', 'type'], 'only known fields survive')
  assert.equal(cleanOps([{ op: 'rule.add', level: { kind: 'guest', node: 'alpha', vmid: 101, type: 'lxc' }, rule: { type: 'in', action: 'DROP' } }]).scope, 'guest:101')
})

// ── the change language ──────────────────────────────────────────────────────

test('applyOps works the way Proxmox does: a rule goes to the top unless told, positions follow earlier steps, a move takes it out then puts it back', () => {
  const base = st('cluster', { rules: rs({ action: 'ACCEPT', dport: '22', proto: 'tcp' }, { action: 'DROP', proto: 'udp' }) })
  const run = (raw: any[], s = base) => applyOps(s, cleanOps(raw).ops)
  let s = run([{ op: 'rule.add', level: C, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '80' } }])
  assert.deepEqual(s.rules.map(r => [r.pos, r.dport ?? r.proto]), [[0, '80'], [1, '22'], [2, 'udp']])
  s = run([{ op: 'rule.add', level: C, pos: 2, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '81' } }])
  assert.deepEqual(s.rules.map(r => r.dport ?? r.proto), ['22', 'udp', '81'])
  s = run([{ op: 'rule.move', level: C, pos: 0, to: 1 }, { op: 'rule.delete', level: C, pos: 0 }])
  assert.deepEqual(s.rules.map(r => r.dport ?? r.proto), ['22'], 'move then delete: the second step sees the list after the first')
  s = run([{ op: 'rule.update', level: C, pos: 1, rule: { type: 'in', action: 'ACCEPT', enable: 0 } }])
  assert.equal(s.rules[1].enable, 0)
  assert.throws(() => run([{ op: 'rule.delete', level: C, pos: 5 }]), /no rule at position 5/)
  assert.throws(() => run([{ op: 'rule.add', level: C, pos: 9, rule: { type: 'in', action: 'DROP' } }]), /past the end/)
  assert.notEqual(s.digest, base.digest)
  assert.equal(base.rules.length, 2, 'the original is never changed')
})

test('applyOps: aliases, IP sets with entries, security groups and options', () => {
  let s = emptyState('cluster')
  const run = (raw: any[]) => { s = applyOps(s, cleanOps(raw).ops) }
  run([{ op: 'alias.add', level: C, name: 'office', cidr: '10.20.0.0/24', comment: 'hq' }, { op: 'ipset.add', level: C, name: 'trusted' }, { op: 'ipset.entry.add', level: C, name: 'trusted', cidr: '10.20.0.5' }, { op: 'ipset.entry.add', level: C, name: 'trusted', cidr: '10.20.0.6', nomatch: true }])
  assert.deepEqual(s.aliases, [{ name: 'office', cidr: '10.20.0.0/24', comment: 'hq' }])
  assert.deepEqual(s.ipsets[0].entries, [{ cidr: '10.20.0.5' }, { cidr: '10.20.0.6', nomatch: true }])
  assert.throws(() => run([{ op: 'alias.add', level: C, name: 'OFFICE', cidr: '10.0.0.1' }]), /already an alias/)
  assert.throws(() => run([{ op: 'ipset.entry.add', level: C, name: 'trusted', cidr: '10.20.0.5' }]), /already in/)
  run([{ op: 'alias.update', level: C, name: 'office', comment: '' }, { op: 'ipset.entry.delete', level: C, name: 'trusted', cidr: '10.20.0.5' }])
  assert.equal(s.aliases[0].comment, undefined)
  run([{ op: 'group.add', group: 'web' }, { op: 'rule.add', level: { kind: 'group', group: 'web' }, rule: { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '443' } }, { op: 'rule.add', level: C, rule: { type: 'group', action: 'web' } }])
  assert.equal(s.groups[0].rules.length, 1)
  assert.throws(() => run([{ op: 'group.delete', group: 'web' }]), /still use the security group/)
  run([{ op: 'rule.delete', level: C, pos: 0 }, { op: 'group.delete', group: 'web' }])
  assert.equal(s.groups.length, 0)
  run([{ op: 'options.set', level: C, set: { enable: 1, policy_in: 'DROP' }, delete: [] }])
  run([{ op: 'options.set', level: C, set: { policy_out: 'ACCEPT' }, delete: ['policy_in'] }])
  assert.deepEqual(s.options, { enable: 1, policy_out: 'ACCEPT' })
  const a = withDigest({ ...s }), b = applyOps(a, cleanOps([{ op: 'ipset.add', level: C, name: 'zzz' }, { op: 'ipset.add', level: C, name: 'aaa' }]).ops)
  const c = applyOps(a, cleanOps([{ op: 'ipset.add', level: C, name: 'aaa' }, { op: 'ipset.add', level: C, name: 'zzz' }]).ops)
  assert.equal(b.digest, c.digest, 'the digest ignores the order of sets (Proxmox lists them in its own order)')
})

test('words: a rule reads as a sentence, with aliases, IP sets, macros, off rules, interfaces and direction', () => {
  const n = { aliases: [{ name: 'office', cidr: '10.20.0.0/24' }] }
  assert.equal(describeRule({ type: 'in', action: 'ACCEPT', enable: 1, proto: 'tcp', dport: '443' }, 'guest'), 'Allow TCP 443 from anywhere to this guest')
  assert.equal(describeRule({ type: 'in', action: 'DROP', enable: 1, proto: 'tcp', dport: '22', source: '10.20.0.0/24' }, 'cluster'), 'Block TCP 22 from 10.20.0.0/24 to every node')
  assert.equal(describeRule({ type: 'in', action: 'REJECT', enable: 1, proto: 'tcp', dport: '22', source: 'office' }, 'node', n), 'Refuse TCP 22 from alias office (10.20.0.0/24) to this node')
  assert.equal(describeRule({ type: 'group', action: 'web', enable: 1 }, 'cluster'), 'Apply security group web')
  assert.equal(describeRule({ type: 'in', action: 'ACCEPT', enable: 1, macro: 'HTTPS' }, 'guest'), 'Allow HTTPS (TCP 443) from anywhere to this guest')
  assert.equal(describeRule({ type: 'in', action: 'ACCEPT', enable: 0, macro: 'Ceph', source: '+trusted' }, 'cluster'), '(off) Allow Ceph (TCP 3300,6789,6800-7300) from IP set trusted to every node')
  assert.equal(describeRule({ type: 'out', action: 'DROP', enable: 1, proto: 'udp', dport: '53', iface: 'net0' }, 'guest'), 'Block UDP 53 from this guest to anywhere on net0')
  assert.equal(describeRule({ type: 'in', action: 'ACCEPT', enable: 1, macro: 'Weird' }, 'guest'), 'Allow the Weird macro from anywhere to this guest')
  assert.equal(describeRule({ type: 'in', action: 'ACCEPT', enable: 1 }, 'guest', {}), 'Allow all traffic from anywhere to this guest')
  const before = st('cluster', { rules: rs({ action: 'DROP', proto: 'tcp', dport: '8006' }) })
  assert.match(describeOp({ op: 'rule.delete', level: C, pos: 0 }, before), /^Remove from the datacenter: Block TCP 8006 from anywhere to every node$/)
  assert.match(describeOp({ op: 'options.set', level: C, set: { enable: 1 }, delete: [] }, before), /set firewall on/)
})

// ── the lock-out check ───────────────────────────────────────────────────────

const nodes: NodeInfo[] = ['alpha', 'bravo', 'charlie'].map((n, i) => ({ node: n, address: `10.20.0.1${i + 1}`, online: true, netCidr: '10.20.0.0/24', iface: 'vmbr0', tailscale: null }))
const SELF = '10.20.0.50', ADMIN = '10.20.0.60'
function world(o: { cluster?: Partial<ScopeState>; hosts?: Record<string, Partial<ScopeState>>; nodes?: NodeInfo[]; ceph?: boolean; self?: string | null; admin?: string | null; guests?: World['guests']; hpxGuest?: number | null } = {}): World {
  const ns = o.nodes ?? nodes
  return {
    cluster: st('cluster', { options: { enable: 1 }, ...o.cluster }), nodes: ns,
    hosts: Object.fromEntries(ns.map(n => [n.node, st(`node:${n.node}`, o.hosts?.[n.node] ?? {})])),
    guests: o.guests ?? {}, self: o.self === undefined ? SELF : o.self, admin: o.admin === undefined ? ADMIN : o.admin, ceph: !!o.ceph, hpxGuest: o.hpxGuest ?? null, webPort: 443,
  }
}
const check = (w: World, raw: any[], scope: ScopeState = w.cluster) => simulate(w, worldWith(w, applyOps(scope, cleanOps(raw).ops)))
const addDrop = (dport: string, extra: any = {}) => ({ op: 'rule.add', level: C, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport, ...extra } })
const flow = (r: ReturnType<typeof simulate>, id: string) => r.flows.find(f => f.id === id)!

test('a datacenter policy of DROP with no rules still lets the local network reach the web page and SSH (the built-in allowance)', () => {
  const w = world({ cluster: { options: { enable: 1, policy_in: 'DROP' } } })
  const r = simulate(w, w)
  assert.equal(flow(r, 'hyperprox-web').after, 'allow')
  assert.match(flow(r, 'hyperprox-web').because, /built in/)
  assert.equal(flow(r, 'cluster-traffic').after, 'allow')
  assert.ok(r.ok)
})

test('a DROP rule on 8006 written before the built-ins cuts HyperProx off: a hard problem, with the rule named', () => {
  const w = world()
  const r = check(w, [addDrop('8006')])
  assert.equal(r.ok, false)
  assert.deepEqual(r.hard.map(f => f.id), ['hyperprox-web'])
  assert.deepEqual(r.soft.map(f => f.id).sort(), ['admin-web'])
  assert.match(r.hard[0].because, /datacenter rule 1: block TCP 8006/)
  assert.equal(r.hard[0].before, 'allow')
  assert.equal(r.hard[0].after, 'block')
})

test('a rule only for another address leaves the flows alone; one for a range or an alias that covers HyperProx does not', () => {
  const w = world({ cluster: { options: { enable: 1 }, aliases: [{ name: 'office', cidr: '10.20.0.0/24' }, { name: 'elsewhere', cidr: '10.30.0.0/24' }] } })
  assert.ok(check(w, [addDrop('8006', { source: '10.30.0.0/24' })]).ok)
  assert.ok(check(w, [addDrop('8006', { source: 'elsewhere' })]).ok)
  assert.deepEqual(check(w, [addDrop('8006', { source: 'office' })]).hard.map(f => f.id), ['hyperprox-web'])
  assert.deepEqual(check(w, [addDrop('8006', { source: '10.20.0.40-10.20.0.60' })]).hard.map(f => f.id), ['hyperprox-web'])
  assert.deepEqual(check(w, [addDrop('8000:8010')]).hard.map(f => f.id), ['hyperprox-web'], 'a port range covers 8006')
  assert.ok(check(w, [addDrop('9000:9100')]).ok)
  assert.deepEqual(check(w, [addDrop('8006', { proto: 'udp' })]).hard, [], 'a UDP rule is not TCP 8006')
})

test('IP sets with a nomatch entry, and "unsure" for what cannot be known', () => {
  const sets = [{ name: 'blocked', entries: [{ cidr: '10.20.0.0/24' }, { cidr: '10.20.0.50', nomatch: true }] }]
  const w = world({ cluster: { options: { enable: 1 }, ipsets: sets } })
  const r = check(w, [addDrop('8006', { source: '+blocked' })])
  assert.deepEqual(r.hard, [], 'HyperProx is excluded by the nomatch entry')
  assert.deepEqual(r.soft.map(f => f.id), ['admin-web'], 'the admin address is in the set and not excluded')
  const u = check(w, [addDrop('8006', { source: '+nosuchset' })])
  assert.deepEqual(u.hard.map(f => f.id), ['hyperprox-web'])
  assert.equal(u.hard[0].after, 'unsure', 'a set that cannot be read is unsure, and unsure counts as a problem')
  const s = check(w, [addDrop('8006', { sport: '1000' })])
  assert.equal(flow(s, 'hyperprox-web').after, 'unsure', 'a source port nobody knows is maybe')
  const i = check(w, [addDrop('8006', { iface: 'vmbr9' })])
  assert.equal(flow(i, 'hyperprox-web').after, 'allow', 'the node answers on vmbr0, which is not vmbr9')
  const j = check(w, [addDrop('8006', { iface: 'vmbr0' })])
  assert.equal(flow(j, 'hyperprox-web').after, 'block')
})

test('macros and security groups count: a group that blocks SSH from everywhere is a hard problem for HyperProx and a soft one for the admin; a macro for HTTPS does not touch 8006', () => {
  const w = world()
  const r = check(w, [{ op: 'group.add', group: 'locked' }, { op: 'rule.add', level: { kind: 'group', group: 'locked' }, rule: { type: 'in', action: 'DROP', macro: 'SSH' } }, { op: 'rule.add', level: C, rule: { type: 'group', action: 'locked' } }])
  assert.deepEqual(r.soft.map(f => f.id), ['admin-ssh'])
  assert.deepEqual(r.hard.map(f => f.id), ['hyperprox-ssh'], 'HyperProx\'s own SSH is hard')
  assert.match(flow(r, 'hyperprox-ssh').because, /security group locked/)
  assert.ok(check(w, [{ op: 'rule.add', level: C, rule: { type: 'in', action: 'DROP', macro: 'HTTPS' } }]).ok)
  assert.equal(flow(check(w, [{ op: 'rule.add', level: C, rule: { type: 'in', action: 'DROP', macro: 'Mystery' } }]), 'hyperprox-web').after, 'unsure')
})

test('an ACCEPT above the DROP keeps the flow; the order matters; a disabled rule counts for nothing', () => {
  const w = world({ cluster: { options: { enable: 1 }, rules: rs({ action: 'ACCEPT', proto: 'tcp', dport: '8006', source: SELF }) } })
  const after = check(w, [{ op: 'rule.add', level: C, pos: 1, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '8006' } }])
  assert.deepEqual(after.hard, [], 'the allow for HyperProx is first')
  assert.deepEqual(check(w, [{ op: 'rule.add', level: C, pos: 0, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '8006' } }]).hard.map(f => f.id), ['hyperprox-web'])
  assert.deepEqual(check(w, [addDrop('8006', { enable: 0 })]).hard, [])
})

test('turning the datacenter firewall on is checked against the policy that would then apply; off means everything is allowed', () => {
  const off = world({ cluster: { options: {}, rules: rs({ action: 'DROP', proto: 'tcp', dport: '8006' }) } })
  assert.ok(simulate(off, off).flows.every(f => f.before === 'allow'), 'the firewall is off: nothing is blocked yet')
  const on = check(off, [{ op: 'options.set', level: C, set: { enable: 1 }, delete: [] }])
  assert.deepEqual(on.hard.map(f => f.id), ['hyperprox-web'], 'turning it on would apply the rule that blocks 8006')
  const clean = world({ cluster: { options: {} } })
  assert.ok(check(clean, [{ op: 'options.set', level: C, set: { enable: 1, policy_in: 'DROP' }, delete: [] }]).ok, 'a plain policy keeps the management allowance')
  const blocked = world({ cluster: { options: {}, aliases: [{ name: 'local_network', cidr: '10.99.0.0/24' }] } })
  assert.deepEqual(check(blocked, [{ op: 'options.set', level: C, set: { enable: 1 }, delete: [] }]).hard.map(f => f.id), ['hyperprox-web', 'hyperprox-ssh'], 'a local_network alias that excludes HyperProx leaves no built-in allowance')
  const mgmt = world({ cluster: { options: {}, ipsets: [{ name: 'management', entries: [{ cidr: '10.20.0.50' }] }] } })
  assert.deepEqual(check(mgmt, [{ op: 'options.set', level: C, set: { enable: 1 }, delete: [] }]).hard, [], 'the management IP set with HyperProx in it is enough')
})

test('a node that switches its own firewall off or a host rule on one node is checked on that node only', () => {
  const w = world()
  const bravo = w.hosts.bravo
  const r = check(w, [{ op: 'rule.add', level: { kind: 'node', node: 'bravo' }, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '8006' } }], bravo)
  assert.deepEqual(r.hard.map(f => f.id), ['hyperprox-web'])
  assert.match(r.hard[0].because, /on bravo: bravo's own rule 1/)
  const off = check(w, [{ op: 'options.set', level: { kind: 'node', node: 'bravo' }, set: { enable: 0 }, delete: [] }], bravo)
  assert.ok(off.ok, 'a switched-off node firewall allows everything')
})

test('cluster traffic: user rules come before the built-in allowance, so a rule that drops 5405 is caught, in or out', () => {
  const w = world({ cluster: { options: { enable: 1, policy_in: 'DROP' } } })
  for (const type of ['in', 'out']) {
    const r = check(w, [{ op: 'rule.add', level: C, rule: { type, action: 'DROP', proto: 'udp', dport: '5405:5412' } }])
    assert.ok(r.hard.some(f => f.id === 'cluster-traffic'), `a ${type} rule`)
  }
  const words = flow(simulate(w, w), 'cluster-traffic').words
  assert.match(words, /fenced/); assert.match(words, /before an automatic undo/)
  const one = world({ nodes: [nodes[0]] })
  assert.ok(!simulate(one, one).flows.some(f => f.id === 'cluster-traffic'), 'a one-node cluster has no cluster traffic')
})

test('ceph is checked only when Ceph answers; tailscale only on nodes with a tailscale interface', () => {
  const plain = world(), ceph = world({ ceph: true, cluster: { options: { enable: 1, policy_in: 'ACCEPT' } } })
  assert.ok(!simulate(plain, plain).flows.some(f => f.id === 'ceph'))
  const r = check(ceph, [addDrop('6789')])
  assert.deepEqual(r.soft.map(f => f.id), ['ceph'])
  const ts = world({ cluster: { options: { enable: 1, policy_in: 'ACCEPT' } }, nodes: nodes.map(n => (n.node === 'alpha' ? { ...n, tailscale: { iface: 'tailscale0', address: '100.64.0.11' } } : n)) })
  assert.ok(!simulate(plain, plain).flows.some(f => f.id === 'tailscale'))
  assert.match(flow(simulate(ts, ts), 'tailscale').words, /alpha/)
  const t = check(ts, [{ op: 'rule.add', level: C, rule: { type: 'in', action: 'DROP', proto: 'udp', dport: '41641' } }])
  assert.deepEqual(t.soft.map(f => f.id), ['tailscale'])
})

test("HyperProx's own guest: its own firewall can cut it off from Proxmox (hard) or you from HyperProx (soft); cluster rules never reach a guest", () => {
  const g = (state: ScopeState) => ({ 150: { vmid: 150, node: 'alpha', type: 'lxc' as const, nicFirewall: true, address: SELF, state } })
  const guestState = st('guest:150', { options: { enable: 1, policy_in: 'DROP' } })
  const w = world({ hpxGuest: 150, guests: g(guestState), cluster: { options: { enable: 1 } } })
  const base = simulate(w, w)
  assert.equal(flow(base, 'hyperprox-guest-out').after, 'allow')
  assert.equal(flow(base, 'hyperprox-guest-web').after, 'block', 'policy DROP and no rule for the web port: it already cannot be reached')
  assert.ok(base.notes.some(n => /already blocked/.test(n)))
  const open = world({ hpxGuest: 150, guests: g(st('guest:150', { options: { enable: 1, policy_in: 'DROP', policy_out: 'ACCEPT' }, rules: rs({ action: 'ACCEPT', proto: 'tcp', dport: '443' }) })) })
  const gs = open.guests[150].state
  const out = check(open, [{ op: 'rule.add', level: { kind: 'guest', node: 'alpha', vmid: 150, type: 'lxc' }, rule: { type: 'out', action: 'DROP', proto: 'tcp', dport: '8006' } }], gs)
  assert.deepEqual(out.hard.map(f => f.id), ['hyperprox-guest-out'])
  const inn = check(open, [{ op: 'rule.delete', level: { kind: 'guest', node: 'alpha', vmid: 150, type: 'lxc' }, pos: 0 }], gs)
  assert.deepEqual(inn.soft.map(f => f.id), ['hyperprox-guest-web'])
  assert.deepEqual(check(open, [addDrop('443')]).soft.filter(f => f.id.startsWith('hyperprox-guest')), [], 'datacenter rules do not apply to a guest')
  const dc = check(open, [{ op: 'options.set', level: C, set: { enable: 0 }, delete: [] }])
  assert.ok(dc.flows.every(f => f.after === 'allow'), 'the datacenter firewall off: every guest firewall is off too')
  const nic = world({ hpxGuest: 150, guests: { 150: { ...g(guestState)[150], nicFirewall: false } } })
  assert.equal(flow(simulate(nic, nic), 'hyperprox-guest-web').after, 'allow', 'a network card with the firewall box unticked has no guest firewall')
})

test('no own address: the checks say so and treat any rule naming an address as unsure; the admin address is skipped when it is HyperProx itself', () => {
  const w = world({ self: null, admin: null })
  const r = check(w, [addDrop('8006', { source: '10.30.0.0/24' })])
  assert.ok(r.notes.some(n => /own address/.test(n)))
  assert.equal(flow(r, 'hyperprox-web').after, 'unsure')
  assert.ok(!simulate(w, w).flows.some(f => f.id.startsWith('admin-')))
})
