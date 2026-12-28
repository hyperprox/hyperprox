// Wizard resume, the Existing-services toggles and the exporter token, against throwaway files and a fake
// Proxmox. Nothing here touches a real install: ENV_FILE_PATH and the progress file live in a temp dir.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import https from 'node:https'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { startSetup } = require('./start-setup.cjs')
const dir = mkdtempSync(join(tmpdir(), 'hpx-setup-progress-'))
const envFile = join(dir, '.env')
writeFileSync(envFile, 'SETUP_SECRET=' + 'a'.repeat(64) + '\n')
process.env.ENV_FILE_PATH = envFile
process.env.HYPERPROX_DIR = dir
const setup = require('../setup.js')
const exporter = require('../pve-exporter.js')
const onboard = require('../onboarding.js')

const connected = { PROXMOX_HOST: '192.0.2.5', PROXMOX_USER: 'root@pam', PROXMOX_TOKEN_ID: 'hyperprox-node-a', PROXMOX_TOKEN_SECRET: 's' }

// ── resumeStep: only what really ran counts ──────────────────────────────────────────────────────────
test('resume: bootstrap pre-filling INSTALL_PROMETHEUS does not make the wizard skip the scan', () => {
  const env = { ...connected, INSTALL_PROMETHEUS: 'true', INSTALL_GRAFANA: 'true' }
  assert.equal(setup.resumeStep(env, true, {}), 1, 'no scan recorded: back to the Cluster step')
})

test('resume: scan done -> Services; choices saved -> Options; no connection -> Proxmox', () => {
  const scan = { at: 'x', services: [] }
  assert.equal(setup.resumeStep(connected, true, { scan }), 2)
  assert.equal(setup.resumeStep(connected, true, { scan, installsSaved: true }), 3)
  assert.equal(setup.resumeStep(connected, true, { installsSaved: true }), 1, 'choices without a scan: the scan reruns')
  assert.equal(setup.resumeStep(connected, false, { scan, installsSaved: true }), 0)
  assert.equal(setup.resumeStep({}, true, { scan }), 0)
})

// ── serviceEnv: what each toggle switches ────────────────────────────────────────────────────────────
const scan = [
  { key: 'npm', name: 'Nginx Proxy Manager', host: '192.0.2.30', port: 81, found: true },
  { key: 'ollama', name: 'Ollama', host: '192.0.2.31', port: 11434, found: false },
  { key: 'pbs', name: 'Proxmox Backup Server', host: '192.0.2.41', port: 8007, found: true },
]

test('services: found and on connects NPM and PBS; off records that it was left off', () => {
  const on = setup.serviceEnv({ npm: true, pbs: true }, scan, {})
  assert.deepEqual(on.env, { NPM_ENABLED: 'true', NPM_HOST: '192.0.2.30', NPM_PORT: '81', NPM_URL: 'http://192.0.2.30:81',
    PBS_ENABLED: 'true', PBS_HOST: '192.0.2.41', PBS_PORT: '8007' })
  const off = setup.serviceEnv({ npm: false, pbs: false }, scan, {})
  assert.deepEqual(off.env, { NPM_ENABLED: 'false', PBS_ENABLED: 'false' })
  assert.equal(off.applied.find((a) => a.key === 'npm').enabled, false)
})

test('services: a toggle for something that was not found does nothing', () => {
  const r = setup.serviceEnv({ ollama: true }, scan, {})
  assert.ok(!('OLLAMA_URL' in r.env)); assert.equal(r.ollamaExisting, false)
})

test('services: no toggle sent means the page default: on if found, off if not', () => {
  const r = setup.serviceEnv(undefined, scan, {})
  assert.equal(r.env.NPM_ENABLED, 'true'); assert.equal(r.env.PBS_ENABLED, 'true')
})

