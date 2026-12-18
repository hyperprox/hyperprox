// A plug-in's Save and test says why it failed, in plain words, with what to do (lib/plugin-test-reason.ts). Each
// failure class against a real server on loopback (refused, timed out, wrong scheme both ways, a self-signed
// certificate, 401, 403 with and without a named permission, not the app), Immich's reduced-feature reading, its
// version check, and the tailnet address offered when the saved one does not answer. Never the key in an answer.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetchWithTimeout, jsonAnswer, declaredPermission } from '../src/lib/plugin-host'
import {
  explainPluginFailure, explainWithTailnet, tailnetAlternative, permissionFromBody, PluginHttpError, type TailnetDeps,
} from '../src/lib/plugin-test-reason'
import { addressRank, orderAddresses, firstAnswering, ownTailnetAddresses, withHost } from '../src/lib/reachable-address'
import { peersFromStatus } from '../src/lib/plugin-test-tailnet'
import { readOverview, IMMICH_PERMISSIONS } from '../src/lib/immich/service'
import { immichPlugin, tileOf, KEY_HINT } from '../src/plugins/immich'

const KEY = 'k3y-Do-Not-Echo-7f1e2d'
const manifest = { name: 'Immich', permissions: IMMICH_PERMISSIONS.map(p => ({ ...p })) }
const servers: Array<http.Server | https.Server | net.Server> = []
after(() => { for (const s of servers) { (s as any).closeAllConnections?.(); s.close() } })

function listen<T extends http.Server | https.Server | net.Server>(s: T): Promise<number> {
  servers.push(s)
  return new Promise(r => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)))
}

/** One brokered GET, exactly as the broker reads it, and the reason the test would give. */
async function reasonFor(url: string, path = '/api/server/statistics', timeoutMs = 2000) {
  try {
    await jsonAnswer(manifest, 'GET', path, await fetchWithTimeout(url + path, { 'x-api-key': KEY }, false, 'GET', undefined, timeoutMs), [KEY])
    return null
  } catch (e) {
    const r = explainPluginFailure(e, { name: 'Immich', url })
    assert.doesNotMatch(JSON.stringify(r), new RegExp(KEY), 'the key never appears in a reason')
    return r
  }
}

const answering = (status: number, body: string, type = 'application/json') =>
  listen(http.createServer((_q, res) => { res.writeHead(status, { 'content-type': type }); res.end(body) }))

test('unreachable: a refused port says nothing listens there and names the port', async () => {
  const port = await listen(net.createServer())
  servers.pop()!.close()
  await new Promise(r => setTimeout(r, 50))
  const r = await reasonFor(`http://127.0.0.1:${port}`)
  assert.equal(r?.kind, 'unreachable')
  assert.match(r!.error, new RegExp(`Nothing is listening at 127\\.0\\.0\\.1 port ${port}`))
  assert.match(r!.fix, /running/)
})

test('unreachable: a port that accepts and never answers is "did not answer in time"', async () => {
  const port = await listen(net.createServer(() => { /* never answers */ }))
  const r = await reasonFor(`http://127.0.0.1:${port}`, '/api/server/statistics', 300)
  assert.equal(r?.kind, 'unreachable')
  assert.match(r!.error, /did not answer at 127\.0\.0\.1 port \d+ in time/)
})

test('unreachable: a name that does not resolve says so', () => {
  const e = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND immich.invalid'), { code: 'ENOTFOUND' }) })
  const r = explainPluginFailure(e, { name: 'Immich', url: 'http://immich.invalid:2283' })
  assert.equal(r.kind, 'unreachable'); assert.match(r.error, /immich\.invalid does not resolve/)
})

test('scheme: https:// on a plain HTTP port says to use http://', async () => {
  const port = await answering(200, '{}')
  const r = await reasonFor(`https://127.0.0.1:${port}`)
  assert.equal(r?.kind, 'scheme'); assert.match(r!.fix, /http:\/\//); assert.doesNotMatch(r!.fix, /https/)
})

const dir = mkdtempSync(join(tmpdir(), 'hpx-plugin-test-'))
after(() => rmSync(dir, { recursive: true, force: true }))
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=immich.example.lan',
  '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' })
