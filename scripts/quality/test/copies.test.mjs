import test from 'node:test'
import assert from 'node:assert/strict'
import { findCopies, joinCopies } from '../copies.mjs'
import { compare } from '../ratchet.mjs'

const lines = (word, n) => Array.from({ length: n }, (_, i) => `  const ${word}${i} = read('${word}', ${i})`)
const src = (file, ...parts) => ({ file, text: parts.flat().join('\n') })
const block = lines('shared', 41)

test('an exact copy of 41 lines inside two longer files is found, whole, in both', () => {
  const shown = joinCopies(findCopies([src('a.ts', lines('a', 300), block, lines('b', 200)), src('b.ts', lines('c', 120), block, lines('d', 500))]))
  assert.deepEqual(shown.map(x => [x.file, x.line, x.end]), [['a.ts', 301, 341], ['b.ts', 121, 161]])
  assert.match(shown[0].message, /the same as at b\.ts:121/)
})
test('spacing, comments, blank lines and imports do not hide a copy; 14 lines are not one', () => {
  const dressed = block.flatMap((l, i) => [`    ${l}`, '', `// note ${i}`])
  assert.equal(joinCopies(findCopies([src('a.ts', block), src('b.ts', dressed)])).length, 2)
  assert.equal(findCopies([src('a.ts', block.slice(0, 14)), src('b.ts', block.slice(0, 14))]).length, 0)
})
test('a copy inside one file counts too', () => {
  assert.equal(joinCopies(findCopies([src('a.ts', block, lines('x', 5), block)])).length, 2)
})
test('against a baseline: moved is fine, a third or a longer copy is new', () => {
  const old = findCopies([src('a.ts', block), src('b.ts', block)])
  const fresh = now => compare(findCopies(now), old).fresh
  assert.equal(fresh([src('a.ts', block), src('moved.ts', lines('y', 9), block)]).length, 0)
  assert.equal(joinCopies(fresh([src('a.ts', block), src('b.ts', block), src('c.ts', block)])).length, 1)
  const longer = [...block, ...lines('more', 3)]
  assert.equal(fresh([src('a.ts', longer), src('b.ts', longer)]).length, 6)
})
test('against a baseline: the same edit in both copies is not a new copy', () => {
  const edited = block.map((l, i) => (i === 20 ? '  const other = 1' : l))
  const old = findCopies([src('a.ts', block), src('b.ts', block)])
  assert.equal(compare(findCopies([src('a.ts', edited), src('b.ts', edited)]), old).fresh.length, 0)
})
