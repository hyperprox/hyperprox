// Redirects: the target split for NPM, the create job (DNS, host, certificate, HTTPS), the NPM quirks, and the
// routes behind the real vault gate. NPM, DNS and the resolvers are all fakes: nothing here touches a network.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'
import { registerGate } from '../src/lib/gate'
import { authRoutes } from '../src/routes/auth'
import { buildRedirectRoutes } from '../src/routes/redirects'
import { setBroker } from '../src/lib/vault/broker'
import { lock, isUnlocked } from '../src/lib/vault/state'
import { setCredentialTable } from '../src/lib/credentials'
import { requiredRole, needsConfirm, needsReconfirm } from '../src/lib/roles'
import { NPMClient, clearNpmTokens, type NPMCertificate, type NPMRedirectionHost, type NPMRedirectionHostInput } from '../src/lib/npm-client'
import {
  RedirectService, parseTarget, parseRedirectSpec, splitForwardName, MAX_TARGET_LENGTH,
  type RedirectDeps, type RedirectDns, type RedirectNpm,
} from '../src/lib/redirects'
import { FakeBroker } from './fakes/fake-broker'
import { signIn } from './fakes/app'
import { setAuditSink } from '../src/lib/audit'

// --- the target address ------------------------------------------------------------------------------------------

test('a long path with a query string reaches NPM exactly as written', () => {
  const query = Array.from({ length: 40 }, (_, i) => `k${i}=${'v'.repeat(12)}${i}`).join('&')
  const url = `https://other.example.net:8443/a/very/long/path/${'segment/'.repeat(30)}file.html?${query}&x=a%20b&y=%E2%9C%93#section-2`
  const t = parseTarget(url)
  assert.equal(t.forwardScheme, 'https')
  assert.equal(t.forwardHost, 'other.example.net:8443')
  assert.equal(t.forwardDomainName, url.slice('https://'.length))
  assert.equal(`${t.forwardScheme}://${t.forwardDomainName}`, url)
  assert.deepEqual(t.encoded, [])
  assert.ok(url.length > 1000)
})

test('what nginx would read as syntax is percent-encoded; a semicolon is refused', () => {
  const t = parseTarget('http://example.net/a b/"q"?v=$HOME&w={x}é')
  assert.equal(t.forwardDomainName, 'example.net/a%20b/%22q%22?v=%24HOME&w=%7Bx%7D%C3%A9')
  assert.ok(t.encoded.includes('spaces') && t.encoded.includes('"$"') && t.encoded.includes('non-ASCII characters'))
  assert.doesNotMatch(t.forwardDomainName, /[\s"$;{}]/)
  assert.throws(() => parseTarget('https://example.net/a;b'), /";"/)
  // A newline would end the nginx line: it can only ever arrive encoded.
  assert.equal(parseTarget('https://example.net/a\nb').forwardDomainName, 'example.net/a%0Ab')
})

test('the host is checked, the rest is not rewritten', () => {
  assert.equal(parseTarget('HTTPS://Example.NET').forwardDomainName, 'example.net')
  assert.equal(parseTarget('https://example.net/').path, '')
  assert.equal(parseTarget('https://example.net?x=1').forwardDomainName, 'example.net/?x=1')
  assert.equal(parseTarget('https://example.net/a/../b').path, '/a/../b')
  for (const bad of ['', 'ftp://example.net', 'example.net/x', 'https://user:pw@example.net/', 'https:///x', 'https://exa mple.net/', 'https://*.example.net/'])
    assert.throws(() => parseTarget(bad), /./, bad)
  assert.throws(() => parseTarget(`https://example.net/${'a'.repeat(MAX_TARGET_LENGTH)}`), /characters/)
  assert.equal(splitForwardName('example.net:8443/p/q?x=1').path, '/p/q?x=1')
  assert.equal(splitForwardName('example.net').path, '')
})

test('the redirect: 302 and no path kept by default; 301/307/308 allowed; the rest refused; no loop; keep-path needs a bare target', () => {
  const s = parseRedirectSpec({ domain: 'Go.Example.com', targetUrl: 'https://other.example.net/x' })
  assert.equal(s.domain, 'go.example.com'); assert.equal(s.httpCode, 302); assert.equal(s.preservePath, false)
  for (const c of [301, 307, 308, '307']) assert.equal(parseRedirectSpec({ domain: 'go.example.com', targetUrl: 'https://o.example.net', httpCode: c }).httpCode, Number(c))
  for (const c of [200, 300, 303, 404, 'x']) assert.throws(() => parseRedirectSpec({ domain: 'go.example.com', targetUrl: 'https://o.example.net', httpCode: c }), /301, 302, 307 or 308/)
  assert.throws(() => parseRedirectSpec({ domain: 'go.example.com', targetUrl: 'https://go.example.com/x' }), /itself/)
  assert.throws(() => parseRedirectSpec({ domain: 'go.example.com', targetUrl: 'https://o.example.net/x', preservePath: true }), /cannot have a path/)
  assert.equal(parseRedirectSpec({ domain: 'go.example.com', targetUrl: 'https://o.example.net', preservePath: true }).preservePath, true)
  assert.throws(() => parseRedirectSpec({ domain: 'go.example.com', targetUrl: 'https://o.example.net', preservePath: 'yes' }), /true or false/)
  assert.throws(() => parseRedirectSpec({ domain: '*.example.com', targetUrl: 'https://o.example.net' }), /wildcard/)
})

// --- the NPM client: the body that would be sent -----------------------------------------------------------------

test('NPMClient creates, updates and deletes redirection hosts with the body intact (fetch is a fake)', async () => {
  clearNpmTokens()
  const calls: Array<{ method: string; url: string; body: any }> = []
  const fake = async (url: string, init?: RequestInit) => {
    const u = new URL(url)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method: init?.method ?? 'GET', url: u.pathname, body })
    if (u.pathname === '/api/tokens') return new Response(JSON.stringify({ token: 't', expires: new Date(Date.now() + 3600_000).toISOString() }), { status: 200 })
    if (init?.method === 'DELETE') return new Response('true', { status: 200 })
    return new Response(JSON.stringify({ id: 7, ...body }), { status: 201 })
  }
  const c = new NPMClient('http://npm.example.invalid:81', 'a@example.invalid', 'pw', fake as any, { tries: 1 })
  const fwd = 'other.example.net/' + 'long/'.repeat(100) + '?a=1&b=2'
  const made = await c.createRedirectionHost({ domain_names: ['go.example.com'], forward_scheme: 'https', forward_domain_name: fwd, forward_http_code: 302 })
  assert.equal(made.forward_domain_name, fwd)
  await c.updateRedirectionHost(7, { certificate_id: 3, ssl_forced: true, hsts_enabled: true })
  await c.deleteRedirectionHost(7)
  const writes = calls.filter(x => x.url.startsWith('/api/nginx/redirection-hosts'))
  assert.deepEqual(writes.map(w => `${w.method} ${w.url}`), ['POST /api/nginx/redirection-hosts', 'PUT /api/nginx/redirection-hosts/7', 'DELETE /api/nginx/redirection-hosts/7'])
  assert.equal(writes[0].body.forward_domain_name, fwd)
  assert.equal('enabled' in writes[0].body, false)   // NPM refuses fields it does not list
  assert.deepEqual(writes[1].body, { certificate_id: 3, ssl_forced: true, hsts_enabled: true })
})

