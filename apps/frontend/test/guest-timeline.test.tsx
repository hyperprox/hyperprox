// The History tab: day groups in the reader's timezone, filters, and what a row shows.
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { groupByDay, filterItems } from '../components/guest-config/timeline-view'
import { TimelineRow } from '../components/guest-config/GuestTimeline'
import type { TimelineItem } from '../components/guest-config/types'

const item = (id: string, at: string, category: TimelineItem['category'], o: Partial<TimelineItem> = {}): TimelineItem =>
  ({ id, at, category, source: 'task', words: id, actor: 'root', node: 'node-a', outcome: 'ok', ...o })

test('days are cut in the given timezone, with Today and Yesterday named', () => {
  const now = new Date('2026-01-10T12:00:00Z')
  const items = [item('a', '2026-01-10T03:30:00Z', 'power'), item('b', '2026-01-10T01:00:00Z', 'power'), item('c', '2026-01-09T20:00:00Z', 'power'), item('d', '2026-01-05T10:00:00Z', 'power')]
  const utc = groupByDay(items, now, 'UTC')
  assert.deepEqual(utc.map(g => [g.label, g.items.length]).slice(0, 2), [['Today', 2], ['Yesterday', 1]])
  assert.equal(utc.length, 3)
  // Toronto is five hours behind: the first three events all fall on its 9th, so they are "Yesterday" there.
  const tor = groupByDay(items, now, 'America/Toronto')
  assert.deepEqual(tor.map(g => [g.label, g.items.length]).slice(0, 1), [['Yesterday', 3]])
  assert.equal(tor.length, 2)
})

test('filters pick one category; All keeps everything', () => {
  const items = [item('a', '2026-01-10T00:00:00Z', 'power'), item('b', '2026-01-10T00:00:00Z', 'backups'), item('c', '2026-01-10T00:00:00Z', 'moves')]
  assert.equal(filterItems(items, 'all').length, 3)
  assert.deepEqual(filterItems(items, 'backups').map(i => i.id), ['b'])
})

test('a failed backup row shows its words, who, where and the failure; admins get a task log button, viewers do not', () => {
  const it = item('Backup failed', '2026-01-10T00:00:00Z', 'backups', { outcome: 'failed', problem: 'job errors', upid: 'UPID:node-a:1:vzdump:901:root@pam:' })
  const admin = renderToStaticMarkup(<TimelineRow it={it} canAdmin onRevert={() => {}} logOf={() => {}} />)
  assert.match(admin, /Backup failed/); assert.match(admin, /root · node-a · failed/); assert.match(admin, /job errors/); assert.match(admin, /Task log/)
  const viewer = renderToStaticMarkup(<TimelineRow it={it} canAdmin={false} onRevert={() => {}} logOf={() => {}} />)
  assert.doesNotMatch(viewer, /Task log/)
})

test('a config row keeps its revert buttons', () => {
  const it = item('Config changed', '2026-01-10T00:00:00Z', 'config', { source: 'config', config: { id: 'h1', kind: 'edit', tag: null, changes: [{ key: 'memory', words: 'Memory 512 to 1024' }], problems: [] } })
  const html = renderToStaticMarkup(<TimelineRow it={it} canAdmin onRevert={() => {}} logOf={() => {}} />)
  assert.match(html, /Memory 512 to 1024/); assert.match(html, /Revert this change/); assert.match(html, /Return to this version/)
})
