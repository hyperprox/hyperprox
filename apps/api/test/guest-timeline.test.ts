// The History tab's timeline: Proxmox tasks to plain-English events, HA decisions, merge and sort, filters, paging.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { taskEvents, auditEvents, configEvents, mergeTimeline, filterTimeline, pageTimeline, backupSizeOf, whoWords, type PveTask } from '../src/lib/guest-config/timeline'

const T0 = Date.parse('2026-01-10T00:00:00Z') / 1000
let n = 0
const task = (type: string, node: string, at: number, o: Partial<PveTask> = {}): PveTask =>
  ({ upid: `UPID:${node}:${++n}:${type}:901:root@pam:`, node, type, id: '901', user: 'root@pam', starttime: T0 + at, endtime: T0 + at + 5, status: 'OK', ...o })

test('who: users lose the realm, tokens are named as tokens', () => {
  assert.equal(whoWords('root@pam'), 'root')
  assert.equal(whoWords('ci@pve!deploy'), 'ci@pve (token deploy)')
  assert.equal(whoWords(undefined), null)
})

test('tasks map to plain words, a category, an actor, a node and an outcome; console sessions are left out', () => {
  const ev = taskEvents({ haManaged: false, tasks: [
    task('vzstart', 'node-a', 0), task('qmshutdown', 'node-a', 100), task('vzreboot', 'node-a', 200),
    task('vzsnapshot', 'node-a', 300), task('resize', 'node-a', 400), task('vncproxy', 'node-a', 500),
    task('vzstop', 'node-a', 600, { status: 'command failed: exit code 1' }),
  ] })
  assert.equal(ev.length, 6)
  const by = (w: RegExp) => ev.find(e => w.test(e.words))!
  assert.deepEqual([by(/^Started/).category, by(/^Started/).words, by(/^Started/).actor, by(/^Started/).node, by(/^Started/).outcome], ['power', 'Started on node-a', 'root', 'node-a', 'ok'])
  assert.equal(by(/Shut down/).category, 'power')
  assert.equal(by(/Snapshot/).category, 'backups')
  assert.equal(by(/resized/).category, 'config')
  const f = by(/Stop failed/)
  assert.equal(f.outcome, 'failed'); assert.match(f.problem!, /exit code 1/)
  assert.ok(ev.every(e => e.upid))
})

test('a running task is running, not ok', () => {
  const ev = taskEvents({ haManaged: false, tasks: [task('vzdump', 'node-a', 0, { endtime: undefined, status: undefined })] })
  assert.equal(ev[0].outcome, 'running'); assert.equal(ev[0].words, 'Backup running')
  // As Proxmox's node list says it: the status RUNNING is not an error.
  const live = taskEvents({ haManaged: false, tasks: [task('vzdump', 'node-a', 0, { endtime: undefined, status: 'RUNNING' }), task('vzstop', 'node-a', 9, { endtime: undefined, status: 'RUNNING' })] })
  assert.deepEqual(live.map(e => [e.outcome, e.words, e.problem]), [['running', 'Backup running', undefined], ['running', live[1].words, undefined]])
  assert.doesNotMatch(live[1].words, /fail/i)
})

test('backups: result and size, and a failed backup says so', () => {
  const ok = task('vzdump', 'node-a', 0), bad = task('vzdump', 'node-a', 1000, { status: 'job errors' })
  const ev = taskEvents({ haManaged: false, tasks: [ok, bad], sizes: { [ok.upid]: '1.55 GiB' } })
  const e = (u: string) => ev.find(x => x.upid === u)!
  assert.equal(e(ok.upid).words, 'Backed up (1.55 GiB)'); assert.equal(e(ok.upid).category, 'backups')
  assert.equal(e(bad.upid).words, 'Backup failed'); assert.equal(e(bad.upid).outcome, 'failed')
  assert.equal(backupSizeOf(['INFO: x', 'INFO: transferred 1.5 GiB in 83 seconds']), '1.5 GiB')
  assert.equal(backupSizeOf(['INFO: archive file size: 2.10GB']), '2.10GB')
  assert.equal(backupSizeOf(['INFO: nothing']), null)
})

test('HA rebalance: an orderly stop on one node then a start on another reads "chosen by HA rebalance (was on ...)"', () => {
  const ev = taskEvents({ haManaged: true, tasks: [
    task('vzstart', 'node-a', 0), task('vzshutdown', 'node-a', 10_000), task('vzmigrate', 'node-a', 10_100), task('vzstart', 'node-b', 10_200),
  ] })
  const m = ev.find(e => e.ha && e.category === 'moves' && /Started/.test(e.words))!
  assert.equal(m.words, 'Started on node-b, chosen by HA rebalance (was on node-a)')
  assert.equal(m.ha, 'rebalance'); assert.equal(m.from, 'node-a')
  assert.equal(ev.find(e => /Moved off/.test(e.words))!.words, 'Moved off node-a by HA')
})

test('HA recovery: a start on another node with no orderly leave is a recovery after a node failure', () => {
  const ev = taskEvents({ haManaged: true, tasks: [task('qmstart', 'node-a', 0), task('qmstart', 'node-c', 50_000)] })
  const m = ev.find(e => e.from === 'node-a')!
  assert.equal(m.ha, 'recovery'); assert.equal(m.words, 'Recovered by HA and started on node-c (was on node-a)')
})

