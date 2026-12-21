// A failed job read must not end the following: it is reported, tried again, and a good read clears the report.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { followJob } from '../lib/follow-job'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

test('keeps polling after a failed read and ends when the job is done', async () => {
  const answers = [
    { ok: false, error: 'network down' },
    { ok: true, value: { state: 'running' } },
    { ok: true, value: { state: 'done' } },
  ]
  let n = 0
  const jobs: string[] = []
  const errors: Array<string | null> = []
  followJob<{ state: string }>({
    read: async () => answers[Math.min(n++, answers.length - 1)],
    onJob: j => jobs.push(j.state), onError: m => errors.push(m),
    isDone: j => j.state === 'done', delayMs: 5, retryMs: 5,
  })
  await sleep(120)
  assert.deepEqual(jobs, ['running', 'done'])
  assert.deepEqual(errors, ['network down', null, null])
  assert.equal(n, 3, 'no read after the job is done')
})

test('a read that throws is treated as a failed read, and stopping ends the polling', async () => {
  let n = 0
  const stop = followJob<number>({
    read: async () => { n++; throw new Error('bad json') },
    onJob: () => {}, onError: () => {}, isDone: () => false, delayMs: 5, retryMs: 5,
  })
  await sleep(40)
  stop()
  const seen = n
  assert.ok(seen >= 2)
  await sleep(40)
  assert.equal(n, seen)
})
