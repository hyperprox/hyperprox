import test from 'node:test'
import assert from 'node:assert/strict'
import { compare, compareClones, similar } from '../ratchet.mjs'

const p = (file, fp, text = fp, extra = {}) => ({ rule: 'r', file, fp, text, ...extra })
const fresh = (found, old, renames, fn = compare) => fn(found, old, new Map(renames)).fresh.length

test('a recorded problem passes; a second copy of it does not', () => {
  assert.equal(fresh([p('a.ts', '1')], [p('a.ts', '1')]), 0)
  assert.equal(fresh([p('a.ts', '1'), p('a.ts', '1')], [p('a.ts', '1')]), 1)
  assert.equal(fresh([p('a.ts', '1'), p('b.ts', '1')], [p('a.ts', '1')]), 1)
})
test('moved code and a renamed file are not new', () => {
  assert.equal(fresh([p('b.ts', '1')], [p('a.ts', '1')]), 0)
  assert.equal(fresh([p('b.ts', '2', 'const x: any = go(1)')], [p('a.ts', '1', 'const x: any = go(2)')], [['a.ts', 'b.ts']]), 0)
  assert.equal(fresh([p('b.ts', '2', 'const x: any = go(1)')], [p('a.ts', '1', 'const x: any = go(2)')]), 1)
})
test('an edited line keeps its excuse; an unrelated one or another rule does not get it', () => {
  assert.equal(fresh([p('a.ts', '2', 'const row: any = await get(id, now)')], [p('a.ts', '1', 'const row: any = await get(id)')]), 0)
  assert.equal(fresh([p('a.ts', '2', 'export function parse(input: any)')], [p('a.ts', '1', 'const row: any = await get(id)')]), 1)
  assert.equal(fresh([{ ...p('a.ts', '1'), rule: 'other' }], [p('a.ts', '1')]), 1)
})
test('a long file may shrink, not grow, also after a rename', () => {
  const size = (file, n) => p(file, 'size', 'size', { size: n })
  assert.equal(fresh([size('a.ts', 1900)], [size('a.ts', 2000)]), 0)
  assert.equal(fresh([size('a.ts', 2001)], [size('a.ts', 2000)]), 1)
  assert.equal(fresh([size('b.ts', 2000)], [size('a.ts', 2000)], [['a.ts', 'b.ts']]), 0)
})
test('fixed problems are reported as gone', () => {
  assert.deepEqual(compare([], [p('a.ts', '1')]).gone.map(e => e.file), ['a.ts'])
})
test('a duplicated block that was cut by an edit is excused, a longer or third one is not', () => {
  const block = (from, n) => Array.from({ length: n }, (_, i) => `l${from + i}`).join(' ')
  const c = (file, fp, from, n) => p(file, fp, block(from, n), { size: n })
  const old = [c('a.ts + b.ts', '1', 0, 40)]
  assert.equal(fresh([c('a.ts + b.ts', '2', 0, 18), c('a.ts + b.ts', '3', 20, 20)], old, [], compareClones), 0)
  assert.equal(fresh([c('a.ts + b.ts', '1', 0, 40), c('a.ts + c.ts', '1', 0, 40)], old, [], compareClones), 1)
  assert.equal(fresh([c('a.ts + b.ts', '2', 0, 60)], old, [], compareClones), 1)
  assert.equal(fresh([c('b.ts + z.ts', '2', 1, 39)], old, [['a.ts', 'z.ts']], compareClones), 0)
})
test('similar', () => {
  assert.ok(similar('} catch {}', '} catch {}'))
  assert.ok(!similar('foo(bar)', 'return null'))
})
