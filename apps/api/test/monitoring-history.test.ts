// Settings → Monitoring history: the limits are validated, the stats come from Prometheus' own TSDB metrics, saving
// writes .env and recreates Prometheus (mocked: nothing real runs), a purge keeps the "before" figure, and every
// change is admin only, confirmed on the page, and audited.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import Fastify from 'fastify'
import { buildMonitoringHistoryRoutes } from '../src/routes/monitoring-history'
import { parseLimits, readLimits, readStats, type HistoryDeps } from '../src/lib/monitoring-history'
import { setAuditSink } from '../src/lib/audit'
import { needsConfirm } from '../src/lib/roles'
import { describeAction } from '../src/lib/confirm-text'

const NOW = Date.UTC(2026, 11, 15)
const GB = 1024 ** 3
const dirs: string[] = []
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })

function fixture(metrics: Record<string, number | null> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-monhist-'))
  dirs.push(dir)
  const envFile = path.join(dir, '.env')
  fs.writeFileSync(envFile, 'FOO=bar\nPROMETHEUS_RETENTION=90d\nPROMETHEUS_RETENTION_SIZE=40GB\n')
  const composed: string[][] = []
  const m: Record<string, number | null> = {
    prometheus_tsdb_storage_blocks_bytes: 12 * GB, prometheus_tsdb_wal_storage_size_bytes: 1 * GB,
    prometheus_tsdb_lowest_timestamp: NOW - 90 * 86_400_000, prometheus_tsdb_head_series: 30000, ...metrics,
  }
  const deps: HistoryDeps = {
    envFile, stateFile: path.join(dir, 'data', 'monitoring-history.json'), now: () => NOW,
    query: async e => m[e] ?? null, compose: async a => { composed.push(a) },
  }
  return { dir, envFile, deps, composed, metrics: m }
}

const audits: Array<{ action: string; details?: Record<string, unknown> }> = []
setAuditSink({ async write(r) { audits.push(r) } })

async function appWith(deps: HistoryDeps) {
  const app = Fastify()
  app.decorateRequest('session', null)
  app.addHook('onRequest', async req => {
    const role = req.headers['x-test-role']
    ;(req as any).session = role ? { sid: String(req.headers['x-test-sid'] ?? 's1'), role, email: 'a@example.test' } : null
    // Stand-in for the gate's confirmation check (lib/confirm.ts has its own tests).
    if (req.headers['x-test-confirmed']) (req as any).confirmedInPage = true
  })
  await app.register(buildMonitoringHistoryRoutes({ history: deps }), { prefix: '/api/settings/monitoring-history' })
  await app.ready()
  return app
}
const H = { 'x-test-role': 'admin', 'x-test-confirmed': '1' }
const URL = '/api/settings/monitoring-history'

test('limits: only 14, 30, 90 or 180 days, and a whole number of GB in range', () => {
  assert.deepEqual(parseLimits({ days: 30, maxGb: 20 }), { days: 30, maxGb: 20 })
  for (const bad of [{ days: 60, maxGb: 20 }, { days: 30, maxGb: 1 }, { days: 30, maxGb: 2.5 }, { days: 30, maxGb: 99999 }, { days: '30d', maxGb: 'x' }, null, {}]) {
    assert.equal(parseLimits(bad), null, JSON.stringify(bad))
  }
})

test('the saved limits are read from .env, with 90 days / 40 GB when absent', () => {
  const f = fixture()
  assert.deepEqual(readLimits(f.envFile), { days: 90, maxGb: 40 })
  assert.deepEqual(readLimits(path.join(f.dir, 'missing')), { days: 90, maxGb: 40 })
})

test('stats: disk used, how far back, and growth per day from the TSDB metrics', async () => {
  const f = fixture()
  const s = await readStats(f.deps)
  assert.equal(s.usedBytes, 13 * GB)
  assert.equal(Math.round(s.historySeconds! / 86_400), 90)
  assert.equal(Math.round(s.growthBytesPerDay! / (1024 ** 2)), Math.round(13 * 1024 / 90))
  assert.equal(s.headSeries, 30000)
})

test('stats: under a day of history gives no growth estimate; an empty or unreachable Prometheus says so', async () => {
  const young = await readStats(fixture({ prometheus_tsdb_lowest_timestamp: NOW - 3600_000 }).deps)
  assert.equal(young.growthBytesPerDay, null)
  const empty = await readStats(fixture({ prometheus_tsdb_lowest_timestamp: 9223372036854775 }).deps)
  assert.equal(empty.historySeconds, null)
  const down = await readStats(fixture({ prometheus_tsdb_storage_blocks_bytes: null, prometheus_tsdb_lowest_timestamp: null }).deps)
  assert.equal(down.reachable, false)
})

test('GET: an admin reads the view; below admin and signed out are refused', async () => {
  const app = await appWith(fixture().deps)
  const r = await app.inject({ url: URL, headers: { 'x-test-role': 'admin' } })
  assert.equal(r.statusCode, 200)
  const d = r.json().data
  assert.deepEqual(d.limits, { days: 90, maxGb: 40 })
  assert.deepEqual(d.options, [14, 30, 90, 180])
  assert.equal(d.lastPurge, null)
  assert.equal((await app.inject({ url: URL, headers: { 'x-test-role': 'operator' } })).statusCode, 403)
  assert.equal((await app.inject({ url: URL })).statusCode, 403)
  await app.close()
})

