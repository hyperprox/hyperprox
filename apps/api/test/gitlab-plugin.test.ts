// GitLab & Runners: the API client (token only in the header, never in an answer or an error), the runner-to-node join,
// the hero numbers, the size suggestion with its RAM headroom, secret masking, role gating and the confirm step through
// the real gate, and the actions' order (audit first, read back after). A made-up GitLab stands in; names and
// addresses are invented.
import { test, beforeEach, after } from "node:test"
import assert from "node:assert/strict"
import Fastify, { type FastifyInstance } from "fastify"
import { FakeBroker } from "./fakes/fake-broker"
import { resetLock, signIn } from "./fakes/app"
import { registerGate } from "../src/lib/gate"
import { authRoutes } from "../src/routes/auth"
import { buildGitlabRoutes } from "../src/routes/gitlab"
import { makeClient } from "../src/lib/gitlab/client"
import { joinRunner, logTail, median, parseAction, queueByProject, readJobDetail, readOverview, runAction, slotsOf, zipNames, type ClusterReading, type GitlabClient } from "../src/lib/gitlab/service"
import { clearDeployJobs, getDeployJob, installScript, startDeploy, suggestSize, type DeployDeps } from "../src/lib/gitlab/deploy"
import { setBroker } from "../src/lib/vault/broker"
import { setCredentialTable } from "../src/lib/credentials"
import { setAuditSink } from "../src/lib/audit"
import { MemoryApiTokenStore, setApiTokenStore, createApiToken, tokenForbidden } from "../src/lib/api-tokens"
import { requiredRole, needsConfirm } from "../src/lib/roles"
import { describeAction } from "../src/lib/confirm-text"
import { clearConfirms } from "../src/lib/confirm"

const TOKEN = "glpat-SECRETSECRETSECRET1234"
const NOW = Date.parse("2026-01-10T12:00:00Z")
const iso = (secAgo: number) => new Date(NOW - secAgo * 1000).toISOString()

// ── the API client ───────────────────────────────────────────────────────────
test("client: the token goes in the header only; an address outside the API and a failure never carry it", async () => {
  const seen: Array<{ url: string; headers: Record<string, string>; method: string }> = []
  const fetcher: any = async (url: string, headers: Record<string, string>, _i: unknown, method: string) => {
    seen.push({ url, headers, method })
    return { ok: !url.includes('/missing'), status: url.includes('/missing') ? 404 : 200, contentType: 'application/json', text: async () => '[]', buffer: async () => Buffer.from('[{"id":1}]') }
  }
  const c = makeClient('http://gitlab.example.lan/', TOKEN, fetcher)
  assert.deepEqual(await c.get('/api/v4/runners/all'), [{ id: 1 }])
  assert.equal(seen[0].url, 'http://gitlab.example.lan/api/v4/runners/all')
  assert.equal(seen[0].headers['PRIVATE-TOKEN'], TOKEN)
  assert.ok(!seen[0].url.includes(TOKEN))
  await assert.rejects(() => c.get('/api/v4/missing'), (e: Error) => /HTTP 404/.test(e.message) && !e.message.includes(TOKEN))
  for (const bad of ['/etc/passwd', '//evil.example/api/v4/x', '/api/v4/../../x', 'http://evil.example/api/v4/x']) await assert.rejects(() => c.get(bad), (e: Error) => !e.message.includes(TOKEN), bad)
  await c.post('/api/v4/projects/1/jobs/2/retry', null)
  assert.equal(seen.at(-1)!.method, 'POST')
})

// ── runner to node join, hero numbers ────────────────────────────────────────
const READINGS: ClusterReading[] = [
  { id: 'home', name: 'Home', remote: false, readable: true,
    nodes: [{ node: 'node-a', online: true, cpu: 0.41, ram: 0.58 }, { node: 'node-b', online: true, cpu: 0.86, ram: 0.79 }],
    guests: [{ vmid: 101, node: 'node-a', name: 'ci-runner-a', addresses: ['192.0.2.21'] }, { vmid: 102, node: 'node-b', name: 'build-b', addresses: ['192.0.2.22'] }] },
  { id: 'cabin', name: 'Cabin Lab', remote: true, readable: true, nodes: [{ node: 'cabin-1', online: true, cpu: 0.22, ram: 0.47 }], guests: [{ vmid: 201, node: 'cabin-1', name: 'cabin-runner', addresses: ['198.51.100.7'] }] },
]

test("join: by the address a guest holds first, then by name; otherwise unplaced", () => {
  assert.deepEqual(joinRunner({ name: 'whatever', ip: '192.0.2.22' }, READINGS), { cluster: 'home', node: 'node-b', vmid: 102 })
  assert.deepEqual(joinRunner({ name: 'runner on ci-runner-a', ip: null }, READINGS), { cluster: 'home', node: 'node-a', vmid: 101 })
  assert.deepEqual(joinRunner({ name: 'x', ip: '198.51.100.7' }, READINGS), { cluster: 'cabin', node: 'cabin-1', vmid: 201 })
  assert.equal(joinRunner({ name: 'laptop', ip: '203.0.113.9' }, READINGS), null)
})

