// The Firewall page: the words, staging into the tray (one place at a time), the lock-out check (hard problems cannot be
// overridden, soft ones need a box each, enabling the datacenter needs the typed phrase), that every problem has a fix
// button, the pending countdown, and that nothing is a wide table (phone width).
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/firewall-page.test.tsx
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import './css-stub'
import { renderToStaticMarkup } from 'react-dom/server'
import { NAV } from '../components/layout/nav'
import { CheckView, Tray } from '../components/firewall/Tray'
import { PendingBanner } from '../components/firewall/PendingBanner'
import { AliasesTab, GroupsTab, IpSetsTab, OptionsTab, RulesTab } from '../components/firewall/Tabs'
import {
  canApply, clock, errorWords, NO_UNDO_TIMER, formFromRule, levelQuery, newRuleForm, opWords, problemsOf, projectOptions, projectRules, ruleFromForm, ruleProblems, ruleWords, secondsLeft, stage,
  tabsFor, type Level, type Op, type Overview, type Pending, type Preview, type Rule, type State,
} from '../lib/firewall-view'

const cluster: Level = { kind: 'cluster' }
const guest: Level = { kind: 'guest', node: 'alpha', vmid: 101, type: 'lxc' }
const rule = (o: Partial<Rule> = {}): Rule => ({ pos: 0, type: 'in', action: 'ACCEPT', enable: 1, proto: 'tcp', dport: '443', ...o })
const ov = (o: Partial<Overview> = {}): Overview => ({
  enabled: true, nodes: [{ node: 'alpha', online: true, address: '10.20.0.11', enabled: true, ruleCount: 2 }], guests: [{ vmid: 101, name: 'web', node: 'alpha', type: 'lxc', enabled: true, nicFirewall: true, ruleCount: 1 }],
  cluster: { options: { enable: 1 }, rules: [], aliases: [], ipsets: [], groups: [{ group: 'web', comment: '', rules: [rule()] }] }, macros: [{ macro: 'SSH' }, { macro: 'HTTPS' }], pending: null, ...o,
})
const st = (o: Partial<State> = {}): State => ({ scope: 'cluster', options: {}, rules: [rule({ words: 'Allow TCP 443 from anywhere to every node' })], aliases: [{ name: 'office', cidr: '10.20.0.0/24' }], ipsets: [{ name: 'trusted', entries: [{ cidr: '10.20.0.5' }] }], ...o })
const props = (level: Level, tray: Op[] = [], canChange = true, o: Overview = ov()) => ({ level, state: st(), tray, ov: o, canChange, stage: () => true })
const flow = (id: string, o = {}) => ({ id, words: `Flow ${id}`, before: 'allow', after: 'block', because: 'rule 1', ...o })
const prev = (o: Partial<Preview['check']> = {}, p: Partial<Preview> = {}): Preview => ({ previewId: 'p1', summary: [], needsPhrase: false, check: { ok: true, hard: [], soft: [], notes: [], flows: [], ...o }, ...p })

test('rules read as plain English, staged ones too', () => {
  assert.equal(ruleWords(rule(), 'guest'), 'Allow TCP 443 from anywhere to this guest')
  assert.equal(ruleWords(rule({ action: 'DROP', dport: '22', source: '10.20.0.0/24' }), 'cluster'), 'Block TCP 22 from 10.20.0.0/24 to every node')
  assert.equal(ruleWords(rule({ action: 'REJECT', macro: 'HTTPS', proto: undefined, dport: undefined }), 'node'), 'Refuse HTTPS (TCP 443) from anywhere to this node')
  assert.equal(ruleWords({ type: 'group', action: 'web', enable: 1 }, 'cluster'), 'Apply security group web')
  assert.match(ruleWords(rule({ enable: 0, source: '+trusted' }), 'guest'), /^\(off\) Allow TCP 443 from IP set trusted to this guest/)
  assert.match(ruleWords(rule({ source: 'office', iface: 'vmbr0' }), 'guest'), /from alias office to this guest on vmbr0/)
  assert.match(ruleWords(rule({ type: 'out', dport: '53', proto: 'udp' }), 'guest'), /Allow UDP 53 from this guest to anywhere/)
})

