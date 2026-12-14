// =============================================================================
//  HyperProx — Redirects (Nginx Proxy Manager redirection hosts)
//
//  A redirect sends one name to another address: sub.example.com → https://other.example.net/some/path?x=1.
//  Creating one is the same chain as publishing a site: a DNS record, the NPM host, a Let's Encrypt
//  certificate once the name resolves, then HTTPS forced and HSTS. Like every proxy write it is two calls:
//  `preview` checks and returns a server-held plan in words; `apply` takes only the plan's id. A create runs
//  as a job (DNS can take minutes to spread) that the page polls, step by step.
//
//  NPM has no path field on a redirection host. Its template writes
//      return <code> <scheme>://<forward_domain_name>[$request_uri];
//  so the path and query ride inside `forward_domain_name` ("host[:port]/path?query"). Because that text lands
//  in an nginx config unquoted, parseTarget keeps every character of the address except the few nginx would
//  read as syntax; those are percent-encoded (same meaning to the server it redirects to), and a `;`, which
//  cannot be written safely, is refused.
// =============================================================================

import { randomUUID } from 'node:crypto'
import type { NPMCertificate, NPMClient, NPMRedirectionHost, NPMRedirectionHostInput } from './npm-client'
import { checkHostname } from './proxy/spec'
import { ProxyRefusal } from './proxy/types'
import { zoneFor } from './dns-zones'
import { auditBy } from './http/request-actor'

export const REDIRECT_CODES = [301, 302, 307, 308] as const
export type RedirectCode = typeof REDIRECT_CODES[number]
/** The whole "host[:port]/path?query" NPM stores. nginx reads one config word of at most 4096 bytes. */
export const MAX_TARGET_LENGTH = 3500

export interface RedirectSpec {
  domain:            string
  forwardScheme:     'http' | 'https'
  /** host or host:port */
  forwardHost:       string
  /** "/path?query#fragment", or '' */
  path:              string
  /** What NPM stores in forward_domain_name: forwardHost + path. */
  forwardDomainName: string
  httpCode:          RedirectCode
  preservePath:      boolean
  /** Characters of the address that were percent-encoded for nginx, in words. */
  encoded:           string[]
}

