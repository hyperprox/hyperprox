// Proxmox Backup Server: each backup group judged by its cluster's backup jobs (lib/pbs/job-rules.ts): schedule
// intervals, deleted guests (kept, or still listed in a job), guests in no job, the per-job stale threshold, the
// fallback with no cluster, the health reason and the dashboard card that follow the same rules.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { allowedHours, applyJobRules, cadenceWord, deletionState, judgeGroup, loadJobContexts, scheduleIntervalHours, type JobContext } from '../src/lib/pbs/job-rules'
import { buildReading, groupsFromSnapshots, type PbsReading } from '../src/lib/pbs/parse'
import { tileOf } from '../src/plugins/pbs'

const NOW = 1_800_000_000
const H = 3600

test('schedule intervals: daily, weekly, weekdays, several a day, keywords, dates; unknown is null', () => {
  const cases: Array<[string, number | null]> = [
    ['02:00', 24], ['21:30', 24], ['sun 01:00', 168], ['sat 06:00', 168], ['mon..fri 21:30', 72], ['mon,thu 03:00', 96],
    ['mon..sun 02:00', 24], ['*:0/15', 1], ['0/6:00', 6], ['2,14:00', 12], ['daily', 24], ['weekly', 168], ['hourly', 1],
    ['monthly', 744], ['*-*-01 03:00', 744], ['fri..mon 01:00', 96], ['', null], ['whenever', null], ['12-25 03:00', 8784], ['*/2:00', 2], ['mon..fri */4:00', 72],
  ]
  for (const [s, want] of cases) assert.equal(scheduleIntervalHours(s), want, s)
  assert.equal(allowedHours(24), 26)
  assert.equal(allowedHours(168), 192)
  assert.deepEqual([24, 168, 744, 1, 6, 72].map(cadenceWord), ['Daily', 'Weekly', 'Monthly', 'Hourly', 'Every 6 h', 'Every 3 d'])
})

const OWNER = 'sync@pbs!pve'
const snap = (type: string, id: string, ageH: number, owner = OWNER) => ({ 'backup-type': type, 'backup-id': id, 'backup-time': NOW - ageH * H, owner })
const groups = (list: Array<[string, string, number]>, ns = '') => groupsFromSnapshots('main', ns, list.map(([t, i, a]) => snap(t, i, a)), NOW, 26)

const ctx = (over: Partial<JobContext> = {}): JobContext => ({
  clusterId: 'c1', cluster: 'lab', places: [{ storage: 'pbs-main', store: 'main', ns: '', username: OWNER }],
  guests: [
    { vmid: 101, kind: 'ct', node: 'node-a', name: 'web' }, { vmid: 102, kind: 'ct', node: 'node-a', name: 'db' },
    { vmid: 103, kind: 'vm', node: 'node-b', name: 'win' }, { vmid: 104, kind: 'ct', node: 'node-b', name: 'idle' },
    { vmid: 105, kind: 'ct', node: 'node-b', name: 'both' }, { vmid: 106, kind: 'ct', node: 'node-a', name: 'pooled' },
  ],
  jobs: [
    { id: 'nightly', schedule: '02:00', storage: 'pbs-main', vmid: '101,105,199' },
    { id: 'weekly', schedule: 'sun 01:00', storage: 'pbs-main', vmid: '102,103,105' },
    { id: 'off', schedule: '03:00', storage: 'pbs-main', vmid: '104', enabled: 0 },
    { id: 'elsewhere', schedule: '04:00', storage: 'local', vmid: '104' },
    { id: 'pool', schedule: 'sat 05:00', storage: 'pbs-main', pool: 'p1' },
  ],
  pools: { p1: [106] },
  ...over,
})
const FAILED: JobContext = { clusterId: 'c2', cluster: 'down', places: [], guests: [], jobs: [], pools: {}, failed: true }
const by = (list: ReturnType<typeof groups>, k: string) => list.find(g => `${g.type}/${g.id}` === k)!

test('rule 3: a guest in a job is stale only past that job\'s interval; the shortest interval wins; Daily/Weekly shown', () => {
  const gs = groups([['ct', '101', 30], ['ct', '102', 5 * 24], ['vm', '103', 9 * 24], ['ct', '105', 30], ['ct', '106', 6 * 24]]).map(g => judgeGroup(g, [ctx()], 26))
  assert.deepEqual([by(gs, 'ct/101').status, by(gs, 'ct/101').cadence, by(gs, 'ct/101').stale], ['scheduled', 'Daily', true])
  assert.deepEqual([by(gs, 'ct/102').cadence, by(gs, 'ct/102').stale, by(gs, 'ct/102').staleAfterHours], ['Weekly', false, 192], '12 d of a weekly job is fine at 5 d')
  assert.equal(by(gs, 'vm/103').stale, true, '9 d is past a weekly job')
  assert.deepEqual([by(gs, 'ct/105').cadence, by(gs, 'ct/105').stale, by(gs, 'ct/105').jobs], ['Daily', true, ['nightly', 'weekly']])
  assert.deepEqual([by(gs, 'ct/106').cadence, by(gs, 'ct/106').stale], ['Weekly', false], 'a pool job counts')
})

