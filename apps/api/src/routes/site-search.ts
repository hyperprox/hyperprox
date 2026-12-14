// =============================================================================
//  HyperProx — Search Console routes (/api/site-metrics, beside the site metrics)
//
//    GET    /sites/:id/search?range=28d|3m|16m   the numbers, trimmed by role (viewer: totals and chart only)
//    POST   /search/key                          admin: paste the service-account key; it is tested, then kept in the vault
//    DELETE /search/key                          admin: disconnect, forget the key and every stored number
//    POST   /sites/:id/search/test               admin: look for this site's property again (read-only call to Google)
//    POST   /sites/:id/search/refresh            admin: read Google again now
//    PUT    /sites/:id/search/property           admin: pick the property by hand (one Google lists for the account)
//  Writes are admin by the roles.ts default. No route returns the key, a token or Google's own error text.
// =============================================================================

import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify'
import { hasRole, type Role } from '../lib/roles'
import { auditCredentialUse } from '../lib/audit'
import { listSites, getSite, type SiteRecord } from '../lib/sites'
import { searchStore, emptyState, type SearchStore } from '../lib/site-search/store'
import { parseServiceAccount, GoogleError, type SearchClient } from '../lib/site-search/google'
import { findProperty, syncSite, isSyncing, type SyncDeps } from '../lib/site-search/sync'
import { buildView, isSearchRange } from '../lib/site-search/view'
import { siteHost } from '../lib/site-search/match'
import { readKey, saveKey, clearKey, makeClient, realSyncDeps } from '../lib/site-search'
import { sendFailure } from '../lib/failure'

export interface SiteSearchRouteDeps {
  store: SearchStore
  sites(): Promise<SiteRecord[]>
  site(id: string): Promise<SiteRecord | undefined>
  key: { read(): Promise<string | null>; save(raw: string): Promise<void>; clear(): Promise<void> }
  client(raw: string): { client: SearchClient; email: string } | null
  sync: SyncDeps
  /** Run a long read without holding the request; tests collect these to await them. */
  background(p: Promise<unknown>): void
  audit(action: string, resource: string, details?: Record<string, unknown>): Promise<void>
  now(): Date
}

const realDeps = (): SiteSearchRouteDeps => ({
  store: searchStore(), sites: listSites, site: getSite,
  key: { read: readKey, save: saveKey, clear: clearKey }, client: makeClient, sync: realSyncDeps(),
  background: p => { void p.catch(() => {}) }, audit: auditCredentialUse, now: () => new Date(),
})

const roleOf = (req: FastifyRequest): Role => (req.session?.role ?? 'viewer') as Role
function need(req: FastifyRequest, reply: FastifyReply, role: Role): boolean {
  if (hasRole(roleOf(req), role)) return true
  void reply.status(403).send({ success: false, code: 'forbidden', error: `This needs the ${role} role`, required: role })
  return false
}
const isLocked = (e: unknown) => Boolean(e && typeof e === 'object' && (e as any).name === 'VaultLockedError')
const LOCKED_WORDS = 'HyperProx is locked, so the vault cannot be used right now. Sign in again and try once more.'