test("join: a remote tag pins the runner to that remote, so a name that matches a home guest never places it at home", () => {
  assert.deepEqual(joinRunner({ name: 'build-b-remote', ip: null, tags: ['hyperprox', 'remote-cabin'] }, READINGS), { cluster: 'cabin', node: null, vmid: null }, 'home guest build-b is in the name, but the tag says Cabin Lab')
  assert.deepEqual(joinRunner({ name: 'x', ip: '192.0.2.22', tags: ['remote-cabin'] }, READINGS), { cluster: 'cabin', node: null, vmid: null }, 'a home address is not matched either')
  assert.deepEqual(joinRunner({ name: 'x', ip: '198.51.100.7', tags: ['remote-cabin'] }, READINGS), { cluster: 'cabin', node: 'cabin-1', vmid: 201 })
  assert.equal(joinRunner({ name: 'build-b', ip: null, tags: ['remote-gone'] }, READINGS), null, 'a remote that is no longer known is elsewhere, not home')
  assert.equal(joinRunner({ name: 'cabin-runner', ip: null, tags: ['home'] }, READINGS), null, 'a home tag never matches a remote guest')
})

test("overview: a remote runner whose node is unknown gets its own remote card with no node load; an unknown runner is unplaced", async () => {
  const g = fakeGitlab()
  const get = g.get.bind(g)
  g.get = async p => (p === '/api/v4/runners/all?per_page=40' ? [{ id: 5 }, { id: 4 }] : p === '/api/v4/runners/5' ? { id: 5, description: 'runner-build-b', ip_address: '203.0.113.50', online: true, tag_list: ['hyperprox', 'remote-cabin', 'slots-2'] } : p.startsWith('/api/v4/runners/5/') ? [] : get(p))
  const o = await readOverview(g, READINGS, { actionsAllowed: true, now: NOW })
  assert.deepEqual(o.clusters.find(c => c.id === 'home')!.nodes, [], 'nothing lands on a home node')
  const cabin = o.clusters.find(c => c.id === 'cabin')!
  assert.deepEqual(cabin.nodes.map(n => [n.node, n.remote, n.clusterName, n.nodeKnown, n.cpu, n.ram]), [['Cabin Lab', true, 'Cabin Lab', false, null, null]])
  assert.deepEqual(cabin.nodes[0].runners[0].remote, { id: 'cabin', name: 'Cabin Lab' })
  assert.deepEqual(o.unplaced.map(r => r.name), ['lonely'])
  assert.equal(o.hero.busiest, null, 'a card with no known node is never the busiest node')
})


function fakeGitlab(): GitlabClient & { calls: string[] } {
  const calls: string[] = []
  const runners = [
    { id: 1, description: 'ci-runner-a', ip_address: '192.0.2.21', online: true, paused: false, active: true, tag_list: ['home', 'slots-4'] },
    { id: 2, description: 'build-b', ip_address: '192.0.2.22', online: true, paused: true, active: false, tag_list: ['home'] },
    { id: 3, description: 'cabin-runner', ip_address: '198.51.100.7', online: false, paused: false, active: true, tag_list: ['remote-cabin'], contacted_at: iso(14 * 60) },
    { id: 4, description: 'lonely', ip_address: '203.0.113.9', online: true, paused: false, active: true, tag_list: [] },
  ]
  return {
    calls,
    async get(p) {
      calls.push(`GET ${p}`)
      if (p.startsWith('/api/v4/runners/all')) return runners.map(r => ({ id: r.id }))
      let m = /^\/api\/v4\/runners\/(\d+)\/jobs/.exec(p); if (m) return m[1] === '1' ? [{ id: 90, name: 'tests 1/2', ref: 'main', started_at: iso(90), project: { id: 7, path: 'web-app' }, pipeline: { id: 70 } }, { id: 91, name: 'lint', ref: 'feat/menu', started_at: iso(20), project: { id: 8, path: 'docs-site' }, pipeline: { id: 71 } }] : []
      m = /^\/api\/v4\/runners\/(\d+)$/.exec(p); if (m) return runners.find(r => r.id === Number(m![1]))
      if (p.startsWith('/api/v4/projects?')) return [{ id: 7, path: 'web-app', visibility: 'private' }]
      if (p.startsWith('/api/v4/projects/7/pipelines?')) return [{ id: 70, ref: 'main', status: 'running', created_at: iso(130) }, { id: 69, ref: 'feat/menu', status: 'failed', created_at: iso(3600) }]
      if (p.startsWith('/api/v4/projects/7/pipelines/70/jobs')) return [
        { id: 1, name: 'install', stage: 'install', status: 'success', created_at: iso(120), queued_duration: 10 },
        { id: 2, name: 'tests 1/2', stage: 'tests', status: 'running', created_at: iso(100), started_at: iso(90), runner: { id: 1, description: 'ci-runner-a' } },
        { id: 3, name: 'build', stage: 'build', status: 'pending', created_at: iso(20 * 60), tag_list: ['gpu'] }]
      if (p.startsWith('/api/v4/projects/7/pipelines/69/jobs')) return [{ id: 5, name: 'tests 2/2', stage: 'tests', status: 'failed', created_at: iso(3500), queued_duration: 30 }, { id: 4, name: 'tests 1/2', stage: 'tests', status: 'success', duration: 80 }]
      throw new Error('unexpected ' + p)
    },
    async text() { return '' }, async bytes() { throw new Error('none') }, async post() { return null }, async put() { return null }, async del() { /* none */ },
  }
}

