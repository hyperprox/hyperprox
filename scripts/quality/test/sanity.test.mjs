import test from 'node:test'
import assert from 'node:assert/strict'
import { tooFew, withoutBase } from '../sanity.mjs'

const list = (found, recorded, more = {}) => tooFew({ kind: 'dead-code', found, recorded, ...more })

test('a check that suddenly finds nothing, or less than half, is not believed', () => {
  assert.match(list(0, 230), /found 0 problems and the baseline has 230/)
  assert.ok(list(114, 230))
  assert.equal(list(115, 230), null)
  assert.equal(list(400, 230), null)
})
test('a short list may be cleaned up at once, and a long one when a person says so', () => {
  assert.equal(list(0, 5), null)
  assert.equal(list(0, 230, { manyFixed: true }), null)
})
test('a check that read far too few files is not believed, whatever it found', () => {
  for (const files of [undefined, 0, 300]) assert.match(list(230, 230, { files, expected: 1000, manyFixed: true }), /there are 1000/)
  assert.equal(list(230, 230, { files: 900, expected: 1000 }), null)
})
test('with no commit to compare with, CI fails and a laptop says the check was skipped', () => {
  assert.equal(withoutBase(true).ok, false)
  assert.match(withoutBase(true).message, /^FAIL/)
  assert.equal(withoutBase(false).ok, true)
  assert.match(withoutBase(false).message, /SKIPPED/)
})
