import { test } from 'node:test'
import assert from 'node:assert/strict'
import { diskWaitText } from '../lib/disk-wait'

test('the node card shows disk wait only when it is significant', () => {
  assert.equal(diskWaitText(undefined), '')
  assert.equal(diskWaitText(3), '')
  assert.equal(diskWaitText(74.4), ' · disk wait 74%')
})