export function buildSiteSearchRoutes(over: Partial<SiteSearchRouteDeps> = {}): FastifyPluginAsync {
  const d: SiteSearchRouteDeps = { ...realDeps(), ...over }
  const sync: SyncDeps = { ...d.sync, store: d.store }

  const connected = async () => (await d.store.getAccount()) !== null
  const view = async (site: SiteRecord, range: any, req: FastifyRequest) =>
    buildView(d.store, { siteId: site.id, domain: site.domain ?? null, range: isSearchRange(range) ? range : '28d', full: hasRole(roleOf(req), 'operator'), connected: await connected() })

  return async (fastify) => {
    fastify.get<{ Params: { id: string }; Querystring: { range?: string } }>('/sites/:id/search', async (req, reply) => {
      const site = await d.site(req.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      return reply.send({ success: true, data: { ...(await view(site, req.query.range, req)), canAdmin: hasRole(roleOf(req), 'admin'), syncing: isSyncing(site.id) } })
    })

    fastify.post<{ Body: { key?: unknown } }>('/search/key', async (req, reply) => {
      if (!need(req, reply, 'admin')) return
      const parsed = parseServiceAccount(req.body?.key)
      if (!parsed.ok) return reply.status(400).send({ success: false, error: parsed.error })
      const raw = typeof req.body?.key === 'string' ? req.body.key : JSON.stringify(req.body?.key)
      const made = d.client(raw)
      if (!made) return reply.status(400).send({ success: false, error: 'That key could not be read.' })
      // Test it with Google before keeping it: a key Google rejects is not stored.
      let properties: Array<{ siteUrl: string; permissionLevel: string }> = []
      let test: { ok: boolean; message: string } = { ok: true, message: '' }
      try { properties = await made.client.listProperties() }
      catch (e) {
        if (e instanceof GoogleError && (e.kind === 'auth' || e.kind === 'network')) return reply.status(400).send({ success: false, error: e.plain })
        test = { ok: false, message: e instanceof GoogleError ? e.plain : 'Google did not answer as expected.' }
      }
      try { await d.key.save(raw) } catch (e) {
        if (isLocked(e)) return reply.status(409).send({ success: false, error: LOCKED_WORDS })
        return sendFailure(req, reply, e)
      }
      await d.store.putAccount({ email: made.email, savedAt: d.now().getTime() })
      await d.audit('site-search.connect', 'google-search-console', { email: made.email })

      const sites = (await d.sites()).filter(s => siteHost(s))
      const matched: Array<{ id: string; domain: string | null; property: string | null }> = []
      for (const s of sites) {
        const host = siteHost(s)!
        const f = test.ok ? await findProperty(sync, s, { listProperties: async () => properties, query: made.client.query.bind(made.client) }, made.email).catch(() => null) : null
        const property = f && 'property' in f ? f.property : null
        matched.push({ id: s.id, domain: s.domain ?? host, property })
        const st = (await d.store.getState(s.id)) ?? emptyState()
        st.property = property; st.problem = f && 'problem' in f ? f.problem : null; st.backfilled = property ? st.backfilled : false
        await d.store.putState(s.id, st)
        if (property) d.background(syncSite(sync, s, { full: true }))
      }
      return reply.send({ success: true, data: { email: made.email, test, properties: properties.map(p => p.siteUrl), sites: matched } })
    })

    fastify.delete('/search/key', async (req, reply) => {
      if (!need(req, reply, 'admin')) return
      const acct = await d.store.getAccount()
      try { await d.key.clear() } catch (e) { return isLocked(e) ? reply.status(409).send({ success: false, error: LOCKED_WORDS }) : sendFailure(req, reply, e) }
      await d.store.deleteAll(); await d.store.putAccount(null)
      await d.audit('site-search.disconnect', 'google-search-console', { email: acct?.email ?? null })
      return reply.send({ success: true, data: { disconnected: true } })
    })

    fastify.post<{ Params: { id: string } }>('/sites/:id/search/test', async (req, reply) => {
      if (!need(req, reply, 'admin')) return
      const site = await d.site(req.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      let raw: string | null
      try { raw = await d.key.read() } catch (e) { return isLocked(e) ? reply.status(409).send({ success: false, error: LOCKED_WORDS }) : sendFailure(req, reply, e) }
      const made = raw ? d.client(raw) : null
      if (!made) return reply.status(400).send({ success: false, error: 'Google Search Console is not connected yet.' })
      const st = (await d.store.getState(site.id)) ?? emptyState()
      try {
        const f = await findProperty(sync, site, made.client, made.email)
        if ('property' in f) { st.property = f.property; st.problem = null } else { st.property = null; st.problem = f.problem }
      } catch (e) { st.problem = e instanceof GoogleError ? { code: e.kind === 'bad-key' ? 'bad-key' : e.kind, message: e.plain } : { code: 'other', message: 'Google did not answer as expected.' } }
      await d.store.putState(site.id, st)
      if (st.property && !isSyncing(site.id) && !st.backfilled) d.background(syncSite(sync, site, { full: true }))
      return reply.send({ success: true, data: await view(site, '28d', req) })
    })

    fastify.post<{ Params: { id: string } }>('/sites/:id/search/refresh', async (req, reply) => {
      if (!need(req, reply, 'admin')) return
      const site = await d.site(req.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      if (!(await connected())) return reply.status(400).send({ success: false, error: 'Google Search Console is not connected yet.' })
      if (!isSyncing(site.id)) d.background(syncSite(sync, site))
      return reply.send({ success: true, data: { started: true } })
    })

    fastify.put<{ Params: { id: string }; Body: { property?: unknown } }>('/sites/:id/search/property', async (req, reply) => {
      if (!need(req, reply, 'admin')) return
      const site = await d.site(req.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      const want = typeof req.body?.property === 'string' ? req.body.property : ''
      let raw: string | null
      try { raw = await d.key.read() } catch (e) { return isLocked(e) ? reply.status(409).send({ success: false, error: LOCKED_WORDS }) : sendFailure(req, reply, e) }
      const made = raw ? d.client(raw) : null
      if (!made) return reply.status(400).send({ success: false, error: 'Google Search Console is not connected yet.' })
      try {
        const props = await made.client.listProperties()
        if (!props.some(p => p.siteUrl === want && p.permissionLevel !== 'siteUnverifiedUser')) return reply.status(400).send({ success: false, error: 'That property is not one this service account can read.' })
      } catch (e) { return reply.status(400).send({ success: false, error: e instanceof GoogleError ? e.plain : 'Google did not answer as expected.' }) }
      const st = (await d.store.getState(site.id)) ?? emptyState()
      st.property = want; st.backfilled = false; st.problem = null
      await d.store.putState(site.id, st)
      if (!isSyncing(site.id)) d.background(syncSite(sync, site, { full: true }))
      return reply.send({ success: true, data: { property: want } })
    })
  }
}
