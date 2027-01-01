// ASUS: the page of an AiMesh node. A node has no mesh lists and reads isWL 0 for everything that is not on its own
// 2.4 or 5 GHz radio, so 0 is not "wired" there: the devices come from its main unit. Every value here is made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildReading, hookKey, sampleOf } from '../src/lib/asus/parse'
import { AsusService } from '../src/lib/asus/service'
import { AsusInstanceStore, type CredentialIO } from '../src/lib/asus/instances'
import { AsusUnreachableError, type AsusRequest, type AsusResponse, type AsusTransport } from '../src/lib/asus/transport'
import { setAsusService, allReadings, detailOf } from '../src/lib/asus'
import { asusPlugin } from '../src/plugins/asus'
import type { PluginContext } from '../src/lib/plugin-host'

const load = (n: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/asus', `6ghz-${n}.json`), 'utf8'))
const MAIN = load('mesh'), NODE = load('node')
const s = (v: unknown) => JSON.stringify(v)

/** Answers each hook from a fixture; `down` makes it unreachable. */
class Router implements AsusTransport {
  down = false
  /** Never answers. */
  hang = false
  /** Hooks that fail. */
  fail = new Set<string>()
  logins = 0
  sent: string[] = []
  constructor(public fx: any) {}
  async send(r: AsusRequest): Promise<AsusResponse> {
    if (r.path === '/login.cgi') this.logins++
    if (this.hang) await new Promise((_, no) => setTimeout(() => no(new AsusUnreachableError('far too late')), 5_000))
    if (this.down) throw new AsusUnreachableError('no answer')
    const ok = (v: unknown) => ({ status: 200, text: s(v) })
    if (r.path === '/login.cgi') return ok({ asus_token: 'tok1' })
    if (r.path === '/Logout.asp') return ok('')
    const out: Record<string, unknown> = {}
    for (const h of decodeURIComponent((r.body ?? '').replace(/^hook=/, '')).split(';')) {
      const k = hookKey(h)!
      this.sent.push(h)
      if (this.fail.has(h)) throw new AsusUnreachableError('that call failed')
      out[k] = h.startsWith('nvram_get(') ? this.fx.system[k] ?? '' : this.fx[k]?.[k] ?? {}
    }
    return ok(out)
  }
}

interface Home { withMain: boolean; fromList?: boolean; main?: any; node?: any; others?: Record<string, Router> }

async function home(o: Home) {
  const data = new Map<string, string>()
  const io: CredentialIO = {
    get: async (c, p, k) => data.get(`${c}/${p}/${k}`) ?? null,
    set: async (c, p, k, v) => { data.set(`${c}/${p}/${k}`, v) },
    remove: async (c, p) => { for (const k of [...data.keys()]) if (k.startsWith(`${c}/${p}/`)) data.delete(k) },
  }
  const routers: Record<string, Router> = { '192.0.2.116': new Router(structuredClone(o.main ?? MAIN)), '192.0.2.132': new Router(structuredClone(o.node ?? NODE)), ...o.others }
  let clock = 1_700_000_000_000
  const store = new AsusInstanceStore(io, async host => host)
  const svc = new AsusService({ store, audit: async () => {}, now: () => clock, sleep: async ms => { clock += ms },
    transportFor: ({ url }) => routers[new URL(url).hostname] })
  const add = async (host: string, name: string) => store.create(await store.prepare(null, { url: `http://${host}`, username: 'admin', password: 'x' }), name, { model: null, firmware: null })
  const main = o.withMain ? await add('192.0.2.116', 'Hub') : null
  const node = o.fromList
    ? await store.create(await store.prepare(null, { url: 'http://192.0.2.132', username: 'admin', password: 'x' }), 'Attic', { model: null, firmware: null, macs: [NODE.system.lan_hwaddr], meshNode: true })
    : await add('192.0.2.132', 'Attic')
  for (const host of Object.keys(o.others ?? {})) await add(host, `Other ${host}`)
  return { svc, store, main, node, routers, hub: routers['192.0.2.116'], tick: (ms: number) => { clock += ms } }
}

test('a node on its own lists only its own radios\' clients, never "wired" from isWL 0', () => {
  const r = buildReading(
    { system: s(NODE.system), wan: null, clients: s(NODE.get_clientlist), channels: s(NODE.wl_control_channel), meshNodes: s(NODE.get_cfg_clientlist), meshClients: null },
    { instanceId: 'x', prev: null, cur: sampleOf(null, 0) })
  assert.equal(r.mode.kind, 'node')
  assert.deepEqual(r.devices.map(d => [d.name, d.connection, d.band]), [['moved', 'wifi', '5 GHz']])
  assert.equal(r.others, 'add-main')
  assert.equal(r.offlineKnown, 0)
})

test('with the main unit added, a node shows the main unit\'s devices on it, as the main unit shows them', async () => {
  const h = await home({ withMain: true })
  const node = await h.svc.reading(h.node.id)
  const main = await h.svc.reading(h.main!.id)
  assert.equal(node.devicesFrom, 'Hub')
  assert.equal(node.others, undefined)
  assert.deepEqual(node.devices.map(d => [d.name, d.connection, d.band, d.node]), [
    ['moved', 'wifi', null, 'Attic'], ['node-six', 'wifi', '6 GHz', 'Attic'], ['six-unlisted', 'wifi', '6 GHz', 'Attic'],
  ])
  const onMain = new Map(main.devices.map(d => [d.key, d]))
  for (const d of node.devices) assert.deepEqual(d, onMain.get(d.key), 'the same device, key and all: naming it here names it there')
  assert.deepEqual(node.bands.map(b => [b.label, b.clients]), [['2.4 GHz', 0], ['5 GHz', 0], ['6 GHz', 2]])
  assert.equal(main.devices.length, 9, 'the main unit still lists every device')
  assert.equal(main.devicesFrom, undefined)
})

test('the main unit not answering: the node shows its own clients and says why the rest are missing', async () => {
  const h = await home({ withMain: true })
  await h.svc.reading(h.node.id)
  h.routers['192.0.2.116'].down = true
  h.tick(60_000)
  const r = await h.svc.reading(h.node.id)
  assert.equal(r.others, 'main-waiting')
  assert.deepEqual(r.devices.map(d => d.name), ['moved', 'node-six', 'six-unlisted'], 'the last good list is kept')
})

test('card, details and AI summary do not count a home\'s devices twice or call them wired', async () => {
  for (const withMain of [true, false]) {
    const h = await home({ withMain })
    setAsusService(h.svc)
    try {
      const ctx = { get: async () => allReadings() } as unknown as PluginContext
      const text = (await asusPlugin.summary!(ctx)).lines.join('\n')
      const card = s(await asusPlugin.load(ctx))
      const detail = detailOf('Attic', await h.svc.reading(h.node.id))
      if (withMain) {
        assert.match(text, /"Attic" devices on this unit: 3 \(0 wired, 3 on Wi-Fi\), from "Hub", whose list counts them too\./)
        assert.match(card, /3 devices on this unit/)
      } else {
        assert.match(text, /"Attic" lists only the 1 device on its own Wi-Fi: how the others in the home are connected is not known to it\./)
        assert.doesNotMatch(text, /wired/)
        assert.match(card, /1 device on its own Wi-Fi/)
        assert.ok(detail.stats!.some(x => x.label === 'Other devices' && x.value === 'not listed here'))
      }
    } finally { setAsusService(null) }
  }
})

test('an access point or router that leads no mesh still reads isWL 0 as wired', () => {
  for (const sw of ['1', '3']) {
    const r = buildReading(
      { system: s({ ...NODE.system, sw_mode: sw, re_mode: '0' }), wan: null, clients: s(NODE.get_clientlist), channels: null, meshNodes: '{"get_cfg_clientlist":[]}', meshClients: null },
      { instanceId: 'x', prev: null, cur: sampleOf(null, 0) })
    assert.equal(r.devices.filter(d => d.connection === 'wired').length, 8)
    assert.equal(r.others, undefined)
  }
})

// ── which router is this node's main ─────────────────────────────────────────

test('an unrelated router adds no wait and gets no login', async () => {
  const away = new Router(structuredClone(MAIN)), near = new Router(structuredClone(MAIN))
  away.hang = near.hang = true
  const h = await home({ withMain: true, others: { '198.51.100.1': away, '192.0.2.200': near } })
  const t0 = Date.now()
  assert.equal((await h.svc.reading(h.node.id)).devicesFrom, 'Hub')
  assert.ok(Date.now() - t0 < 3_000, `waited ${Date.now() - t0} ms`)
  assert.equal(away.logins, 0, 'a router on another network is not asked')
  h.tick(60_000)
  const asked = near.logins
  await h.svc.reading(h.node.id)
  assert.equal(near.logins, asked, 'once the main is known only it is read')
})

/** The mesh of another home with the same addresses: its node sits where ours does, under another MAC. */
const otherHome = () => {
  const fx = structuredClone(MAIN)
  for (const n of fx.get_cfg_clientlist.get_cfg_clientlist) if (n.alias === 'Attic') Object.assign(n, { mac: '00:00:5E:00:53:99', ip: '192.0.2.132' })
  return fx
}

test('a main is this node\'s main by MAC, never by address, and an address match saves no MAC', async () => {
  const h = await home({ withMain: true, main: otherHome() })
  const r = await h.svc.reading(h.node.id)
  assert.equal(r.devicesFrom, undefined)
  assert.deepEqual(r.devices.map(d => d.name), ['moved'])
  const legacy = await home({ withMain: true, main: otherHome() })
  await legacy.svc.meshManaged(await legacy.svc.reading(legacy.main!.id))
  assert.deepEqual((await legacy.store.get(legacy.node.id))!.macs, [], 'nothing learned from an address')
})

// ── a main that is there and has not answered ────────────────────────────────

test('"has not answered yet" only for a main that is known, or a node added from a main\'s list', async () => {
  for (const [fromList, others] of [[false, 'add-main'], [true, 'main-waiting']] as const) {
    const h = await home({ withMain: true, fromList })
    h.hub.down = true
    const r = await h.svc.reading(h.node.id)
    assert.equal(r.others, others)
    assert.deepEqual(r.devices.map(d => d.name), ['moved'])
  }
})

test('an empty mesh list once keeps the last good list, with its time', async () => {
  const h = await home({ withMain: true })
  const good = await h.svc.reading(h.node.id)
  const list = h.hub.fx.get_cfg_clientlist
  h.hub.fx.get_cfg_clientlist = { get_cfg_clientlist: [] }
  h.tick(60_000)
  const r = await h.svc.reading(h.node.id)
  assert.equal(r.others, 'main-waiting')
  assert.deepEqual(r.devices.map(d => d.key), good.devices.map(d => d.key))
  assert.ok(r.devicesAt && r.devicesAt < r.fetchedAt)
  h.hub.fx.get_cfg_clientlist = list
  h.tick(60_000)
  const back = await h.svc.reading(h.node.id)
  assert.equal(back.others, undefined, 'asked again at once, not after five minutes')
  assert.equal(back.devicesFrom, 'Hub')
})

test('a main whose mesh list call fails calls nothing wired, and asks again at the next reading', async () => {
  const h = await home({ withMain: true })
  const wired = async () => (await h.svc.reading(h.main!.id)).devices.find(d => d.name === 'wired-a')!.connection
  assert.equal(await wired(), 'wired')
  h.hub.fail.add('get_cfg_clientlist()')
  h.tick(6 * 60_000)
  assert.equal(await wired(), 'unknown')
  assert.equal((await h.svc.reading(h.main!.id)).devices.filter(d => d.connection === 'wired').length, 0)
  h.hub.fail.clear()
  h.tick(60_000)
  assert.equal(await wired(), 'wired')
})

// ── counts ───────────────────────────────────────────────────────────────────

test('without a readable main the node\'s 6 GHz count is not known, not 0', async () => {
  const h = await home({ withMain: false })
  const r = await h.svc.reading(h.node.id)
  assert.deepEqual(r.bands.map(b => [b.label, b.clients]), [['2.4 GHz', 0], ['5 GHz', 1], ['6 GHz', null]])
  setAsusService(h.svc)
  try {
    const text = (await asusPlugin.summary!({ get: async () => allReadings() } as unknown as PluginContext)).lines.join('\n')
    assert.match(text, /Wi-Fi 6 GHz "ExampleNet_6G": channel 143, clients not known\./)
    assert.equal(detailOf('Attic', r).tables!.find(t => t.title === 'Wi-Fi')!.rows[2].clients, 'not known')
  } finally { setAsusService(null) }
})

test('two 5 GHz radios: when the main only says 5G, the node\'s own word is used', async () => {
  const main = structuredClone(MAIN), node = structuredClone(NODE)
  for (const fx of [main, node]) Object.assign(fx.system, { wl2_nband: '1', wl2_ssid: 'ExampleNet_5G2' })
  main.get_allclientlist.get_allclientlist['00:00:5E:00:53:20'] = { '5G': ['00:00:5E:00:53:09'] }
  delete main.get_allclientlist.get_allclientlist['00:00:5E:00:53:40']
  node.get_clientlist.get_clientlist['00:00:5E:00:53:09'].isWL = '3'
  const h = await home({ withMain: true, main, node })
  const r = await h.svc.reading(h.node.id)
  assert.equal(r.devices.find(d => d.name === 'moved')!.band, '5 GHz-2')
  assert.deepEqual(r.bands.map(b => [b.label, b.clients]), [['2.4 GHz', 0], ['5 GHz-1', 0], ['5 GHz-2', 1]])
})

test('the mesh tile\'s count and the node page\'s count come from the same list', async () => {
  const h = await home({ withMain: true })
  const main = await h.svc.reading(h.main!.id)
  const attic = main.mesh.find(n => n.name === 'Attic')!
  assert.equal(attic.clients, (await h.svc.reading(h.node.id)).devices.length)
  assert.equal(attic.clients, main.devices.filter(d => d.node === 'Attic').length)
  assert.equal(main.mesh.reduce((t, n) => t + n.clients, 0), main.devices.length)
})

// ── what is kept does not go stale ───────────────────────────────────────────

const LIST = 'get_cfg_clientlist()'
const withoutAttic = () => ({ get_cfg_clientlist: MAIN.get_cfg_clientlist.get_cfg_clientlist.filter((n: any) => n.alias !== 'Attic') })

test('a main whose list once lacked the node is asked again after a minute, and only it', async () => {
  for (const first of [withoutAttic(), { get_cfg_clientlist: [] }]) {
    const away = new Router(structuredClone(MAIN)), plain = new Router(structuredClone(NODE))
    Object.assign(plain.fx.system, { re_mode: '0', lan_hwaddr: '00:00:5E:00:53:77' })
    const h = await home({ withMain: true, others: { '198.51.100.1': away, '192.0.2.200': plain } })
    h.hub.fx.get_cfg_clientlist = first
    const ask = () => h.svc.reading(h.node.id)
    assert.equal((await ask()).devicesFrom, undefined)
    h.tick(10_000)
    await ask()
    h.hub.fx.get_cfg_clientlist = MAIN.get_cfg_clientlist
    const lists = () => h.hub.sent.filter(x => x === LIST).length
    const before = lists(), unrelated = plain.sent.length
    h.tick(20_000)
    await ask()
    assert.equal(lists(), before, 'not within a minute')
    h.tick(61_000)
    assert.equal((await ask()).devicesFrom, 'Hub')
    assert.equal(away.logins, 0)
    assert.equal(plain.sent.length, unrelated, 'a router that leads no mesh is not asked again')
  }
})

test('after 10 minutes without the main, its list is no longer shown and the counts are not known', async () => {
  const h = await home({ withMain: true })
  await h.svc.reading(h.node.id)
  h.hub.down = true
  h.tick(5 * 60_000)
  assert.equal((await h.svc.reading(h.node.id)).devicesFrom, 'Hub')
  h.tick(6 * 60_000)
  const r = await h.svc.reading(h.node.id)
  assert.equal(r.devicesFrom, undefined)
  assert.equal(r.countUnknown, true)
  assert.equal(r.others, 'main-waiting')
  assert.ok(r.devicesAt)
  assert.deepEqual(r.devices.map(d => d.name), ['moved'])
  assert.deepEqual(r.bands.map(b => b.clients), [null, null, null])
  setAsusService(h.svc)
  try {
    const ctx = { get: async () => allReadings() } as unknown as PluginContext
    assert.match(s(await asusPlugin.load(ctx)), /devices not known/)
    assert.match((await asusPlugin.summary!(ctx)).lines.join('\n'), /"Attic" devices on this unit: not known, the main unit has not answered\./)
  } finally { setAsusService(null) }
})

test('a main whose client list call fails never empties the kept list', async () => {
  const h = await home({ withMain: true })
  const good = await h.svc.reading(h.node.id)
  h.hub.fail.add('get_clientlist()')
  h.tick(60_000)
  const r = await h.svc.reading(h.node.id)
  assert.deepEqual(r.devices.map(d => d.key), good.devices.map(d => d.key))
  assert.equal(r.others, 'main-waiting')
  assert.ok(r.devicesAt)
  h.tick(10 * 60_000)
  assert.equal((await h.svc.reading(h.node.id)).countUnknown, true)
  const fresh = await home({ withMain: true })
  fresh.hub.fail.add('get_clientlist()')
  const first = await fresh.svc.reading(fresh.node.id)
  assert.equal(first.devicesFrom, undefined, 'no empty list from the main')
  assert.deepEqual(first.devices.map(d => d.name), ['moved'])
})