test('rule 2: a guest in no enabled job writing here is "not scheduled", never stale (disabled, other storage, excluded)', () => {
  const g = judgeGroup(groups([['ct', '104', 12 * 24]])[0], [ctx()], 26)
  assert.deepEqual([g.status, g.stale, g.name], ['unscheduled', false, 'idle'])
  const excl = ctx({ jobs: [{ id: 'all', schedule: '02:00', storage: 'pbs-main', all: 1, exclude: '101' }] })
  assert.equal(judgeGroup(groups([['ct', '101', 50]])[0], [excl], 26).status, 'unscheduled')
  assert.equal(judgeGroup(groups([['ct', '102', 50]])[0], [excl], 26).status, 'scheduled')
  const elsewhere = ctx({ jobs: [{ id: 'n', schedule: '02:00', storage: 'pbs-main', vmid: '101', node: 'node-b' }] })
  assert.equal(judgeGroup(groups([['ct', '101', 50]])[0], [elsewhere], 26).status, 'unscheduled', 'a job pinned to another node')
})

test('rules 1 and 4: a deleted guest keeps its old backups (grey, not stale); still listed in a job it is red, naming the job', () => {
  const gone = judgeGroup(groups([['vm', '150', 12 * 24]])[0], [ctx()], 26)
  assert.deepEqual([gone.status, gone.stale], ['deleted', false])
  const listed = judgeGroup(groups([['ct', '199', 12 * 24]])[0], [ctx()], 26)
  assert.deepEqual([listed.status, listed.stale, listed.jobs], ['deleted-listed', true, ['nightly']])
  // Another kind now has that number: this group's guest was deleted.
  assert.equal(judgeGroup(groups([['vm', '101', 50]])[0], [ctx()], 26).status, 'deleted')
})

test('a gone guest whose group another owner wrote is "unknown-owner"; with a cluster unreadable it is unknown, never deleted', () => {
  const other = judgeGroup(groupsFromSnapshots('main', '', [snap('vm', '150', 12 * 24, 'someone@pbs')], NOW, 26)[0], [ctx()], 26)
  assert.deepEqual([other.status, other.stale], ['unknown-owner', false])
  const noOwner = judgeGroup(groupsFromSnapshots('main', '', [{ 'backup-type': 'vm', 'backup-id': '150', 'backup-time': NOW - 300 * H }], NOW, 26)[0], [ctx()], 26)
  assert.equal(noOwner.status, 'unknown-owner')
  const down = judgeGroup(groups([['vm', '150', 12 * 24]])[0], [ctx(), FAILED], 26)
  assert.equal(down.status, 'unknown')
  // A guest that exists is still judged by its jobs.
  assert.equal(judgeGroup(groups([['ct', '101', 5]])[0], [ctx(), FAILED], 26).status, 'scheduled')
})

test('a pool that could not be read makes an uncovered guest unknown, never "not scheduled"', () => {
  const c = ctx({ pools: {}, poolsFailed: ['p1'] })
  assert.equal(judgeGroup(groups([['ct', '106', 50]])[0], [c], 26).status, 'unknown')
  assert.equal(judgeGroup(groups([['ct', '101', 5]])[0], [c], 26).status, 'scheduled', 'covered by another job')
})

test('rule 5: no cluster writes to this datastore or namespace: the plain 26 h rule', () => {
  const other = groups([['ct', '101', 30]], 'offsite')
  const g = judgeGroup(other[0], [ctx()], 26)
  assert.deepEqual([g.status, g.stale, g.cadence], ['unknown', true, null])
  const host = judgeGroup(groupsFromSnapshots('main', '', [snap('host', 'laptop', 30)], NOW, 26)[0], [ctx()], 26)
  assert.equal(host.status, 'unknown')
  const r = { groups: other } as PbsReading
  assert.equal(applyJobRules(r, []), r, 'no contexts: the reading as it was')
})

