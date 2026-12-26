// The one way HyperProx waits for a Proxmox task: warnings are a success, a missed poll is not a failure, and without a
// limit the wait lasts as long as Proxmox says the task runs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { taskOk, waitPveTask, type TaskState } from '../src/lib/pve-task'

const run: TaskState = { status: 'running' }, end = (exitstatus: string): TaskState => ({ status: 'stopped', exitstatus })
const from = (answers: Array<TaskState | Error>) => { let i = 0; return async () => { const a = answers[Math.min(i++, answers.length - 1)]; if (a instanceof Error) throw a; return a } }
const fast = { sleep: async () => {} }

test('OK and "WARNINGS: n" are successes, everything else is a failure', async () => {
  for (const s of ['OK', 'WARNINGS: 1', 'WARNINGS: 12']) assert.equal(taskOk(s), true, s)
  for (const s of ['', undefined, 'WARNINGS: x', 'unexpected status', 'job errors', 'NOT OK']) assert.equal(taskOk(s), false, String(s))
  assert.equal(await waitPveTask(from([run, end('OK')]), fast), null)
  assert.equal(await waitPveTask(from([run, end('WARNINGS: 2')]), fast), 'WARNINGS: 2')
  await assert.rejects(waitPveTask(from([end('exit code 1')]), fast), /exit code 1/)
})

test('a poll without an answer does not end the wait; "no such task" does', async () => {
  await waitPveTask(from([run, new Error('ETIMEDOUT'), new Error('HTTP 595'), run, end('OK')]), fast)
  await assert.rejects(waitPveTask(from([new Error('HTTP 404 no such task')]), fast), /no such task/)
  await assert.rejects(waitPveTask(from([new Error('ETIMEDOUT')]), fast), /ETIMEDOUT/, 'in the end it does give up')
})

test('no limit: a task that runs for ten hours is waited for; with one, it says the task still runs', async () => {
  let ms = 0
  await waitPveTask(async () => (ms > 10 * 3600_000 ? end('OK') : run), { sleep: async n => { ms += n } })
  await assert.rejects(waitPveTask(async () => run, { ...fast, timeoutMs: 6000 }), /still running after 6s/)
})

test('nothing else in the product decides how a task ended', () => {
  const src = join(__dirname, '..', 'src')
  const own = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts') && !f.startsWith('demo') && !f.endsWith('pve-task.ts') && /exitstatus\s*[!=]==?\s*'OK'/.test(readFileSync(join(src, f), 'utf8')))
  assert.deepEqual(own, [])
})