test('PUT: bad values are refused and nothing is written or restarted', async () => {
  const f = fixture(); const app = await appWith(f.deps)
  const r = await app.inject({ method: 'PUT', url: URL, headers: H, payload: { days: 45, maxGb: 40 } })
  assert.equal(r.statusCode, 400)
  assert.equal(f.composed.length, 0)
  assert.match(fs.readFileSync(f.envFile, 'utf8'), /PROMETHEUS_RETENTION=90d/)
  await app.close()
})

test('PUT: without a confirmation nothing runs; with one it writes .env, audits, and recreates only Prometheus', async () => {
  const f = fixture(); const app = await appWith(f.deps)
  audits.length = 0
  const no = await app.inject({ method: 'PUT', url: URL, headers: { 'x-test-role': 'admin' }, payload: { days: 30, maxGb: 20 } })
  assert.equal(no.statusCode, 403)
  assert.equal(f.composed.length, 0)
  const r = await app.inject({ method: 'PUT', url: URL, headers: H, payload: { days: 30, maxGb: 20 } })
  assert.equal(r.statusCode, 200)
  const env = fs.readFileSync(f.envFile, 'utf8')
  assert.match(env, /^PROMETHEUS_RETENTION=30d$/m)
  assert.match(env, /^PROMETHEUS_RETENTION_SIZE=20GB$/m)
  assert.match(env, /^FOO=bar$/m)
  assert.deepEqual(f.composed, [['up', '-d', '--no-deps', 'prometheus']])
  assert.equal(audits[0].action, 'monitoring.history')
  assert.equal(audits[0].details?.days, 30)
  assert.equal(audits[0].details?.wasDays, 90)
  assert.deepEqual(r.json().data.limits, { days: 30, maxGb: 20 })
  await app.close()
})

test('PUT: an API token and a non-admin are refused', async () => {
  const f = fixture(); const app = await appWith(f.deps)
  const tok = await app.inject({ method: 'PUT', url: URL, headers: { ...H, 'x-test-sid': 'token:abc' }, payload: { days: 30, maxGb: 20 } })
  assert.equal(tok.statusCode, 403)
  const op = await app.inject({ method: 'PUT', url: URL, headers: { ...H, 'x-test-role': 'operator' }, payload: { days: 30, maxGb: 20 } })
  assert.equal(op.statusCode, 403)
  assert.equal(f.composed.length, 0)
  await app.close()
})

test('a compose failure is reported, not hidden', async () => {
  const f = fixture(); f.deps.compose = async () => { throw new Error('docker not found') }
  const app = await appWith(f.deps)
  const r = await app.inject({ method: 'PUT', url: URL, headers: H, payload: { days: 30, maxGb: 20 } })
  assert.equal(r.statusCode >= 500, true)
  await app.close()
})

test('purge: must be shorter than what is kept; keeps the size limit; remembers the disk used before', async () => {
  const f = fixture(); const app = await appWith(f.deps)
  const same = await app.inject({ method: 'POST', url: `${URL}/purge`, headers: H, payload: { days: 90 } })
  assert.equal(same.statusCode, 400)
  assert.equal(same.json().code, 'not_shorter')
  assert.equal(f.composed.length, 0)
  audits.length = 0
  const r = await app.inject({ method: 'POST', url: `${URL}/purge`, headers: H, payload: { days: 14 } })
  assert.equal(r.statusCode, 200)
  assert.match(fs.readFileSync(f.envFile, 'utf8'), /^PROMETHEUS_RETENTION_SIZE=40GB$/m)
  assert.deepEqual(r.json().data.limits, { days: 14, maxGb: 40 })
  assert.equal(audits[0].action, 'monitoring.history.purge')
  assert.equal(r.json().data.lastPurge.usedBytesBefore, 13 * GB)
  assert.equal(r.json().data.lastPurge.freedBytes, 0)
  // After Prometheus' retention pass the blocks are smaller: the page shows what was freed.
  f.metrics.prometheus_tsdb_storage_blocks_bytes = 3 * GB
  const later = await app.inject({ url: URL, headers: { 'x-test-role': 'admin' } })
  assert.equal(later.json().data.lastPurge.freedBytes, 9 * GB)
  await app.close()
})

test('the changes need an in-page confirmation, and the confirmation says Prometheus restarts', () => {
  assert.equal(needsConfirm('PUT', '/api/settings/monitoring-history'), true)
  assert.equal(needsConfirm('POST', '/api/settings/monitoring-history/purge'), true)
  assert.equal(needsConfirm('GET', '/api/settings/monitoring-history'), false)
  assert.match(describeAction('PUT', '/api/settings/monitoring-history', '/api/settings/monitoring-history', {}, { days: 30, maxGb: 20 }), /30 days.*20 GB.*graphs blink/)
  assert.match(describeAction('POST', '/api/settings/monitoring-history/purge', '/api/settings/monitoring-history/purge', {}, { days: 14 }), /older than 14 days.*graphs blink/)
})
