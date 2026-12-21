// =============================================================================
//  HyperProx — DNS Routes (every configured provider: GoDaddy, Cloudflare)
//
//  Each domain is served by the provider that holds its zone (lib/dns-providers.ts). The paths, roles and
//  checks are the same for every provider: reads are viewer, writes are admin (roles.ts default), and
//  every write leaves an audit row naming the provider, zone, type and name. Credentials never leave the
//  vault; nothing here returns one.
// =============================================================================

import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { answerData } from '../lib/http/answer'
import { GoDaddyClient } from '../lib/godaddy-client'
import { dnsRouter, PROVIDER_LABEL, type DnsProviderId, type DnsRouter } from '../lib/dns-providers'
import { auditCredentialUse, auditOrThrow } from '../lib/audit'
import { auditBy, contextActor } from '../lib/http/request-actor'
import { applySetup, checkSetup, checkedInput, currentPlan, planView, readSnapshot, undoSetup, GwsRefusal, GwsPartial, type Lookup } from '../lib/dns-gworkspace'
import type { WizardStore } from '../lib/catalogue-store'

export interface DnsRouteDeps {
  router(): Promise<DnsRouter | null>
  wanIp(): Promise<{ ip: string; source: string }>
  audit(action: string, resource: string, details?: Record<string, unknown>): Promise<void>
  /** A record write's row, written before the write; when it throws, nothing is written (default: auditOrThrow). */
  auditBefore?(action: string, resource: string, details?: Record<string, unknown>): Promise<void>
  /** Google Workspace setup: where its snapshots live (default: the catalogue's settings table). */
  store?: WizardStore
  /** Google Workspace Check: how a public resolver is asked (default: node:dns against 1.1.1.1, 8.8.8.8, 9.9.9.9). */
  lookup?: Lookup
}

const defaultDeps: DnsRouteDeps = {
  router: dnsRouter,
  wanIp: () => GoDaddyClient.getWanIP(),
  audit: auditCredentialUse,
  auditBefore: auditOrThrow,
}

/** No DNS provider has been set up yet: a state to show ("Connect a DNS provider"), not a failure. */
export class DnsNotConfigured extends Error {
  readonly code = 'not_configured'
  constructor() { super('No DNS provider is connected yet. Connect GoDaddy or Cloudflare under Settings → DNS.') }
}

const wrap = (reply: FastifyReply, fn: () => Promise<unknown>) => answerData(reply, fn, {
  // 409: the request is fine, the install is not set up for it yet. The page shows its empty state.
  refusal: e => e instanceof DnsNotConfigured ? { status: 409, code: e.code, error: e.message, extra: { configured: false } }
    : e instanceof GwsRefusal ? { status: e.status, code: e.code, error: e.message, extra: e.extra } : null,
  friendly: 'The DNS provider did not accept that or did not answer. The details are in the log.',
  adminDetail: true,
})

/**
 * The fields of a registrar domain HyperProx may send to a browser. GoDaddy's domain answer also holds the
 * transfer authorization code (anyone with it can move the domain away) and the registrant's name, address,
 * email and phone. Those never leave the API: only the listed fields are copied.
 */
export const DOMAIN_FIELDS = ['domain', 'domainId', 'status', 'createdAt', 'expires', 'renewAuto', 'renewable',
  'renewDeadline', 'locked', 'privacy', 'nameServers', 'expirationProtected', 'transferProtected', 'holdRegistrar',
  'provider', 'active', 'paused'] as const
/** The fields of a DNS record a browser gets; anything else a provider sends is dropped. */
export function publicRecord(r: any): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!r || typeof r !== 'object') return out
  for (const k of ['type', 'name', 'data', 'ttl', 'priority', 'port', 'weight', 'service', 'protocol', 'proxied', 'proxiable', 'id']) if (k in r) out[k] = r[k]
  return out
}

export function publicDomain(d: any): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!d || typeof d !== 'object') return out
  for (const k of DOMAIN_FIELDS) if (k in d) out[k] = d[k]
  return out
}