// --- the service, on fakes ---------------------------------------------------------------------------------------

class FakeNpm implements RedirectNpm {
  hosts: NPMRedirectionHost[] = []
  proxyHosts: any[] = []
  certs: NPMCertificate[] = []
  nextId = 1
  log: string[] = []
  /** Throw on the nth create after making the host anyway (NPM's 500-that-still-creates). */
  createFailsAfterMaking = false
  createFails = false
  certFailsAfterMaking = 0
  certFails = 0
  async getRedirectionHosts() { return this.hosts.map(h => ({ ...h })) }
  async getProxyHosts() { return this.proxyHosts }
  deadHosts: any[] = []
  streams: any[] = []
  async getDeadHosts() { return this.deadHosts }
  async getStreams() { return this.streams }
  async deleteCertificate(id: number) { this.log.push('deleteCert'); this.certs = this.certs.filter(c => c.id !== id) }
  async getCertificates() { return this.certs.map(c => ({ ...c })) }
  async createRedirectionHost(d: NPMRedirectionHostInput) {
    this.log.push('createHost')
    if (this.createFails) throw new Error('NPM POST failed 500: no')
    const h = { id: this.nextId++, enabled: true, meta: { nginx_online: true, nginx_err: null }, certificate_id: 0, ssl_forced: false, hsts_enabled: false, hsts_subdomains: false,
      http2_support: false, block_exploits: true, advanced_config: '', preserve_path: false, ...d } as unknown as NPMRedirectionHost
    this.hosts.push(h)
    if (this.createFailsAfterMaking) throw new Error('NPM POST failed 500: certificate error')
    return { ...h }
  }
  async updateRedirectionHost(id: number, d: any) { this.log.push('updateHost'); Object.assign(this.hosts.find(h => h.id === id)!, d); return this.hosts.find(h => h.id === id)! }
  async deleteRedirectionHost(id: number) { this.log.push('deleteHost'); this.hosts = this.hosts.filter(h => h.id !== id) }
  async requestCertificate(d: any) {
    this.log.push('requestCert')
    if (this.certFails > 0) { this.certFails--; throw new Error('NPM POST failed 500: not yet') }
    const c = { id: 100 + this.certs.length, nice_name: d.nice_name, domain_names: d.domain_names, expires_on: '2099-01-01 00:00:00', provider: 'letsencrypt', meta: {} }
    this.certs.push(c)
    if (this.certFailsAfterMaking > 0) { this.certFailsAfterMaking--; throw new Error('NPM POST failed 500: made it anyway') }
    return c
  }
}

