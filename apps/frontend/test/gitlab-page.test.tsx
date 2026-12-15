// GitLab & Runners page: the pure rules (fix buttons, durations, which fix a pipeline offers) and the rendered pieces
// (disabled fix buttons say why; the token never reaches the page). Invented names.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/gitlab-page.test.tsx
import "./css-stub"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { busyWord, chipClass, duration, fixState, hot, jobRunnerMap, jobProgress, liveElapsed, pct, pipelineFix, runnerLabel, runnerWord, slotRows, tagWords, cardWords, type NodeTile, type Job, type Overview, type Pipeline, type Runner, type RunnerJob } from '../components/plugins/gitlab/logic'

const job = (o: Partial<Job> = {}): Job => ({ id: 1, name: 'tests', stage: 'tests', state: 'passed', stuck: false, durationSec: 10, runner: null, runnerId: null, tags: [], elapsedSec: null, ...o })
const pl = (jobs: Job[], state: Pipeline['state'] = 'passed'): Pipeline => ({ id: 5, ref: 'main', state, ageSec: 10, durationSec: 60, stuck: jobs.some(j => j.stuck), stages: [{ name: 'tests', jobs }] })
const runner = (o: Partial<Runner> = {}): Runner => ({ id: 1, name: 'runner-a', state: 'online', tags: [], running: 2, slots: 4, jobs: [], machines: 1, offlineMin: null, pausedNote: null, where: null, remote: null, ...o })

test('fix buttons: off unless actions are on and the reader may act, and each says why', () => {
  assert.deepEqual(fixState(true, true), { enabled: true, why: null })
  assert.equal(fixState(false, true).enabled, false); assert.match(fixState(false, true).why!, /Allow actions/)
  assert.equal(fixState(true, false).enabled, false); assert.match(fixState(true, false).why!, /operator/)
})

test('words and numbers', () => {
  assert.equal(duration(null), '--'); assert.equal(duration(38), '38 s'); assert.equal(duration(130), '2m 10s'); assert.equal(duration(3900), '1h 05m')
  assert.equal(pct(0.414), '41%'); assert.equal(pct(null), '--'); assert.equal(hot(0.86), true); assert.equal(hot(0.4), false)
  assert.match(runnerWord(runner({ state: 'offline', offlineMin: 14 })), /14 min/); assert.equal(runnerWord(runner({ state: 'paused' })), 'Paused')
  assert.equal(chipClass('failed', false), 'fail'); assert.equal(chipClass('pending', true), 'pen'); assert.equal(chipClass('passed', false), 'ok'); assert.equal(chipClass('manual', false), 'man')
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

const rj = (id: number, o: Partial<RunnerJob> = {}): RunnerJob => ({ id, name: `job-${id}`, project: { id: 3, name: 'demo-app' }, pipeline: 40 + id, ref: 'main', elapsedSec: 30, typicalSec: null, ...o })
const tile = (node: string, runners: Runner[]) => ({ cluster: 'home', node, online: true, cpu: 0.2, ram: 0.3, runners, remote: false, clusterName: 'Home', nodeKnown: true })
const ov = (runners: Runner[], unplaced: Runner[] = []) => ({ clusters: [{ id: 'home', name: 'Home', remote: false, readable: true, nodes: runners.map((r, i) => tile(`node-${i + 1}`, [r])) }], unplaced })

test('a runner card: one row per busy slot, idle ghosts up to the known limit, and "N/M busy" or just "N busy"', () => {
  const r = runner({ running: 2, slots: 4, jobs: [rj(1), rj(2)] })
  assert.deepEqual(slotRows(r).map(x => x.job?.id ?? null), [1, 2, null, null]); assert.equal(busyWord(r), '2/4 busy')
  const unknown = runner({ running: 1, slots: null, jobs: [rj(5)] })
  assert.equal(slotRows(unknown).length, 1); assert.equal(busyWord(unknown), '1 busy')
  assert.equal(slotRows(runner({ running: 0, slots: 2, jobs: [] })).every(x => x.job === null), true)
})

test('each running job maps to the runner holding it, and a chip names the node', () => {
  const a = runner({ id: 10, jobs: [rj(1)], running: 1 }), b = runner({ id: 11, jobs: [rj(2), rj(3)], running: 2 }), c = runner({ id: 12, jobs: [rj(9)], running: 1 })
  const o = ov([a, b], [c])
  const m = jobRunnerMap(o)
  assert.equal(m.get(1)!.id, 10); assert.equal(m.get(3)!.id, 11); assert.equal(m.get(9)!.id, 12); assert.equal(m.get(99), undefined)
  assert.equal(runnerLabel(o, 11, 'hpx-runner-b'), 'node-2'); assert.equal(runnerLabel(o, 12, 'loose-runner'), 'loose-runner'); assert.equal(runnerLabel(o, null, null), null)
})

test('timers: the server reading plus the time since it arrived, never negative', () => {
  assert.equal(liveElapsed(30, 1000, 6000), 35); assert.equal(liveElapsed(null, 0, 5000), null); assert.equal(liveElapsed(5, 9000, 1000), 0)
})

test('the page draws the runner map and legend pieces', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../components/plugins/gitlab/GitlabPage.tsx', import.meta.url), 'utf8')
  assert.match(src, /<NetMap /); assert.match(src, /manual: click to run/); assert.match(src, /play-job/)
})

test('progress is elapsed over the last passing time, capped at 95%; no history means no number', () => {
  assert.deepEqual(jobProgress(60, 240), { pct: 25, left: '~3m left' })
  assert.equal(jobProgress(500, 240)!.pct, 95); assert.equal(jobProgress(500, 240)!.left, 'longer than usual')
  assert.equal(jobProgress(60, null), null); assert.equal(jobProgress(null, 100), null)
})

test('the deploy wizard offers a remote cluster that can take a runner, says why one cannot, and sends the cluster', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../components/plugins/gitlab/GitlabPage.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /cannot create containers on a remote cluster yet/)
  assert.match(src, /disabled=\{!r\.deployable\}/); assert.match(src, /\{r\.reason \?\? 'No node can take a runner\.'\}/); assert.match(src, /r\.help\.commands\.map/)
  assert.match(src, /\{ node, name, \.\.\.\(remoteSel \? \{ cluster: remoteSel\.id \} : \{\}\) \}/)
  assert.match(src, /can reach GitLab \(nothing is made if it cannot\)/)
})

