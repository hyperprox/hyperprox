// The backup group tiles on a backup server's page, judged by the cluster's jobs: Daily/Weekly in a job, stale only past
// that job's interval, "Not scheduled", "Deleted guest — N old backups kept" with its delete button, a deleted guest
// still listed in a job (red, naming the job), and the old 26 h rule when no cluster says.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/pbs-group-tiles.test.tsx
import { test } from 'node:test'
import assert from 'node:assert/strict'
import "./css-stub"
import { renderToStaticMarkup } from 'react-dom/server'
import { GroupTiles, tileView, type Group } from '../components/plugins/pbs/GroupTiles'

const g = (o: Partial<Group>): Group => ({ store: 'main', ns: '', type: 'ct', id: '101', count: 14, newest: 1, size: 2 ** 30, verify: 'ok', failedVerifies: 0, stale: false, ageHours: 7, ...o })

test('in a job: the cadence shows, and stale follows the job (12 d of a weekly job is red, 5 d is not)', () => {
  assert.deepEqual(tileView(g({ status: 'scheduled', cadence: 'Daily', staleAfterHours: 26 }), 26), { state: 'ok', line: '7 h ago', tag: 'Daily', fresh: 1 - 7 / 26 })
  const weeklyOk = tileView(g({ status: 'scheduled', cadence: 'Weekly', staleAfterHours: 192, ageHours: 120 }), 26)
  assert.deepEqual([weeklyOk.state, weeklyOk.tag, weeklyOk.line], ['ok', 'Weekly', '5 d ago'])
  const weeklyLate = tileView(g({ status: 'scheduled', cadence: 'Weekly', staleAfterHours: 192, ageHours: 288, stale: true }), 26)
  assert.deepEqual([weeklyLate.state, weeklyLate.line], ['stale', '12 d ago · stale'])
})

test('not scheduled is amber, a deleted guest grey with its kept backups, a deleted guest still in a job red naming the job', () => {
  const un = tileView(g({ status: 'unscheduled', ageHours: 288 }), 26)
  assert.deepEqual([un.state, un.tag, un.line], ['unscheduled', 'Not scheduled', 'Not scheduled · last 12 d ago'])
  const del = tileView(g({ status: 'deleted', ageHours: 288, count: 9 }), 26)
  assert.deepEqual([del.state, del.line], ['deleted', 'Deleted guest — 9 old backups kept'])
  const listed = tileView(g({ status: 'deleted-listed', stale: true, jobs: ['nightly'] }), 26)
  assert.equal(listed.state, 'stale')
  assert.match(listed.line, /still listed in job nightly/)
})

test('no cluster says: the old threshold rule, no tag', () => {
  assert.deepEqual([tileView(g({ status: 'unknown', ageHours: 30, stale: true }), 26).state, tileView(g({ ageHours: 30, stale: true }), 26).tag], ['stale', null])
  assert.equal(tileView(g({ verify: 'failed' }), 26).state, 'verify')
})

test('the tiles render each state, grouped by namespace, with the action a tile asks for', () => {
  const groups = [
    g({ id: '101', status: 'scheduled', cadence: 'Daily' }), g({ id: '102', status: 'scheduled', cadence: 'Weekly', ageHours: 120, staleAfterHours: 192 }),
    g({ id: '103', status: 'unscheduled', ageHours: 288 }), g({ id: '104', status: 'deleted', count: 6 }),
    g({ id: '105', status: 'deleted-listed', stale: true, jobs: ['nightly'] }), g({ id: '106', ns: 'lab', status: 'unknown', stale: true, ageHours: 40 }),
  ]
  const h = renderToStaticMarkup(<GroupTiles groups={groups} staleHours={26} actions={x => (x.status === 'deleted' ? <button>Delete old backups…</button> : x.status === 'unscheduled' ? <button>Add to backup job nightly</button> : null)} />)
  for (const s of ['ok', 'unscheduled', 'deleted', 'stale']) assert.match(h, new RegExp(`data-state="${s}"`))
  assert.match(h, /Daily/); assert.match(h, /Weekly/); assert.match(h, /Not scheduled/)
  assert.match(h, /Deleted guest — 6 old backups kept/)
  assert.match(h, /Delete old backups…/); assert.match(h, /Add to backup job nightly/)
  assert.match(h, /main \/ lab · 1/)
  assert.equal((h.match(/Delete old backups…/g) ?? []).length, 1, 'only on the deleted guest')
})

test('unknown owner: grey, labelled, never stale, and no delete offered by the page rule (status is not "deleted")', () => {
  const v = tileView(g({ status: 'unknown-owner', ageHours: 300 }), 26)
  assert.deepEqual([v.state, v.tag], ['deleted', 'Unknown owner'])
  const h = renderToStaticMarkup(<GroupTiles groups={[g({ status: 'unknown-owner' })]} staleHours={26} actions={x => (x.status === 'deleted' ? <button>Delete old backups…</button> : null)} />)
  assert.match(h, /Unknown owner/)
  assert.doesNotMatch(h, /Delete old backups/)
})
