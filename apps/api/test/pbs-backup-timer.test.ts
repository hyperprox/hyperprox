// The pass over jobs that a restart or a lost database left "running": it runs again every 20 seconds, and never twice at once.
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { startBackupSchedule } from '../src/lib/pbs/guest-backups'

test('the pass over interrupted jobs runs at start and every 20 seconds, not while one still runs, and ends with the schedule', async () => {
  let reads = 0, answer: () => void = () => {}, hang = false
  const findMany = async () => { reads++; if (hang) await new Promise<void>(r => { answer = r }); return [] }
  const settle = () => new Promise(r => setImmediate(r)), tick = async () => { mock.timers.tick(20_000); await settle() }
  mock.timers.enable({ apis: ['setInterval'] })
  try {
    const stop = startBackupSchedule({ pluginJob: { findMany } })
    await settle(); const each = reads; assert.ok(each > 0, 'at start')
    await tick(); assert.equal(reads, 2 * each)
    hang = true; await tick(); await tick(); await tick(); assert.equal(reads, 2 * each + 1, 'one waits for the database, no second one begins')
    hang = false; answer(); await settle(); reads = 0
    await tick(); assert.equal(reads, each, 'and it goes on after that')
    stop(); await tick(); assert.equal(reads, each)
  } finally { mock.timers.reset() }
})