test('rule 6: the health reason and the dashboard card count only stale-in-job and deleted-but-listed guests', () => {
  const raw = { usage: [{ store: 'main', total: 100, used: 10 }], snapshots: { main: { '': [snap('ct', '102', 5 * 24), snap('ct', '104', 12 * 24), snap('vm', '150', 12 * 24), snap('ct', '101', 30), snap('ct', '199', 40)] } } }
  const plain = buildReading(raw, new Date(NOW * 1000))
  assert.equal(plain.health.reason, '5 guests not backed up in 26 h', 'the old rule')
  const r = applyJobRules(plain, [ctx()])
  assert.equal(r.health.reason, '2 guests not backed up on schedule')
  assert.deepEqual(r.groups.filter(g => g.stale).map(g => `${g.type}/${g.id}`).sort(), ['ct/101', 'ct/199'])
  assert.equal(tileOf([{ id: 'x', name: 'pbs', reading: r, error: null }]).headline, '2 guests not backed up on schedule')
  // All fine by the jobs: active, even with 12-day-old deleted and unscheduled groups.
  const ok = applyJobRules(buildReading({ ...raw, snapshots: { main: { '': [snap('ct', '102', 5 * 24), snap('ct', '104', 12 * 24), snap('vm', '150', 12 * 24)] } } }, new Date(NOW * 1000)), [ctx()])
  assert.equal(ok.health.state, 'active')
})

test('deletionState: deleted only when every cluster was read, the storage owns the group and no guest has the number', () => {
  assert.equal(deletionState([ctx()], 'main', '', 'vm', '101', OWNER), 'exists')
  assert.equal(deletionState([ctx()], 'main', '', 'vm', '150', OWNER), 'deleted')
  assert.equal(deletionState([ctx()], 'main', '', 'vm', '150', 'other@pbs'), 'other-owner')
  assert.equal(deletionState([ctx()], 'main', '', 'vm', '150', null), 'other-owner')
  assert.equal(deletionState([ctx()], 'main', 'other', 'vm', '150', OWNER), 'unknown')
  assert.equal(deletionState([ctx(), FAILED], 'main', '', 'vm', '150', OWNER), 'unknown', 'a cluster that could not be read')
  assert.equal(deletionState([ctx()], 'main', '', 'host', 'x', OWNER), 'exists')
})

test('loadJobContexts: GETs only, matches the storage by fingerprint, reads pools, skips clusters that fail', async () => {
  const paths: string[] = []
  const answers: Record<string, any> = {
    '/storage': [{ storage: 'pbs-main', type: 'pbs', server: '10.20.0.9', datastore: 'main', fingerprint: 'AB:CD', username: OWNER }, { storage: 'local', type: 'dir' }],
    '/cluster/resources?type=vm': [{ vmid: 101, type: 'lxc', node: 'node-a', name: 'web' }, { vmid: 5, type: 'storage' }],
    '/cluster/backup': [{ id: 'j', schedule: '02:00', storage: 'pbs-main', pool: 'p1' }, { id: 'k', schedule: '02:00', storage: 'pbs-main', pool: 'lab/web' }, { id: 'm', schedule: '02:00', storage: 'pbs-main', pool: 'gone' }, { id: 'n', schedule: '02:00', storage: 'pbs-main', pool: 'bad pool!' }],
    '/pools?poolid=p1': [{ poolid: 'p1', members: [{ vmid: 101 }] }],
    '/pools?poolid=lab%2Fweb': [{ poolid: 'lab/web', members: [{ vmid: 101 }, { vmid: 7 }] }],
  }
  const list = await loadJobContexts('https://10.20.0.9:8007', 'ab:cd', {
    clusters: () => [{ id: 'c1', name: 'lab' }, { id: 'c2', name: 'broken' }],
    pve: async (c, p) => { paths.push(`${c} ${p}`); if (c === 'c2') throw new Error('down'); return answers[p] },
  })
  assert.equal(list.length, 2)
  assert.deepEqual(list[1], { clusterId: 'c2', cluster: 'broken', places: [], guests: [], jobs: [], pools: {}, failed: true }, 'a cluster that fails is kept, as failed')
  assert.deepEqual(list[0].places, [{ storage: 'pbs-main', store: 'main', ns: '', username: OWNER }])
  assert.deepEqual(list[0].guests, [{ vmid: 101, kind: 'ct', node: 'node-a', name: 'web' }])
  assert.deepEqual(list[0].pools, { p1: [101], 'lab/web': [101, 7] })
  assert.deepEqual(list[0].poolsFailed, ['gone', 'bad pool!'])
  assert.ok(!paths.some(p => p.includes('bad pool')), 'an id it cannot accept is not sent')
})
