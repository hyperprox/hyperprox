// The automatic install: whether it can run (locked / unlocked / keyholder), what is written down when one is skipped
// because HyperProx was locked, the alert that goes out, and the notice on the unlock screen. Names are invented.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { autoOutlook, recordAutoRun, clearSkippedNotice, MemoryAutoRun } from '../src/lib/updates/auto-install'
import { UpdatesScheduler } from '../src/lib/updates/scheduler'
import { parsePolicy } from '../src/lib/updates/policy'
import { skippedInstallEvent, sendSkippedInstallAlert } from '../src/lib/vault/lock-alert'

const IN = (h: number) => new Date(Date.UTC(2026, 11, 14, 8, 0) + h * 3600_000)
const out = (o: object) => ({ unlocked: true, keyholder: true, idleMinutes: 30, idleLocksAt: IN(10).toISOString(), ...o })

test('outlook: unlocked with the keyholder and an idle lock past the install is certain', () => {
  const r = autoOutlook(out({}), IN(0))
  assert.equal(r.certain, true); assert.equal(r.why, 'ok')
})
test('outlook: locked now is never certain', () => {
  const r = autoOutlook(out({ unlocked: false, idleLocksAt: null }), IN(0))
  assert.equal(r.certain, false); assert.equal(r.why, 'locked')
})
test('outlook: no keyholder means a restart or deploy would lock it first', () => {
  const r = autoOutlook(out({ keyholder: false }), IN(0))
  assert.equal(r.certain, false); assert.equal(r.why, 'restart')
})
test('outlook: the idle lock ends before the install, so it is not certain even with the keyholder', () => {
  const r = autoOutlook(out({ idleLocksAt: IN(-2).toISOString() }), IN(0))
  assert.equal(r.certain, false); assert.equal(r.why, 'idle')
  assert.equal(autoOutlook(out({ idleLocksAt: null }), IN(0)).why, 'idle', 'unknown idle end is not promised')
})

test('a skipped install is recorded, counted, and cleared by a started one or a manual update', () => {
  const s = new MemoryAutoRun()
  recordAutoRun(s, { at: '2026-12-14T08:00:00Z', outcome: 'skipped-locked' })
  recordAutoRun(s, { at: '2026-12-15T08:00:00Z', outcome: 'skipped-locked' })
  assert.equal(s.load().skippedLocked, 2)
  assert.equal(s.load().last?.outcome, 'skipped-locked')
  recordAutoRun(s, { at: '2026-12-15T09:00:00Z', outcome: 'skipped-busy' })
  assert.equal(s.load().skippedLocked, 2, 'busy does not change the count')
  clearSkippedNotice(s)
  assert.equal(s.load().skippedLocked, 0)
  assert.equal(s.load().last?.outcome, 'skipped-busy', 'the last outcome stays')
  recordAutoRun(s, { at: 'x', outcome: 'skipped-locked' })
  recordAutoRun(s, { at: '2026-12-16T08:00:00Z', outcome: 'started', jobId: 'j1' })
  assert.equal(s.load().skippedLocked, 0)
})

function scheduler(unlocked: boolean) {
  const records: any[] = [], alerts: Date[] = []; let started = 0
  const policy = parsePolicy('schedule:\n  enabled: true\n  cron: "0 8 * * *"\n')
  const s = new UpdatesScheduler({
    runner: { start: async () => { started++; return { id: 'job1' } as any } }, isUnlocked: () => unlocked,
    loadPolicy: () => ({ loaded: true, path: '/t', policy }), now: () => new Date(2026, 11, 14, 8, 0, 20), tz: () => undefined,
    record: r => records.push(r), onSkippedLocked: at => alerts.push(at),
  })
  ;(s as any).last = new Date(2026, 11, 14, 7, 59, 0)
  return { s, records, alerts, started: () => started }
}

test('scheduler: due while locked records "skipped-locked" and raises the alert once; nothing starts', async () => {
  const { s, records, alerts, started } = scheduler(false)
  assert.equal(await s.tick(), 'locked')
  assert.equal(started(), 0)
  assert.deepEqual(records.map(r => r.outcome), ['skipped-locked'])
  assert.equal(alerts.length, 1)
})
test('scheduler: due while unlocked starts, records "started" with the job, and sends no alert', async () => {
  const { s, records, alerts, started } = scheduler(true)
  assert.equal(await s.tick(), 'started')
  assert.equal(started(), 1)
  assert.deepEqual(records.map(r => [r.outcome, r.jobId]), [['started', 'job1']])
  assert.equal(alerts.length, 0)
})

test('the alert: a critical "vault" event that carries the words and no secrets, sent by the locked channel path', async () => {
  const e = skippedInstallEvent('Mon 08:00')
  assert.equal(e.severity, 'critical')
  assert.ok(e.type.startsWith('vault.'), 'family vault, so the seeded lock channel takes it')
  assert.match(e.lines.join(' '), /Automatic updates skipped Mon 08:00: HyperProx was locked/)
  const sent: any[] = []
  const notify: any = { lockSeeded: () => true, deliverLocked: async (ev: any) => { sent.push(ev); return { result: 'sent', kinds: ['discord'], failures: [] } } }
  assert.equal(await sendSkippedInstallAlert('Mon 08:00', { notify }), 'sent')
  assert.equal(sent.length, 1)
  assert.equal(await sendSkippedInstallAlert('Mon 08:00', { notify: { lockSeeded: () => false } as any }), 'unconfigured')
  assert.equal(await sendSkippedInstallAlert('Mon 08:00', { notify: null as any }), 'unconfigured')
})
