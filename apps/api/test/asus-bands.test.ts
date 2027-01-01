// ASUS: which band a client is on, and which band links a mesh node. isWL is numbered by meaning (1 = 2.4 GHz,
// 2 = 5 GHz, 3 = second 5 GHz, 4 = 6 GHz), not by radio unit. Every value here is made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildReading, parseClients, parseMesh, meshPaths, sampleOf, type AsusBand } from '../src/lib/asus/parse'

const FX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/asus/6ghz-mesh.json'), 'utf8'))

const reading = () => {
  const s = (v: unknown) => JSON.stringify(v)
  return buildReading(
    { system: s(FX.system), wan: null, clients: s(FX.get_clientlist), channels: s(FX.wl_control_channel), meshNodes: s(FX.get_cfg_clientlist), meshClients: s(FX.get_allclientlist) },
    { instanceId: 'x', prev: null, cur: sampleOf(null, 0) })
}

test('6 GHz clients are on 6 GHz: by the unit\'s own list, else by what isWL 4 means', () => {
  const r = reading()
  const band = Object.fromEntries(r.devices.map(d => [d.name, d.band]))
  assert.deepEqual(band, {
    'five-a': '5 GHz', 'moved': null, 'node-six': '6 GHz', 'six-a': '6 GHz', 'six-b': '6 GHz', 'six-c': '6 GHz',
    'six-unlisted': '6 GHz', 'two-a': '2.4 GHz', 'wired-a': null,
  })
  assert.deepEqual(r.bands.map(b => [b.label, b.clients]), [['2.4 GHz', 1], ['5 GHz', 1], ['6 GHz', 5]])
  assert.equal(r.devices.find(d => d.name === 'moved')!.connection, 'wifi', 'listed on two bands: wireless, band not known')
})

test('a node linked over 6 GHz says so, with that band\'s signal', () => {
  const r = reading()
  assert.deepEqual(r.mesh.map(n => [n.name, n.backhaul, n.rssi]), [
    ['Hub', null, null], ['Attic', '6 GHz', -61], ['Barn', '6 GHz', -77], ['Cellar', '5 GHz', -52],
  ])
  assert.ok(r.health.reasons.includes('Barn has a weak wireless link to the mesh (-77 dBm).'))
})

test('re_path, as ASUS\'s web code reads it', () => {
  const link = (re_path: string) => parseMesh([{ alias: 'N', mac: '00:00:5E:00:53:01', level: '1', re_path, rssi2g: '-40', rssi5g: '-50', rssi5g1: '-51', rssi6g: '-60' }], {}, 'x').nodes[0]
  const got = (p: string) => [link(p).backhaul, link(p).rssi]
  for (const p of ['1', '16', '32', '64']) assert.deepEqual(got(p), ['wired', null], `re_path ${p} is an Ethernet port`)
  assert.deepEqual(got('2'), ['2.4 GHz', -40])
  for (const p of ['4', '6']) assert.deepEqual(got(p), ['5 GHz', -50], p)
  for (const p of ['8', '10']) assert.deepEqual(got(p), ['5 GHz-2', -51], p)
  assert.deepEqual(got('128'), ['6 GHz', -60])
  assert.deepEqual(got('512'), ['MLO', null])
  assert.deepEqual(got('256'), ['unknown', null])
  assert.deepEqual(got('0'), [null, null])
})

const radios = (...labels: string[]) => labels.map((label, unit) => ({ unit, label })) as Array<Pick<AsusBand, 'unit' | 'label'>>
const bandOf = (isWL: string, bands: ReturnType<typeof radios>, o: { listed?: string; meshLed?: boolean } = {}) => {
  const mac = '00:00:5E:00:53:01'
  const paths = meshPaths(o.listed ? { u: { [o.listed]: [mac] } } : {})
  return parseClients({ [mac]: { mac, isOnline: '1', isWL } }, 'x', bands, new Map(), null, paths, o.meshLed ?? false).online[0].band
}

test('isWL is not the radio unit: a router whose radios come in another order', () => {
  const quad = radios('5 GHz-1', '5 GHz-2', '6 GHz', '2.4 GHz')
  assert.deepEqual(['1', '2', '3', '4'].map(w => bandOf(w, quad)), ['2.4 GHz', '5 GHz-1', '5 GHz-2', '6 GHz'])
  const twoSix = radios('2.4 GHz', '5 GHz', '6 GHz-1', '6 GHz-2')
  assert.deepEqual(['4', '5'].map(w => bandOf(w, twoSix)), ['6 GHz-1', '6 GHz-2'])
})

test('two 5 GHz radios read as before', () => {
  const tri = radios('2.4 GHz', '5 GHz-1', '5 GHz-2')
  assert.deepEqual(['1', '2', '3'].map(w => bandOf(w, tri)), ['2.4 GHz', '5 GHz-1', '5 GHz-2'])
  assert.equal(bandOf('3', tri, { listed: '5G', meshLed: true }), '5 GHz-2', 'the list says 5 GHz, isWL which one')
  assert.equal(bandOf('0', tri, { listed: '5G', meshLed: true }), '5 GHz')
})

test('a band that cannot be known is not invented', () => {
  const dual = radios('2.4 GHz', '5 GHz')
  assert.equal(bandOf('4', dual), null, 'no 6 GHz radio')
  assert.equal(bandOf('3', dual), null)
  assert.equal(bandOf('3', dual, { meshLed: true }), '5 GHz', 'ASUS reads 3 as 5 GHz on a dual-band mesh')
  assert.equal(bandOf('3', radios('2.4 GHz', '5 GHz', '6 GHz'), { meshLed: true }), null)
  assert.equal(bandOf('9', dual), null)
  assert.deepEqual(['1', '2', '4'].map(w => bandOf(w, [])), ['2.4 GHz', '5 GHz', null], 'radios not read')
  assert.equal(bandOf('4', dual, { listed: '6G_5', meshLed: true }), '6 GHz', 'a node\'s own 6 GHz radio')
})
