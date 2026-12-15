// =============================================================================
//  HyperProx — website update routes (under /api/sites, admin; roles.ts)
//
//  GET  /updates                 every site's card, from what was read last (reads nothing from a container)
//  GET  /:id/updates[?refresh=1] one card; refresh reads the container now (WP-CLI / ghost-cli, read-only)
//  POST /:id/updates/run         plan -> confirmed on the page -> snapshot, update, check, roll back on a failure
//  PUT  /:id/updates/settings    the optional weekly window
//  POST /:id/updates/rollback    back to the snapshot the last run took
//  Running and changing settings are a person's decision: an API token is refused, the page confirms, the audit has it.
// =============================================================================

import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { currentContext } from '../lib/auth'
import { ownerOf } from './ai'
import { auditCredentialUse } from '../lib/audit'
import { auditBy } from '../lib/http/request-actor'
import { sendFailure } from '../lib/failure'
import { cardOf, refreshPlan, rollbackLast, startRun, type ServiceDeps } from '../lib/site-updates/service'
import { checkSettings, DEFAULT_SETTINGS } from '../lib/site-updates/schedule'
import { engineOf } from '../lib/site-updates/plan'

export interface SiteUpdateRouteDeps { service(): ServiceDeps; audit(a: string, r: string, d?: Record<string, unknown>): Promise<void>; whoami(): string }

export function buildSiteUpdateRoutes(over: Partial<SiteUpdateRouteDeps> = {}): FastifyPluginAsync {
  const d: SiteUpdateRouteDeps = {
    service: () => { throw new Error('not loaded') },
    audit: auditCredentialUse, whoami: () => ownerOf(currentContext()), ...over,
  }
  const svc = async (): Promise<ServiceDeps> => over.service ? over.service() : (await import('../lib/site-updates/real')).realServiceDeps()
  const tokenRefused = (q: FastifyRequest) => Boolean(q.apiToken)

  return async fastify => {
    fastify.get('/updates', async (_q, reply) => {
      const s = await svc()
      const cards = await Promise.all((await s.sites()).map(x => cardOf(x, s)))
      reply.header('Cache-Control', 'no-store')
      return reply.send({ success: true, data: { cards } })
    })

    fastify.get<{ Params: { id: string }; Querystring: { refresh?: string } }>('/:id/updates', async (q, reply) => {
      const s = await svc()
      const site = await s.site(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      try {
        if (q.query.refresh === '1') await refreshPlan(site, s)
        reply.header('Cache-Control', 'no-store')
        return reply.send({ success: true, data: await cardOf(site, s) })
      } catch (e) { return sendFailure(reply.request, reply, e) }
    })

    fastify.post<{ Params: { id: string }; Body: { mode?: unknown } }>('/:id/updates/run', async (q, reply) => {
      if (tokenRefused(q)) return reply.status(403).send({ success: false, code: 'token_forbidden', error: 'An API token cannot update a website.' })
      const s = await svc()
      const site = await s.site(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      const e = engineOf(site)
      if (e !== 'wordpress' && e !== 'ghost') return reply.status(400).send({ success: false, error: 'There is nothing to update on this site.' })
      const mode = q.body?.mode === 'all' ? 'all' : q.body?.mode === 'minor' ? 'minor' : null
      if (!mode) return reply.status(400).send({ success: false, error: 'Choose "minor" (minor and security only) or "all".' })
      const r = await startRun(site, { mode, trigger: 'manual' }, s)
      await d.audit('site.update', `site:${site.id}`, { ...auditBy(d.whoami() || q.session?.email || ''), mode, started: r.started, ...(r.reason ? { reason: r.reason } : {}) })
      if (!r.started) return reply.status(409).send({ success: false, error: r.reason })
      return reply.status(202).send({ success: true, data: { started: true } })
    })

    fastify.put<{ Params: { id: string }; Body: unknown }>('/:id/updates/settings', async (q, reply) => {
      if (tokenRefused(q)) return reply.status(403).send({ success: false, code: 'token_forbidden', error: 'An API token cannot change update settings.' })
      const s = await svc()
      const site = await s.site(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      const c = checkSettings(q.body)
      if (!c.value) return reply.status(400).send({ success: false, error: c.error })
      const from = (await s.store.get<unknown>('cfg', site.id)) ?? DEFAULT_SETTINGS
      await s.store.put('cfg', site.id, c.value)
      await s.store.put('win', site.id, null)
      await d.audit('site.update-settings', `site:${site.id}`, { ...auditBy(d.whoami() || q.session?.email || ''), from, to: c.value })
      return reply.send({ success: true, data: await cardOf(site, s) })
    })

    fastify.post<{ Params: { id: string } }>('/:id/updates/rollback', async (q, reply) => {
      if (tokenRefused(q)) return reply.status(403).send({ success: false, code: 'token_forbidden', error: 'An API token cannot roll a website back.' })
      const s = await svc()
      const site = await s.site(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      try {
        const r = await rollbackLast(site, s)
        await d.audit('site.update-rollback', `site:${site.id}`, { ...auditBy(d.whoami() || q.session?.email || ''), ok: r.state === 'rolled-back' })
        return reply.send({ success: true, data: r })
      } catch (e: any) { return reply.status(409).send({ success: false, error: e.message }) }
    })
  }
}

export const siteUpdateRoutes: FastifyPluginAsync = buildSiteUpdateRoutes()
