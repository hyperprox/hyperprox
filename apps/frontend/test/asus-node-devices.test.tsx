// The ASUS device list on an AiMesh node without its main unit: one line says the rest of the home is not listed.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/asus-node-devices.test.tsx
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { DeviceList } from '../components/plugins/asus/AsusVisual'

const list = (others?: 'add-main' | 'main-unreadable') => renderToStaticMarkup(<DeviceList devices={[]} bands={[]} offline={0} others={others} />)

test('the line for a node that cannot list the rest of the home', () => {
  assert.match(list('add-main'), /Other devices in the home are not listed here: this unit does not know how they are connected\. Add the main unit to see them\./)
  assert.match(list('main-unreadable'), /The main unit could not be read just now\./)
  assert.doesNotMatch(list(), /Other devices in the home/)
})
