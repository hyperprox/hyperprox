// A command that ends with no exit status is a failure, never exit 0.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { exitStatus } from '../src/lib/ssh-broker'

test('a real exit code is kept, including 0', () => {
  assert.equal(exitStatus(0).code, 0)
  assert.equal(exitStatus(3, null).code, 3)
})
test('no exit status (killed by a signal or connection dropped) is -1 and says why', () => {
  const k = exitStatus(null, 'KILL')
  assert.equal(k.code, -1); assert.match(k.note, /signal KILL/)
  const d = exitStatus(undefined)
  assert.equal(d.code, -1); assert.match(d.note, /closed before/)
})