const tlsOpts = { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) }

test('scheme: http:// on an HTTPS port says to use https://', async () => {
  const port = await listen(https.createServer(tlsOpts, (_q, res) => res.end('{}')))
  const r = await reasonFor(`http://127.0.0.1:${port}`)
  assert.equal(r?.kind, 'scheme'); assert.match(r!.fix, /https:\/\//)
  // A web server that says so in words (nginx's 400) is read the same way.
  const port2 = await answering(400, '<html>The plain HTTP request was sent to HTTPS port</html>', 'text/html')
  const r2 = await reasonFor(`http://127.0.0.1:${port2}`)
  assert.equal(r2?.kind, 'scheme'); assert.match(r2!.error, /speaks HTTPS/)
})

test('tls: a self-signed certificate is named as the problem, with the LAN http:// way out', async () => {
  const port = await listen(https.createServer(tlsOpts, (_q, res) => res.end('{}')))
  const r = await reasonFor(`https://127.0.0.1:${port}`)
  assert.equal(r?.kind, 'tls'); assert.match(r!.error, /certificate/); assert.match(r!.fix, /http:\/\//)
  const expired = explainPluginFailure(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }) }), { name: 'Immich', url: 'https://10.20.0.5' })
  assert.equal(expired.kind, 'tls'); assert.match(expired.error, /expired/); assert.match(expired.fix, /Renew/)
})

test('401: the key was refused', async () => {
  const r = await reasonFor(`http://127.0.0.1:${await answering(401, '{"message":"Invalid API key","statusCode":401}')}`)
  assert.equal(r?.kind, 'key-refused'); assert.match(r!.error, /refused the key \(HTTP 401\)/)
})

test('403: the permission Immich names is the one the reason names', async () => {
  const r = await reasonFor(`http://127.0.0.1:${await answering(403, '{"message":"Missing required permission: server.statistics","error":"Forbidden","statusCode":403}')}`)
  assert.equal(r?.kind, 'permission'); assert.equal(r!.permission, 'server.statistics')
  assert.match(r!.error, /lacks the server\.statistics permission/); assert.match(r!.fix, /tick server\.statistics/)
})

test('403: a bare "Forbidden" on an admin route says the key must be an administrator\'s', async () => {
  const r = await reasonFor(`http://127.0.0.1:${await answering(403, '{"message":"Forbidden","statusCode":403}')}`, '/api/queues')
  assert.equal(r?.kind, 'permission'); assert.equal(r!.permission, 'queue.read'); assert.match(r!.error, /not an administrator/)
})

test('403: with no words from the app, the manifest names the permission for that path', async () => {
  const r = await reasonFor(`http://127.0.0.1:${await answering(403, '')}`, '/api/server/version-check')
  assert.equal(r?.permission, 'server.versionCheck')
  assert.equal(declaredPermission(manifest, 'PUT', '/api/queues/thumbnailGeneration')?.permission, 'queue.update')
  assert.equal(declaredPermission(manifest, 'GET', '/api/queues/thumbnailGeneration')?.permission, 'queue.read')
})

test('403: a device that echoes the key where a permission would be never gets it repeated', async () => {
  const r = await reasonFor(`http://127.0.0.1:${await answering(403, `{"message":"Missing required permission: ${KEY}"}`)}`)
  assert.equal(r?.kind, 'permission'); assert.equal(r!.permission, 'server.statistics', 'the declared one, not the echo')
  assert.equal(permissionFromBody('Missing required permission: server.statistics'), 'server.statistics')
  assert.equal(permissionFromBody('<html>secret stuff</html>'), undefined)
})

test('not the app: a web page, or a 404 where the API should be', async () => {
  const page = await reasonFor(`http://127.0.0.1:${await answering(200, '<html>router login</html>', 'text/html')}`)
  assert.equal(page?.kind, 'not-the-app'); assert.match(page!.error, /it is not Immich/)
  const missing = await reasonFor(`http://127.0.0.1:${await answering(404, 'Not Found', 'text/plain')}`)
  assert.equal(missing?.kind, 'not-the-app'); assert.match(missing!.fix, /port/)
})

