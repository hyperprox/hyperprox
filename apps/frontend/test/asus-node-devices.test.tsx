// The ASUS device list on an AiMesh node without its main unit: one line says the rest of the home is not listed.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/asus-node-devices.test.tsx
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { BandTiles, DeviceList } from '../components/plugins/asus/AsusVisual'

const list = (others?: 'add-main' | 'main-waiting', devicesAt?: string) => renderToStaticMarkup(<DeviceList devices={[]} bands={[]} offline={0} others={others} devicesAt={devicesAt} />)

test('the line for a node that cannot list the rest of the home', () => {
  assert.match(list('add-main'), /Other devices in the home are not listed here: this unit does not know how they are connected\. Add the main unit to see them\./)
  assert.match(list('main-waiting'), /The main unit has not answered yet\./)
  assert.doesNotMatch(list('main-waiting'), /Add the main unit/)
  assert.match(list('main-waiting', '2026-01-01T10:00:00.000Z'), /The main unit has not answered yet\. These are the devices it listed at /)
  assert.doesNotMatch(list(), /Other devices in the home/)
})

test('a band whose count is not known says so', () => {
  const html = renderToStaticMarkup(<BandTiles bands={[{ unit: 2, label: '6 GHz', ssid: null, channel: null, widthMhz: null, enabled: true, clients: null }]} />)
  assert.match(html, /not known/)
})

test('the time of a kept list carries its date when it is not today, and a list too old says so', () => {
  const old = '2020-03-04T10:00:00.000Z'
  assert.ok(list('main-waiting', old).includes(new Date(old).toLocaleString()))
  const now = new Date().toISOString()
  assert.ok(list('main-waiting', now).includes(new Date(now).toLocaleTimeString()))
  assert.ok(!list('main-waiting', now).includes(new Date(now).toLocaleDateString()))
  const stale = renderToStaticMarkup(<DeviceList devices={[]} bands={[]} offline={0} others="main-waiting" devicesAt={old} countUnknown />)
  assert.match(stale, /Its list from .* is too old to show\./)
})
