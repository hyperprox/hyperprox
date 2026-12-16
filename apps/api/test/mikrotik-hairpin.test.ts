// MikroTik: a port forward and its hairpin twin (a dst-nat on the router's public address from the LAN side, plus a srcnat
// masquerade) are one forward with a badge; strays are said plainly; removing or editing can do both together.
// Every router here is made up; nothing reaches a real device.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ChangeRefusal, MemoryChangeStore, STRAY_WORDS, applyPlan, forwardViews, hairpinsOf, planForward, readInputs, undoChange,
  type EngineDeps, type Management,
} from '../src/lib/mikrotik-change'
import { buildRouterVisual } from '../src/plugins/mikrotik'
import { makeRouter } from './fakes/fake-mikrotik'

const MGMT: Management = { host: '10.0.0.1', service: 'www', port: null, username: 'hp', wan: ['ether1'] }

const FORWARD = { '.id': '*f1', chain: 'dstnat', action: 'dst-nat', protocol: 'tcp', 'dst-port': '443', 'to-addresses': '10.0.0.20', 'to-ports': '443', 'in-interface-list': 'WAN', comment: 'existing web', disabled: 'false' }
const TWIN = { '.id': '*h1', chain: 'dstnat', action: 'dst-nat', protocol: 'tcp', 'dst-port': '443', 'dst-address': '203.0.113.5', 'to-addresses': '10.0.0.20', 'to-ports': '443', 'in-interface': 'bridge-lan', comment: 'web from inside', disabled: 'false' }
const MASQ = { '.id': '*h2', chain: 'srcnat', action: 'masquerade', protocol: 'tcp', 'src-address': '10.0.0.0/24', 'dst-address': '10.0.0.20', 'dst-port': '443', 'out-interface': 'bridge-lan', comment: 'web hairpin', disabled: 'false' }
const WAN_MASQ = { '.id': '*f2', chain: 'srcnat', action: 'masquerade', 'out-interface-list': 'WAN' }

const routerWith = (...extra: Array<Record<string, any>>) => makeRouter({ '/ip/firewall/nat': [FORWARD, WAN_MASQ, ...extra] })
const inputsOf = (r = routerWith(TWIN, MASQ)) => readInputs(r, ['ether1'])

function engine(r: ReturnType<typeof makeRouter>) {
  let k = 0
  const d: EngineDeps = { router: r, management: MGMT, store: new MemoryChangeStore(), routerKey: 'r-test', by: 'admin@example.com', audit: async () => {}, newId: () => `a1b2c3d${k++}` }
  return d
}

test('a forward with its twin and masquerade is one row with the inside badge; the twin is not a forward of its own', async () => {
  const i = await inputsOf()
  const rows = forwardViews(i)
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].hairpin && { twin: rows[0].hairpin.twinId, masq: rows[0].hairpin.masqId, shared: rows[0].hairpin.shared }, { twin: '*h1', masq: '*h2', shared: false })
  assert.equal(hairpinsOf(i).strays.length, 0)
})

test('a forward with no twin has no badge; a twin on the other port is not its twin', async () => {
  const plain = forwardViews(await inputsOf(routerWith()))
  assert.equal(plain.length, 1); assert.equal(plain[0].hairpin, null)
  const other = await inputsOf(routerWith({ ...TWIN, 'dst-port': '8443', 'to-ports': '8443' }))
  assert.equal(forwardViews(other)[0].hairpin, null)
  assert.equal(hairpinsOf(other).strays.length, 1, 'that twin has no forward')
})

test('an address-list twin counts too, and so does a masquerade with no twin at all', async () => {
  const list = { ...TWIN, 'dst-address': undefined, 'dst-address-list': 'public-ip' }
  assert.ok(forwardViews(await inputsOf(routerWith(list, MASQ)))[0].hairpin?.twinId)
  const masqOnly = forwardViews(await inputsOf(routerWith(MASQ)))[0].hairpin
  assert.equal(masqOnly?.twinId, null); assert.equal(masqOnly?.masqId, '*h2')
})