class FakeDns implements RedirectDns {
  records: any[] = []
  created: any[] = []
  async getDomains() { return [{ domain: 'example.com', status: 'ACTIVE' }] }
  async getRecords() { return this.records }
  async createRecord(_z: string, r: any) { this.created.push(r); this.records.push({ type: r.type, name: r.name, data: r.data }) }
}

function world(over: Partial<RedirectDeps> = {}) {
  const npm = new FakeNpm(), dns = new FakeDns()
  const audits: Array<{ action: string; details: any }> = []
  const waits: number[] = []
  const busy: string[] = []
  let resolves = [] as string[][]
  const deps: RedirectDeps = {
    npm: async id => { if (id !== 'npm') throw new Error('no such instance'); return { instanceId: 'npm', name: 'NPM', client: npm } },
    dns: async () => dns, wanIp: async () => '203.0.113.9',
    resolve4: async () => resolves.length > 1 ? resolves.shift()! : (resolves[0] ?? ['203.0.113.9']),
    wait: async ms => { waits.push(ms) }, letsEncryptEmail: () => 'admin@example.invalid',
    audit: async (action, _r, details) => { audits.push({ action, details }) },
    busy: { start: id => busy.push(`start ${id}`), end: id => busy.push(`end ${id}`) },
    proxiedProblem: (d, w) => `${d} is proxied (${w})`,
    ...over,
  }
  const svc = new RedirectService(deps)
  return { svc, npm, dns, audits, waits, busy, setResolves: (r: string[][]) => { resolves = r } }
}
const me = { email: 'admin@example.com' }
const REDIRECT = { domain: 'go.example.com', targetUrl: 'https://other.example.net/deep/path/file.html?token=abc&x=1', httpCode: 307 }
const settle = async (svc: RedirectService, id: string) => { for (let i = 0; i < 200; i++) { const j = svc.job(id)!; if (j.state !== 'running') return j; await new Promise(r => setImmediate(r)) } throw new Error('job did not finish') }

test('create: preview describes it, apply runs the job: DNS, host, wait, certificate, HTTPS and HSTS, read back, audited', async () => {
  const w = world()
  const plan = await w.svc.preview({ action: 'create', redirect: REDIRECT }, me)
  assert.match(plan.changes.join('\n'), /go\.example\.com 307 → https:\/\/other\.example\.net\/deep\/path\/file\.html\?token=abc&x=1/)
  assert.match(plan.changes.join('\n'), /A record go\.example\.com/)
  assert.equal(w.dns.created.length, 0)   // a preview changes nothing
  assert.equal(w.npm.hosts.length, 0)
  w.setResolves([[], [], ['203.0.113.9']])
  const started = await w.svc.apply(plan.id, me)
  assert.ok('job' in started && started.job.state === 'running')
  const job = await settle(w.svc, (started as any).job.id)
  assert.equal(job.state, 'done', job.message)
  assert.deepEqual(job.steps.map(s => s.state), ['done', 'done', 'done', 'done', 'done', 'done'])
  assert.deepEqual(w.dns.created, [{ type: 'A', name: 'go', data: '203.0.113.9', ttl: 600 }])
  assert.deepEqual(w.npm.log, ['createHost', 'requestCert', 'updateHost'])
  const h = w.npm.hosts[0]
  assert.equal(h.forward_domain_name, 'other.example.net/deep/path/file.html?token=abc&x=1')
  assert.equal(h.forward_scheme, 'https'); assert.equal(h.forward_http_code, 307); assert.equal(h.preserve_path, false)
  assert.equal(h.certificate_id, 100); assert.equal(h.ssl_forced, true); assert.equal(h.hsts_enabled, true)
  assert.deepEqual(w.waits, [10_000, 10_000])   // it waited for DNS, not a fixed five minutes
  assert.deepEqual(w.busy.map(b => b.split(' ')[0]), ['start', 'end'])
  const a = w.audits.find(x => x.action === 'proxy.redirect.create')!
  assert.equal(a.details.ok, true); assert.deepEqual(a.details.names, ['go.example.com']); assert.equal(a.details.targetHost, 'other.example.net')
  assert.equal(JSON.stringify(a).includes('token=abc'), false)   // the query can hold a secret: never audited
  // The plan is single use.
  await assert.rejects(w.svc.apply(plan.id, me), /expired or was already used/)
  // And the list shows the result.
  const [row] = await w.svc.list()
  assert.equal(row.target, 'https://other.example.net/deep/path/file.html?token=abc&x=1'); assert.equal(row.tls.kind, 'certificate'); assert.equal(row.sslForced, true)
})