test("overview: runners sit on their nodes with the node's live load, hero numbers are computed, remote has its own group", async () => {
  const o = await readOverview(fakeGitlab(), READINGS, { actionsAllowed: true, now: NOW })
  const home = o.clusters.find(c => c.id === 'home')!
  assert.deepEqual(home.nodes.map(n => [n.node, n.cpu, n.ram, n.runners.map(r => r.name)]), [['node-a', 0.41, 0.58, ['ci-runner-a']], ['node-b', 0.86, 0.79, ['build-b']]])
  assert.equal(home.nodes[0].runners[0].running, 2); assert.equal(home.nodes[0].runners[0].slots, 4)
  assert.equal(home.nodes[1].runners[0].state, 'paused')
  assert.deepEqual(home.nodes[0].runners[0].jobs, [{ id: 90, name: 'tests 1/2', project: { id: 7, name: 'web-app' }, pipeline: 70, ref: 'main', elapsedSec: 90, typicalSec: 80 }, { id: 91, name: 'lint', project: { id: 8, name: 'docs-site' }, pipeline: 71, ref: 'feat/menu', elapsedSec: 20, typicalSec: null }])
  assert.equal(home.nodes[1].runners[0].slots, null, 'no slots-N tag: limit unknown'); assert.deepEqual(home.nodes[1].runners[0].jobs, [])
  assert.equal(o.hero.slots, null, 'one live runner has no known limit'); assert.deepEqual(o.hero.queueByProject, [{ project: 'web-app', count: 1 }])
  assert.equal(o.projects[0].pipelines[0].stages[1].jobs[0].elapsedSec, 90)
  const cabin = o.clusters.find(c => c.id === 'cabin')!
  assert.equal(cabin.remote, true); assert.equal(cabin.nodes[0].runners[0].state, 'offline'); assert.equal(cabin.nodes[0].runners[0].offlineMin, 14)
  assert.deepEqual(o.unplaced.map(r => r.name), ['lonely'])
  assert.equal(o.hero.running, 2); assert.equal(o.hero.queue, 1)
  assert.equal(o.hero.waitingForTag, 1, 'no online runner carries the gpu tag')
  assert.equal(o.hero.failures24h, 1); assert.equal(o.hero.jobs24h, 4)
  assert.equal(o.hero.busiest!.node, 'node-b')
  assert.equal(o.hero.medianWaitSec, median([10, 30, 1200]))
  const p = o.projects[0]
  assert.equal(p.name, 'web-app'); assert.deepEqual(p.pipelines[0].stages.map(s => s.name), ['install', 'tests', 'build'])
  assert.equal(p.pipelines[0].stuck, true, 'pending for over 15 minutes')
  assert.doesNotMatch(JSON.stringify(o), /glpat|PRIVATE-TOKEN/)
})

test("slots: from the slots-N tag, never fewer than what is running", () => { assert.equal(slotsOf(['slots-4'], 1), 4); assert.equal(slotsOf(['slots-2'], 3), 3); assert.equal(slotsOf([], 0), null, 'no tag: the limit is unknown, never guessed') })

// ── size suggestion ──────────────────────────────────────────────────────────
test("size: a quarter of the node's RAM always stays free; nothing that does not fit is offered", () => {
  const n = { node: 'node-a', online: true, cores: 8, cpuLoad: 0.25, memTotalMb: 32768, memUsedMb: 10240 }
  const s = suggestSize(n)
  assert.equal(s.fits, true)
  assert.ok(n.memTotalMb - n.memUsedMb - s.memoryMb >= n.memTotalMb * 0.25, 'a quarter of total RAM remains free after the runner')
  assert.equal(s.cores, 4); assert.equal(s.concurrency, 4)
  const tight = suggestSize({ ...n, memTotalMb: 16384, memUsedMb: 11000 })
  assert.equal(tight.fits, false); assert.match(tight.reason!, /25%/)
  assert.equal(suggestSize({ ...n, online: false }).fits, false)
  assert.equal(suggestSize({ ...n, cpuLoad: 0.99, cores: 4 }).fits, false)
  assert.equal(suggestSize({ ...n, freeDiskGb: 10 }).fits, false)
})

// ── secrets, zip, job drawer ─────────────────────────────────────────────────
test("log tail: colour codes removed, anything secret-looking masked, only the last lines kept", () => {
  const raw = ['\u001b[31mred\u001b[0m line', `export TOKEN=${TOKEN}`, 'Authorization: Bearer abcdefghijklmnop', 'password = "hunter2hunter2"', 'key ' + 'A'.repeat(48),
    '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\n-----END RSA PRIVATE KEY-----', ...Array.from({ length: 200 }, (_, i) => `line ${i}`)].join('\n')
  const t = logTail(raw, 5)
  assert.equal(t.split('\n').length, 5); assert.match(t, /line 199$/)
  const head = logTail(raw, 400)
  assert.doesNotMatch(head, /glpat|hunter2|abcdefghijklmnop|AAAAAAAAAAAA|MIIBOg|\u001b/)
  assert.match(head, /red line/)
})

function zipOf(names: string[]): Buffer {
  const cd: Buffer[] = []
  for (const n of names) { const h = Buffer.alloc(46); h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(Buffer.byteLength(n), 28); cd.push(h, Buffer.from(n)) }
  const body = Buffer.concat(cd); const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(names.length, 10); e.writeUInt32LE(body.length, 12); e.writeUInt32LE(0, 16)
  return Buffer.concat([body, e])
}
test("zip: names come from the central directory; a non-zip answers empty", () => { assert.deepEqual(zipNames(zipOf(['shots/home.png', 'log.txt'])), ['shots/home.png', 'log.txt']); assert.deepEqual(zipNames(Buffer.from('nope')), []) })

