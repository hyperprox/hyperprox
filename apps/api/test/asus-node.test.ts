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
  constructor(private fx: any) {}
  async send(r: AsusRequest): Promise<AsusResponse> {
    if (this.down) throw new AsusUnreachableError('no answer')
    const ok = (v: unknown) => ({ status: 200, text: s(v) })
    if (r.path === '/login.cgi') return ok({ asus_token: 'tok1' })
    if (r.path === '/Logout.asp') return ok('')
    const out: Record<string, unknown> = {}
    for (const h of decodeURIComponent((r.body ?? '').replace(/^hook=/, '')).split(';')) {
      const k = hookKey(h)!
      out[k] = h.startsWith('nvram_get(') ? this.fx.system[k] ?? '' : this.fx[k]?.[k] ?? {}
    }
    return ok(out)
  }
}

async function home(o: { withMain: boolean }) {
  const data = new Map<string, string>()
  const io: CredentialIO = {
    get: async (c, p, k) => data.get(`${c}/${p}/${k}`) ?? null,
    set: async (c, p, k, v) => { data.set(`${c}/${p}/${k}`, v) },
    remove: async (c, p) => { for (const k of [...data.keys()]) if (k.startsWith(`${c}/${p}/`)) data.delete(k) },
  }
  const routers = { '192.0.2.116': new Router(MAIN), '192.0.2.132': new Router(NODE) }
  let clock = 1_700_000_000_000
  const store = new AsusInstanceStore(io, async host => host)
  const svc = new AsusService({ store, audit: async () => {}, now: () => clock, sleep: async ms => { clock += ms },
    transportFor: ({ url }) => routers[new URL(url).hostname as keyof typeof routers] })
  const add = async (host: string, name: string) => store.create(await store.prepare(null, { url: `http://${host}`, username: 'admin', password: 'x' }), name, { model: null, firmware: null })
  const main = o.withMain ? await add('192.0.2.116', 'Hub') : null
  const node = await add('192.0.2.132', 'Attic')
  return { svc, main, node, routers, tick: (ms: number) => { clock += ms } }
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
  assert.deepEqual(r.devices.map(d => d.name), ['moved'])
  assert.equal(r.others, 'main-unreadable')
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