test('create: a plan belongs to the person who previewed it', async () => {
  const w = world()
  const plan = await w.svc.preview({ action: 'create', redirect: REDIRECT }, me)
  await assert.rejects(w.svc.apply(plan.id, { email: 'other@example.com' }), /belongs to someone else/)
})

test('NPM answers 500 on the create but made the host: that host is used, no second one', async () => {
  const w = world(); w.npm.createFailsAfterMaking = true
  const plan = await w.svc.preview({ action: 'create', redirect: REDIRECT }, me)
  const job = await settle(w.svc, ((await w.svc.apply(plan.id, me)) as any).job.id)
  assert.equal(job.state, 'done', job.message)
  assert.equal(w.npm.hosts.length, 1)
  assert.equal(w.npm.log.filter(l => l === 'createHost').length, 1)
  assert.match(job.steps[1].detail, /made redirect 1; using it/)
})

test('the certificate request answers 500 but the certificate exists: it is used, not requested twice', async () => {
  const w = world(); w.npm.certFailsAfterMaking = 1
  const plan = await w.svc.preview({ action: 'create', redirect: REDIRECT }, me)
  const job = await settle(w.svc, ((await w.svc.apply(plan.id, me)) as any).job.id)
  assert.equal(job.state, 'done', job.message)
  assert.equal(w.npm.certs.length, 1)
  assert.equal(w.npm.log.filter(l => l === 'requestCert').length, 1)
})

test('the certificate fails and is retried; a valid certificate for the name is reused', async () => {
  const w = world(); w.npm.certFails = 2
  const job = await settle(w.svc, ((await w.svc.apply((await w.svc.preview({ action: 'create', redirect: REDIRECT }, me)).id, me)) as any).job.id)
  assert.equal(job.state, 'done', job.message)
  assert.equal(w.npm.log.filter(l => l === 'requestCert').length, 3)
  assert.equal(w.waits.filter(x => x === 30_000).length, 2)

  const r = world()
  r.npm.certs.push({ id: 9, nice_name: 'go.example.com', domain_names: ['go.example.com'], expires_on: '2099-01-01 00:00:00', provider: 'letsencrypt', meta: {} })
  const j2 = await settle(r.svc, ((await r.svc.apply((await r.svc.preview({ action: 'create', redirect: REDIRECT }, me)).id, me)) as any).job.id)
  assert.equal(j2.state, 'done'); assert.equal(r.npm.log.includes('requestCert'), false); assert.equal(r.npm.hosts[0].certificate_id, 9)
})

test('DNS never spreads: the job stops before asking Let\'s Encrypt, says what exists, and a second create finishes it without duplicates', async () => {
  const w = world(); w.setResolves([[]])
  const plan = await w.svc.preview({ action: 'create', redirect: REDIRECT }, me)
  const job = await settle(w.svc, ((await w.svc.apply(plan.id, me)) as any).job.id)
  assert.equal(job.state, 'failed')
  assert.equal(job.steps.find(s => s.id === 'propagation')!.state, 'failed')
  assert.equal(w.npm.log.includes('requestCert'), false)
  assert.match(job.message, /DNS record and the redirect were made and are still there.*nothing is duplicated/)
  assert.equal(w.audits.at(-1)!.details.ok, false)
  assert.equal(w.busy.at(-1)!.split(' ')[0], 'end')

  w.setResolves([['203.0.113.9']])
  const plan2 = await w.svc.preview({ action: 'create', redirect: REDIRECT }, me)
  assert.equal(plan2.resume, true)
  assert.match(plan2.changes[0], /Finish the existing redirect/)
  const j2 = await settle(w.svc, ((await w.svc.apply(plan2.id, me)) as any).job.id)
  assert.equal(j2.state, 'done', j2.message)
  assert.equal(w.npm.hosts.length, 1); assert.equal(w.dns.created.length, 1)
  assert.equal(j2.steps[0].state, 'skipped'); assert.equal(j2.steps[1].state, 'skipped')
  // Done means done: the same request again has nothing to do.
  await assert.rejects(w.svc.preview({ action: 'create', redirect: REDIRECT }, me), /Nothing to do/)
})

test('a proxied DNS record is named as the reason the name never resolved to this network', async () => {
  const w = world(); w.setResolves([[]])
  const orig = w.dns.getRecords.bind(w.dns)
  w.dns.getRecords = async () => (w.dns.created.length ? [{ type: 'A', name: 'go', data: '203.0.113.9', proxied: true }] : orig())
  const job = await settle(w.svc, ((await w.svc.apply((await w.svc.preview({ action: 'create', redirect: REDIRECT }, me)).id, me)) as any).job.id)
  assert.match(job.message, /is proxied/)
})

