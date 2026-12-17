// The Deck session tree: favourites, recent, folders and sources, and how a search narrows them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildTree, emptyMeta, toggleFavourite, touchRecent, setFolder, parseTags, setTags, normaliseMeta, RECENT_MAX } from '../lib/deck/meta'
import type { DeckEntry, SessionSource } from '../lib/deck/sources'

const e = (id: string, name: string, group: string): DeckEntry => ({
  id, sourceId: 'cluster', name, group, kind: 'lxc', status: 'running', address: '10.20.0.5', port: 22, actions: ['terminal'],
})
const cluster: SessionSource = {
  id: 'cluster', label: 'Cluster', order: 0, open: () => true,
  entries: [e('a', 'proxy', 'node1'), e('b', 'db', 'node1'), e('c', 'web', 'node2')],
}
const manual: SessionSource = { id: 'manual', label: 'Added by hand', order: 1, open: () => true, entries: [e('m', 'nas', 'Hosts')] }

test('sources come out in order, grouped, with counts', () => {
  const t = buildTree([manual, cluster], emptyMeta())
  assert.deepEqual(t.map(s => s.title), ['Cluster', 'Added by hand'])
  assert.deepEqual(t[0].groups.map(g => g.title), ['node1', 'node2'])
  assert.equal(t[0].count, 3)
})

test('favourites and recent are shortcuts; a foldered entry moves out of its source', () => {
  let m = toggleFavourite(emptyMeta(), 'b')
  m = touchRecent(m, 'c')
  m = setFolder(m, 'a', 'Edge')
  const t = buildTree([cluster], m)
  assert.deepEqual(t.map(s => s.title), ['Favourites', 'Recent', 'Edge', 'Cluster'])
  assert.equal(t[3].count, 2)
  assert.equal(buildTree([cluster], toggleFavourite(m, 'b')).some(s => s.kind === 'favourites'), false)
})

test('recent is capped and most recent first', () => {
  let m = emptyMeta()
  for (let i = 0; i < 20; i++) m = touchRecent(m, `x${i}`)
  m = touchRecent(m, 'x15')
  assert.equal(m.recent.length, RECENT_MAX)
  assert.equal(m.recent[0], 'x15')
})

test('search matches names, addresses, folders and tags, and hides empty sections', () => {
  let m = setTags(emptyMeta(), 'c', parseTags('Prod, prod, web'))
  assert.deepEqual(m.tags.c, ['prod', 'web'])
  const t = buildTree([cluster, manual], m, 'prod')
  assert.deepEqual(t.map(s => s.title), ['Cluster'])
  assert.deepEqual(t[0].groups[0].entries.map(x => x.id), ['c'])
  assert.equal(buildTree([cluster, manual], m, 'zzz').length, 0)
})

test('ids that no source lists any more are ignored, and stored data is tidied', () => {
  const m = normaliseMeta({ favourites: ['gone', 'a'], folders: { gone: 'X' }, tags: { a: ['t'] }, bogus: 1 })
  const t = buildTree([cluster], m)
  assert.deepEqual(t.map(s => s.title), ['Favourites', 'Cluster'])
})

test('an empty source is hidden unless it has a hint', () => {
  const empty: SessionSource = { id: 'x', label: 'X', order: 5, open: () => true, entries: [] }
  assert.equal(buildTree([cluster, empty], emptyMeta()).some(s => s.title === 'X'), false)
  assert.equal(buildTree([cluster, { ...empty, emptyHint: 'add one' }], emptyMeta()).some(s => s.title === 'X'), true)
})
