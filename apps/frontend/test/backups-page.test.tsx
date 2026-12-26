// The Backups page: the words (schedule, age), grouping and searching a storage's backups, the job form and what it
// sends, that every problem the server can name has a fix button, the guests no job covers (the backup server is never
// offered a job that writes to itself), and that nothing is a wide table (phone width).
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/backups-page.test.tsx
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import './css-stub'
import { renderToStaticMarkup } from 'react-dom/server'
import { NAV } from '../components/layout/nav'
import { Problems, NotBackedUp } from '../components/backups/OverviewTab'
import { JobsTab } from '../components/backups/JobsTab'
import {
  OVER_PAUSED, ago, canRestore, filterBackups, fixFor, formBody, formFromJob, formReady, gib, groupBackups, keepWords, newForm, scheduleWords, selectionWords, typedId,
  type BackupRow, type JobView, type Overview,
} from '../lib/backups-view'

const row = (o: Partial<BackupRow> = {}): BackupRow => ({ volid: 's:backup/ct/101/2026-01-01T00:00:00Z', storage: 's', vmid: 101, type: 'ct', time: 1_767_225_600, size: 1024 ** 3, format: 'pbs-ct', notes: '', protected: false, encrypted: false, verify: 'ok', guest: { name: 'web', exists: true }, ...o })
const job = (o: Partial<JobView> = {}): JobView => ({ id: 'daily', enabled: true, schedule: '02:00', storage: 'pbs-a', mode: 'snapshot', compress: 'zstd', comment: '', selection: { kind: 'listed', vmids: [101, 102] }, byNumber: true, keep: { 'keep-last': 3 }, notificationMode: 'auto', mailto: '', node: '', notesTemplate: '', nextRun: null, guests: [101, 102], dead: [], ...o })
const ov = (o: Partial<Overview> = {}): Overview => ({ nodes: [{ node: 'n1', online: true }], storages: [{ storage: 'pbs-a', type: 'pbs', pbs: true, serverVmid: 105, shared: true }, { storage: 'share', type: 'cifs', pbs: false, serverVmid: null, shared: true }], jobs: [job()], guests: [], notBackedUp: [], problems: [], dead: [], pools: [], unreadable: null, ...o })

test('schedules, ages and sizes read as words', () => {
  assert.equal(scheduleWords('02:00'), 'Every day at 02:00')
  assert.equal(scheduleWords('sun 01:00'), 'Sundays at 01:00')
  assert.equal(scheduleWords('mon..fri 21:30'), 'mon..fri 21:30')
  assert.equal(ago(1000, 1000 + 3 * 3600), '3 h ago')
  assert.equal(ago(1000, 1000 + 72 * 3600), '3 days ago')
  assert.equal(gib(1024 ** 3 * 1.5), '1.5 GiB')
  assert.equal(gib(null), '—')
  assert.equal(keepWords({}), 'keep everything')
  assert.equal(keepWords({ 'keep-last': 3, 'keep-daily': 7 }), 'last 3, daily 7')
  assert.match(selectionWords({ kind: 'all', exclude: [5] }, 9), /All guests except 5 \(9 now\)/)
})

test('backups group by guest, newest first, and search by name, number, note or date; "guest gone" filters', () => {
  const rows = [row(), row({ volid: 'b', time: 1_767_400_000, notes: 'before upgrade' }), row({ volid: 'c', vmid: 202, type: 'vm', guest: { name: 'db', exists: false }, time: 1_760_000_000, protected: true }), row({ volid: 'd', vmid: null, type: 'other', guest: null, time: 1 })]
  const g = groupBackups(rows)
  assert.deepEqual(g.map(x => [x.key, x.rows.length]), [['ct:101', 2], ['vm:202', 1], ['file:d', 1]])
  assert.equal(filterBackups(rows, { q: 'upgrade' }).length, 1)
  assert.equal(filterBackups(rows, { q: 'db' }).length, 1)
  assert.equal(filterBackups(rows, { q: '2026-01-0' }).length, 2)
  assert.deepEqual(filterBackups(rows, { only: 'gone' }).map(r => r.vmid), [202])
  assert.deepEqual(filterBackups(rows, { only: 'protected' }).map(r => r.vmid), [202])
  assert.equal(typedId(row()), '101')
  assert.equal(typedId(row({ vmid: null })), 'delete')
  assert.equal(canRestore(row()), true)
  assert.equal(canRestore(row({ vmid: null, type: 'other' })), false)
})

test('the job form round-trips and sends only what the server takes', () => {
  const f = formFromJob(job({ selection: { kind: 'all', exclude: [105] }, keep: { 'keep-last': 3 }, comment: 'Nightly' }))
  assert.equal(f.kind, 'all')
  assert.deepEqual(f.exclude, [105])
  const b: any = formBody({ ...f, keep: { ...f.keep, 'keep-daily': '7', 'keep-weekly': 'x' } })
  assert.deepEqual(b.selection, { kind: 'all', exclude: [105] })
  assert.deepEqual(b.keep, { 'keep-last': 3, 'keep-daily': 7 })
  assert.equal(b.comment, 'Nightly')
  assert.equal(formReady(newForm()), false)
  assert.equal(formReady({ ...newForm({ storage: 'share', vmids: [101] }) }), true)
  assert.equal(formReady({ ...newForm({ storage: 'share' }), kind: 'all' }), true)
})