test('preview refuses what must not be done, in words', async () => {
  const w = world()
  w.dns.records.push({ type: 'A', name: 'taken', data: '198.51.100.1' })
  await assert.rejects(w.svc.preview({ action: 'create', redirect: { ...REDIRECT, domain: 'taken.example.com' } }, me), /does not point at this network/)
  await assert.rejects(w.svc.preview({ action: 'create', redirect: { ...REDIRECT, domain: 'x.example.org' } }, me), /no DNS zone/)
  await assert.rejects(w.svc.preview({ action: 'create', redirect: { ...REDIRECT, domain: 'example.com' } }, me), /main address/)
  await assert.rejects(w.svc.preview({ action: 'create', redirect: { domain: 'go.example.com', targetUrl: 'nope' } }, me), /http:\/\/ or https:\/\//)
  await assert.rejects(w.svc.preview({ action: 'create', instanceId: 'other', redirect: REDIRECT }, me), /no such instance/)
  await assert.rejects(w.svc.preview({ action: 'nope' }, me), /create, update or delete/)
  w.npm.proxyHosts.push({ id: 5, domain_names: ['go.example.com'] })
  await assert.rejects(w.svc.preview({ action: 'create', redirect: REDIRECT }, me), /already served by a proxy host/)
  const noDns = world({ dns: async () => null })
  await assert.rejects(noDns.svc.preview({ action: 'create', redirect: REDIRECT }, me), /DNS is not set up/)
  // A record that already points here is kept, not duplicated.
  const ok = world(); ok.dns.records.push({ type: 'A', name: 'go', data: '203.0.113.9' })
  const p = await ok.svc.preview({ action: 'create', redirect: REDIRECT }, me)
  assert.match(p.changes.join('\n'), /already points at this network; the record stays/)
  const job = await settle(ok.svc, ((await ok.svc.apply(p.id, me)) as any).job.id)
  assert.equal(job.state, 'done'); assert.equal(ok.dns.created.length, 0); assert.equal(job.steps[0].state, 'skipped')
})

test('a redirect with a different target on the same name is refused, not overwritten', async () => {
  const w = world()
  await settle(w.svc, ((await w.svc.apply((await w.svc.preview({ action: 'create', redirect: REDIRECT }, me)).id, me)) as any).job.id)
  await assert.rejects(w.svc.preview({ action: 'create', redirect: { ...REDIRECT, targetUrl: 'https://elsewhere.example.net/' } }, me), /different address.*Delete that redirect first/)
})

test('delete: previewed, removed, read back; DNS and certificate stay; audited', async () => {
  const w = world()
  await settle(w.svc, ((await w.svc.apply((await w.svc.preview({ action: 'create', redirect: REDIRECT }, me)).id, me)) as any).job.id)
  await assert.rejects(w.svc.preview({ action: 'delete', hostId: '99' }, me), /no redirect/)
  const plan = await w.svc.preview({ action: 'delete', hostId: '1' }, me)
  assert.match(plan.consequences.join(' '), /DNS record is left as it is/)
  assert.equal(plan.certificate!.offered, true)
  assert.equal(w.npm.hosts.length, 1)
  const r: any = await w.svc.apply(plan.id, me)
  assert.equal(r.deleted, true); assert.match(r.message, /read back that it is gone/)
  assert.equal(w.npm.hosts.length, 0); assert.equal(w.npm.certs.length, 1); assert.equal(w.dns.records.length, 1)
  assert.equal(w.audits.at(-1)!.action, 'proxy.redirect.delete'); assert.equal(w.audits.at(-1)!.details.ok, true)
})

// --- edit --------------------------------------------------------------------------------------------------------

async function made(w: ReturnType<typeof world>) {
  w.setResolves([['203.0.113.9']])
  const r: any = await w.svc.apply((await w.svc.preview({ action: 'create', redirect: REDIRECT }, me)).id, me)
  const j = await settle(w.svc, r.job.id)
  assert.equal(j.state, 'done', j.message)
}

test('edit: target, code, keep path and on/off change through one PUT and are read back; the certificate stays', async () => {
  const w = world(); await made(w)
  w.npm.log.length = 0
  const plan = await w.svc.preview({ action: 'update', hostId: '1', redirect: { domains: ['go.example.com'], targetUrl: 'https://new.example.net/', httpCode: 301, preservePath: true, enabled: false } }, me)
  assert.equal(plan.action, 'update')
  assert.match(plan.changes.join('\n'), /Change the redirect go\.example\.com/)
  assert.match(plan.changes.join('\n'), /certificate, forced HTTPS and HSTS stay/)
  assert.match(plan.consequences.join(' '), /switched off/)
  assert.equal(w.npm.hosts[0].forward_http_code, 307, 'a preview changes nothing')
  const job = await settle(w.svc, ((await w.svc.apply(plan.id, me)) as any).job.id)
  assert.equal(job.state, 'done', job.message)
  assert.match(job.message, /Read back from NPM/)
  const h = w.npm.hosts[0]
  assert.equal(h.forward_domain_name, 'new.example.net'); assert.equal(h.forward_http_code, 301); assert.equal(h.preserve_path, true); assert.equal(h.enabled, false)
  assert.equal(h.certificate_id, 100); assert.equal(h.ssl_forced, true)
  assert.deepEqual(w.npm.log, ['updateHost'])
  assert.equal(w.audits.at(-1)!.action, 'proxy.redirect.update'); assert.equal(w.audits.at(-1)!.details.ok, true)
  assert.equal(JSON.stringify(w.audits.at(-1)).includes('new.example.net/'), false)
})

test('edit: a new name gets its DNS record checked and made, a certificate for all the names, and the old certificate is replaced', async () => {
  const w = world(); await made(w)
  w.npm.log.length = 0; w.dns.created.length = 0
  const plan = await w.svc.preview({ action: 'update', hostId: '1', redirect: { domains: ['go.example.com', 'to.example.com'], targetUrl: REDIRECT.targetUrl, httpCode: 307 } }, me)
  assert.match(plan.changes.join('\n'), /A record to\.example\.com/)
  assert.match(plan.changes.join('\n'), /certificate that covers go\.example\.com, to\.example\.com/)
  const job = await settle(w.svc, ((await w.svc.apply(plan.id, me)) as any).job.id)
  assert.equal(job.state, 'done', job.message)
  assert.deepEqual(w.dns.created, [{ type: 'A', name: 'to', data: '203.0.113.9', ttl: 600 }])
  assert.deepEqual(w.npm.log, ['updateHost', 'requestCert', 'updateHost'])
  const h = w.npm.hosts[0]
  assert.deepEqual(h.domain_names, ['go.example.com', 'to.example.com']); assert.equal(h.certificate_id, 101); assert.equal(h.hsts_enabled, true)
})

test('edit: turning HTTPS off takes the certificate off; a new name in a zone HyperProx does not manage is refused', async () => {
  const w = world(); await made(w)
  const off = await settle(w.svc, ((await w.svc.apply((await w.svc.preview({ action: 'update', hostId: '1', redirect: { domains: ['go.example.com'], targetUrl: REDIRECT.targetUrl, httpCode: 307, ssl: false } }, me)).id, me)) as any).job.id)
  assert.equal(off.state, 'done', off.message)
  assert.equal(w.npm.hosts[0].certificate_id, 0); assert.equal(w.npm.hosts[0].ssl_forced, false)
  await assert.rejects(w.svc.preview({ action: 'update', hostId: '1', redirect: { domains: ['go.example.com', 'x.elsewhere.org'], targetUrl: REDIRECT.targetUrl } }, me), /no DNS zone/)
})

test('edit: the same checks as a create, and a name another redirect or a proxy host holds is refused', async () => {
  const w = world(); await made(w)
  const bad = async (redirect: any, re: RegExp) => assert.rejects(w.svc.preview({ action: 'update', hostId: '1', redirect }, me), re)
  await bad({ domains: ['go.example.com'], targetUrl: 'ftp://x.example.net' }, /http/)
  await bad({ domains: ['go.example.com'], targetUrl: 'https://x.example.net/a;b' }, /";"/)
  await bad({ domains: ['go.example.com'], targetUrl: 'https://x.example.net/p', preservePath: true }, /cannot have a path/)
  await bad({ domains: ['go.example.com'], targetUrl: 'https://x.example.net', httpCode: 200 }, /301, 302, 307 or 308/)
  await bad({ domains: ['go.example.com'], targetUrl: 'https://go.example.com/x' }, /itself/)
  await bad({ domains: [], targetUrl: 'https://x.example.net' }, /one and twenty|one to twenty|between one/)
  await bad({ domains: ['go.example.com'], targetUrl: 'https://x.example.net', enabled: 'yes' }, /enabled is true or false/)
  w.npm.proxyHosts.push({ id: 7, domain_names: ['site.example.com'] })
  await bad({ domains: ['go.example.com', 'site.example.com'], targetUrl: 'https://x.example.net' }, /already served by a proxy host/)
  await assert.rejects(w.svc.preview({ action: 'update', hostId: '99', redirect: { domains: ['go.example.com'], targetUrl: 'https://x.example.net' } }, me), /no redirect/)
  const other = (w.npm.hosts.push({ ...w.npm.hosts[0], id: 50, domain_names: ['two.example.com'] } as any), 50)
  void other
  await bad({ domains: ['two.example.com'], targetUrl: 'https://x.example.net' }, /already redirected/)
})

test('edit: NPM answers 500 but saved: it is used and the job reports what NPM holds; a real failure says what NPM holds', async () => {
  const w = world(); await made(w)
  const orig = w.npm.updateRedirectionHost.bind(w.npm)
  w.npm.updateRedirectionHost = async (id: number, d: any) => { await orig(id, d); throw new Error('NPM PUT failed 500: nginx reload') }
  const ok = await settle(w.svc, ((await w.svc.apply((await w.svc.preview({ action: 'update', hostId: '1', redirect: { domains: ['go.example.com'], targetUrl: 'https://again.example.net', httpCode: 302 } }, me)).id, me)) as any).job.id)
  assert.equal(ok.state, 'done', ok.message)
  assert.match(ok.steps.find(s => s.id === 'host')!.detail, /saved the change/)
  w.npm.updateRedirectionHost = async () => { throw new Error('NPM PUT failed 500: no') }
  const bad = await settle(w.svc, ((await w.svc.apply((await w.svc.preview({ action: 'update', hostId: '1', redirect: { domains: ['go.example.com'], targetUrl: 'https://third.example.net', httpCode: 302 } }, me)).id, me)) as any).job.id)
  assert.equal(bad.state, 'failed')
  assert.match(bad.message, /NPM holds: go\.example\.com → https:\/\/again\.example\.net/)
  assert.doesNotMatch(bad.message, /Create the same redirect again/)
  assert.equal(w.audits.at(-1)!.details.ok, false)
})

test('edit: a plan is single use and belongs to who previewed it; a redirect gone since the preview changes nothing', async () => {
  const w = world(); await made(w)
  const plan = await w.svc.preview({ action: 'update', hostId: '1', redirect: { domains: ['go.example.com'], targetUrl: 'https://z.example.net' } }, me)
  await assert.rejects(w.svc.apply(plan.id, { email: 'other@example.com' }), /belongs to someone else/)
  w.npm.hosts = []
  await assert.rejects(w.svc.apply(plan.id, me), /gone from NPM|expired/)
})

test('delete: an unknown redirect is refused and the delete asks first (its preview changes nothing)', async () => {
  const w = world(); await made(w)
  await assert.rejects(w.svc.preview({ action: 'delete', hostId: '99' }, me), /no redirect/)
  await w.svc.preview({ action: 'delete', hostId: '1' }, me)
  assert.equal(w.npm.hosts.length, 1)
})

test('delete: the certificate is a second tick, on when nothing else uses it and HyperProx requested it; ticking it removes it, read back', async () => {
  const w = world(); await made(w)
  const plan = await w.svc.preview({ action: 'delete', hostId: '1' }, me)
  assert.deepEqual([plan.certificate!.offered, plan.certificate!.defaultOn], [true, true])
  const r: any = await w.svc.apply(plan.id, me, { deleteCertificate: true })
  assert.match(r.message, /Certificate 100 was removed too \(read back\)/)
  assert.equal(w.npm.certs.length, 0); assert.equal(w.dns.records.length, 1)
  assert.ok(w.audits.some(a => a.action === 'proxy.redirect.delete-certificate' && a.details.ok === true))
})

test('delete: unticked, the certificate stays', async () => {
  const w = world(); await made(w)
  const r: any = await w.svc.apply((await w.svc.preview({ action: 'delete', hostId: '1' }, me)).id, me)
  assert.equal(w.npm.certs.length, 1); assert.match(r.message, /left in place/)
})

test('delete: a certificate another host uses (proxy, 404, stream or another redirect) is kept, and the preview says which', async () => {
  for (const [kind, put] of [['proxy', (w: any) => w.npm.proxyHosts.push({ id: 7, domain_names: ['site.example.com'], certificate_id: 100 })],
    ['404', (w: any) => w.npm.deadHosts.push({ id: 8, certificate_id: 100 })], ['stream', (w: any) => w.npm.streams.push({ id: 9, certificate_id: 100 })],
    ['redirection', (w: any) => w.npm.hosts.push({ ...w.npm.hosts[0], id: 50, domain_names: ['two.example.com'] })]] as const) {
    const w = world(); await made(w); put(w)
    const plan = await w.svc.preview({ action: 'delete', hostId: '1' }, me)
    assert.equal(plan.certificate!.offered, false, kind)
    assert.match(plan.certificate!.notes.join(' '), new RegExp(`${kind} host`), kind)
    const r: any = await w.svc.apply(plan.id, me, { deleteCertificate: true })
    assert.equal(w.npm.certs.length, 1, `${kind}: kept even when ticked`)
    assert.match(r.message, /use it|kept|1 other host/)
  }
})

test('delete: a certificate HyperProx did not request is offered but not ticked; one that started being used after the preview is kept', async () => {
  const w = world(); await made(w)
  w.npm.certs[0].nice_name = 'something else'
  const plan = await w.svc.preview({ action: 'delete', hostId: '1' }, me)
  assert.deepEqual([plan.certificate!.offered, plan.certificate!.defaultOn], [true, false])
  w.npm.proxyHosts.push({ id: 7, domain_names: ['late.example.com'], certificate_id: 100 })
  const r: any = await w.svc.apply(plan.id, me, { deleteCertificate: true })
  assert.match(r.message, /kept: 1 host/)
  assert.equal(w.npm.certs.length, 1)
})

// --- routes, behind the real gate --------------------------------------------------------------------------------

const broker = new FakeBroker()
broker.addUser('admin@example.com', 'admin master password', 'admin')
broker.addUser('op@example.com', 'operator master password', 'operator')
broker.addUser('viewer@example.com', 'viewer master password', 'viewer')
const rw = world()
let app: FastifyInstance
before(async () => {
  setBroker(broker)
  setAuditSink({ write: async () => {} })
  setCredentialTable({ credential: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) } })
  process.env.ENV_FILE_PATH = '/nonexistent/hyperprox-test.env'
  app = Fastify({ logger: false })
  await registerGate(app)
  await app.register(authRoutes, { prefix: '/api/auth' })
  await app.register(buildRedirectRoutes({ service: () => rw.svc }), { prefix: '/api/proxy/redirects' })
  await app.ready()
})
beforeEach(async () => { if (isUnlocked()) await lock('manual') })
after(async () => { if (isUnlocked()) await lock('manual'); await app.close(); setAuditSink(null) })

