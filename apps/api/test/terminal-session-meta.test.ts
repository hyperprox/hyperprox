// The Deck's saved-session document: only well-formed, bounded values survive, and it is stored per person.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normaliseSessionMeta, emptySessionMeta } from '../src/lib/terminal-session-meta'

test('garbage becomes an empty document', () => {
  assert.deepEqual(normaliseSessionMeta(null), emptySessionMeta())
  assert.deepEqual(normaliseSessionMeta('x'), emptySessionMeta())
  assert.deepEqual(normaliseSessionMeta({ favourites: 5, folders: [1] }), emptySessionMeta())
})

test('values are trimmed, deduplicated and bounded', () => {
  const m = normaliseSessionMeta({
    favourites: ['a', 'a', '', 7, 'b'],
    recent: Array.from({ length: 20 }, (_, i) => `h${i}`),
    folders: { a: '  Web  ', b: '   ', c: 4 },
    tags: { a: ['Prod', 'prod', ' db ', 3], b: [] },
  })
  assert.deepEqual(m.favourites, ['a', 'b'])
  assert.equal(m.recent.length, 8)
  assert.deepEqual(m.folders, { a: 'Web' })
  assert.deepEqual(m.tags, { a: ['prod', 'db'] })
})