// ── Immich: reduced features, version ────────────────────────────────────────

const refused = (path: string, status: number, permission?: string, adminOnly = false) => new PluginHttpError('Immich', status, path, permission, adminOnly)
function immich(over: Record<string, () => any> = {}) {
  const base: Record<string, () => any> = {
    '/api/server/statistics': () => ({ photos: 10, videos: 2, usage: 1024 ** 3, usageByUser: [] }),
    '/api/server/version': () => ({ major: 3, minor: 4, patch: 2 }),
    '/api/server/version-check': () => ({ checkedAt: 'x', releaseVersion: 'v3.4.2' }),
    '/api/queues': () => [],
  }
  const all = { ...base, ...over }
  return { get: async (p: string) => all[p]() }
}

test('Immich: a key without server.statistics still connects, with less, and says what it cannot read', async () => {
  const o = await readOverview(immich({ '/api/server/statistics': () => { throw refused('/api/server/statistics', 403, 'server.statistics') } }))
  assert.equal(o.statsKnown, false)
  assert.equal(o.limited[0].permission, 'server.statistics'); assert.equal(o.limited[0].adminOnly, true)
  const tile = tileOf(o)
  assert.equal(tile.headline, 'Connected, v3.4.2'); assert.equal(tile.tone, 'warn')
  assert.ok(tile.rows!.some(r => r.label === 'Limited' && /server\.statistics on an administrator's key/.test(r.value)))
  assert.ok(!tile.rows!.some(r => r.label === 'Library'), 'no zero library shown as if it were real')
  // Queues refused too: still connected.
  const less = await readOverview(immich({ '/api/server/statistics': () => { throw refused('/api/server/statistics', 403) }, '/api/queues': () => { throw refused('/api/queues', 403) } }))
  assert.deepEqual(less.limited.map(l => l.permission), ['server.statistics', 'queue.read'])
})

test('Immich: a refused key, or a key that may read nothing, fails the test', async () => {
  await assert.rejects(readOverview(immich({ '/api/queues': () => { throw refused('/api/queues', 401) } })), (e: any) => e.status === 401)
  const none = immich({
    '/api/server/statistics': () => { throw refused('/api/server/statistics', 403, 'server.statistics') },
    '/api/server/version-check': () => { throw refused('/api/server/version-check', 403, 'server.versionCheck') },
    '/api/queues': () => { throw refused('/api/queues', 403, 'queue.read') },
  })
  await assert.rejects(readOverview(none), (e: any) => explainPluginFailure(e, { name: 'Immich' }).permission === 'server.statistics')
})

test('Immich: too old a version is named, with the version needed; a newer major only notes it', async () => {
  let err: unknown
  await readOverview(immich({ '/api/server/version': () => ({ major: 1, minor: 99, patch: 0 }) })).catch(e => { err = e })
  const r = explainPluginFailure(err, { name: 'Immich' })
  assert.equal(r.kind, 'version'); assert.match(r.error, /v1\.99\.0/); assert.match(r.fix, /v2\.4\.0/)
  const newer = await readOverview(immich({ '/api/server/version': () => ({ major: 4, minor: 0, patch: 0 }) }))
  assert.match(newer.limited[0].what, /newer than this plug-in was written for/)
})

test('Immich: the key help lists exactly the permissions the plug-in calls, by Immich\'s names', () => {
  for (const p of ['server.statistics', 'server.versionCheck', 'queue.read', 'queue.update', 'job.create']) assert.match(KEY_HINT, new RegExp(p.replace('.', '\\.')))
  assert.match(KEY_HINT, /administrator/)
  assert.equal(immichPlugin.manifest.settings.find(s => s.key === 'key')!.hint, KEY_HINT)
  assert.deepEqual(immichPlugin.manifest.permissions!.map(p => p.permission), IMMICH_PERMISSIONS.map(p => p.permission))
})

// ── the tailnet ──────────────────────────────────────────────────────────────

const tail = (over: Partial<TailnetDeps> = {}): TailnetDeps => ({
  own: () => ['100.100.1.1'],
  peers: async () => [{ hostname: 'photos', addresses: ['100.101.102.103', 'fd7a:115c::1'], online: true }, { hostname: 'other', addresses: ['100.64.0.9'] }],
  names: async () => ['10.20.0.43', 'photos'],
  answers: async u => u.startsWith('http://100.101.102.103:2283'),
  ...over,
})

test('tailnet: when the saved address does not answer, the same machine\'s tailnet address is offered', async () => {
  const e = Object.assign(new TypeError('fetch failed'), { cause: { code: 'EHOSTUNREACH', message: 'connect EHOSTUNREACH' } })
  const r = await explainWithTailnet(e, { name: 'Immich', url: 'http://10.20.0.43:2283', setting: 'url' }, tail())
  assert.equal(r.kind, 'unreachable')
  assert.deepEqual(r.tryAddress, { url: 'http://100.101.102.103:2283', setting: 'url' })
  assert.match(r.fix, /100\.101\.102\.103:2283/)
  // Not on a tailnet: nothing offered. On one, nothing that answers: it says so.
  assert.equal((await explainWithTailnet(e, { name: 'Immich', url: 'http://10.20.0.43:2283', setting: 'url' }, tail({ own: () => [] }))).tryAddress, undefined)
  const none = await explainWithTailnet(e, { name: 'Immich', url: 'http://10.20.0.43:2283', setting: 'url' }, tail({ answers: async () => false }))
  assert.equal(none.tryAddress, undefined); assert.match(none.fix, /on a tailnet, but found no machine/)
  // A key refusal is never "try another address".
  assert.equal((await explainWithTailnet(new PluginHttpError('Immich', 401, '/x'), { name: 'Immich', url: 'http://10.20.0.43:2283', setting: 'url' }, tail())).tryAddress, undefined)
  // Already a tailnet address: nothing else to try.
  assert.equal(await tailnetAlternative('http://100.101.102.103:2283', tail()), null)
})

test('reachable addresses: LAN first, then the tailnet, then others; the first that answers wins', async () => {
  assert.deepEqual(orderAddresses(['100.70.0.1', '8.8.8.8', '10.20.0.5', '127.0.0.1', '10.20.0.5', '169.254.1.1']), ['10.20.0.5', '100.70.0.1', '8.8.8.8'])
  assert.equal(addressRank('100.128.0.1'), 2, 'outside 100.64.0.0/10')
  assert.equal(await firstAnswering(['10.20.0.5', '100.70.0.1'], async a => a === '100.70.0.1'), '100.70.0.1')
  assert.deepEqual(ownTailnetAddresses({ ts0: [{ address: '100.80.1.2', family: 'IPv4' } as any], eth0: [{ address: '10.20.0.2', family: 'IPv4' } as any] }), ['100.80.1.2'])
  assert.equal(withHost('https://immich.example.lan:2283', '100.80.1.2'), 'https://100.80.1.2:2283')
  assert.deepEqual(peersFromStatus(JSON.stringify({ Self: { HostName: 'hpx', TailscaleIPs: ['100.80.1.2'] }, Peer: { a: { HostName: 'photos', DNSName: 'photos.tail1234.ts.net.', TailscaleIPs: ['100.101.102.103'], Online: true } } })).map(p => p.hostname), ['hpx', 'photos'])
  assert.deepEqual(peersFromStatus('not json'), [])
})

// ── review fixes ─────────────────────────────────────────────────────────────

test('Immich: nothing read is never "Connected", and Limited needs every failure to be a permission', async () => {
  const down = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
  // Statistics refused, the other two down: nothing was read, so the test fails on the real reason.
  await assert.rejects(readOverview(immich({
    '/api/server/statistics': () => { throw refused('/api/server/statistics', 403, 'server.statistics') },
    '/api/server/version-check': () => { throw down },
    '/api/queues': () => { throw down },
  })), (e: any) => explainPluginFailure(e, { name: 'Immich' }).kind === 'unreachable')
  // Statistics refused, the version check read, the queues failing with a 500: not a Limited connection either.
  await assert.rejects(readOverview(immich({
    '/api/server/statistics': () => { throw refused('/api/server/statistics', 403) },
    '/api/queues': () => { throw refused('/api/queues', 500) },
  })), (e: any) => e.status === 500)
  // Statistics refused, the rest read: Limited.
  const ok = await readOverview(immich({ '/api/server/statistics': () => { throw refused('/api/server/statistics', 403) } }))
  assert.equal(ok.limited.length, 1)
})

test('tailnet: names match whole (full MagicDNS name or the guest name), never by first label alone; at most 4 probes', async () => {
  const probed: string[] = []
  const d = (peers: any[], names: string[] = []) => tail({ peers: async () => peers, names: async () => names, answers: async u => { probed.push(u); return false } })
  // "photos.example.lan" is not the machine "photos" on the tailnet.
  assert.equal(await tailnetAlternative('http://photos.example.lan:2283', d([{ hostname: 'photos', addresses: ['100.101.102.103'] }])), null)
  assert.equal(probed.length, 0)
  // The full MagicDNS name matches; so does the guest's name against the MagicDNS short name.
  const hit = (u: string) => tail({ peers: async () => [{ dnsName: 'photos.tail1234.ts.net.', addresses: ['100.101.102.103'] }], names: async () => ['photos'], answers: async x => x === u })
  assert.equal(await tailnetAlternative('http://photos.tail1234.ts.net:2283', tail({ peers: async () => [{ dnsName: 'photos.tail1234.ts.net.', addresses: ['100.101.102.103'] }], names: async () => [], answers: async () => true })), 'http://100.101.102.103:2283')
  assert.equal(await tailnetAlternative('http://10.20.0.43:2283', hit('http://100.101.102.103:2283')), 'http://100.101.102.103:2283')
  // Six candidates that never answer: four probes, then it stops.
  probed.length = 0
  const many = Array.from({ length: 6 }, (_, i) => ({ hostname: 'photos', addresses: [`100.101.102.${10 + i}`] }))
  assert.equal(await tailnetAlternative('http://10.20.0.43:2283', d(many, ['photos'])), null)
  assert.equal(probed.length, 4)
})

test('the test route: never an API token, audited before it runs and with its outcome, no key or address in the audit', async () => {
  const { tokenForbidden } = await import('../src/lib/api-tokens')
  assert.equal(tokenForbidden('POST', '/api/plugins/immich/test'), true)
  assert.equal(tokenForbidden('GET', '/api/plugins/immich/data'), false)
  const { pluginTest } = await import('../src/routes/plugins')
  const rows: Array<[string, string, Record<string, unknown>]> = []
  const deps = (run: () => Promise<any>) => ({
    run, settings: async () => ({ url: 'http://10.20.0.43:2283', key: KEY }), tailnet: () => tail({ own: () => [] }),
    audit: async (a: string, r: string, x: Record<string, unknown>) => { rows.push([a, r, x]) },
  })
  const m = { id: 'immich', name: 'Immich', baseUrlSetting: 'url' }
  const good = await pluginTest(m, 'owner@example.test', deps(async () => ({ headline: 'fine' })))
  assert.equal(good.ok, true)
  const bad = await pluginTest(m, 'owner@example.test', deps(async () => { throw new PluginHttpError('Immich', 403, '/api/server/statistics', 'server.statistics') }))
  assert.equal(bad.ok, false); assert.equal((bad as any).kind, 'permission')
  assert.deepEqual(rows.map(r => r[0]), ['plugin.test', 'plugin.test.result', 'plugin.test', 'plugin.test.result'])
  assert.deepEqual(rows[3][2], { by: 'owner@example.test', ok: false, kind: 'permission', permission: 'server.statistics', offeredTailnet: false })
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(`${KEY}|10\\.20\\.0\\.43`))
})