const B = '/api/proxy/redirects'
test('roles: every redirect route is admin, none asks for the master password, none needs a token-blocking confirm', () => {
  for (const [m, u] of [['GET', B], ['GET', `${B}/jobs/x`], ['POST', `${B}/preview`], ['POST', `${B}/plans/x/apply`]] as const) {
    assert.equal(requiredRole(m, u), 'admin', `${m} ${u}`)
    assert.equal(needsReconfirm(m, u), false)
    assert.equal(needsConfirm(m, u), false)   // the preview is the confirmation, as for every proxy write
  }
})

test('routes: locked is 423; viewers and operators are refused; an admin previews, applies, polls the job and lists', async () => {
  assert.equal((await app.inject({ method: 'GET', url: B })).statusCode, 423)
  for (const [email, pw] of [['viewer@example.com', 'viewer master password'], ['op@example.com', 'operator master password']]) {
    const { cookie } = await signIn(app, email, pw)
    for (const [method, url] of [['GET', B], ['GET', `${B}/jobs/x`], ['POST', `${B}/preview`], ['POST', `${B}/plans/x/apply`]] as const)
      assert.equal((await app.inject({ method, url, headers: { cookie }, payload: method === 'POST' ? {} : undefined })).statusCode, 403, `${email} ${method} ${url}`)
  }
  const { cookie } = await signIn(app, 'admin@example.com', 'admin master password')
  const bad = await app.inject({ method: 'POST', url: `${B}/preview`, headers: { cookie }, payload: { action: 'create', redirect: { domain: 'go.example.com', targetUrl: 'https://o.example.net/a;b' } } })
  assert.equal(bad.statusCode, 400); assert.match(bad.json().error, /";"/)
  const prev = await app.inject({ method: 'POST', url: `${B}/preview`, headers: { cookie }, payload: { action: 'create', redirect: { domain: 'go.example.com', targetUrl: 'https://o.example.net/a/b?c=d' } } })
  assert.equal(prev.statusCode, 200, prev.body)
  const plan = prev.json().data
  assert.ok(plan.changes.length && plan.consequences.length)
  const ap = await app.inject({ method: 'POST', url: `${B}/plans/${plan.id}/apply`, headers: { cookie } })
  assert.equal(ap.statusCode, 200, ap.body)
  const jobId = ap.json().data.job.id
  const done = await settle(rw.svc, jobId)
  assert.equal(done.state, 'done', done.message)
  const poll = await app.inject({ method: 'GET', url: `${B}/jobs/${jobId}`, headers: { cookie } })
  assert.equal(poll.json().data.state, 'done')
  assert.equal((await app.inject({ method: 'GET', url: `${B}/jobs/nope`, headers: { cookie } })).statusCode, 404)
  const list = (await app.inject({ method: 'GET', url: B, headers: { cookie } })).json().data.redirects
  assert.equal(list.length, 1); assert.equal(list[0].target, 'https://o.example.net/a/b?c=d'); assert.equal(list[0].httpCode, 302)
  const del = await app.inject({ method: 'POST', url: `${B}/preview`, headers: { cookie }, payload: { action: 'delete', hostId: list[0].id } })
  const gone = await app.inject({ method: 'POST', url: `${B}/plans/${del.json().data.id}/apply`, headers: { cookie } })
  assert.equal(gone.statusCode, 200, gone.body); assert.equal(gone.json().data.deleted, true)
  assert.equal((await app.inject({ method: 'POST', url: `${B}/plans/${del.json().data.id}/apply`, headers: { cookie } })).statusCode, 410)
})
