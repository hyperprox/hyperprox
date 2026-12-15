// The ASUS AiMesh view: tiers fill the width evenly, the main unit has no empty link row, a node says "Details" (not a
// long label), and a newer firmware is a chip while mixed firmware with nothing newer known is only a note.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/asus-mesh.test.tsx
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { meshMixedFirmware, meshPerTier } from '../components/plugins/asus/logic'
import { MeshView } from '../components/plugins/asus/AsusVisual'

const node = (key: string, over: Record<string, unknown> = {}) => ({
  key, name: `Node ${key}`, model: 'ZenWiFi XD4', firmware: '3.0.0.4.388_24971', update: null, main: false, online: true,
  backhaul: '5 GHz wireless', rssi: -73, bars: 2, clients: 1, ip: '10.0.10.5', ...over,
}) as any
const main = node('main', { name: 'Office router', main: true, backhaul: null, rssi: null, bars: null })

test('tiers: one row when it fits, even rows when it does not, one column when narrow', () => {
  assert.equal(meshPerTier(1, 1000), 1)
  assert.equal(meshPerTier(3, 1000), 3)
  assert.equal(meshPerTier(8, 1000), 3)
  assert.equal(meshPerTier(6, 800), 2)
  assert.equal(meshPerTier(5, 340), 1)
  assert.equal(meshPerTier(8, 1e5), 8)
})

test('mixed firmware is noted only when no unit has a newer one waiting', () => {
  assert.equal(meshMixedFirmware([node('a'), node('b', { firmware: '3.0.0.4.388_25307' })]), true)
  assert.equal(meshMixedFirmware([node('a'), node('b')]), false)
  assert.equal(meshMixedFirmware([node('a', { update: '3.0.0.4.388_25307' }), node('b', { firmware: '3.0.0.4.388_25307' })]), false)
})

test('a node card: Details button, update chip, a link row for nodes only', () => {
  const act = { managed: { n1: 'x1' }, canAdd: true, busyKey: null, onOpen: () => {}, onAdopt: () => {} }
  const html = renderToStaticMarkup(<MeshView nodes={[main, node('n1', { update: '3.0.0.4.388_25307' }), node('n2')]} act={act} />)
  assert.match(html, />Details</)
  assert.doesNotMatch(html, /Open: load/)
  assert.match(html, /update available/)
  assert.match(html, /Open update page/)
  assert.doesNotMatch(html, /Administration/)
  assert.equal((html.match(/>Details</g) ?? []).length, 2, 'every node has the same button')
  assert.equal((html.match(/>link</g) ?? []).length, 2)
  assert.equal((html.match(/meshKid/g) ?? []).length, 2)
})

test('a node with no address yet says "finding…", never offline', () => {
  const html = renderToStaticMarkup(<MeshView nodes={[main, node('n1', { ip: null, finding: true })]} />)
  assert.match(html, /finding…/)
  assert.doesNotMatch(html, /offline/)
})
