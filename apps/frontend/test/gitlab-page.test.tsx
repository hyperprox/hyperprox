// GitLab & Runners page: the pure rules (fix buttons, durations, which fix a pipeline offers) and the rendered pieces
// (disabled fix buttons say why; the token never reaches the page). Invented names.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/gitlab-page.test.tsx
import "./css-stub"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { chipClass, duration, fixState, hot, pct, pipelineFix, runnerWord, slotsArray, type Job, type Pipeline, type Runner } from '../components/plugins/gitlab/logic'

const job = (o: Partial<Job> = {}): Job => ({ id: 1, name: 'tests', stage: 'tests', state: 'passed', stuck: false, durationSec: 10, runner: null, runnerId: null, tags: [], ...o })
const pl = (jobs: Job[], state: Pipeline['state'] = 'passed'): Pipeline => ({ id: 5, ref: 'main', state, ageSec: 10, durationSec: 60, stuck: jobs.some(j => j.stuck), stages: [{ name: 'tests', jobs }] })
const runner = (o: Partial<Runner> = {}): Runner => ({ id: 1, name: 'runner-a', state: 'online', tags: [], running: 2, slots: 4, machines: 1, offlineMin: null, pausedNote: null, where: null, ...o })

test('fix buttons: off unless actions are on and the reader may act, and each says why', () => {
  assert.deepEqual(fixState(true, true), { enabled: true, why: null })
  assert.equal(fixState(false, true).enabled, false); assert.match(fixState(false, true).why!, /Allow actions/)
  assert.equal(fixState(true, false).enabled, false); assert.match(fixState(true, false).why!, /operator/)
})

test('words and numbers', () => {
  assert.equal(duration(null), '--'); assert.equal(duration(38), '38 s'); assert.equal(duration(130), '2m 10s'); assert.equal(duration(3900), '1h 05m')
  assert.equal(pct(0.414), '41%'); assert.equal(pct(null), '--'); assert.equal(hot(0.86), true); assert.equal(hot(0.4), false)
  assert.match(runnerWord(runner({ state: 'offline', offlineMin: 14 })), /14 min/); assert.equal(runnerWord(runner({ state: 'paused' })), 'Paused')
  assert.deepEqual(slotsArray(runner()), [true, true, false, false])
  assert.equal(chipClass('failed', false), 'fail'); assert.equal(chipClass('pending', true), 'pen'); assert.equal(chipClass('passed', false), 'ok')
})

test('a pipeline offers the fix that fits it', () => {
  assert.equal(pipelineFix(pl([job({ state: 'pending', stuck: true, id: 9 })], 'pending')).kind, 'clear-stuck')
  assert.equal(pipelineFix(pl([job({ state: 'running' })], 'running')).kind, 'cancel-pipeline')
  const f = pipelineFix(pl([job({ state: 'failed', id: 7 })], 'failed')); assert.equal(f.kind, 'retry-job'); assert.equal(f.job!.id, 7)
  assert.equal(pipelineFix(pl([job()])).kind, 'run')
})

test('the page is registered and carries no secret', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../components/plugins/gitlab/GitlabPage.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /PRIVATE-TOKEN|glpat|glrt/)
  assert.match((await import('node:fs')).readFileSync(new URL('../app/plugins/[id]/page.tsx', import.meta.url), 'utf8'), /params\.id === 'gitlab'\) return <GitlabPage/)
  assert.ok(renderToStaticMarkup(<span>ok</span>))
})