test('staging: one place at a time, at most 20, and the tray shows the result in the rules list', () => {
  const add: Op = { op: 'rule.add', level: guest, rule: { type: 'in', action: 'DROP', enable: 1, proto: 'tcp', dport: '22' }, pos: 0 }
  const a = stage([], add)
  assert.ok(a.ok)
  const other = stage(a.ok ? a.tray : [], { op: 'options.set', level: cluster, set: { enable: 1 } })
  assert.ok(!other.ok && /one place at a time/.test(other.words) && /guest 101/.test(other.words))
  let t: Op[] = []
  for (let i = 0; i < 20; i++) { const r = stage(t, add); assert.ok(r.ok); if (r.ok) t = r.tray }
  assert.ok(!stage(t, add).ok)
  const shown = projectRules([rule({ pos: 0 }), rule({ pos: 1, dport: '80' })], [add, { op: 'rule.delete', level: guest, pos: 2 }], guest)
  assert.deepEqual(shown.map(r => [r.pos, r.staged, r.dport]), [[0, 'new', '22'], [1, undefined, '443']])
  assert.deepEqual(projectOptions({ enable: 0 }, [{ op: 'options.set', level: cluster, set: { enable: 1 } }], cluster), { enable: 1 })
  assert.equal(levelQuery(guest), 'kind=guest&node=alpha&vmid=101&type=lxc')
  assert.match(opWords(add, () => 'web'), /^Add rule at the top on guest 101 \(web\): Block TCP 22/)
})

test('the rule form refuses what the server would, in words', () => {
  assert.deepEqual(ruleProblems(newRuleForm({ dport: '443' })), ['A port needs a protocol (TCP or UDP): choose one.'])
  assert.deepEqual(ruleProblems(newRuleForm({ dport: '443', proto: 'tcp' })), [])
  assert.deepEqual(ruleProblems(newRuleForm({ dport: '443', macro: 'HTTPS' })), [])
  assert.match(ruleProblems(newRuleForm({ source: 'a b' }))[0], /source/)
  assert.match(ruleProblems(newRuleForm({ type: 'group' }))[0], /security group/)
  const r = ruleFromForm(newRuleForm({ proto: 'tcp', dport: '22', comment: 'ssh', enable: false }))
  assert.deepEqual(r, { type: 'in', action: 'ACCEPT', enable: 0, proto: 'tcp', dport: '22', comment: 'ssh' })
  assert.deepEqual(formFromRule(rule({ type: 'group', action: 'web' })).group, 'web')
})

test('the lock-out check: hard problems block Apply, soft ones need a box each, enabling needs the phrase', () => {
  const hard = prev({ hard: [flow('hyperprox-8006', { hard: true })], ok: false })
  assert.equal(canApply(hard, ['hyperprox-8006'], '').ok, false)
  const html = renderToStaticMarkup(<CheckView preview={hard} overrides={[]} setOverrides={() => {}} phrase="" setPhrase={() => {}} />)
  assert.match(html, /cannot be overridden/)
  assert.ok(!/I understand, apply anyway/.test(html), 'a hard problem has no override box')
  const soft = prev({ soft: [flow('ssh'), flow('ceph')] })
  assert.equal(canApply(soft, ['ssh'], '').ok, false)
  assert.equal(canApply(soft, ['ssh', 'ceph'], '').ok, true)
  const sh = renderToStaticMarkup(<CheckView preview={soft} overrides={['ssh']} setOverrides={() => {}} phrase="" setPhrase={() => {}} />)
  assert.equal((sh.match(/I understand, apply anyway/g) ?? []).length, 2)
  assert.equal((sh.match(/type="checkbox"[^>]*checked/g) ?? []).length, 1)
  const en = prev({}, { needsPhrase: true, phrase: 'turn on the firewall' })
  assert.equal(canApply(en, [], 'turn on').ok, false)
  assert.match(canApply(en, [], '').why, /Type exactly: turn on the firewall/)
  assert.equal(canApply(en, [], ' turn on the firewall ').ok, true)
  const eh = renderToStaticMarkup(<CheckView preview={en} overrides={[]} setOverrides={() => {}} phrase="" setPhrase={() => {}} />)
  assert.match(eh, /turns the firewall on for the whole datacenter/)
  assert.match(eh, /Type the phrase/)
  assert.equal(canApply(null, [], '').ok, false)
})

test('the tray lists the changes in words, with Remove, Check and Apply only for an admin', () => {
  const t: Op[] = [{ op: 'options.set', level: cluster, set: { enable: 1 } }]
  const base = { tray: t, name: () => undefined, preview: null, overrides: [], setOverrides: () => {}, phrase: '', setPhrase: () => {}, busy: false, error: '', onRemove: () => {}, onClear: () => {}, onCheck: () => {}, onApply: () => {} }
  const a = renderToStaticMarkup(<Tray {...base} canChange />)
  assert.match(a, /1 change for the datacenter/); assert.match(a, /Remove/); assert.match(a, /Check for lock-out/); assert.match(a, /Apply/); assert.match(a, /undone by itself/)
  const v = renderToStaticMarkup(<Tray {...base} canChange={false} />)
  assert.ok(!/Check for lock-out/.test(v) && /Only an admin/.test(v))
  assert.match(renderToStaticMarkup(<Tray {...base} tray={[]} canChange />), /Nothing staged/)
})