test("job drawer: masked log tail and only safe image paths from the archive", async () => {
  const c: GitlabClient = {
    ...fakeGitlab(),
    async get() { return { id: 5, name: 'shots', stage: 'screens', status: 'failed', ref: 'main', pipeline: { id: 69 }, artifacts: [{ file_type: 'archive' }] } },
    async text() { return `ok\nTOKEN=${TOKEN}\nfailed` },
    async bytes() { return { contentType: 'application/zip', body: zipOf(['shots/home.png', '../evil.png', 'shots/page.svg', 'a b/ok.jpg']) } },
  }
  const d = await readJobDetail(c, 7, 5, NOW)
  assert.deepEqual(d.artifacts.map(a => a.name), ['shots/home.png', 'a b/ok.jpg'])
  assert.doesNotMatch(d.log, /glpat/)
})

// ── actions ──────────────────────────────────────────────────────────────────
test("actions: refused while actions are off, audited before they run, read back after, bad bodies refused", async () => {
  const events: string[] = []
  const c: GitlabClient = {
    ...fakeGitlab(),
    async get(p) { if (/\/jobs\/9$/.test(p)) return { status: 'canceled' }; if (/runners\/3$/.test(p)) return { paused: true }; if (/branches\/main$/.test(p)) return { name: 'main' }; throw new Error(p) },
    async post(p) { events.push('POST ' + p); return /retry$/.test(p) ? { id: 10, name: 'tests' } : /pipeline$/.test(p) ? { id: 99 } : null },
    async put(p, b) { events.push(`PUT ${p} ${JSON.stringify(b)}`); return null },
  }
  const audit = async (a: string) => { events.push('audit ' + a) }
  await assert.rejects(() => runAction({ action: 'retry-job', project: 7, job: 9 }, 'a@example.com', { client: c, audit, actionsAllowed: false }), (e: any) => e.code === 'actions_off')
  assert.deepEqual(events, [])
  await runAction({ action: 'retry-job', project: 7, job: 9 }, 'a@example.com', { client: c, audit, actionsAllowed: true })
  await runAction({ action: 'cancel-job', project: 7, job: 9 }, 'a@example.com', { client: c, audit, actionsAllowed: true })
  await runAction({ action: 'pause-runner', runner: 3 }, 'a@example.com', { client: c, audit, actionsAllowed: true })
  await runAction({ action: 'run-pipeline', project: 7, ref: 'main', variables: [{ key: 'DEPLOY', value: 'no' }] }, 'a@example.com', { client: c, audit, actionsAllowed: true })
  assert.deepEqual(events, ['audit gitlab.retry-job', 'POST /api/v4/projects/7/jobs/9/retry', 'audit gitlab.cancel-job', 'POST /api/v4/projects/7/jobs/9/cancel',
    'audit gitlab.pause-runner', 'PUT /api/v4/runners/3 {"paused":true}', 'audit gitlab.run-pipeline', 'POST /api/v4/projects/7/pipeline'])
  await assert.rejects(() => runAction({ action: 'run-pipeline', project: 7, ref: 'nope' }, 'a@example.com', { client: c, audit, actionsAllowed: true }), (e: any) => /branch/.test(e.message))
  for (const bad of [null, [], { action: 'delete-everything' }, { action: 'retry-job', project: 'x', job: 1 }, { action: 'run-pipeline', project: 1, ref: '../x' }, { action: 'run-pipeline', project: 1, ref: 'main', variables: [{ key: 'lower', value: 'x' }] }]) {
    assert.throws(() => parseAction(bad), (e: any) => e.code === 'bad_request', JSON.stringify(bad))
  }
})

// ── deploy ───────────────────────────────────────────────────────────────────
test("deploy script: the token goes only into the script text, and only a real runner token is accepted", () => {
  assert.match(installScript({ url: 'http://gitlab.example.lan', token: 'glrt-abcdefgh12345', concurrency: 4, name: 'runner-x' }), /register --non-interactive --url 'http:\/\/gitlab\.example\.lan' --token 'glrt-abcdefgh12345'/)
  assert.throws(() => installScript({ url: 'http://gitlab.example.lan', token: "x'; rm -rf /; '", concurrency: 4, name: 'runner-x' }))
  assert.throws(() => installScript({ url: "http://x';id;'", token: 'glrt-abcdefgh12345', concurrency: 4, name: 'runner-x' }))
})

function deployDeps(over: Partial<DeployDeps> = {}) {
  const events: string[] = []
  const d: DeployDeps = {
    gitlab: { ...fakeGitlab(), async post(p, b) { events.push('POST ' + p); return { id: 55, token: 'glrt-abcdefgh12345', _b: b } }, async get() { return { online: true } }, async del(p) { events.push('DEL ' + p) } },
    gitlabUrl: 'http://gitlab.example.lan',
    createGuest: async () => { events.push('create'); return { vmid: 300, remove: async () => { events.push('remove guest') } } },
    runInGuest: async (_n, _v, script) => { events.push('install'); assert.match(script, /glrt-abcdefgh12345/); return { code: 0, output: 'ok' } },
    audit: async a => { events.push('audit ' + a) }, sleep: async () => {}, ...over,
  }
  return { d, events }
}
const SIZE = suggestSize({ node: 'node-a', online: true, cores: 8, cpuLoad: 0.2, memTotalMb: 32768, memUsedMb: 8000 })