test('a node change on a guest HA does not manage is a plain move, not an HA decision', () => {
  const ev = taskEvents({ haManaged: false, tasks: [task('vzstart', 'node-a', 0), task('vzshutdown', 'node-a', 100), task('vzstart', 'node-b', 200)] })
  const m = ev.find(e => e.from)!
  assert.equal(m.ha, undefined); assert.equal(m.words, 'Started on node-b (was on node-a)'); assert.equal(m.category, 'moves')
})

test('the same task read from a node and from the cluster list is one event', () => {
  const t = task('vzstart', 'node-a', 0)
  assert.equal(taskEvents({ haManaged: false, tasks: [t, { ...t }] }).length, 1)
})

test('audit rows: plain words, who, failures; other clusters and bookkeeping rows are left out', () => {
  const ev = auditEvents([
    { id: '1', action: 'updates.job.confirm', resource: 'ct/901', details: { by: 'jane@example.test' }, createdAt: new Date(T0 * 1000) },
    { id: '2', action: 'plugin.action.failed', resource: 'ct/901', details: { token: 'bot' }, createdAt: new Date(T0 * 1000 + 1000) },
    { id: '3', action: 'guest_config.apply', resource: 'lxc/901', details: {}, createdAt: new Date(T0 * 1000) },
    { id: '4', action: 'node_login.use', resource: 'node-a', details: {}, createdAt: new Date(T0 * 1000) },
    { id: '5', action: 'disk.resize', resource: 'ct/901', details: { cluster: 'other' }, createdAt: new Date(T0 * 1000) },
  ], null)
  assert.deepEqual(ev.map(e => e.id), ['audit:1', 'audit:2'])
  assert.equal(ev[0].words, 'Update run approved'); assert.equal(ev[0].actor, 'jane@example.test'); assert.equal(ev[0].category, 'hyperprox')
  assert.equal(ev[1].outcome, 'failed'); assert.equal(ev[1].actor, 'token bot')
  assert.equal(auditEvents([{ id: '5', action: 'disk.resize', resource: 'ct/901', details: { cluster: 'other' }, createdAt: new Date() }], 'other').length, 1)
})

test('config diffs keep their id for revert, and a tagged change says what it was', () => {
  const ev = configEvents([{ id: 'h1', kind: 'gpu-off', tag: 'GPU off', actor: 'jane', outcome: 'ok', createdAt: '2026-01-10T00:00:00Z', changes: [{ key: 'dev0', words: 'Removed' }], problems: [] }])
  assert.equal(ev[0].config!.id, 'h1'); assert.equal(ev[0].words, 'Config changed: GPU off'); assert.equal(ev[0].category, 'config')
})

test('merge: newest first across sources, no duplicate ids, ties stable', () => {
  const a = taskEvents({ haManaged: false, tasks: [task('vzstart', 'node-a', 0), task('vzshutdown', 'node-a', 200)] })
  const c = configEvents([{ id: 'h', kind: 'edit', tag: null, actor: 'x', outcome: 'ok', createdAt: new Date((T0 + 100) * 1000), changes: [], problems: [] }])
  const m = mergeTimeline(a, c, a)
  assert.equal(m.length, 3)
  assert.deepEqual(m.map(e => e.source), ['task', 'config', 'task'])
  assert.ok(m.every((e, i) => i === 0 || m[i - 1].at >= e.at))
})

test('filters: each category, and All', () => {
  const ev = mergeTimeline(taskEvents({ haManaged: true, tasks: [
    task('vzstart', 'node-a', 0), task('vzshutdown', 'node-a', 100), task('vzstart', 'node-b', 200), task('vzdump', 'node-b', 300), task('resize', 'node-b', 400),
  ] }), auditEvents([{ id: 'a', action: 'plugin.action', resource: 'ct/901', details: {}, createdAt: new Date() }], null))
  assert.equal(filterTimeline(ev, 'all').length, ev.length)
  assert.deepEqual(filterTimeline(ev, 'power').map(e => e.words.split(' ')[0]).sort(), ['Shut', 'Started'])
  assert.equal(filterTimeline(ev, 'moves').length, 1)
  assert.equal(filterTimeline(ev, 'backups').length, 1)
  assert.equal(filterTimeline(ev, 'config').length, 1)
  assert.equal(filterTimeline(ev, 'hyperprox').length, 1)
})

test('paging: a page, counts over everything, nextBefore for "load older", and the end', () => {
  const ev = mergeTimeline(taskEvents({ haManaged: false, tasks: Array.from({ length: 25 }, (_, i) => task('vzdump', 'node-a', i * 100)) }))
  const p1 = pageTimeline(ev, { limit: 10 })
  assert.equal(p1.events.length, 10); assert.equal(p1.counts.all, 25); assert.equal(p1.counts.backups, 25); assert.ok(p1.nextBefore)
  const p2 = pageTimeline(ev, { limit: 10, before: p1.nextBefore })
  assert.equal(p2.events.length, 10); assert.ok(p2.events[0].at < p1.events[9].at)
  const p3 = pageTimeline(ev, { limit: 10, before: p2.nextBefore })
  assert.equal(p3.events.length, 5); assert.equal(p3.nextBefore, null)
  assert.equal(pageTimeline([], {}).events.length, 0)
})
