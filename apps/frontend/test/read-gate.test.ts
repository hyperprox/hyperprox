// The newest read wins: a forced refresh is not dropped behind a background poll, and a slow old answer never overwrites it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createReadGate } from '../lib/read-gate'

test('a background poll is skipped while a read is out', () => {
  const g = createReadGate()
  const a = g.start(false)
  assert.notEqual(a, null)
  assert.equal(g.start(false), null)
})

test('a forced read starts even while a poll is out, and the poll answer is stale', () => {
  const g = createReadGate()
  const poll = g.start(false)!
  const forced = g.start(true)
  assert.notEqual(forced, null)
  assert.equal(g.isLatest(poll), false)
  assert.equal(g.isLatest(forced!), true)
})

test('a stale read finishing does not clear the busy state of the newer one', () => {
  const g = createReadGate()
  const poll = g.start(false)!
  const forced = g.start(true)!
  g.done(poll)
  assert.equal(g.busy(), true)
  g.done(forced)
  assert.equal(g.busy(), false)
  assert.notEqual(g.start(false), null)
})