export function makeDnsRoutes(deps: DnsRouteDeps = defaultDeps): FastifyPluginAsync {
  const router = async (): Promise<DnsRouter> => {
    const r = await deps.router()
    if (!r) throw new DnsNotConfigured()
    return r
  }
  /** One audit row per write: who, which provider, which zone, type and name. Never a value or a credential. */
  const audited = async (action: string, r: DnsRouter, zone: string, details: Record<string, unknown>, write = deps.audit) => {
    const provider = await r.providerOf(zone).catch(() => 'unknown')
    await write(action, `dns:${provider}`, { ...auditBy(contextActor()), zone: String(zone).toLowerCase(), ...details })
  }
  /** A record create, change or delete leaves its row first: with no row, the provider is not called. */
  const auditedBefore = (action: string, r: DnsRouter, zone: string, details: Record<string, unknown>) =>
    audited(action, r, zone, details, deps.auditBefore ?? deps.audit)
  const idOf = (q: any) => (typeof q?.id === 'string' && q.id ? q.id : undefined)

  return async (fastify) => {
    // GET /api/dns/providers — each known provider: set up or not, reachable or not, how many zones.
    fastify.get('/providers', async (_, r) => wrap(r, async () => {
      const rt = await deps.router()
      const seen = rt ? await rt.providers() : []
      return (Object.keys(PROVIDER_LABEL) as DnsProviderId[]).map(id => {
        const s = seen.find(x => x.id === id)
        return s ? { ...s, configured: true } : { id, label: PROVIDER_LABEL[id], configured: false, ok: false, zones: 0, active: 0 }
      })
    }))

    // GET /api/dns/domains — every zone from every provider, each with its provider
    // With no provider connected: an empty list that says so (configured: false), never a 500.
    fastify.get('/domains', async (_, r) => {
      let rt: DnsRouter | null
      try { rt = await deps.router() } catch (e) { return wrap(r, async () => { throw e }) }
      if (!rt) return { success: true, configured: false, code: 'not_configured', message: new DnsNotConfigured().message, data: [] }
      return wrap(r, async () => ((await rt.getDomains()) ?? []).map(publicDomain))
    })

    // GET /api/dns/domains/:domain
    fastify.get<{ Params: { domain: string } }>('/domains/:domain', async (req, r) =>
      wrap(r, async () => publicDomain(await (await router()).getDomain(req.params.domain))))

    // GET /api/dns/domains/:domain/records
    fastify.get<{ Params: { domain: string }; Querystring: { type?: string } }>(
      '/domains/:domain/records', async (req, r) =>
        wrap(r, async () => ((await (await router()).getRecords(req.params.domain, req.query.type ? req.query.type : undefined)) ?? []).map(publicRecord)))

    // POST /api/dns/domains/:domain/records — at Cloudflare, DNS only unless `proxied: true`
    fastify.post<{ Params: { domain: string }; Body: any }>(
      '/domains/:domain/records', async (req, r) =>
        wrap(r, async () => {
          const rt = await router()
          const b: any = req.body ?? {}
          await auditedBefore('dns.record.create', rt, req.params.domain, { type: String(b.type ?? '').toUpperCase(), name: String(b.name ?? ''), proxied: b.proxied === true })
          await rt.createRecord(req.params.domain, req.body)
        }))

    // PUT /api/dns/domains/:domain/records/:type/:name[?id=] — a proxied record stays proxied unless the body says otherwise
    fastify.put<{ Params: { domain: string; type: string; name: string }; Querystring: { id?: string }; Body: any }>(
      '/domains/:domain/records/:type/:name', async (req, r) =>
        wrap(r, async () => {
          const rt = await router()
          const b: any = req.body ?? {}
          await auditedBefore('dns.record.update', rt, req.params.domain, { type: req.params.type.toUpperCase(), name: req.params.name,
            ...(typeof b.proxied === 'boolean' ? { proxied: b.proxied } : {}) })
          await rt.updateRecord(req.params.domain, req.params.type, req.params.name, req.body, { id: idOf(req.query) })
        }))

    // DELETE /api/dns/domains/:domain/records/:type/:name[?id=] — with an id, only that one value (Cloudflare)
    fastify.delete<{ Params: { domain: string; type: string; name: string }; Querystring: { id?: string } }>(
      '/domains/:domain/records/:type/:name', async (req, r) =>
        wrap(r, async () => {
          const rt = await router()
          await auditedBefore('dns.record.delete', rt, req.params.domain, { type: req.params.type.toUpperCase(), name: req.params.name, one: Boolean(idOf(req.query)) })
          await rt.deleteRecord(req.params.domain, req.params.type, req.params.name, { id: idOf(req.query) })
        }))

    // GET /api/dns/wan
    fastify.get('/wan', async (_, r) => wrap(r, () => deps.wanIp()))

    // POST /api/dns/domains/:domain/ddns
    fastify.post<{ Params: { domain: string }; Body: { exclude?: string[] } }>(
      '/domains/:domain/ddns', async (req, r) =>
        wrap(r, async () => {
          const rt = await router()
          const { ip } = await deps.wanIp()
          const exclude = Array.isArray(req.body?.exclude) ? req.body!.exclude.map(String) : []
          const out = await rt.updateDDNS(req.params.domain, ip, exclude)
          if (out.updated.length) await audited('dns.ddns', rt, req.params.domain, { updated: out.updated })
          return out
        }))

    // ── Google Workspace mail in one step (lib/dns-gworkspace.ts). Every path here is refused to API tokens
    // (lib/api-tokens.ts tokenForbidden); the preview and the writes are admin (roles.ts default for a POST); apply
    // and undo are confirmed on the page (roles.ts needsConfirm) and audited. Reads are viewer.

    // GET /api/dns/domains/:domain/google-workspace — has HyperProx set it up here, and when (viewer: no admin's email)
    fastify.get<{ Params: { domain: string } }>('/domains/:domain/google-workspace', async (req, r) =>
      wrap(r, async () => {
        const rt = await router()
        const d = (await rt.route(req.params.domain)).zone
        const s = await readSnapshot(d, deps.store)
        return s ? { setUp: true, at: s.at, sets: s.sets.map(x => `${x.type} ${x.name}`), selector: s.setup.selector } : { setUp: false }
      }))

    // POST /api/dns/domains/:domain/google-workspace/preview — what would be added, changed and removed. Writes nothing.
    fastify.post<{ Params: { domain: string }; Body: any }>('/domains/:domain/google-workspace/preview', async (req, r) =>
      wrap(r, async () => planView(await currentPlan(await router(), req.params.domain, checkedInput(req.body)))))

    // POST /api/dns/domains/:domain/google-workspace/apply — { verification, dkim?, dmarc?, replaceMx, planId }
    fastify.post<{ Params: { domain: string }; Body: any }>('/domains/:domain/google-workspace/apply', async (req, r) =>
      wrap(r, async () => {
        const rt = await router()
        const input = checkedInput(req.body)
        const b: any = req.body ?? {}
        const by = contextActor().email
        const out = await applySetup({ router: rt, store: deps.store }, req.params.domain, input, {
          replaceMx: b.replaceMx === true, planId: typeof b.planId === 'string' ? b.planId : undefined, by })
          .catch(async e => {
            // A run that stopped part way is audited with what was written and where it stopped, then answered as is.
            if (e instanceof GwsPartial) await audited('dns.gworkspace.apply.partial', rt, req.params.domain, { written: e.done, failed: e.failed, notWritten: e.notTried, reason: e.code })
            throw e
          })
        if (out.written.length) {
          await audited('dns.gworkspace.apply', rt, req.params.domain, { sets: out.written, replacedMx: out.plan.foreignMx.map(m => m.data), dkim: !!input.dkim, dmarc: !!input.dmarc })
        }
        return out
      }))

    // POST /api/dns/domains/:domain/google-workspace/undo — the record sets setup changed, put back as they were
    fastify.post<{ Params: { domain: string } }>('/domains/:domain/google-workspace/undo', async (req, r) =>
      wrap(r, async () => {
        const rt = await router()
        const out = await undoSetup({ router: rt, store: deps.store }, req.params.domain).catch(async e => {
          if (e instanceof GwsPartial) await audited('dns.gworkspace.undo.partial', rt, req.params.domain, { restored: e.done, failed: e.failed, notRestored: e.notTried })
          throw e
        })
        await audited('dns.gworkspace.undo', rt, req.params.domain, { sets: out.restored, snapshotAt: out.at })
        return out
      }))

    // GET /api/dns/domains/:domain/google-workspace/check[?selector=] — each record at the provider and at public resolvers
    fastify.get<{ Params: { domain: string }; Querystring: { selector?: string } }>('/domains/:domain/google-workspace/check', async (req, r) =>
      wrap(r, async () => checkSetup(await router(), req.params.domain, { selector: req.query.selector ?? null, lookup: deps.lookup, store: deps.store })))

    // GET /api/dns/domains/:domain/stats
    fastify.get<{ Params: { domain: string } }>('/domains/:domain/stats', async (req, r) =>
      wrap(r, async () => (await router()).getStats(req.params.domain)))
  }
}

export const dnsRoutes: FastifyPluginAsync = makeDnsRoutes()