test('every problem the server can name has a fix button, and each says what it does', () => {
  const codes = ['dead_ids', 'remove_guest', 'edit_job', 'backup_now', 'not_backed_up']
  for (const c of codes) assert.ok(fixFor({ code: 'x', words: 'w', fix: c, jobId: 'j', vmid: 7 }), c)
  assert.equal(fixFor({ code: 'x', words: 'w', fix: 'remove_guest', jobId: 'daily', vmid: 105 })!.label, 'Take 105 out of job daily')
  assert.equal(fixFor({ code: 'x', words: 'w' }), null)
})

test('problems show their button to an admin and say so to everyone else', () => {
  const o = ov({ problems: [{ code: 'dead_ids', fix: 'dead_ids', words: '1 backup job entry lists a guest that no longer exists (999 in daily).' }, { code: 'self_backup', fix: 'remove_guest', jobId: 'daily', vmid: 105, words: 'The server is in its own job.' }] })
  const a = renderToStaticMarkup(<Problems ov={o} admin reload={() => {}} onEdit={() => {}} onBackup={() => {}} onJump={() => {}} />)
  assert.match(a, /Remove the stale numbers/)
  assert.match(a, /Take 105 out of job daily/)
  const v = renderToStaticMarkup(<Problems ov={o} admin={false} reload={() => {}} onEdit={() => {}} onBackup={() => {}} onJump={() => {}} />)
  assert.doesNotMatch(v, /<button/)
  assert.match(v, /An admin can fix this/)
  assert.match(renderToStaticMarkup(<Problems ov={ov()} admin reload={() => {}} onEdit={() => {}} onBackup={() => {}} onJump={() => {}} />), /No problems found/)
})

test('a guest in no job: the backup server is shown the job that would back it into itself as refused, with the reason', () => {
  const o = ov({ notBackedUp: [{ type: 'ct', vmid: 105, name: 'srv', node: 'n1', running: true, isPbsServer: true, storages: [{ storage: 'share', pbs: false }], note: 'This guest hosts a backup server. It can only be backed up to a storage that is not that server, so it is never offered a job that writes there.',
    candidates: [{ id: 'daily', storage: 'pbs-a', mode: 'snapshot', schedule: '02:00', comment: '', allowed: false, why: 'srv (105) is the backup server itself, and job storage pbs-a writes to that same server.' }, { id: 'weekly', storage: 'share', mode: 'stop', schedule: 'sun 01:00', comment: '', allowed: true, why: null }] }] })
  const h = renderToStaticMarkup(<NotBackedUp ov={o} admin reload={() => {}} onNewJob={() => {}} onBackup={() => {}} />)
  assert.match(h, /never offered a job that writes there/)
  assert.match(h, /is the backup server itself/)
  assert.match(h, /<button[^>]*disabled[^>]*>[^<]*Add to job daily/)
  assert.doesNotMatch(h, /<button[^>]*disabled[^>]*>[^<]*Add to job weekly/)
  assert.match(h, /Every day at 02:00|Sundays at 01:00/)
  assert.match(h, /New job for it/)
  assert.match(renderToStaticMarkup(<NotBackedUp ov={ov()} admin reload={() => {}} onNewJob={() => {}} onBackup={() => {}} />), /Every guest is in an enabled backup job/)
})

test('the jobs list: what, when, where, and the buttons an admin has; a stale number is named', () => {
  const o = ov({ jobs: [job({ comment: 'Nightly', dead: [999] }), job({ id: 'weekly', enabled: false, schedule: 'sun 01:00', storage: 'share' })] })
  const h = renderToStaticMarkup(<JobsTab ov={o} admin reload={() => {}} onRun={() => {}} edit={null} setEdit={() => {}} />)
  assert.match(h, /Nightly/)
  assert.match(h, /Sundays at 01:00/)
  assert.match(h, /stale: 999/)
  for (const b of ['New backup job', 'Edit', 'Turn off', 'Turn on', 'Run now', 'Delete']) assert.match(h, new RegExp(b))
  const v = renderToStaticMarkup(<JobsTab ov={o} admin={false} reload={() => {}} onRun={() => {}} edit={null} setEdit={() => {}} />)
  assert.doesNotMatch(v, /<button/)
  assert.match(renderToStaticMarkup(<JobsTab ov={ov({ jobs: [] })} admin reload={() => {}} onRun={() => {}} edit={null} setEdit={() => {}} />), /No backup job exists/)
})

test('Backups is in the menu, and nothing on the page is a wide table (it has to work at phone width)', () => {
  const item = NAV.flatMap(g => g.items).find(i => i.href === '/backups')
  assert.ok(item)
  assert.match(item!.keywords ?? '', /restore/)
  for (const f of ['app/backups/page.tsx', ...fs.readdirSync(path.join(__dirname, '..', 'components/backups')).map(x => `components/backups/${x}`)]) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
    assert.doesNotMatch(src, /<table|<thead|<tr[ >]/, `${f} uses a table`)
  }
})

test('no page offers a restore over a guest or a smaller disk; both restore dialogs say why, and new-guest restores stay', () => {
  const read = (f: string) => fs.readFileSync(path.join(__dirname, '..', 'components', f), 'utf8')
  for (const f of ['backups/ContentsTab.tsx', 'plugins/pbs/PbsBackups.tsx']) { const t = read(f); assert.ok(!/restore\/over/.test(t), f); assert.ok(t.includes('{OVER_PAUSED}'), f); assert.match(t, /restore\/new/) }
  assert.match(OVER_PAUSED, /^Restoring over an existing guest is paused until it has been proved on real servers\. Restoring a backup as a new guest works\.$/)
  assert.ok(!/\/shrink|restore-original|make it smaller'/i.test(read('guest-config/DiskWizard.tsx') + read('guest-config/GuestDrawer.tsx')))
})