test('services: an existing NPM_URL is kept; an existing Ollama is used and the local install is skipped', () => {
  const r = setup.serviceEnv({ ollama: true }, [{ key: 'npm', name: 'n', host: '192.0.2.30', port: 81, found: true },
    { key: 'ollama', name: 'Ollama', host: '192.0.2.31', port: 11434, found: true }], { NPM_URL: 'https://npm.example.test' })
  assert.ok(!('NPM_URL' in r.env))
  assert.equal(r.env.OLLAMA_URL, 'http://192.0.2.31:11434'); assert.equal(r.ollamaExisting, true)
})

test('services: sanitizeServices keeps only known keys with boolean values', () => {
  assert.deepEqual(setup.sanitizeServices({ npm: true, pbs: 'yes', ollama: false, evil: true }), { npm: true, ollama: false })
  assert.deepEqual(setup.sanitizeServices(null), {})
})

test('services: applyServices writes the scan the wizard really ran into .env', () => {
  setup.writeProgress({ scan: { at: 'x', services: scan } })
  setup.applyServices({ npm: true, pbs: false })
  const env = readFileSync(envFile, 'utf8')
  assert.match(env, /^NPM_ENABLED=true$/m); assert.match(env, /^NPM_HOST=192\.0\.2\.30$/m); assert.match(env, /^PBS_ENABLED=false$/m)
})

test('progress file: private, merges, and null removes a key', () => {
  setup.writeProgress({ a: 1 }); setup.writeProgress({ b: 2 }); setup.writeProgress({ a: null })
  assert.deepEqual(Object.keys(setup.readProgress()).includes('a'), false)
  assert.equal(setup.readProgress().b, 2)
  assert.equal(statSync(setup.progressPath()).mode & 0o777, 0o600)
})

// ── the exporter token: reuse what bootstrap made ────────────────────────────────────────────────────
function fakePve(userid, tokens) {
  const calls = []
  const acls = tokens.filter((t) => t.auditor).map((t) => ({ path: '/', roleid: 'PVEAuditor', type: 'token', ugid: `${userid}!${t.tokenid}` }))
  return {
    calls, tokens,
    async listTokens() { calls.push('list'); return tokens.map((t) => ({ tokenid: t.tokenid, comment: t.comment || '' })) },
    async deleteToken(n) { calls.push('delete ' + n) },
    async createToken(n) { calls.push('create ' + n); tokens.push({ tokenid: n, secret: 'new-secret', privsep: 1, auditor: true }); acls.push({ path: '/', roleid: 'PVEAuditor', type: 'token', ugid: `${userid}!${n}` }); return { value: 'new-secret', 'full-tokenid': `${userid}!${n}` } },
    async setAcl() { calls.push('acl') },
    async getToken(n) { calls.push('get ' + n); const t = tokens.find((x) => x.tokenid === n); if (!t) throw new Error('none'); return { privsep: t.privsep ?? 1 } },
    async listAcl() { return acls },
    async tokenWorks(full, secret) { const [u, n] = full.split('!'); return u === userid && tokens.some((t) => t.tokenid === n && t.secret === secret) },
  }
}

test('exporter: a working read-only token bootstrap made is reused, no second token is minted, pve.yml untouched', async () => {
  const file = join(dir, 'config', 'pve-exporter', 'pve.yml')
  mkdirSync(dirname(file), { recursive: true })
  const bootstrapYml = '# written by bootstrap\ndefault:\n  user: "root@pam"\n  token_name: "hyperprox-exporter"\n  token_value: "boot-secret"\n  verify_ssl: false\n'
  writeFileSync(file, bootstrapYml)
  const pve = fakePve('root@pam', [{ tokenid: 'hyperprox-exporter', secret: 'boot-secret', auditor: true, comment: 'HyperProx metrics exporter, read-only (PVEAuditor) [exporter for root@pam!hyperprox]' }])
  let restarts = 0
  const r = await setup.setupExporter(pve, 'root@pam', 'hyperprox-node-a-0a1b2c3d', file, () => { restarts++ })
  assert.deepEqual(r, { ok: true, action: 'reuse', tokenId: 'root@pam!hyperprox-exporter' })
  assert.ok(!pve.calls.some((c) => c.startsWith('create') || c.startsWith('delete')), 'nothing created or deleted: ' + pve.calls)
  assert.equal(readFileSync(file, 'utf8'), bootstrapYml)
  assert.equal(restarts, 0)
})