const NEEDS_ENCODING = /[\u0000-\u0020\u007f"'\\`<>{}|^$]|[^\u0000-\u007f]/

function encodeChar(ch: string): string {
  try { return encodeURIComponent(ch).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`) }
  catch { throw new ProxyRefusal('The target address holds a broken character.', 400) }
}

/** The target address, split for NPM. Throws a ProxyRefusal (400) saying what is wrong. */
export function parseTarget(raw: unknown, preservePath = false): Pick<RedirectSpec, 'forwardScheme' | 'forwardHost' | 'path' | 'forwardDomainName' | 'encoded'> {
  const text = String(raw ?? '').trim()
  if (!text) throw new ProxyRefusal('Give the address to send visitors to, such as https://example.net/page.', 400)
  if (text.length > MAX_TARGET_LENGTH) throw new ProxyRefusal(`The target address is ${text.length} characters; NPM can hold at most ${MAX_TARGET_LENGTH}.`, 400)
  const m = /^(https?):\/\/([^/?#]*)([\s\S]*)$/i.exec(text)
  if (!m) throw new ProxyRefusal('The target must start with http:// or https://.', 400)
  const scheme = m[1].toLowerCase() as 'http' | 'https'
  const authority = m[2]
  if (authority.includes('@')) throw new ProxyRefusal('The target address cannot hold a user name or password.', 400)
  let host: string
  try {
    const u = new URL(`${scheme}://${authority}`)
    if (!u.hostname || u.username || u.password) throw new Error('no host')
    host = u.host
  } catch { throw new ProxyRefusal(`"${authority.slice(0, 60)}" is not a host name the redirect can point at.`, 400) }
  if (/[*\s]/.test(host)) throw new ProxyRefusal('The target host cannot hold a wildcard or spaces.', 400)

  let rest = m[3]
  if (rest.includes(';')) throw new ProxyRefusal('The target address holds a ";". NPM writes the address into its nginx configuration, where ";" ends the line, so it cannot be kept. Write it as %3B if the other site accepts that.', 400)
  if (rest && !/^[/?#]/.test(rest)) throw new ProxyRefusal('The target address is not valid after the host name.', 400)
  if (/^[?#]/.test(rest)) rest = `/${rest}`
  const encoded = new Set<string>()
  let path = ''
  for (const ch of rest) {
    if (NEEDS_ENCODING.test(ch)) { path += encodeChar(ch); encoded.add(ch.codePointAt(0)! <= 0x20 ? 'spaces' : ch.codePointAt(0)! > 0x7f ? 'non-ASCII characters' : `"${ch}"`) }
    else path += ch
  }
  if (path === '/') path = ''
  if (preservePath && path) throw new ProxyRefusal('"Keep the visitor\'s path" adds the path they asked for after the target, so the target itself cannot have a path. Turn one of them off.', 400)
  const forwardDomainName = host + path
  if (forwardDomainName.length > MAX_TARGET_LENGTH) throw new ProxyRefusal(`The target address is ${forwardDomainName.length} characters once written for NPM; the limit is ${MAX_TARGET_LENGTH}.`, 400)
  return { forwardScheme: scheme, forwardHost: host, path, forwardDomainName, encoded: [...encoded] }
}

/** Coerce and check a new redirect. Unknown fields are dropped. */
export function parseRedirectSpec(body: any): RedirectSpec {
  if (!body || typeof body !== 'object') throw new ProxyRefusal('The redirect is missing.', 400)
  const domain = checkHostname(body.domain)
  const code = body.httpCode === undefined || body.httpCode === null || body.httpCode === '' ? 302 : Number(body.httpCode)
  if (!(REDIRECT_CODES as readonly number[]).includes(code)) throw new ProxyRefusal('The HTTP code is 301, 302, 307 or 308.', 400)
  if (body.preservePath !== undefined && typeof body.preservePath !== 'boolean') throw new ProxyRefusal('preservePath is true or false.', 400)
  const preservePath = body.preservePath === true
  const t = parseTarget(body.targetUrl, preservePath)
  if (t.forwardHost.toLowerCase().replace(/:\d+$/, '') === domain) throw new ProxyRefusal(`${domain} would redirect to itself.`, 400)
  return { domain, ...t, httpCode: code as RedirectCode, preservePath }
}

/** A stored forward_domain_name back into host and path. */
export function splitForwardName(name: string): { forwardHost: string; path: string } {
  const i = name.search(/[/?#]/)
  return i < 0 ? { forwardHost: name, path: '' } : { forwardHost: name.slice(0, i), path: name.slice(i) }
}

export const targetOf = (s: { forwardScheme: string; forwardDomainName: string }) => `${s.forwardScheme}://${s.forwardDomainName}`

// --- the pieces a redirect needs, as small interfaces so tests give them fakes -----------------------------------

export type RedirectNpm = Pick<NPMClient, 'getRedirectionHosts' | 'createRedirectionHost' | 'updateRedirectionHost' | 'deleteRedirectionHost' | 'getCertificates' | 'requestCertificate' | 'getProxyHosts'>
export interface RedirectDns {
  getDomains(): Promise<Array<{ domain: string; status?: string }>>
  getRecords(zone: string): Promise<Array<{ type?: string; name?: string; data?: string; proxied?: boolean }>>
  createRecord(zone: string, rec: { type: string; name: string; data: string; ttl: number }): Promise<unknown>
}
export interface RedirectDeps {
  /** The NPM instance and its client; throws a ProxyRefusal when it is not NPM. */
  npm(instanceId: string): Promise<{ instanceId: string; name: string; client: RedirectNpm }>
  dns(): Promise<RedirectDns | null>
  wanIp(): Promise<string>
  resolve4(domain: string): Promise<string[]>
  wait(ms: number): Promise<void>
  letsEncryptEmail(): string
  audit(action: string, resource: string, details?: Record<string, unknown>): Promise<void>
  /** Marks a running job so a deploy waits for it (lib/long-jobs.ts). */
  busy?: { start(id: string, label: string): void; end(id: string): void }
  now?(): number
  /** Proxied-DNS explanation for a name that never resolved to the WAN address. */
  proxiedProblem?(domain: string, wan: string): string
}
export interface Actor { email: string }

export type StepId = 'dns' | 'host' | 'propagation' | 'certificate' | 'secure' | 'verify'
export type StepState = 'pending' | 'running' | 'done' | 'skipped' | 'failed'
export interface JobStep { id: StepId; label: string; state: StepState; detail: string }
export interface RedirectJob {
  id: string; planId: string; domain: string; target: string
  state: 'running' | 'done' | 'failed'
  steps: JobStep[]
  message: string
  hostId: string | null
  startedAt: string; finishedAt: string | null
}

export interface RedirectPlan {
  id: string; action: 'create' | 'delete'
  instanceId: string; instanceName: string
  hostId: string | null
  spec: RedirectSpec | null
  /** A create that finishes a redirect which already exists (an earlier run stopped part-way). */
  resume: boolean
  changes: string[]; consequences: string[]; warnings: string[]
  createdBy: string; createdAt: string; expiresAt: string
}

export interface RedirectView {
  id: string; instanceId: string; instanceName: string
  domains: string[]
  forwardScheme: string; forwardHost: string; path: string; target: string
  httpCode: number; preservePath: boolean; enabled: boolean
  sslForced: boolean; hsts: boolean
  tls: { kind: 'none' | 'certificate'; certificateName: string | null; expiresAt: string | null }
  online: boolean | null; error: string | null
}

const PLAN_TTL_MS = 10 * 60_000
const JOB_KEEP_MS = 60 * 60_000
export const PROPAGATION_TRIES = 30
export const PROPAGATION_STEP_MS = 10_000
const CERT_TRIES = 3
const CERT_RETRY_MS = 30_000
export const DEFAULT_INSTANCE = 'npm'

const STEPS: Array<[StepId, string]> = [
  ['dns', 'DNS record'], ['host', 'Redirect in NPM'], ['propagation', 'DNS spreading'],
  ['certificate', "Let's Encrypt certificate"], ['secure', 'Force HTTPS and HSTS'], ['verify', 'Read back from NPM'],
]

const sameDomains = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join()
const certValid = (c: NPMCertificate, now: number) => { const t = Date.parse(c.expires_on); return !Number.isFinite(t) || t > now + 7 * 86_400_000 }

export class RedirectService {
  private plans = new Map<string, RedirectPlan>()
  private jobs = new Map<string, RedirectJob>()
  constructor(private d: RedirectDeps) {}
  private now() { return this.d.now ? this.d.now() : Date.now() }

  private sweep() {
    const t = this.now()
    for (const [k, p] of this.plans) if (Date.parse(p.expiresAt) < t) this.plans.delete(k)
    for (const [k, j] of this.jobs) if (j.finishedAt && Date.parse(j.finishedAt) + JOB_KEEP_MS < t) this.jobs.delete(k)
  }

  private view(h: NPMRedirectionHost, inst: { instanceId: string; name: string }, certs: Map<number, NPMCertificate>): RedirectView {
    const { forwardHost, path } = splitForwardName(h.forward_domain_name)
    const cert = typeof h.certificate_id === 'number' ? certs.get(h.certificate_id) : undefined
    return {
      id: String(h.id), instanceId: inst.instanceId, instanceName: inst.name, domains: h.domain_names,
      forwardScheme: h.forward_scheme, forwardHost, path, target: h.forward_scheme === 'auto' ? `//${h.forward_domain_name}` : targetOf({ forwardScheme: h.forward_scheme, forwardDomainName: h.forward_domain_name }),
      httpCode: h.forward_http_code, preservePath: !!h.preserve_path, enabled: !!h.enabled, sslForced: !!h.ssl_forced, hsts: !!h.hsts_enabled,
      tls: cert ? { kind: 'certificate', certificateName: cert.nice_name || cert.domain_names?.[0] || null, expiresAt: cert.expires_on ?? null }
        : { kind: typeof h.certificate_id === 'number' && h.certificate_id > 0 ? 'certificate' : 'none', certificateName: null, expiresAt: null },
      online: h.meta?.nginx_online ?? null, error: h.meta?.nginx_err ?? null,
    }
  }

  /** Every redirect on the NPM instance, with its certificate's name and expiry. */
  async list(instanceId = DEFAULT_INSTANCE): Promise<RedirectView[]> {
    const inst = await this.d.npm(instanceId)
    const [hosts, certs] = await Promise.all([inst.client.getRedirectionHosts(), inst.client.getCertificates().catch(() => [] as NPMCertificate[])])
    const byId = new Map(certs.map(c => [c.id, c]))
    return hosts.map(h => this.view(h, inst, byId)).sort((a, b) => (a.domains[0] ?? '~').localeCompare(b.domains[0] ?? '~'))
  }

  // --- preview ---------------------------------------------------------------------------------------------------

  async preview(req: { action?: unknown; instanceId?: unknown; hostId?: unknown; redirect?: unknown }, actor: Actor): Promise<RedirectPlan> {
    this.sweep()
    const action = req.action
    if (action !== 'create' && action !== 'delete') throw new ProxyRefusal('The action is create or delete.', 400)
    const inst = await this.d.npm(typeof req.instanceId === 'string' && req.instanceId ? req.instanceId : DEFAULT_INSTANCE)
    const label = `Nginx Proxy Manager "${inst.name}"`
    const changes: string[] = [], consequences: string[] = [], warnings: string[] = []
    const redirects = await inst.client.getRedirectionHosts()
    let spec: RedirectSpec | null = null
    let hostId: string | null = null
    let resume = false

    if (action === 'delete') {
      const h = redirects.find(r => String(r.id) === String(req.hostId))
      if (!h) throw new ProxyRefusal(`${label} has no redirect "${String(req.hostId ?? '').slice(0, 40)}".`, 404)
      hostId = String(h.id)
      changes.push(`Remove the redirect ${h.domain_names.join(', ')} from ${label}`)
      consequences.push(`${h.domain_names.join(', ')} stop${h.domain_names.length === 1 ? 's' : ''} redirecting. The DNS record and the certificate are left as they are, so the name keeps pointing here.`)
      consequences.push('This cannot be undone; the redirect would have to be created again.')
    } else {
      spec = parseRedirectSpec(req.redirect)
      const existing = redirects.find(r => r.domain_names.includes(spec!.domain))
      if (existing) {
        const same = existing.forward_scheme === spec.forwardScheme && existing.forward_domain_name === spec.forwardDomainName
          && existing.forward_http_code === spec.httpCode && !!existing.preserve_path === spec.preservePath && sameDomains(existing.domain_names, [spec.domain])
        if (!same) throw new ProxyRefusal(`${spec.domain} is already redirected on ${label} (redirect ${existing.id}) to a different address. Delete that redirect first.`, 409)
        if (typeof existing.certificate_id === 'number' && existing.certificate_id > 0 && existing.ssl_forced && existing.hsts_enabled)
          throw new ProxyRefusal(`${spec.domain} already has exactly this redirect, with a certificate, forced HTTPS and HSTS. Nothing to do.`, 409)
        resume = true
        hostId = String(existing.id)
      } else {
        const proxy = (await inst.client.getProxyHosts().catch(() => [])).find(h => h.domain_names.includes(spec!.domain))
        if (proxy) throw new ProxyRefusal(`${spec.domain} is already served by a proxy host on ${label} (${proxy.id}).`, 409)
      }

      const dns = await this.d.dns()
      if (!dns) throw new ProxyRefusal('DNS is not set up in HyperProx. Connect a DNS provider under Settings first: a redirect needs its name to resolve.', 409)
      const zones = ((await dns.getDomains()) ?? []).map(x => x.domain).filter(Boolean)
      const z = zoneFor(spec.domain, zones)
      if (!z) throw new ProxyRefusal(`${spec.domain} is in no DNS zone HyperProx manages.`, 400)
      if (z.name === '@') throw new ProxyRefusal(`${spec.domain} is the main address of ${z.zone}; HyperProx will not replace it.`, 400)
      const wan = await this.d.wanIp()
      const rec = ((await dns.getRecords(z.zone)) ?? []).find(r => ['A', 'AAAA', 'CNAME'].includes(String(r?.type)) && String(r?.name ?? '').toLowerCase() === z.name)
      if (rec && !(rec.type === 'A' && rec.data === wan))
        throw new ProxyRefusal(`${spec.domain} already has a DNS record (${rec.type}) that does not point at this network. HyperProx will not change or add to it.`, 409)

      const to = `${spec.httpCode} → ${targetOf(spec)}${spec.preservePath ? ' (the visitor\'s path is kept)' : ''}`
      if (resume) changes.push(`Finish the existing redirect ${spec.domain} on ${label} (${to}): whatever is missing of DNS, certificate, forced HTTPS and HSTS`)
      else changes.push(`Add a redirect on ${label}: ${spec.domain} ${to}`)
      changes.push(rec ? `DNS: ${z.name}.${z.zone} already points at this network; the record stays` : `DNS: add an A record ${z.name}.${z.zone} → this network's public address`)
      changes.push(`Request a Let's Encrypt certificate for ${spec.domain} once the name resolves, attach it, then force HTTPS and turn on HSTS`)
      consequences.push(`${spec.domain} starts answering with an HTTP ${spec.httpCode} that sends visitors to ${targetOf(spec)}.`)
      consequences.push('Applying starts a job that can take a few minutes: DNS has to spread before Let\'s Encrypt can check the name. The page shows each step.')
      consequences.push(`HSTS tells browsers to use only HTTPS for ${spec.domain}; it is hard to take back once visitors have seen it.`)
      if (spec.httpCode === 301 || spec.httpCode === 308) warnings.push(`A ${spec.httpCode} is permanent: browsers remember it. Use 302 or 307 while you are still testing.`)
      for (const e of spec.encoded) warnings.push(`The target holds ${e}, written as percent codes so NPM's nginx accepts it. The other site reads them as the same characters.`)
    }

    const plan: RedirectPlan = {
      id: randomUUID(), action, instanceId: inst.instanceId, instanceName: inst.name, hostId, spec, resume, changes, consequences, warnings,
      createdBy: actor.email, createdAt: new Date(this.now()).toISOString(), expiresAt: new Date(this.now() + PLAN_TTL_MS).toISOString(),
    }
    this.plans.set(plan.id, plan)
    return plan
  }

  // --- apply -----------------------------------------------------------------------------------------------------

  /** A delete answers when done; a create answers at once with the job to poll. */
  async apply(planId: string, actor: Actor): Promise<{ job: RedirectJob } | { deleted: true; message: string }> {
    this.sweep()
    const plan = this.plans.get(planId)
    if (!plan) throw new ProxyRefusal('That preview has expired or was already used; preview the change again.', 410)
    if (plan.createdBy !== actor.email) throw new ProxyRefusal('That preview belongs to someone else.', 403)
    this.plans.delete(planId)   // single use, whatever happens next
    if (plan.action === 'delete') return this.applyDelete(plan, actor)

    const spec = plan.spec!
    const inst = await this.d.npm(plan.instanceId)
    // Nothing else is started for a name while one job holds it.
    if ([...this.jobs.values()].some(j => j.state === 'running' && j.domain === spec.domain)) throw new ProxyRefusal(`${spec.domain} is already being set up.`, 409)
    const existing = (await inst.client.getRedirectionHosts()).find(r => r.domain_names.includes(spec.domain))
    if (existing && String(existing.id) !== plan.hostId) throw new ProxyRefusal(`${spec.domain} appeared on ${inst.name} after the preview; nothing was changed.`, 409)
    if (!existing && plan.resume) throw new ProxyRefusal(`The redirect for ${spec.domain} is gone from ${inst.name} since the preview; nothing was changed. Preview again.`, 409)

    const job: RedirectJob = {
      id: randomUUID(), planId, domain: spec.domain, target: targetOf(spec), state: 'running',
      steps: STEPS.map(([id, label]) => ({ id, label, state: 'pending' as StepState, detail: '' })),
      message: `Setting up ${spec.domain}…`, hostId: existing ? String(existing.id) : null, startedAt: new Date(this.now()).toISOString(), finishedAt: null,
    }
    this.jobs.set(job.id, job)
    try { this.d.busy?.start(`redirect-${job.id}`, `Setting up the redirect ${spec.domain}`) } catch { /* a marker that cannot be written must not stop the job */ }
    // Runs on; the caller polls. A throw inside is the job's failure, never an unhandled rejection.
    void this.run(job, plan, inst, actor).catch(e => this.fail(job, null, e))
    return { job }
  }

  job(id: string): RedirectJob | null { this.sweep(); return this.jobs.get(id) ?? null }

  private async applyDelete(plan: RedirectPlan, actor: Actor) {
    const inst = await this.d.npm(plan.instanceId)
    const h = (await inst.client.getRedirectionHosts()).find(r => String(r.id) === plan.hostId)
    if (!h) throw new ProxyRefusal('That redirect is already gone; nothing was changed.', 410)
    const names = h.domain_names
    try { await inst.client.deleteRedirectionHost(h.id) }
    catch (e: any) {
      await this.d.audit('proxy.redirect.delete', `proxy:${inst.instanceId}/redirect/${h.id}`, { ...auditBy(actor), ok: false, error: e.message, names })
      throw e
    }
    const still = (await inst.client.getRedirectionHosts()).some(r => r.id === h.id)
    await this.d.audit('proxy.redirect.delete', `proxy:${inst.instanceId}/redirect/${h.id}`, { ...auditBy(actor), ok: !still, names })
    if (still) throw new ProxyRefusal(`The delete was sent, but ${inst.name} still lists the redirect ${names.join(', ')}.`, 502)
    return { deleted: true as const, message: `Removed the redirect ${names.join(', ')} from ${inst.name}, and read back that it is gone. Its DNS record and certificate were left in place.` }
  }

  // --- the job ---------------------------------------------------------------------------------------------------

  private step(job: RedirectJob, id: StepId, state: StepState, detail = '') {
    const s = job.steps.find(x => x.id === id)!
    s.state = state; if (detail) s.detail = detail
  }

  private fail(job: RedirectJob, id: StepId | null, e: any) {
    const at = id ?? job.steps.find(s => s.state === 'running')?.id ?? null
    if (at) this.step(job, at, 'failed', String(e?.message ?? e).slice(0, 400))
    const made = [job.steps.find(s => s.id === 'dns')?.state === 'done' ? 'the DNS record' : '', job.hostId ? 'the redirect' : ''].filter(Boolean).join(' and ')
    job.state = 'failed'
    job.message = `${at ? `Stopped at "${job.steps.find(s => s.id === at)!.label}": ` : ''}${String(e?.message ?? e).slice(0, 400)}` +
      (made ? ` ${made.charAt(0).toUpperCase()}${made.slice(1)} ${made.includes(' and ') ? 'were' : 'was'} made and ${made.includes(' and ') ? 'are' : 'is'} still there. Create the same redirect again to finish it; nothing is duplicated.` : ' Nothing was made.')
    job.finishedAt = new Date(this.now()).toISOString()
    try { this.d.busy?.end(`redirect-${job.id}`) } catch { /* nothing to clear */ }
  }

  private async run(job: RedirectJob, plan: RedirectPlan, inst: { instanceId: string; name: string; client: RedirectNpm }, actor: Actor) {
    const spec = plan.spec!
    const c = inst.client
    let step: StepId = 'dns'
    const go = (id: StepId) => { step = id; this.step(job, id, 'running') }
    try {
      // 1. DNS: read again right before the write; a record made since the preview is never overwritten.
      go('dns')
      const dns = await this.d.dns()
      if (!dns) throw new Error('DNS is not set up in HyperProx.')
      const z = zoneFor(spec.domain, ((await dns.getDomains()) ?? []).map(x => x.domain))
      if (!z || z.name === '@') throw new Error(`${spec.domain} is in no zone HyperProx manages, or is a zone's main address.`)
      const wan = await this.d.wanIp()
      const rec = ((await dns.getRecords(z.zone)) ?? []).find(r => ['A', 'AAAA', 'CNAME'].includes(String(r?.type)) && String(r?.name ?? '').toLowerCase() === z.name)
      if (rec && !(rec.type === 'A' && rec.data === wan)) throw new Error(`${spec.domain} now has a DNS record (${rec.type}) that does not point at this network; HyperProx will not change it.`)
      if (rec) this.step(job, 'dns', 'skipped', `${z.name}.${z.zone} already points at ${wan}`)
      else { await dns.createRecord(z.zone, { type: 'A', name: z.name, data: wan, ttl: 600 }); this.step(job, 'dns', 'done', `A ${z.name}.${z.zone} → ${wan}`) }

      // 2. The host. NPM can answer an error and still have made it: look before trying again, never make two.
      go('host')
      let host = (await c.getRedirectionHosts()).find(r => r.domain_names.includes(spec.domain))
      if (host) { job.hostId = String(host.id); this.step(job, 'host', 'skipped', `redirect ${host.id} already exists`) }
      else {
        const body: NPMRedirectionHostInput = {
          domain_names: [spec.domain], forward_scheme: spec.forwardScheme, forward_domain_name: spec.forwardDomainName,
          forward_http_code: spec.httpCode, preserve_path: spec.preservePath, certificate_id: 0, ssl_forced: false,
          hsts_enabled: false, hsts_subdomains: false, http2_support: false, block_exploits: true, advanced_config: '', meta: {},
        }
        try { host = await c.createRedirectionHost(body); this.step(job, 'host', 'done', `redirect ${host.id} made`) }
        catch (e: any) {
          host = (await c.getRedirectionHosts().catch(() => [] as NPMRedirectionHost[])).find(r => r.domain_names.includes(spec.domain))
          if (!host) throw e
          this.step(job, 'host', 'done', `NPM answered an error (${String(e.message).slice(0, 80)}) but made redirect ${host.id}; using it`)
        }
        job.hostId = String(host.id)
      }
      const hostId = Number(host.id)

      // 3. DNS has to spread before Let's Encrypt looks for the name; asking too early counts as a failed validation.
      go('propagation')
      let seen = false
      for (let i = 0; i < PROPAGATION_TRIES; i++) {
        if ((await this.d.resolve4(spec.domain).catch(() => [] as string[])).includes(wan)) { seen = true; this.step(job, 'propagation', 'done', `${spec.domain} resolves to ${wan}${i ? ` (${i * PROPAGATION_STEP_MS / 1000}s)` : ''}`); break }
        this.step(job, 'propagation', 'running', `waiting for ${spec.domain} to resolve to ${wan} (${i * PROPAGATION_STEP_MS / 1000}s so far)`)
        await this.d.wait(PROPAGATION_STEP_MS)
      }
      if (!seen) {
        const dnsNow = await this.d.dns().catch(() => null)
        const proxied = dnsNow && ((await dnsNow.getRecords(z.zone).catch(() => [])) ?? []).some(r => r?.type === 'A' && String(r?.name ?? '').toLowerCase() === z.name && r?.proxied === true)
        throw new Error(proxied && this.d.proxiedProblem ? this.d.proxiedProblem(spec.domain, wan)
          : `${spec.domain} still does not resolve to ${wan} after ${PROPAGATION_TRIES * PROPAGATION_STEP_MS / 60_000} minutes. Stopped before the certificate: asking Let's Encrypt now would fail and count against its limit of 5 failures an hour.`)
      }

      // 4. The certificate: reuse a valid one for exactly this name, otherwise ask. A 500 may still have made it.
      go('certificate')
      const findCert = async () => (await c.getCertificates().catch(() => [] as NPMCertificate[]))
        .filter(x => sameDomains(x.domain_names ?? [], [spec.domain]) && certValid(x, this.now())).sort((a, b) => b.id - a.id)[0]
      let cert = await findCert()
      if (cert) this.step(job, 'certificate', 'skipped', `certificate ${cert.id} for ${spec.domain} is already valid; reused`)
      else {
        const email = this.d.letsEncryptEmail()
        if (!email) throw new Error("The Let's Encrypt email is not set. Set LETSENCRYPT_EMAIL in HyperProx settings.")
        let last: any
        for (let t = 1; t <= CERT_TRIES && !cert; t++) {
          try { cert = await c.requestCertificate({ domain_names: [spec.domain], provider: 'letsencrypt', nice_name: spec.domain, letsencrypt_email: email }) }
          catch (e: any) {
            last = e
            cert = await findCert()
            if (cert) break
            if (t < CERT_TRIES) { this.step(job, 'certificate', 'running', `attempt ${t} failed (${String(e.message).slice(0, 100)}); trying again`); await this.d.wait(CERT_RETRY_MS) }
          }
        }
        if (!cert) throw last ?? new Error('The certificate was not issued.')
        this.step(job, 'certificate', 'done', `certificate ${cert.id} issued for ${spec.domain}`)
      }

      // 5. Attach it, force HTTPS, HSTS.
      go('secure')
      await c.updateRedirectionHost(hostId, { certificate_id: cert.id, ssl_forced: true, hsts_enabled: true, http2_support: true })
      this.step(job, 'secure', 'done', 'certificate attached, HTTPS forced, HSTS on')

      // 6. Outcome, not self-report.
      go('verify')
      const after = (await c.getRedirectionHosts()).find(r => r.id === hostId)
      const problems: string[] = []
      if (!after) problems.push('NPM no longer lists the redirect')
      else {
        if (after.forward_domain_name !== spec.forwardDomainName) problems.push('the stored target differs from the one asked for')
        if (after.forward_scheme !== spec.forwardScheme) problems.push(`scheme is ${after.forward_scheme}`)
        if (after.forward_http_code !== spec.httpCode) problems.push(`code is ${after.forward_http_code}`)
        if (!!after.preserve_path !== spec.preservePath) problems.push('"keep the visitor\'s path" differs')
        if (after.certificate_id !== cert.id) problems.push('the certificate is not attached')
        if (!after.ssl_forced) problems.push('HTTPS is not forced')
        if (!after.hsts_enabled) problems.push('HSTS is not on')
        if (after.meta?.nginx_err) problems.push(`nginx reports: ${String(after.meta.nginx_err).slice(0, 120)}`)
      }
      if (problems.length) throw new Error(`NPM does not show what was planned: ${problems.join('; ')}.`)
      this.step(job, 'verify', 'done', `redirect ${hostId} checked field by field`)
      job.state = 'done'
      job.message = `${spec.domain} now redirects (${spec.httpCode}) to ${targetOf(spec)}, over HTTPS with HSTS.`
      job.finishedAt = new Date(this.now()).toISOString()
      await this.d.audit('proxy.redirect.create', `proxy:${inst.instanceId}/redirect/${hostId}`, { ...auditBy(actor), ok: true, names: [spec.domain], code: spec.httpCode, preservePath: spec.preservePath, targetHost: spec.forwardHost, resumed: plan.resume })
      try { this.d.busy?.end(`redirect-${job.id}`) } catch { /* nothing to clear */ }
    } catch (e: any) {
      this.fail(job, step, e)
      await this.d.audit('proxy.redirect.create', `proxy:${inst.instanceId}/redirect/${job.hostId ?? 'new'}`, { ...auditBy(actor), ok: false, error: String(e?.message ?? e), names: [spec.domain], step })
    }
  }
}