test("deploy: token, container, install, seen, in that order; the token is in no step, note or job", async () => {
  clearDeployJobs()
  const { d, events } = deployDeps()
  const { job, done } = startDeploy({ node: 'node-a', name: 'runner-x', size: SIZE, clusterTag: 'home', actor: 'a@example.com' }, d)
  await done
  assert.equal(getDeployJob(job.id)!.status, 'done')
  assert.deepEqual(events, ['audit gitlab.deploy-runner', 'POST /api/v4/user/runners', 'create', 'install'])
  assert.doesNotMatch(JSON.stringify(getDeployJob(job.id)), /glrt-/)
})

test("deploy: a failed install removes the container and the runner it made, and says so without the token", async () => {
  clearDeployJobs()
  const { d, events } = deployDeps({ runInGuest: async () => ({ code: 1, output: 'boom registering glrt-abcdefgh12345 failed' }) })
  const { job, done } = startDeploy({ node: 'node-a', name: 'runner-x', size: SIZE, clusterTag: 'home', actor: 'a@example.com' }, d)
  await done
  const j = getDeployJob(job.id)!
  assert.equal(j.status, 'failed'); assert.equal(j.rolledBack, true)
  assert.ok(events.includes('remove guest') && events.includes('DEL /api/v4/runners/55'))
  assert.doesNotMatch(JSON.stringify(j), /glrt-abcdefgh12345/)
})

// ── roles, confirm, the gate ─────────────────────────────────────────────────
const ADMIN = "admin@example.com", ADMIN_PW = "admin master password"
const OPERATOR = "operator@example.com", OPERATOR_PW = "operator master password"
const VIEWER = "viewer@example.com", VIEWER_PW = "viewer master password"
const broker = new FakeBroker()
broker.addUser(ADMIN, ADMIN_PW, "admin"); broker.addUser(OPERATOR, OPERATOR_PW, "operator"); broker.addUser(VIEWER, VIEWER_PW, "viewer")
const events: string[] = []
let actionsAllowed = true
const remoteNode = (deployable: boolean, reason: string | null) => ({ node: 'cabin-1', online: true, suggestion: suggestSize({ node: 'cabin-1', online: true, cores: 4, cpuLoad: 0.5, memTotalMb: 16384, memUsedMb: 4096 }), deployable, reason })
let remoteFixture: any[] = []
const remoteDeployed: string[] = []

async function build(): Promise<FastifyInstance> {
  setBroker(broker)
  setCredentialTable({ credential: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) } })
  process.env.ENV_FILE_PATH = "/nonexistent/hyperprox-test.env"
  const app = Fastify({ logger: false })
  await registerGate(app)
  await app.register(authRoutes, { prefix: "/api/auth" })
  const gl = fakeGitlab()
  const client: GitlabClient = { ...gl, async post(p) { events.push('POST ' + p); return { id: 10, name: 'tests' } },
    async bytes() { return { contentType: 'image/png', body: Buffer.from('PNGDATA') } } }
  await app.register(buildGitlabRoutes({
    connection: async () => ({ client, actionsAllowed, url: 'http://gitlab.example.lan' }),
    clusters: async () => READINGS,
    audit: async (a) => { events.push('audit ' + a) },
    deployNodes: async () => [{ node: 'node-a', online: true, cores: 8, cpuLoad: 0.2, memTotalMb: 32768, memUsedMb: 8000, hasLogin: true, template: 'tpl:vztmpl/debian-13.tar.zst' },
      { node: 'node-b', online: true, cores: 4, cpuLoad: 0.9, memTotalMb: 8192, memUsedMb: 6000, hasLogin: true, template: null }],
    remotes: () => [{ id: 'cabin', name: 'Cabin Lab' }],
    remoteOptions: async () => remoteFixture,
    remoteDeployDeps: (cluster) => ({ ...deployDepsFor(cluster) }),
  }), { prefix: "/api/plugins/gitlab" })
  await app.ready()
  return app
}
function deployDepsFor(cluster: string): DeployDeps {
  return {
    gitlab: { ...fakeGitlab(), async post() { return { id: 70, token: 'glrt-abcdefgh12345' } }, async get() { return { online: true } }, async del() {} } as GitlabClient,
    gitlabUrl: 'http://gitlab.example.lan',
    reach: async () => { remoteDeployed.push(`reach ${cluster}`); return null },
    createGuest: async () => { remoteDeployed.push(`create ${cluster}`); return { vmid: 301, remove: async () => {} } },
    runInGuest: async () => { remoteDeployed.push(`install ${cluster}`); return { code: 0, output: 'ok' } },
    audit: async () => {}, sleep: async () => {},
  }
}
const appP = build()
let tokens: MemoryApiTokenStore
beforeEach(async () => { await resetLock(); clearConfirms(); events.length = 0; remoteDeployed.length = 0; remoteFixture = [{ id: 'cabin', name: 'Cabin Lab', deployable: true, reason: null, help: null, nodes: [remoteNode(true, null)] }]; actionsAllowed = true; tokens = new MemoryApiTokenStore(); setApiTokenStore(tokens); setAuditSink({ async write(r) { events.push(`audit ${r.action}`) } }) })
after(async () => { await resetLock(); setApiTokenStore(null); setAuditSink(null); await (await appP).close() })
const cookieFor = async (email: string, pw: string) => { const r = await signIn(await appP, email, pw); assert.equal(r.res.statusCode, 200, r.res.body); return r.cookie }
const P = "/api/plugins/gitlab"