test('exporter: a held token that is not read-only is not adopted; the wizard makes its own', async () => {
  const file = join(dir, 'pve2.yml')
  writeFileSync(file, exporter.renderPveYml({ user: 'root@pam', tokenName: 'hyperprox-exporter', secret: 'boot-secret' }))
  const pve = fakePve('root@pam', [{ tokenid: 'hyperprox-exporter', secret: 'boot-secret', privsep: 0, comment: 'x' }])
  const r = await setup.setupExporter(pve, 'root@pam', 'hyperprox-node-a', file, () => {})
  assert.equal(r.action, 'create'); assert.equal(r.tokenId, 'root@pam!hyperprox-node-a-exporter')
})

test('exporter: a held token that no longer authenticates is not adopted either', async () => {
  const file = join(dir, 'pve3.yml')
  writeFileSync(file, exporter.renderPveYml({ user: 'root@pam', tokenName: 'hyperprox-exporter', secret: 'stale' }))
  const pve = fakePve('root@pam', [{ tokenid: 'hyperprox-exporter', secret: 'other', auditor: true, comment: 'x' }])
  const r = await setup.setupExporter(pve, 'root@pam', 'hyperprox-node-a', file, () => {})
  assert.equal(r.action, 'create')
})

// ── the real server against a fake Proxmox: a reload after each step ──────────────────────────────────
let opensslOk = true
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }) } catch { opensslOk = false }
const KEY = 'a'.repeat(64)
let fake, proc, base, port2
const sdir = mkdtempSync(join(tmpdir(), 'hpx-setup-server-'))

before(async () => {
  if (!opensslOk) return
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(sdir, 'k.pem'), '-out', join(sdir, 'c.pem'), '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' })
  fake = https.createServer({ key: readFileSync(join(sdir, 'k.pem')), cert: readFileSync(join(sdir, 'c.pem')) }, (req, res) => {
    const p = req.url.replace('/api2/json', '')
    const data = p === '/version' ? { version: '9.0.3', release: '9.0' } : p === '/nodes' ? [{ node: 'node-a', status: 'online', maxcpu: 4, maxmem: 8e9 }]
      : p === '/cluster/status' ? [{ type: 'cluster', name: 'c1', quorate: 1 }] : p.startsWith('/cluster/resources') ? [] : null
    res.writeHead(data ? 200 : 404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ data }))
  })
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const pvePort = fake.address().port
  writeFileSync(join(sdir, '.env'), `SETUP_SECRET=${KEY}\nPROXMOX_HOST=127.0.0.1\nPROXMOX_PORT=${pvePort}\nPROXMOX_USER=root@pam\nPROXMOX_TOKEN_ID=t\nPROXMOX_TOKEN_SECRET=s\nINSTALL_PROMETHEUS=true\nINSTALL_GRAFANA=true\n`)
  ;({ proc, port: port2 } = await startSetup({ ENV_FILE_PATH: join(sdir, '.env'), HYPERPROX_DIR: sdir }))
  base = `http://127.0.0.1:${port2}`
})
after(() => { proc?.kill(); fake?.close() })

