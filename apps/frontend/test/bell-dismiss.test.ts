// Clearing bell items: a cleared item stays hidden while it is unchanged or better, and comes back when it changes
// or gets worse; a critical one also comes back after 24 hours. The badge counts only what is shown.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { BellItem } from '../lib/bell-items'
import { bellSummary } from '../lib/bell-items'
import { CRIT_COMES_BACK_MS, dismissalFor, itemShape, normaliseDismissed, splitCleared, stillCleared, withCleared, withRestored } from '../lib/bell-dismiss'

const item = (key: string, over: Partial<BellItem> = {}): BellItem =>
  ({ key, source: 'cluster', tone: 'warn', title: '3 guests need security updates', detail: 'On node-a', href: '/updates', hrefLabel: 'Open Updates', ...over })
const T = 1_800_000_000_000

test('unchanged or better stays cleared; worse, reworded or new comes back', () => {
  const d = dismissalFor(item('u'), T)
  assert.equal(stillCleared(item('u'), d, T + 1000), true, 'unchanged')
  assert.equal(stillCleared(item('u', { title: '2 guests need security updates' }), d, T), true, 'a count going down is better')
  assert.equal(stillCleared(item('u', { title: '4 guests need security updates' }), d, T), false, 'a count going up')
  assert.equal(stillCleared(item('u', { tone: 'crit' }), d, T), false, 'the tone got worse')
  assert.equal(stillCleared(item('u', { tone: 'info' }), d, T), true, 'the tone got better')
  assert.equal(stillCleared(item('u', { detail: 'On node-b' }), d, T), false, 'the words changed')
  assert.equal(stillCleared(item('v'), d, T), false, 'another key')
  assert.equal(stillCleared(item('u'), undefined, T), false)
})

test('decimals count as numbers: 91.5% to 93.1% is worse', () => {
  const d = dismissalFor(item('disk', { title: 'Disk 91.5% full' }), T)
  assert.deepEqual(itemShape(item('x', { title: 'Disk 91.5% full', detail: '' })).nums, [91.5])
  assert.equal(stillCleared(item('disk', { title: 'Disk 90.2% full' }), d, T), true)
  assert.equal(stillCleared(item('disk', { title: 'Disk 93.1% full' }), d, T), false)
})

test('a critical item comes back after 24 hours if it is still there; a warning does not', () => {
  const crit = item('c', { tone: 'crit', title: 'GitLab is not reachable', detail: undefined })
  const dc = dismissalFor(crit, T)
  assert.equal(stillCleared(crit, dc, T + CRIT_COMES_BACK_MS - 1), true)
  assert.equal(stillCleared(crit, dc, T + CRIT_COMES_BACK_MS), false)
  const warn = item('w')
  assert.equal(stillCleared(warn, dismissalFor(warn, T), T + 7 * CRIT_COMES_BACK_MS), true)
})

test('split, clear all, undo, bring back; the badge counts only what is shown', () => {
  const items = [item('a', { tone: 'crit', title: 'A down' }), item('b'), item('c', { tone: 'info', title: 'C note' })]
  let list = withCleared([], [items[0], items[1]], items, T)
  const { shown, cleared } = splitCleared(items, list, T + 1)
  assert.deepEqual(shown!.map(i => i.key), ['c'])
  assert.deepEqual(cleared.map(i => i.key), ['a', 'b'])
  assert.deepEqual(bellSummary(shown), { count: 1, tone: 'info', label: 'Needs attention: 1 item' })
  const before = list
  list = withCleared(list, shown!, items, T + 2)
  assert.equal(splitCleared(items, list, T + 3).shown!.length, 0)
  assert.equal(splitCleared(items, before, T + 3).shown!.length, 1, 'Undo is the list as it was')
  list = withRestored(list, [items[1]])
  assert.deepEqual(splitCleared(items, list, T + 4).shown!.map(i => i.key), ['b'])
  assert.deepEqual(splitCleared(null, list, T), { shown: null, cleared: [] }, 'nothing read, nothing claimed')
})

test('clearing again replaces the old entry, and entries for items no longer on the bell are dropped', () => {
  const old = dismissalFor(item('gone'), T)
  const a1 = dismissalFor(item('a', { title: '1 thing' }), T)
  const list = withCleared([old, a1], [item('a', { title: '5 things' })], [item('a', { title: '5 things' })], T + 5)
  assert.deepEqual(list.map(d => d.key), ['a'])
  assert.deepEqual(list[0].nums, [5])
  assert.equal(list[0].at, T + 5)
})

test('what the server sends is checked', () => {
  assert.deepEqual(normaliseDismissed(null), [])
  assert.equal(normaliseDismissed([dismissalFor(item('a'), T), { key: 'b' }, 'x']).length, 1)
  assert.match(dismissalFor(item('a'), T).sig, /^[0-9a-f]{1,8}$/, 'the server keeps a short hash, not the words')
})