test('a remote runner: its card is the remote\'s name with its node and guest, the raw remote tag reads "on <name>", and an unknown node shows no load', () => {
  const r = runner({ tags: ['hyperprox', 'remote-cabin', 'slots-2'], where: { cluster: 'cabin', node: 'cabin-1', vmid: 201 }, remote: { id: 'cabin', name: 'Cabin Lab' } })
  assert.deepEqual(tagWords(r), ['hyperprox', 'on Cabin Lab', 'slots-2'])
  const known: NodeTile = { cluster: 'cabin', node: 'cabin-1', online: true, cpu: 0.2, ram: 0.4, runners: [r], remote: true, clusterName: 'Cabin Lab', nodeKnown: true }
  assert.deepEqual(cardWords(known), { title: 'Cabin Lab', sub: 'node cabin-1 · guest 201' })
  assert.deepEqual(cardWords({ ...known, node: 'Cabin Lab', nodeKnown: false, cpu: null, ram: null }), { title: 'Cabin Lab', sub: 'node not known' })
  assert.deepEqual(cardWords(tile('node-1', [])), { title: 'node-1', sub: null })
  const o = { clusters: [{ id: 'cabin', name: 'Cabin Lab', remote: true, readable: true, nodes: [{ ...known, node: 'Cabin Lab', nodeKnown: false, cpu: null, ram: null }] }], unplaced: [] }
  assert.equal(runnerLabel(o, 1, 'x'), 'Cabin Lab')
})

test('the remote cluster is drawn once, inside its own section with the live runner card and a small Add runner button; no false "only jobs marked safe"', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../components/plugins/gitlab/GitlabPage.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /only jobs marked safe/)
  assert.doesNotMatch(src, /\[\.\.\.home, \.\.\.remote\]/)
  const map = (await import('node:fs')).readFileSync(new URL('../components/plugins/gitlab/NetMap.tsx', import.meta.url), 'utf8')
  assert.match(map, /\+ Add runner<\/button>/)
  const unknown: NodeTile = { cluster: 'cabin', node: 'Cabin Lab', online: true, cpu: null, ram: null, runners: [runner({ where: { cluster: 'cabin', node: null, vmid: null } })], remote: true, clusterName: 'Cabin Lab', nodeKnown: false }
  assert.deepEqual(cardWords(unknown), { title: 'Cabin Lab', sub: 'node not known' })
})