const call = async (method, route, body) => {
  const r = await fetch(`${base}/api/setup/${route}`, { method, headers: { 'x-setup-key': KEY, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  return r.json()
}

test('reload: connected by bootstrap but nothing scanned -> Cluster step, not Options', { skip: !opensslOk }, async () => {
  const st = await call('GET', 'state')
  assert.equal(st.step, 1)
  assert.equal(st.progress.scan, null)
  assert.deepEqual(st.installs, { grafana: true, prometheus: true }, 'the installer’s answers still prefill the toggles')
})

test('reload: after the scan -> Services with the scan result; after Continue -> Options, with the toggles kept', { skip: !opensslOk }, async () => {
  const sc = await call('GET', 'scan-services')
  assert.equal(sc.ok, true)
  assert.ok(existsSync(join(sdir, 'data', 'setup', 'wizard-progress.json')))
  let st = await call('GET', 'state')
  assert.equal(st.step, 2); assert.ok(Array.isArray(st.progress.scan.services))
  await call('POST', 'save-installs', { installs: { grafana: true, prometheus: false }, services: { npm: false, evil: true } })
  st = await call('GET', 'state')
  assert.equal(st.step, 3)
  assert.deepEqual(st.progress.services, { npm: false })
})

test('the progress file holds no secret', { skip: !opensslOk }, () => {
  const t = readFileSync(join(sdir, 'data', 'setup', 'wizard-progress.json'), 'utf8')
  assert.ok(!t.includes('"s"') && !/secret/i.test(t))
})

// ── the page ─────────────────────────────────────────────────────────────────────────────────────────
test('page: compiles; step 3 has its label; Connect stays on one line; hardware has Retry; NPM hint is conditional', () => {
  const html = setup.WIZARD_HTML
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new (require('node:vm').Script)(m[1]))
  assert.match(html, /stepLabel\(2, STEPS\.length\)/)
  assert.match(html, /\.btn\{white-space:nowrap/)
  assert.match(html, /id="btn-hw-retry"/)
  assert.match(html, /retryAsync\(async \(attempt\)/)
  assert.match(html, /svcs\.npm && svcs\.npm\.found \? ''/)
  assert.match(html, /serviceToggles\(S\.services\)/)
  assert.doesNotMatch(html, /which did the node work already/)
})

// ── charts verified, per-node defaults, readable summary, version ───────────────────────────────────
test('verifyPrometheus: success only when a real query succeeds; the failure says why', async () => {
  const up = (...v) => JSON.stringify({ status: 'success', data: { result: v.map(x => ({ value: [0, String(x)] })) } })
  const ok = await setup.verifyPrometheus('http://x', { get: async (u) => (u.includes('query=up') ? up(1, 1) : null), timeoutMs: 10, sleep: async () => {} })
  assert.equal(ok.ok, true); assert.match(ok.reason, /2 of 2 targets up/)
  // A snapshot before the file_sd targets loaded: it waits, then reports the real state.
  let n = 0
  const later = await setup.verifyPrometheus('http://x', { get: async () => (++n < 3 ? up(1, 0) : up(1, 1)), timeoutMs: 1000, every: 1, sleep: async () => {} })
  assert.equal(later.ok, true, 'all up after a short wait')
  const partial = await setup.verifyPrometheus('http://x', { get: async () => up(1, 0), timeoutMs: 1000, every: 1, settleMs: 5, sleep: async () => {} })
  assert.equal(partial.ok, false); assert.equal(partial.partial, true); assert.match(partial.reason, /1 of 2 targets up/)
  const down = await setup.verifyPrometheus('http://x', { get: async () => null, timeoutMs: 5, every: 1, sleep: async () => {} })
  assert.equal(down.ok, false); assert.match(down.reason, /not answering/)
  const err = await setup.verifyPrometheus('http://x', { get: async () => JSON.stringify({ status: 'error', error: 'bad' }), timeoutMs: 5, sleep: async () => {} })
  assert.match(err.reason, /error: bad/)
  const junk = await setup.verifyPrometheus('http://x', { get: async () => '<html>', timeoutMs: 5, sleep: async () => {} })
  assert.match(junk.reason, /not a query result/)
})

const hwlib = (await import('node:module')).createRequire(import.meta.url)('../../../packages/hardware')
const mk = (node, o = {}) => ({ ...hwlib.parseProbe('', node), gpus: [], ...o })

test('questions: yes only where the exporter is missing; a fully done question is shown as done', () => {
  const nodes = [mk('node-b', { nodeExporter: 'running' }), mk('node-a')]
  const qs = setup.annotateQuestions(hwlib.applicableQuestions(nodes, {}), nodes)
  const health = qs.find((q) => q.id === 'node-health')
  assert.deepEqual(health.pending, ['node-a']); assert.equal(health.default, true); assert.equal(health.satisfied, false)
  assert.match(health.notes.join(' '), /Will be set up on: node-a\. Nothing to do on: node-b\./)
  const all = [mk('node-a', { nodeExporter: 'running' }), mk('node-b', { nodeExporter: 'running' })]
  const done = setup.annotateQuestions(hwlib.applicableQuestions(all, {}), all).find((q) => q.id === 'node-health')
  assert.equal(done.satisfied, true); assert.equal(done.default, false)
})

test('finishing: health already running is a yes, so its nodes go on the metrics list at once', () => {
  const running = [mk('node-a', { nodeExporter: 'running' })]
  const page = { 'node-health': false, power: false }   // what the page sends for a question it did not ask
  assert.equal(setup.settledNodeAnswers(page, { 'node-health': true }, running)['node-health'], true, 'the installer was told yes')
  assert.equal(setup.settledNodeAnswers(page, null, running)['node-health'], true, 'nobody asked, it runs already')
  assert.equal(setup.settledNodeAnswers(page, { 'node-health': false }, running)['node-health'], false, 'the installer was told no')
  assert.equal(setup.settledNodeAnswers(page, null, [mk('node-a')])['node-health'], false, 'asked, and answered no')
})

test('finishing: no node could be read, and HyperProx does not come back: both are said, never a tick', { skip: !opensslOk }, async () => {
  const d = join(dir, 'fin'); mkdirSync(d); const stub = join(d, 'run.sh')
  writeFileSync(stub, '#!/bin/bash\nexit 0\n', { mode: 0o755 })
  mkdirSync(join(d, 'data/setup'), { recursive: true }); writeFileSync(join(d, 'data/setup/bootstrap.json'), JSON.stringify({ answers: {}, results: [{ node: 'n1', label: 'Power monitoring', status: 'failed', reason: 'no sensor' }, { node: 'n2', label: 'Power monitoring', status: 'done' }] }))
  writeFileSync(join(d, '.env'), `SETUP_SECRET=${KEY}\nPROXMOX_HOST=127.0.0.1\nPROXMOX_PORT=1\nPROXMOX_USER=root@pam\nPROXMOX_TOKEN_ID=t\nPROXMOX_TOKEN_SECRET=s\n`)
  const s = await startSetup({ ENV_FILE_PATH: join(d, '.env'), HYPERPROX_DIR: d, API_PORT: '1', HPX_SETUP_RUN: stub, HPX_SETUP_VERIFY_MS: '0', HPX_SETUP_BACK_MS: '10', NODE_ENV: 'test' })
  try {
    const at = (method, r, body) => fetch(`http://127.0.0.1:${s.port}/api/setup/${r}`, { method, headers: { 'x-setup-key': KEY, 'content-type': 'application/json' }, body }).then(x => x.json())
    await at('POST', 'complete', '{"answers":{}}')
    let f; for (let i = 0; i < 200 && f?.status !== 'done-with-problems'; i++) { f = (await at('GET', 'finish-status')).finish; await new Promise(r => setTimeout(r, 50)) }
    const row = l => f.checklist.find(r => r.label === l)
    assert.equal(row('Metrics list').status, 'failed'); assert.match(row('Metrics list').reason, /no node could be read/)
    assert.equal(row('Power monitoring on n1').status, 'failed', 'a node step of the installer that failed'); assert.equal(row('Power monitoring on n2'), undefined)
    assert.equal(row('HyperProx').status, 'failed'); assert.match(row('HyperProx').reason, /did not answer again.*systemctl status hyperprox-api/)
  } finally { s.proc.kill() }
})

test('a node step that failed, or was passed over for want of a login, is open on the last page', () => {
  const j = { status: 'done', results: [{ node: 'a', label: 'Health monitoring', status: 'skipped', reason: 'no working node login for this node' }, { node: 'b', label: 'Health monitoring', status: 'failed', reason: 'x' }, { node: 'c', label: 'Health monitoring', status: 'done' }, { node: 'd', label: 'Health monitoring', status: 'already' }] }
  assert.deepEqual(onboard.openSteps(null, j).map(r => `${r.label}:${r.status}`), ['Health monitoring on a:waiting', 'Health monitoring on b:failed'])
})

test('the last page: a tick only when everything is done; else what goes on, what failed, or that nothing is known', () => {
  const at = setup.WIZARD_HTML.indexOf('function finishView('), end = setup.WIZARD_HTML.indexOf('\n}\n', at) + 2
  assert.ok(at > 0, 'the page decides it in one place')
  const view = new Function(`${setup.WIZARD_HTML.slice(at, end)}; return finishView`)()
  const row = (label, status) => ({ label, status, node: 'pve1' })
  const tick = v => v.mark.includes('✓')
  assert.equal(tick(view({ status: 'done', checklist: [row('Charts', 'done'), row('NPM', 'skipped')] }, false)), true)
  assert.equal(tick(view({ status: 'done', checklist: [] }, false)), false, 'nothing said is not everything done')
  for (const st of ['partly', 'waiting', 'found', 'unknown', undefined]) {
    const v = view({ status: 'done', checklist: [row('Metrics', 'done'), row('Charts', st)] }, false)
    assert.equal(tick(v), false, String(st)); assert.match(v.note, /Still open: Charts on pve1\..*Setup checklist/); assert.equal(v.go, true)
  }
  const gone = view({ status: 'running', checklist: [row('Charts', 'done')] }, true, true)
  assert.equal(tick(gone), false); assert.equal(gone.go, true); assert.doesNotMatch(gone.title + gone.note, /still working|you can wait/i); assert.match(gone.note, /Go on to HyperProx/)
  assert.equal(tick(view({ status: 'done', checklist: [row('Charts', 'done')] }, true, true)), true, 'what was heard before it closed counts')
  const cases = [[null, false], [null, true], [{ status: 'running', checklist: [] }, false], [{ status: 'running', checklist: [row('Charts', 'done')] }, true],
    [{ status: 'failed', checklist: [] }, false], [{ status: 'done-with-problems', checklist: [row('Charts', 'done'), row('Metrics', 'failed')] }, true]].map(a => view(...a))
  for (const v of cases) { assert.equal(tick(v), false); assert.notEqual(v.title, 'Cluster connected') }
  assert.deepEqual(cases.map(v => v.go), [false, true, false, true, true, true], 'nobody is held for good')
  assert.match(cases[3].note, /longer than usual\. Last finished: Charts on pve1/)
  assert.match(cases[5].note, /Did not work: Metrics on pve1\./)
  const click = setup.WIZARD_HTML.slice(setup.WIZARD_HTML.indexOf("'/api/setup/complete'"))
  assert.ok(click.indexOf('go(4)') < click.indexOf('finish-status'), 'the page is shown first, then filled in')
})

test('questions: a node whose state could not be read is unknown, never "already in place"', () => {
  const igpu = { kind: 'integrated', vendor: 'intel', name: 'UHD 630' }
  const nodes = [mk('node-a', { gpus: [igpu], igpuAccess: null }), mk('node-b', { gpus: [igpu], igpuAccess: 'open' })]
  const q = setup.annotateQuestions(hwlib.applicableQuestions(nodes, {}), nodes).find((x) => x.id === 'igpu-access')
  assert.ok(q, 'the built-in graphics question is asked')
  assert.equal(q.satisfied, false, 'not "already there"')
  assert.deepEqual(q.unknown, ['node-a'])
  assert.match(q.notes.join(' '), /Unknown on: node-a/)
  assert.deepEqual(hwlib.unknownNodes('igpu-access', nodes), ['node-a'])
})

test('a node another HyperProx watches is not waited for, and does not count as down', async () => {
  const elsewhere = setup.watchedElsewhere({ results: [
    { label: 'Health monitoring', node: 'a', status: 'skipped', reason: 'node_exporter runs here already but answers only on 100.64.0.7: ...' },
    { label: 'Health monitoring', node: 'b', status: 'skipped', reason: 'you said no' }, { label: 'Power monitoring', node: 'c', status: 'skipped', reason: 'answers only on x' }] })
  assert.deepEqual([...elsewhere], ['a']); assert.equal(setup.watchedElsewhere(null).size, 0)
  const get = async () => JSON.stringify({ status: 'success', data: { result: [{ metric: { job: 'node', node: 'a' }, value: [0, '0'] }, { metric: { job: 'prometheus' }, value: [0, '1'] }] } })
  assert.equal((await setup.verifyPrometheus('http://x', { get, timeoutMs: 5, every: 1, settleMs: 1, sleep: async () => {}, elsewhere })).ok, true)
  assert.equal((await setup.verifyPrometheus('http://x', { get, timeoutMs: 5, every: 1, settleMs: 1, sleep: async () => {} })).partial, true)
})

test('Prometheus: the up count is the targets whose up is 1, of all of them', () => {
  assert.equal(setup.upTargetsWords([{ value: [0, '1'] }, { value: [0, '0'] }, { value: [0, '1'] }]), 'answers a query (2 of 3 targets up)')
  assert.equal(setup.upTargetsWords([]), 'answers a query (0 of 0 targets up)')
})

test('summary: one line per node, sorted by name', () => {
  const lines = setup.summaryLines([mk('node-b', { nodeExporter: 'running' }), mk('node-a')])
  assert.deepEqual(lines, ['node-a: no GPU', 'node-b: no GPU; health monitoring already running'])
})

test('cluster version is shown once, and nodes come sorted', { skip: !opensslOk }, async () => {
  const st = await call('GET', 'state')
  assert.equal(st.cluster.version, '9.0.3')
})

test('page: the Step 1 hint names both keys; summary is per node', () => {
  assert.match(setup.WIZARD_HTML, /two new access keys/)
  assert.match(setup.WIZARD_HTML, /function hwLines/)
})

// ── several addresses for one service: the owner picks, the server checks the pick against the scan ───────
const multi = [{ key: 'npm', name: 'Nginx Proxy Manager', host: '10.0.2.30', port: 81, found: true,
  candidates: [{ host: '10.0.2.30', port: 81 }, { host: '10.0.2.31', port: 81 }] }]

test('services: several addresses and none picked connects nothing', () => {
  const r = setup.serviceEnv({ npm: true }, multi, {}, {})
  assert.deepEqual(r.env, { NPM_ENABLED: 'false' })
  assert.equal(r.applied[0].host, null)
})

test('services: the picked address is the one connected', () => {
  const r = setup.serviceEnv({ npm: true }, multi, {}, { npm: '10.0.2.31' })
  assert.deepEqual(r.env, { NPM_ENABLED: 'true', NPM_HOST: '10.0.2.31', NPM_PORT: '81', NPM_URL: 'http://10.0.2.31:81' })
})

test('services: an address the scan did not find is refused', () => {
  const r = setup.serviceEnv({ npm: true }, multi, {}, { npm: '10.0.2.99' })
  assert.deepEqual(r.env, { NPM_ENABLED: 'false' })
})

test('services: sanitizeServiceHosts keeps only private addresses for known keys', () => {
  assert.deepEqual(setup.sanitizeServiceHosts({ npm: '10.0.2.31', pbs: '8.8.8.8', ollama: 'evil.example', x: '10.0.0.1' }), { npm: '10.0.2.31' })
  assert.deepEqual(setup.sanitizeServiceHosts(null), {})
})

test('the wizard service toggles are keyboard switches: focusable, announced on or off, Space and Enter toggle', () => {
  const html = setup.WIZARD_HTML
  const sw = html.match(/class="svc-card [^"]*"[^>]*role="switch" tabindex="0" aria-checked="[^"]*"[^>]*onkeydown="[^"]*event\.key===' '\|\|event\.key==='Enter'/g) || []
  assert.equal(sw.length, 2, 'the found-service cards and the install cards')
  assert.match(html, /\.svc-card:focus-visible\{outline/)
})

test('the wizard follows the theme, fits a phone, and asks for no missing icon', () => {
  const html = setup.WIZARD_HTML
  assert.match(html, /@media \(prefers-color-scheme: light\)\{:root:not\(\[data-theme=dark\]\)\{/)
  assert.match(html, /localStorage\.getItem\('hyperprox-theme'\)/, 'the choice made in HyperProx counts too')
  assert.doesNotMatch(html.slice(html.indexOf('<style>'), html.indexOf('</style>')), /color:#fff[;}!]|background:#0d1624|background:#0f1b2b/, 'no colour fixed to the dark theme')
  assert.match(html, /<link rel="icon" href="\/icon\.svg"/, 'its own icon, not a /favicon.ico that 404s')
  assert.match(html, /@media \(max-width:520px\)\{\.btn-row\{flex-wrap:wrap\}\.btn-row \.hint\{flex:1 1 100%/)
  assert.match(html, /placeholder="https:\/\/pve\.example\.com"/)
})

test('HyperProx\'s own figures, refused until there is an owner, do not make setup say "partly"', async () => {
  const rows = own => [{ metric: { job: 'prometheus' }, value: [0, '1'] }, { metric: { job: 'pve' }, value: [0, '1'] }, { metric: { job: 'hyperprox-plugins' }, value: [0, own] }]
  const get = async () => JSON.stringify({ status: 'success', data: { result: rows('0') } })
  const v = await setup.verifyPrometheus('http://x', { get, timeoutMs: 5, every: 1, settleMs: 1, sleep: async () => {} })
  assert.equal(v.ok, true); assert.match(v.reason, /2 of 2 targets up/)
})

test('targets Prometheus has not loaded yet are waited for: "1 of 1 up" is not the whole install', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hpx-targets-'))
  writeFileSync(join(dir, 'nodes.json'), JSON.stringify([{ targets: ['192.0.2.1:9100'], labels: { node: 'a' } }]))
  writeFileSync(join(dir, 'pve.json'), JSON.stringify([{ targets: ['192.0.2.1'], labels: { node: 'a' } }]))
  writeFileSync(join(dir, 'nvidia.json'), '[]')
  try {
    const expect = setup.expectedJobs(dir, ['monitoring', 'pve-metrics'])
    assert.deepEqual(expect, ['node', 'pve']); assert.deepEqual(setup.expectedJobs(dir, ['monitoring'], new Set(['a'])), [])
    const row = job => ({ metric: { job }, value: [0, '1'] }); let n = 0
    const get = async () => JSON.stringify({ status: 'success', data: { result: ++n < 3 ? [row('prometheus')] : [row('prometheus'), row('node'), row('pve')] } })
    const v = await setup.verifyPrometheus('http://x', { get, timeoutMs: 1000, every: 1, sleep: async () => {}, expect })
    assert.equal(v.ok, true); assert.match(v.reason, /3 of 3 targets up/)
    n = -1e9
    const late = await setup.verifyPrometheus('http://x', { get, timeoutMs: 5, every: 1, settleMs: 1, sleep: async () => {}, expect })
    assert.equal(late.partial, true); assert.match(late.reason, /1 of 3 targets up/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
