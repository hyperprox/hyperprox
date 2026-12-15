// Favourites in the side menu (lib/favourites.ts): pinning, reordering, dropping unknown pages from the display and
// keeping them in the stored list, and what the browser's cached copy may hold.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_FAVOURITES, favKey, parseFavs, togglePin, moveFav, dropFav, visibleFavs, reorderVisible, isPinned } from '../lib/favourites'

test('pinning adds at the end, pinning again unpins, and the list stops at the limit', () => {
  assert.deepEqual(togglePin(['/a'], '/b'), ['/a', '/b'])
  assert.deepEqual(togglePin(['/a', '/b'], '/a'), ['/b'])
  assert.equal(isPinned(['/a'], '/a'), true)
  const full = Array.from({ length: MAX_FAVOURITES }, (_, i) => `/p${i}`)
  assert.equal(togglePin(full, '/new'), full)
})

test('move up and down swap neighbours; at either end the list is unchanged', () => {
  const l = ['/a', '/b', '/c']
  assert.deepEqual(moveFav(l, '/b', -1), ['/b', '/a', '/c'])
  assert.deepEqual(moveFav(l, '/b', 1), ['/a', '/c', '/b'])
  assert.equal(moveFav(l, '/a', -1), l)
  assert.equal(moveFav(l, '/c', 1), l)
  assert.equal(moveFav(l, '/zzz', 1), l)
})

test('dropping one favourite onto another takes its place', () => {
  const l = ['/a', '/b', '/c']
  assert.deepEqual(dropFav(l, '/a', '/c'), ['/b', '/c', '/a'])
  assert.deepEqual(dropFav(l, '/c', '/a'), ['/c', '/a', '/b'])
  assert.equal(dropFav(l, '/a', '/a'), l)
  assert.equal(dropFav(l, '/a', '/gone'), l)
})

test('a page that no longer exists is not shown, but stays in the stored list and keeps its place at the end', () => {
  const known = new Map([['/dashboard', 'D'], ['/plugins/plex', 'P']])
  const stored = ['/plugins/gitlab', '/plugins/plex', '/dashboard']
  const vis = visibleFavs(stored, known)
  assert.deepEqual(vis.map(v => v.id), ['/plugins/plex', '/dashboard'])
  const next = reorderVisible(stored, moveFav(vis.map(v => v.id), '/dashboard', -1))
  assert.deepEqual(next, ['/dashboard', '/plugins/plex', '/plugins/gitlab'])
})

test('the browser copy: junk is an empty list, repeats and non-paths are dropped, the limit holds, the key carries the person', () => {
  assert.deepEqual(parseFavs(null), [])
  assert.deepEqual(parseFavs('{oops'), [])
  assert.deepEqual(parseFavs('{"a":1}'), [])
  assert.deepEqual(parseFavs('["/a","/a","b",5,"/c"]'), ['/a', '/c'])
  assert.equal(parseFavs(Array.from({ length: 30 }, (_, i) => `/p${i}`)).length, MAX_FAVOURITES)
  assert.notEqual(favKey('a@x.io'), favKey('b@x.io'))
  assert.equal(favKey(), 'hyperprox-nav-favs:anon')
})
