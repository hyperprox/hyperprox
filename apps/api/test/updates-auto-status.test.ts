// The unlock screen's notice, and the Updates routes' answer about the automatic install. Counts and times only: no secrets.
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { FakeBroker } from './fakes/fake-broker'
import { buildTestApp, resetLock } from './fakes/app'
import { FileAutoRun, MemoryAutoInstall, MemoryAutoRun, recordAutoRun } from '../src/lib/updates/auto-install'
import { buildUpdatesRoutes } from '../src/routes/updates'
import { MemoryRebootState } from '../src/lib/updates/reboots'
import { MemoryStore } from '../src/lib/updates/store'
import { FakeCluster, node, policyLoad, FAST } from './updates-fake'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-autorun-'))
process.env.UPDATES_AUTO_LAST_PATH = path.join(dir, 'last.json')
const broker = new FakeBroker()
broker.addUser('owner@example.com', 'correct horse battery staple', 'owner')
const appP = buildTestApp(broker)
beforeEach(async () => { await resetLock(); fs.rmSync(process.env.UPDATES_AUTO_LAST_PATH!, { force: true }) })
after(async () => { await resetLock(); await (await appP).close() })

test('locked with a skipped install: the status says how many, and nothing else about it', async () => {
  const app = await appP
  recordAutoRun(new FileAutoRun(), { at: '2026-12-14T08:00:00Z', outcome: 'skipped-locked' })
  const s = (await app.inject({ method: 'GET', url: '/api/auth/status' })).json()
  assert.equal(s.locked, true)
  assert.deepEqual(s.updatesSkipped, { count: 1, at: '2026-12-14T08:00:00Z' })
  assert.deepEqual(Object.keys(s.updatesSkipped).sort(), ['at', 'count'])
})

test('locked with nothing skipped, or after an install started: no notice', async () => {
  const app = await appP
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/status' })).json().updatesSkipped, undefined)
  recordAutoRun(new FileAutoRun(), { at: 'a', outcome: 'skipped-locked' })
  recordAutoRun(new FileAutoRun(), { at: 'b', outcome: 'started', jobId: 'j' })
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/status' })).json().updatesSkipped, undefined)
})

async function routes(unlocked: boolean) {
  const run = new MemoryAutoRun()
  const auto = new MemoryAutoInstall(); auto.save({ enabled: true })
  const app = Fastify({ logger: false })
  app.addHook('onRequest', async req => { (req as any).session = { sid: 's', role: 'admin', email: 'admin@example.com' } })
  await app.register(buildUpdatesRoutes({
    store: new MemoryStore(), exec: new FakeCluster({ nodes: [node('node-a')], guests: [] }), loadPolicy: policyLoad('nodes:\n  default: { upgrade: upgrade }\n'), timing: FAST,
    rebootState: new MemoryRebootState(), autoInstall: auto, autoRun: run, isUnlocked: () => unlocked, hostname: 'not-a-guest',
  }), { prefix: '/api/updates' })
  await app.ready()
  return { app, run }
}

test('GET auto-install: the last outcome is told with its words, and the outlook says whether it can run', async () => {
  const { app, run } = await routes(true)
  recordAutoRun(run, { at: '2026-12-14T08:00:00Z', outcome: 'skipped-locked' })
  const j = (await app.inject({ method: 'GET', url: '/api/updates/auto-install' })).json()
  assert.equal(j.enabled, true)
  assert.equal(j.last.outcome, 'skipped-locked')
  assert.ok(typeof j.last.when === 'string' && j.last.when.length > 0)
  assert.ok(j.outlook && typeof j.outlook.certain === 'boolean')
  assert.ok(['ok', 'locked', 'idle', 'restart'].includes(j.outlook.why))
  assert.ok(!JSON.stringify(j).match(/password|secret|token/i))
  await app.close()
})

test('GET auto-install while locked: the outlook says locked, never certain', async () => {
  const { app } = await routes(false)
  const j = (await app.inject({ method: 'GET', url: '/api/updates/auto-install' })).json()
  assert.equal(j.outlook.certain, false)
  await app.close()
})