test('every problem has a fix button or says who can fix it', () => {
  const o = ov({ enabled: false, nodes: [{ node: 'alpha', online: true, enabled: false, ruleCount: 0 }], guests: [{ vmid: 101, name: 'web', node: 'alpha', type: 'lxc', enabled: true, nicFirewall: false, ruleCount: 2 }, { vmid: 102, name: 'db', node: 'alpha', type: 'qemu', enabled: false, nicFirewall: true, ruleCount: 1 }] })
  const ps = problemsOf(o)
  assert.deepEqual(ps.map(p => p.code).sort(), ['cluster_off', 'guest_fw_off', 'guest_nic_off'])
  for (const p of ps) assert.ok(p.fix?.label || p.who || /admin can/.test(p.words), p.code)
  assert.equal(problemsOf(ov({ enabled: true, nodes: [{ node: 'alpha', online: true, enabled: false }] })).map(p => p.code).join(), 'node_off')
  assert.equal(problemsOf(ov()).length, 0)
  const sv = problemsOf(ov({ enabled: false, problems: [{ code: 'cluster_off', words: 'x', fix: { kind: 'enable_cluster' } }, { code: 'node_off', words: 'y', fix: { kind: 'open_level', level: { kind: 'node', node: 'alpha' } } }] }))
  assert.deepEqual(sv.map(p => p.fix?.action), ['enable_datacenter', 'open_node'], 'the server list is used as sent, fixes become buttons')
})

test('the pending banner counts down from the server deadline and offers Keep and Undo to an admin', () => {
  const now = 1_800_000_000_000
  const p: Pending = { id: 'x', summary: ['Change enable to 1 on the datacenter firewall'], by: 'owner', deadline: now + 161_000, fallback: true }
  assert.equal(secondsLeft(p, now), 161); assert.equal(clock(161), '2:41')
  const h = renderToStaticMarkup(<PendingBanner pending={p} now={now} role="admin" last={null} onDone={() => {}} />)
  assert.match(h, /Keep these changes\?/); assert.match(h, /2:41/); assert.match(h, /Keep these changes<\/button>|Keep these changes/); assert.match(h, /Undo now/); assert.match(h, /armed on the node/)
  const nf = renderToStaticMarkup(<PendingBanner pending={{ ...p, fallback: { armed: false, why: 'no login to the node' } }} now={now} role="operator" last={null} onDone={() => {}} />)
  assert.match(nf, /No second undo on the node: no login to the node/); assert.ok(!/Undo now/.test(nf)); assert.match(nf, /An admin can keep or undo/)
  const u = renderToStaticMarkup(<PendingBanner pending={null} now={now + 60_000} role="admin" last={{ id: 'x', outcome: 'timed_out', at: now, by: 'owner', summary: [], words: '' }} onDone={() => {}} />)
  assert.match(u, /was not kept, so it was undone at \d\d:\d\d/)
  assert.equal(renderToStaticMarkup(<PendingBanner pending={null} now={now} role="admin" last={null} onDone={() => {}} />), '')
  assert.match(renderToStaticMarkup(<PendingBanner pending={{ ...p, state: 'revert_failed' as const }} now={now} role="admin" last={null} onDone={() => {}} />), /keeps trying every 30 seconds/)
})

test('tabs by level, and read-only views have no edit buttons', () => {
  assert.deepEqual(tabsFor(cluster).map(t => t[0]), ['rules', 'options', 'aliases', 'ipsets', 'groups'])
  assert.deepEqual(tabsFor({ kind: 'node', node: 'alpha' }).map(t => t[0]), ['rules', 'options'])
  assert.deepEqual(tabsFor({ kind: 'group', group: 'web' }).map(t => t[0]), ['rules'])
  const rw = renderToStaticMarkup(<RulesTab {...props(cluster)} />)
  assert.match(rw, /Allow TCP 443 from anywhere to every node/); assert.match(rw, /Add a rule/); assert.match(rw, /Delete/)
  const ro = renderToStaticMarkup(<RulesTab {...props(cluster, [], false)} />)
  assert.ok(!/Add a rule|Delete|Edit/.test(ro))
  assert.match(renderToStaticMarkup(<OptionsTab {...props(cluster)} />), /Firewall on for the whole datacenter/)
  assert.match(renderToStaticMarkup(<AliasesTab {...props(cluster)} />), /office/)
  assert.match(renderToStaticMarkup(<IpSetsTab {...props(cluster)} />), /trusted/)
  assert.match(renderToStaticMarkup(<GroupsTab ov={ov()} canChange stage={() => true} open={() => {}} />), /Open its rules/)
  assert.match(renderToStaticMarkup(<RulesTab {...props(guest, [], true, ov())} state={st({ rules: [] })} />), /No rules here/)
})