test("rules: reads are operator, deploy options admin, fixes operator and confirmed, deploy admin and confirmed, tokens refused, the card stays a viewer read", () => {
  for (const [m, p] of [["GET", `${P}/overview`], ["GET", `${P}/jobs/7/5`], ["GET", `${P}/artifact`]] as const) { assert.equal(requiredRole(m, p), "operator", p); assert.equal(tokenForbidden(m, p), true, p) }
  assert.equal(requiredRole("GET", `${P}/deploy/options`), "admin"); assert.equal(requiredRole("POST", `${P}/deploy`), "admin"); assert.equal(requiredRole("POST", `${P}/actions`), "operator")
  assert.equal(needsConfirm("POST", `${P}/actions`), true); assert.equal(needsConfirm("POST", `${P}/deploy`), true); assert.equal(needsConfirm("GET", `${P}/overview`), false)
  for (const p of [`${P}/actions`, `${P}/deploy`, `${P}/deploy/options`]) assert.equal(tokenForbidden(p === `${P}/deploy/options` ? "GET" : "POST", p), true, p)
  assert.equal(requiredRole("GET", `${P}/data`), "viewer")
  const say = (b: any) => describeAction("POST", `${P}/actions`, `${P}/actions`, {}, b)
  assert.match(say({ action: "retry-job", job: 5 }), /^Retry GitLab job #5\?/)
  assert.match(say({ action: "pause-runner", runner: 3 }), /^Pause GitLab runner #3\?/)
  assert.match(say({ action: "run-pipeline", ref: "feat/menu" }), /on feat\/menu\?/)
  assert.match(say({ action: "run-pipeline", ref: "x; rm -rf /" }), /on the chosen branch\?/, "a branch that is not a plain name is not echoed")
})

test("overview: a viewer is refused, an operator reads it, and the token is nowhere in it", async () => {
  const app = await appP
  assert.equal((await app.inject({ method: "GET", url: `${P}/overview`, headers: { cookie: await cookieFor(VIEWER, VIEWER_PW) } })).statusCode, 403)
  const ok = await app.inject({ method: "GET", url: `${P}/overview`, headers: { cookie: await cookieFor(OPERATOR, OPERATOR_PW) } })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.equal(ok.json().data.hero.running, 2)
  assert.doesNotMatch(ok.body, /glpat|PRIVATE-TOKEN|SECRETSECRET/)
})

test("an API token, even an admin's, can neither read nor act", async () => {
  const app = await appP
  await cookieFor(ADMIN, ADMIN_PW)
  const { token } = await createApiToken({ name: "auto", role: "admin" }, "test", tokens)
  for (const [method, url, payload] of [["GET", `${P}/overview`], ["POST", `${P}/actions`, { action: "retry-job", project: 7, job: 5 }], ["POST", `${P}/deploy`, { node: "node-a", name: "r1" }]] as const) {
    const r = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: payload as any })
    assert.equal(r.statusCode, 403, url); assert.equal(r.json().code, "token_forbidden")
  }
  assert.ok(events.every(e => e === 'audit security.api_token_forbidden'), 'only the gate\'s own refusal is logged; nothing ran')
})