test('unmatched hairpin rules are said plainly and never listed as forwards', async () => {
  const strayTwin = { ...TWIN, '.id': '*h3', 'dst-port': '9000', 'to-ports': '9000', 'to-addresses': '10.0.0.99' }
  const strayMasq = { ...MASQ, '.id': '*h4', 'dst-address': '10.0.0.77', 'dst-port': '7000' }
  const i = await inputsOf(routerWith(strayTwin, strayMasq))
  assert.equal(forwardViews(i).length, 1)
  const strays = hairpinsOf(i).strays
  assert.deepEqual(strays.map(s => s.id).sort(), ['*h3', '*h4'])
  for (const s of strays) assert.match(s.words, new RegExp(STRAY_WORDS))
})

test('ordinary rules are not mistaken: a plain LAN masquerade and a DNS redirect are not shortcuts', async () => {
  const lanMasq = { '.id': '*m9', chain: 'srcnat', action: 'masquerade', 'src-address': '10.0.0.0/24', 'out-interface': 'bridge-lan' }
  const dns = { '.id': '*d9', chain: 'dstnat', action: 'dst-nat', protocol: 'udp', 'dst-port': '53', 'to-addresses': '10.0.0.2', 'in-interface': 'bridge-lan' }
  const i = await inputsOf(routerWith(lanMasq, dns))
  assert.equal(hairpinsOf(i).strays.length, 0)
  assert.equal(forwardViews(i).length, 2, 'the DNS redirect keeps its row, as before')
})

test('Remove with its shortcut: three steps, each put back by its own inverse; without it, only the forward', async () => {
  const i = await inputsOf()
  const alone = planForward(i, { action: 'remove', id: '*f1' })
  assert.equal(alone.steps.length, 1)
  const both = planForward(i, { action: 'remove', id: '*f1', withHairpin: true })
  assert.equal(both.steps.length, 3)
  assert.match(both.title, /and its inside-network shortcut/)
  assert.deepEqual(both.steps.map(s => (s.forward as any).where.chain), ['dstnat', 'dstnat', 'srcnat'])
  for (const s of both.steps) assert.equal(s.inverse[0].kind, 'add')
})

test('Remove with its shortcut leaves a masquerade another forward still needs', async () => {
  const second = { ...FORWARD, '.id': '*f5', 'dst-port': '444', 'to-ports': '444', comment: 'second web' }
  const shared = { ...MASQ, 'dst-port': undefined }
  const i = await inputsOf(routerWith(TWIN, shared, second))
  const p = planForward(i, { action: 'remove', id: '*f1', withHairpin: true })
  assert.equal(p.steps.length, 2)
  assert.ok(p.warnings.some(w => /also used by another forward/.test(w)))
})

test('a broad masquerade to the host (no protocol, port or inside source) does not pair and is never removed', async () => {
  const broad = { '.id': '*b1', chain: 'srcnat', action: 'masquerade', 'dst-address': '10.0.0.20', comment: 'everything to that host', disabled: 'false' }
  const i = await inputsOf(routerWith(TWIN, broad))
  assert.equal(forwardViews(i)[0].hairpin?.masqId, null, 'not paired')
  const p = planForward(i, { action: 'remove', id: '*f1', withHairpin: true })
  assert.ok(!p.steps.some(s => (s.forward as any).where.chain === 'srcnat'), 'the broad masquerade is left alone')
  const pr = planForward(i, { action: 'remove', id: '*f1' })
  assert.equal(pr.steps.length, 1)
})

test('a proper twin masquerade pairs, and is shared (left alone) when another forward targets the same host', async () => {
  const i = await inputsOf()
  assert.equal(forwardViews(i)[0].hairpin?.masqId, '*h2'); assert.equal(forwardViews(i)[0].hairpin?.shared, false)
  const other = { ...FORWARD, '.id': '*f6', protocol: 'udp', 'dst-port': '5000', 'to-ports': '5000' }
  const j = await inputsOf(routerWith(TWIN, MASQ, other))
  assert.equal(forwardViews(j).find(v => v.id === '*f1')?.hairpin?.shared, true)
  assert.ok(!planForward(j, { action: 'remove', id: '*f1', withHairpin: true }).steps.some(s => (s.forward as any).where.chain === 'srcnat'))
})

test('applied through the engine, Remove with its shortcut takes all three rows and Undo puts all three back', async () => {
  const r = routerWith(TWIN, MASQ); const d = engine(r)
  const done = await applyPlan(d, planForward(await inputsOf(r), { action: 'remove', id: '*f1', withHairpin: true }))
  assert.deepEqual(r.tables['/ip/firewall/nat'].map(x => x['.id']), ['*f2'])
  await undoChange(d, done.id)
  assert.deepEqual(r.tables['/ip/firewall/nat'].map(x => x.comment ?? '').sort(), ['', 'existing web', 'web from inside', 'web hairpin'])
})

