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
  for (const st of [{ status: 'stopped' }, { status: 'stopped', exitstatus: '' }, { status: 'stopped', exitstatus: null }] as TaskState[]) await assert.rejects(waitPveTask(from([run, st]), fast), /task failed/, 'ended, but Proxmox does not say how')
})

test('a poll without an answer does not end the wait; "no such task" does', async () => {
  await waitPveTask(from([run, new Error('ETIMEDOUT'), new Error('HTTP 595'), run, end('OK')]), fast)
  await assert.rejects(waitPveTask(from([new Error('HTTP 404 no such task')]), fast), /no such task/)
  await assert.rejects(waitPveTask(from([new Error('ETIMEDOUT')]), fast), /ETIMEDOUT/, 'in the end it does give up')
})

test('an empty answer is no answer: not an end, and not a sign of life', async () => {
  assert.equal(await waitPveTask(from([null as any, undefined as any, {} as any, run, end('OK')]), fast), null)
  let ms = 0
  await assert.rejects(waitPveTask(async () => { ms += 60_000; if (ms > 6e6) throw new Error('never gave up'); return null as any }, { ...fast, now: () => ms }), /did not say/)
})

test('how long there is no answer is told in time, not in polls; an answer starts it again', async () => {
  let ms = 0; const blind: number[] = [], o = { now: () => ms, sleep: async (n: number) => { ms += n }, onBlind: (n: number) => { blind.push(n) } }
  const slow = (minutes: number) => async () => { ms += minutes * 60_000; throw new Error('HTTP 595') }
  await assert.rejects(waitPveTask(slow(1), { ...o, blindMs: 5 * 60_000 }), /595/)
  assert.ok(ms < 6 * 60_000 && blind.length === 4, `${blind.length} polls in ${ms / 60_000} minutes`)
  ms = 0; blind.length = 0; let i = 0
  await waitPveTask(async () => { i++; ms += 60_000; if (i === 20) return end('OK'); if (i % 4 === 0) return run; throw new Error('HTTP 595') }, { ...o, blindMs: 5 * 60_000 })
  assert.ok(Math.max(...blind) < 4 * 60_000)
  await waitPveTask(from([new Error('x'), end('OK')]), { ...fast, now: () => 0 })   // a clock that stands still
  await assert.rejects(waitPveTask(from([new Error('x')]), { ...fast, now: () => 0 }), /x/)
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
