// Real progress inside an install step, page side (#153): a percentage only when the server counted one, a moving bar
// and the time spent otherwise, the latest lines under a closed "Show details", and a reload that finds the install.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/step-progress.test.tsx
import { test } from 'node:test'
import assert from 'node:assert/strict'
import './css-stub'
import { renderToStaticMarkup } from 'react-dom/server'
import { StepProgress, stepProgressView, elapsedText, jobToRestore, runningStep } from '../components/catalogue/StepProgress'

const T0 = 1_800_000_000_000
const apt = {
  id: 'install', label: 'Install WordPress', status: 'running', startedAt: T0,
  progress: { kind: 'packages' as const, percent: 55, done: 10, total: 18, stage: 'Unpacking php8.4-common', tail: ['Unpacking php8.4-common (8.4.11-1) ...'] },
}
const wp = {
  id: 'install', label: 'Install WordPress', status: 'running', startedAt: T0,
  progress: { kind: 'working' as const, stage: 'Success: WordPress downloaded.', tail: ['Downloading WordPress 6.9.1 (en_US)...', 'Success: WordPress downloaded.'] },
}

test('a counted step shows its percent, its stage and the package count', () => {
  const v = stepProgressView(apt, T0 + 75_000)
  assert.deepEqual([v.percent, v.stage, v.elapsed], [55, 'Unpacking php8.4-common', '1m 15s'])
  const html = renderToStaticMarkup(<StepProgress step={apt} />)
  assert.match(html, /aria-valuenow="55"/)
  assert.match(html, />55%</)
  assert.match(html, /10\/18 package steps/)
})

test('a step that cannot be measured shows a moving bar and the time spent, never a percent', () => {
  const v = stepProgressView(wp, T0 + 3_725_000)
  assert.equal(v.percent, null)
  assert.equal(v.elapsed, '1h 2m')
  const html = renderToStaticMarkup(<StepProgress step={wp} />)
  assert.doesNotMatch(html, /\d+%/)
  assert.doesNotMatch(html, /aria-valuenow/)
  assert.match(html, /aria-valuetext="in progress"/)
  // A 'working' step that somehow carries a number still shows none.
  assert.equal(stepProgressView({ ...wp, progress: { ...wp.progress, percent: 40 } as any }, T0).percent, null)
  // A step with no progress at all (a setup step with no output): its own label, the bar, the time.
  const bare = stepProgressView({ id: 'verify', label: 'Check it answers', status: 'running', startedAt: T0 }, T0 + 9_000)
  assert.deepEqual([bare.percent, bare.stage, bare.elapsed], [null, 'Check it answers', '9s'])
})

test('the latest lines sit in a closed "Show details"', () => {
  const html = renderToStaticMarkup(<StepProgress step={wp} />)
  assert.match(html, /<details[^>]*><summary[^>]*>Show details<\/summary>/)
  assert.doesNotMatch(html, /<details[^>]*open/)
  assert.match(html, /Downloading WordPress 6\.9\.1/)
})

test('elapsed reads in seconds, minutes, hours', () => {
  assert.deepEqual([elapsedText(0), elapsedText(59_999), elapsedText(60_000), elapsedText(-5)], ['0s', '59s', '1m 0s', '0s'])
})

test('a reload finds the install: the one the address names, else the newest running', () => {
  const a = '0b4d7c1e-1111-4a2b-9c3d-000000000001', b = '0b4d7c1e-2222-4a2b-9c3d-000000000002'
  assert.equal(jobToRestore(a, []), a)
  assert.equal(jobToRestore(null, [{ jobId: a, startedAt: 1 }, { jobId: b, startedAt: 2 }]), b)
  assert.equal(jobToRestore('not-a-job', [{ jobId: a, startedAt: 1 }]), a)
  assert.equal(jobToRestore(null, []), null)
})

test('the running step is the one shown', () => {
  assert.equal(runningStep([{ id: 'a', status: 'done' }, { id: 'b', status: 'running' }])?.id, 'b')
  assert.equal(runningStep([{ id: 'a', status: 'done' }]), undefined)
})
