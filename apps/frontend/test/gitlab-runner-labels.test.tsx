// Runner labels: the chips the wizard and the map share, and the warnings with their fix button. Invented names only.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/gitlab-runner-labels.test.tsx
import "./css-stub"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { runnerLabels } from '../../api/src/lib/gitlab/deploy'
import { jobAsks, labelWords, runnerWarnings } from '../components/plugins/gitlab/netmap'
import { fixState, type Job, type Overview, type Runner } from '../components/plugins/gitlab/logic'
import { LabelChips, RunnerWarnings } from '../components/plugins/gitlab/NetMap'

const runner = (tags: string[], o: Partial<Runner> = {}): Runner => ({ id: 4, name: 'runner-a', state: 'online', tags, running: 0, slots: 2, jobs: [], machines: 1, offlineMin: null, pausedNote: null, where: null, remote: null, ...o })
const job = (tags: string[]): Job => ({ id: 1, name: 'build', stage: 'build', state: 'passed', stuck: false, durationSec: 5, runner: null, runnerId: null, tags, elapsedSec: null })
const ov = (jobs: Job[], queued: Array<{ tags: string[] }> = []): Pick<Overview, 'projects' | 'queued'> => ({
  projects: [{ id: 1, name: 'demo-app', priv: true, pipelines: [{ id: 2, ref: 'main', state: 'passed', ageSec: 5, durationSec: 5, stuck: false, stages: [{ name: 'build', jobs }] }] }],
  queued: queued.map((q, i) => ({ id: 90 + i, name: 'q', project: 'demo-app', tags: q.tags, ageSec: 3 })),
})

test('the chips use the same words as the map', () => {
  const html = renderToStaticMarkup(<LabelChips tags={['hyperprox', 'remote-cabin', 'cpu', 'big', 'slots-4']} runner={{ remote: { id: 'cabin', name: 'Cabin Lab' } }} />)
  for (const t of ['cpu', 'big', 'slots-4']) assert.ok(html.includes(labelWords(t).says), t)
  assert.ok(html.includes('Cabin Lab') && html.includes('4 jobs at once') && html.includes('8 GB+'))
})

test('idle: no job asks for the runner labels, and the fix adds cpu only when jobs ask for it', () => {
  const asks = jobAsks(ov([job(['gpu']), job(['gpu'])]))
  const [w] = runnerWarnings(runner(['hyperprox', 'home', 'slots-2', 'big']), asks)
  assert.equal(w.kind, 'idle')
  assert.match(w.text, /will sit idle: no job asks for label big\./)
  assert.equal(w.fix, null, 'jobs do not ask for cpu, so adding it would not help')
  const w2 = runnerWarnings(runner(['hyperprox', 'home', 'slots-2']), jobAsks(ov([job(['cpu'])])))
  assert.deepEqual(w2.map(x => x.kind), ['idle', 'no-cpu'])
  assert.deepEqual(w2[0].fix, ['hyperprox', 'home', 'slots-2', 'cpu'])
})

test('no warning when a job can use the runner, when nothing has been read, or when it is not online', () => {
  assert.deepEqual(runnerWarnings(runner(['cpu', 'slots-2']), jobAsks(ov([job(['cpu'])]))), [])
  assert.deepEqual(runnerWarnings(runner(['cpu']), []), [], 'no jobs read: nothing to compare with')
  assert.deepEqual(runnerWarnings(runner(['gpu'], { state: 'paused' }), jobAsks(ov([job(['cpu'])]))), [])
  assert.deepEqual(runnerWarnings(runner(['cpu']), jobAsks(ov([], [{ tags: ['cpu'] }]))), [], 'the waiting queue counts as asking')
  assert.deepEqual(runnerWarnings(runner(['cpu'], { runUntagged: true }), jobAsks(ov([job([])]))), [], 'a runner that takes untagged jobs can take an untagged job')
})

test('online without cpu warns, and its button sets the labels with a confirm-able action', () => {
  const r = runner(['hyperprox', 'home'])
  const ws = runnerWarnings(r, [])
  assert.deepEqual(ws.map(x => x.kind), ['no-cpu'])
  const sent: Array<Record<string, unknown>> = []
  const html = renderToStaticMarkup(<RunnerWarnings r={r} asks={[]} f={fixState(true, true)} act={async b => { sent.push(b) }} />)
  assert.match(html, /no cpu label/)
  assert.match(html, /Set labels to hyperprox, home, cpu/)
  assert.doesNotMatch(html, /disabled/)
  assert.match(renderToStaticMarkup(<RunnerWarnings r={r} asks={[]} f={fixState(false, true)} act={async () => {}} />), /disabled/)
  assert.equal(renderToStaticMarkup(<RunnerWarnings r={runner(['cpu'])} asks={[]} f={fixState(true, true)} act={async () => {}} />), '')
})

test('a wizard proposing an 8 GB runner shows cpu, big and slots-N, each with its plain words', () => {
  const tags = runnerLabels({ memoryMb: 8192, concurrency: 4 }, 'home')
  for (const t of ['cpu', 'big', 'slots-4']) assert.ok(tags.includes(t), t)
  const html = renderToStaticMarkup(<LabelChips tags={tags} />)
  assert.match(html, /cpu<\/b><span>builds on the processor/)
  assert.match(html, /big<\/b><span>8 GB\+, can take heavy test runs/)
  assert.match(html, /slots-4<\/b><span>4 jobs at once/)
  assert.doesNotMatch(html, /a label jobs can ask for/)
})