test("a fix: asked once it runs nothing; confirmed it is audited, then runs; with actions off it is refused", async () => {
  const app = await appP
  const cookie = await cookieFor(OPERATOR, OPERATOR_PW)
  const body = { action: "retry-job", project: 7, job: 5 }
  const first = await app.inject({ method: "POST", url: `${P}/actions`, headers: { cookie }, payload: body })
  assert.equal(first.json().code, "confirm_required"); assert.match(first.json().confirm.summary, /^Retry GitLab job #5\?/); assert.deepEqual(events, [])
  const ok = await app.inject({ method: "POST", url: `${P}/actions`, headers: { cookie, "x-hyperprox-confirm": first.json().confirm.token }, payload: body })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.deepEqual(events, ["audit action.confirmed", "audit gitlab.retry-job", "POST /api/v4/projects/7/jobs/5/retry"])
  events.length = 0; actionsAllowed = false
  const t = (await app.inject({ method: "POST", url: `${P}/actions`, headers: { cookie }, payload: body })).json().confirm.token
  const off = await app.inject({ method: "POST", url: `${P}/actions`, headers: { cookie, "x-hyperprox-confirm": t }, payload: body })
  assert.equal(off.statusCode, 403); assert.equal(off.json().code, "actions_off")
  assert.ok(!events.includes("POST /api/v4/projects/7/jobs/5/retry"))
})

test("artifact: an image is proxied with a safe type; anything else is refused", async () => {
  const app = await appP
  const cookie = await cookieFor(OPERATOR, OPERATOR_PW)
  const ok = await app.inject({ method: "GET", url: `${P}/artifact?project=7&job=5&path=shots/home.png`, headers: { cookie } })
  assert.equal(ok.statusCode, 200); assert.equal(ok.headers["content-type"], "image/png"); assert.equal(ok.body, "PNGDATA")
  for (const path of ["../x.png", "shots/home.svg", "a//b.png"]) assert.equal((await app.inject({ method: "GET", url: `${P}/artifact?project=7&job=5&path=${encodeURIComponent(path)}`, headers: { cookie } })).statusCode, 400, path)
})

test("deploy options: admin only; a node that does not fit says why; a remote cluster is disabled with its reason", async () => {
  const app = await appP
  assert.equal((await app.inject({ method: "GET", url: `${P}/deploy/options`, headers: { cookie: await cookieFor(OPERATOR, OPERATOR_PW) } })).statusCode, 403)
  const r = await app.inject({ method: "GET", url: `${P}/deploy/options`, headers: { cookie: await cookieFor(ADMIN, ADMIN_PW) } })
  assert.equal(r.statusCode, 200, r.body)
  const d = r.json().data
  assert.equal(d.home[0].deployable, true); assert.equal(d.home[1].deployable, false); assert.match(d.home[1].reason, /25%/)
  assert.equal(d.remote[0].deployable, true); assert.equal(d.remote[0].nodes[0].deployable, true)
  remoteFixture = [{ id: 'cabin', name: 'Cabin Lab', deployable: false, reason: 'Cabin Lab did not answer (connect ECONNREFUSED). It may be offline.', help: null, nodes: [] }]
  const off = (await app.inject({ method: "GET", url: `${P}/deploy/options`, headers: { cookie: await cookieFor(ADMIN, ADMIN_PW) } })).json().data
  assert.equal(off.remote[0].deployable, false); assert.match(off.remote[0].reason, /offline/)
})

test("deploy on a remote: confirmed, runs the remote parts in order; an unavailable cluster or node is refused with its reason", async () => {
  const app = await appP
  const cookie = await cookieFor(ADMIN, ADMIN_PW)
  const send = (b: any, confirm?: string) => app.inject({ method: "POST", url: `${P}/deploy`, headers: { cookie, ...(confirm ? { "x-hyperprox-confirm": confirm } : {}) }, payload: b })
  const ask = await send({ node: 'cabin-1', name: 'runner-c', cluster: 'cabin' })
  assert.equal(ask.json().code, 'confirm_required'); assert.match(ask.json().confirm.summary, /node cabin-1 of a remote cluster.*first checks the remote can reach GitLab/)
  const go = await send({ node: 'cabin-1', name: 'runner-c', cluster: 'cabin' }, ask.json().confirm.token)
  assert.equal(go.statusCode, 200, go.body)
  assert.equal(go.json().data.steps[0].id, 'reach')
  for (let i = 0; i < 20 && remoteDeployed.length < 3; i++) await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(remoteDeployed, ['reach cabin', 'create cabin', 'install cabin'])
  assert.doesNotMatch(go.body, /glrt-/)
})

test("deploy on a remote: a cluster that is not available, a node that cannot take it, or an unknown cluster is refused", async () => {
  const app = await appP
  const cookie = await cookieFor(ADMIN, ADMIN_PW)
  const sendConfirmed = async (b: any) => { const ask = await app.inject({ method: "POST", url: `${P}/deploy`, headers: { cookie }, payload: b }); return app.inject({ method: "POST", url: `${P}/deploy`, headers: { cookie, "x-hyperprox-confirm": ask.json().confirm.token }, payload: b }) }
  remoteFixture = [{ id: 'cabin', name: 'Cabin Lab', deployable: false, reason: 'Cabin Lab is connected with a token that can only watch.', help: { commands: ['x'], note: 'n' }, nodes: [] }]
  const a = await sendConfirmed({ node: 'cabin-1', name: 'runner-c', cluster: 'cabin' })
  assert.equal(a.statusCode, 409); assert.match(a.json().error, /only watch/)
  remoteFixture = [{ id: 'cabin', name: 'Cabin Lab', deployable: true, reason: null, help: null, nodes: [remoteNode(false, 'No Debian 13 container template is on this node.')] }]
  const b = await sendConfirmed({ node: 'cabin-1', name: 'runner-c', cluster: 'cabin' })
  assert.equal(b.statusCode, 409); assert.match(b.json().error, /Debian 13/)
  const c = await sendConfirmed({ node: 'cabin-1', name: 'runner-c', cluster: 'nowhere' })
  assert.equal(c.statusCode, 404)
  assert.deepEqual(remoteDeployed, [])
})

test("queue by project counts waiting jobs per project, biggest first", () => {
  assert.deepEqual(queueByProject([{ project: 'b' }, { project: 'a' }, { project: 'b' }, { project: 'c' }]), [{ project: 'b', count: 2 }, { project: 'a', count: 1 }, { project: 'c', count: 1 }])
  assert.deepEqual(queueByProject([]), [])
})

test("a manual job is started by play-job: audited first, then POSTed; asks in words", async () => {
  const events: string[] = []
  const c = { ...fakeGitlab(), async post(p: string) { events.push('POST ' + p); return { id: 12, name: 'deploy' } } } as GitlabClient
  const audit = async (a: string) => { events.push('audit ' + a) }
  const r = await runAction({ action: 'play-job', project: 7, job: 12 }, 'a@example.com', { client: c, audit, actionsAllowed: true })
  assert.deepEqual(events, ['audit gitlab.play-job', 'POST /api/v4/projects/7/jobs/12/play']); assert.match(r.message, /deploy was started/)
  await assert.rejects(() => runAction({ action: 'play-job', project: 7, job: 12 }, 'a@example.com', { client: c, audit, actionsAllowed: false }), (e: any) => e.code === 'actions_off')
  assert.throws(() => parseAction({ action: 'play-job', project: 'x', job: 1 }))
})

test('installScript accepts the routable runner token GitLab 18+ returns (dots)', () => {
  const tok = ['glrt', 'FAKE_FOR_TEST.01.NOT_REAL'].join('-')
  assert.match(installScript({ url: 'http://gitlab.example.lan', token: tok, concurrency: 2, name: 'runner-x' }), /--token 'glrt-FAKE_FOR_TEST\.01\.NOT_REAL'/)
  assert.throws(() => installScript({ url: 'http://gitlab.example.lan', token: "glrt-abc';id;'.01", concurrency: 2, name: 'runner-x' }))
})

// ── a remote runner is read only through its own cluster's client ───────────
test("readOne reads the client it is given, so a remote's node and guest never come from the home cluster", async () => {
  const { readOne } = await import("../src/lib/gitlab/cluster")
  const asked: string[] = []
  const client: any = {
    fetchStrict: async (path: string) => {
      asked.push(path)
      if (path === '/nodes') return [{ node: 'cabin-1', status: 'online', maxcpu: 4, cpu: 0.25, maxmem: 8e9, mem: 2e9, maxdisk: 1e11, disk: 1e10 }]
      if (path.startsWith('/cluster/resources')) return [{ type: 'lxc', vmid: 102, node: 'cabin-1', name: 'cabin-ci', status: 'running' }]
      if (path.endsWith('/interfaces')) return [{ name: 'eth0', inet: '198.51.100.9/24' }]
      return []
    },
  }
  const r = await readOne(client)
  assert.deepEqual(r.nodes.map(n => n.node), ['cabin-1'])
  assert.deepEqual(r.guests.map(g => [g.vmid, g.node, g.name]), [[102, 'cabin-1', 'cabin-ci']])
  assert.ok(asked.includes('/nodes'))
})

test("readClusters: each remote is read inside its own context, and a runner tagged remote lands on that remote's guest only", async () => {
  const { readClusters } = await import("../src/lib/gitlab/cluster")
  const ran: string[] = []
  const rs = await readClusters({
    list: (() => [{ id: 'home', name: 'Home', kind: 'home' }, { id: 'cabin', name: 'Cabin Lab', kind: 'remote' }]) as any,
    run: ((id: string, fn: () => unknown) => { ran.push(id); return fn() }) as any,
    read: (async () => ({ nodes: [], guests: [] })) as any,
  })
  assert.deepEqual(ran, ['cabin'])
  assert.deepEqual(rs.map(x => [x.id, x.remote, x.readable]), [['home', false, true], ['cabin', true, true]])
  const two: ClusterReading[] = [
    { id: 'home', name: 'Home', remote: false, readable: true, nodes: [{ node: 'node-a', online: true, cpu: 0.4, ram: 0.5 }], guests: [{ vmid: 130, node: 'node-a', name: 'proxy', addresses: ['192.0.2.30'] }] },
    { id: 'cabin', name: 'Cabin Lab', remote: true, readable: true, nodes: [{ node: 'cabin-1', online: true, cpu: 0.2, ram: 0.4 }], guests: [{ vmid: 102, node: 'cabin-1', name: 'cabin-ci', addresses: ['198.51.100.9'] }] },
  ]
  assert.deepEqual(joinRunner({ name: 'runner on proxy', ip: '198.51.100.9', tags: ['remote-cabin'] }, two), { cluster: 'cabin', node: 'cabin-1', vmid: 102 })
  assert.deepEqual(joinRunner({ name: 'runner on proxy', ip: '192.0.2.30', tags: ['remote-cabin'] }, two), { cluster: 'cabin', node: null, vmid: null })
})

// ── the network map's small extra fields ─────────────────────────────────────
test("overview: the map gets each node's cores and memory, the runner's own CPU from its own guest, and the queued jobs with their labels", async () => {
  const rd: ClusterReading[] = [
    { ...READINGS[0], nodes: READINGS[0].nodes.map(n => ({ ...n, cores: 8, memMb: 16384 })), guests: READINGS[0].guests.map(g => ({ ...g, cpu: g.vmid === 101 ? 0.62 : 0.1 })) },
    { ...READINGS[1], nodes: [{ ...READINGS[1].nodes[0], cores: 4, memMb: 8192 }], guests: [{ ...READINGS[1].guests[0], vmid: 101, name: 'cabin-runner', cpu: 0.9 }] },
  ]
  const o = await readOverview(fakeGitlab(), rd, { actionsAllowed: true, now: NOW })
  const a = o.clusters.find(c => c.id === 'home')!.nodes[0]
  assert.equal(a.cores, 8); assert.equal(a.memMb, 16384); assert.equal(a.runners[0].cpu, 0.62)
  const cab = o.clusters.find(c => c.id === 'cabin')!.nodes[0]
  assert.equal(cab.cores, 4)
  assert.equal(cab.runners[0].cpu, 0.9, "a remote runner's CPU comes from the remote's guest 101, not the home cluster's guest 101")
  assert.equal(o.queued.length, o.hero.queue); assert.ok(o.queued.every(j => Array.isArray(j.tags) && typeof j.name === 'string'))
  assert.ok(o.queued.length >= 1)
})