test('Edit with its shortcut moves the twin and the masquerade to the new port and device; without it they stay', async () => {
  const i = await inputsOf()
  const alone = planForward(i, { action: 'edit', id: '*f1', address: '10.0.0.50', proto: 'tcp', extPort: '444', toPort: '8443' })
  assert.equal(alone.steps.length, 1)
  const both = planForward(i, { action: 'edit', id: '*f1', address: '10.0.0.50', proto: 'tcp', extPort: '444', toPort: '8443', withHairpin: true })
  assert.equal(both.steps.length, 3)
  const twin = both.steps[1].forward as any, masq = both.steps[2].forward as any
  assert.deepEqual(twin.props, { 'dst-port': '444', 'to-addresses': '10.0.0.50', 'to-ports': '8443' })
  assert.equal(twin.where['dst-address'], '203.0.113.5', 'the twin is found by what it says today')
  assert.deepEqual(masq.props, { 'dst-address': '10.0.0.50', 'dst-port': '8443' })
  assert.deepEqual((both.steps[2].inverse[0] as any).props, { 'dst-address': '10.0.0.20', 'dst-port': '443' })
})

test('applied through the engine, Edit with its shortcut changes all three and Undo puts them back', async () => {
  const r = routerWith(TWIN, MASQ); const d = engine(r)
  const done = await applyPlan(d, planForward(await inputsOf(r), { action: 'edit', id: '*f1', address: '10.0.0.50', proto: 'tcp', extPort: '444', toPort: '8443', withHairpin: true }))
  const t = r.tables['/ip/firewall/nat']
  assert.deepEqual(['*f1', '*h1'].map(id => { const x = t.find(y => y['.id'] === id)!; return [x['dst-port'], x['to-addresses'], x['to-ports']] }), [['444', '10.0.0.50', '8443'], ['444', '10.0.0.50', '8443']])
  const m = t.find(y => y['.id'] === '*h2')!
  assert.deepEqual([m['dst-address'], m['dst-port']], ['10.0.0.50', '8443'])
  await undoChange(d, done.id)
  const u = r.tables['/ip/firewall/nat']
  assert.deepEqual(['*f1', '*h1'].map(id => { const x = u.find(y => y['.id'] === id)!; return [x['dst-port'], x['to-addresses'], x['to-ports']] }), [['443', '10.0.0.20', '443'], ['443', '10.0.0.20', '443']])
  const m2 = u.find(y => y['.id'] === '*h2')!
  assert.deepEqual([m2['dst-address'], m2['dst-port']], ['10.0.0.20', '443'])
})

test('two identical twin rules are refused, not guessed at', async () => {
  const i = await inputsOf(routerWith(TWIN, { ...TWIN, '.id': '*h8' }, MASQ))
  try { planForward(i, { action: 'remove', id: '*f1', withHairpin: true }) } catch (e: any) { assert.ok(e instanceof ChangeRefusal); assert.equal(e.code, 'ambiguous'); return }
  assert.fail('expected a refusal')
})

test('the page visual shows one forward with the badge flag, and the strays as words', () => {
  const nat = [FORWARD, TWIN, MASQ, { ...TWIN, '.id': '*h3', 'dst-port': '9000', 'to-ports': '9000', 'to-addresses': '10.0.0.99' }]
  const addresses = [{ address: '10.0.0.1/24', interface: 'bridge-lan' }, { address: '203.0.113.5/24', interface: 'ether1' }]
  const hairpins = hairpinsOf({ nat, addresses, wan: ['ether1'] } as any)
  const v = buildRouterVisual({
    resource: {}, identity: {}, board: {}, health: [], wanRates: [], subnets: [], traffic: [], nat, log: [],
    routerNames: new Map(), guestNames: new Map(), hairpins,
  })
  assert.equal(v.forwards.length, 1)
  assert.equal(v.forwards[0].insideToo, true)
  assert.equal(v.forwardsActive, 1)
  assert.equal(v.shortcuts?.length, 1)
  assert.match(v.shortcuts![0], new RegExp(STRAY_WORDS))
})