test('nothing is a wide table, the nav has Firewall, and the remote cluster page links it', () => {
  const root = path.join(__dirname, '..')
  for (const f of ['app/firewall/page.tsx', 'components/firewall/Tabs.tsx', 'components/firewall/Tray.tsx', 'components/firewall/PendingBanner.tsx']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8')
    assert.ok(!/<table|<thead|<tr[ >]/.test(src), `${f} has a table`)
  }
  const items = NAV.flatMap(g => g.items)
  const fw = items.find(i => i.href === '/firewall')
  assert.ok(fw && /ipset/.test(fw.keywords ?? ''))
  assert.match(fs.readFileSync(path.join(root, 'app/clusters/[id]/page.tsx'), 'utf8'), /\/firewall/)
  assert.match(fs.readFileSync(path.join(root, 'app/clusters/[id]/firewall/page.tsx'), 'utf8'), /firewall\/page/)
})

test('the conflict state says plainly that nothing was undone, why, and what to do; only an admin gets the one button', () => {
  const now = 1_800_000_000_000
  const p: Pending = { id: 'x', summary: ['Allow TCP 443 on guest 101'], by: 'owner', deadline: now - 1000, fallback: { armed: false }, state: 'conflict', conflict: 'The firewall file was changed by someone else after HyperProx applied its change. HyperProx did NOT undo it.' }
  const a = renderToStaticMarkup(<PendingBanner pending={p} now={now} role="admin" last={null} onDone={() => {}} />)
  assert.match(a, /NOT undone/); assert.match(a, /changed by someone else/); assert.match(a, /I have looked/)
  assert.ok(!/Keep these changes|Undo now|armed on the node|Undone automatically/.test(a), 'no countdown, no Keep, no Undo, no claim of a second undo')
  const o = renderToStaticMarkup(<PendingBanner pending={p} now={now} role="operator" last={null} onDone={() => {}} />)
  assert.match(o, /NOT undone/); assert.ok(!/I have looked<\/button>/.test(o)); assert.match(o, /An admin can close this/)
  const l = renderToStaticMarkup(<PendingBanner pending={null} now={now} role="admin" last={{ id: 'x', outcome: 'conflict', at: now, by: 'owner', summary: [], words: 'Closed by owner: the rules were left as they were found.' }} onDone={() => {}} />)
  assert.match(l, /left as it was found/)
})

test('without the undo on the node: a refusal shows its own box, Apply waits for it, and the override id is the one the server expects', () => {
  const pv = prev()
  const base = { tray: [{ op: 'options.set', level: cluster, set: { enable: 1 }, delete: [] }] as Op[], name: () => undefined, canChange: true, preview: pv, overrides: [] as string[], setOverrides: () => {}, phrase: '', setPhrase: () => {}, busy: false, error: '', onRemove: () => {}, onClear: () => {}, onCheck: () => {}, onApply: () => {} }
  const none = renderToStaticMarkup(<Tray {...base} noUndo={{ needed: false, on: false, set: () => {} }} />)
  assert.ok(!/without the undo on the node/i.test(none), 'the box is not there until the server refused')
  const need = renderToStaticMarkup(<Tray {...base} noUndo={{ needed: true, on: false, set: () => {} }} />)
  assert.match(need, /The undo on the node itself could not be set up/); assert.match(need, /nothing puts the old rules back/); assert.match(need, /apply without the undo on the node/)
  assert.deepEqual(canApply(pv, [], '', { needed: true, on: false }).ok, false); assert.match(canApply(pv, [], '', { needed: true, on: false }).why, /Tick the box below/)
  assert.deepEqual(canApply(pv, [], '', { needed: true, on: true }), { ok: true, why: '' })
  assert.equal(canApply(pv, [], '').ok, true)
  assert.equal(NO_UNDO_TIMER, 'no-undo-timer')
})

test('the new refusals are said in words, not as the home-cluster message', () => {
  assert.match(errorWords(422, 'no_undo_timer', undefined), /Tick the box/)
  assert.match(errorWords(409, 'apply_conflict', undefined), /Someone else changed the firewall/)
  assert.match(errorWords(409, 'conflict', undefined), /Someone else changed the firewall/)
  assert.equal(errorWords(409, 'conflict', 'Server words.'), 'Server words.')
  assert.match(errorWords(503, 'cluster_unreadable', undefined), /cannot check the change/)
  assert.match(errorWords(410, 'expired', undefined), /cannot be kept now/)
  assert.match(errorWords(409, undefined, undefined), /home cluster/)
})
