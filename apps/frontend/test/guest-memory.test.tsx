import { test } from 'node:test'
import assert from 'node:assert/strict'
import { memoryTitle, guestMemoryOn } from '../components/guest-config/memory'

const G = 1024 ** 3
test('memory title names the three parts', () => {
  const t = memoryTitle({ memParts: { apps: 18 * G, shared: 20 * G, cache: G } })!
  assert.match(t, /apps 18 GB, shared 20 GB, cache 1 GB/)
  assert.equal(memoryTitle({ memParts: null }), undefined)
})
test('guests on a node add up running ones only', () => {
  const rows = [
    { node: 'a', status: 'running', mem: 38 * G, template: false }, { node: 'a', status: 'stopped', mem: 5 * G, template: false },
    { node: 'b', status: 'running', mem: 2 * G, template: false },
  ]
  assert.equal(guestMemoryOn(rows, 'a'), 38 * G)
})
