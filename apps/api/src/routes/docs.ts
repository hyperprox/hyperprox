// =============================================================================
//  HyperProx — Docs plug-in routes (/api/plugins/docs)
//
//  Roles (lib/roles.ts): reading the page (build errors, page lists, broken links) and "Open" are operator. A rebuild and
//  re-taking screenshots (which commits to the site's GitLab project) are an admin's act: confirmed on the page (the gate
//  enforces it), audited before they run, and refused to API tokens.
//
//    GET  /overview   every Docs site: last build and result, pages, search index, broken links, stale screenshots
//    POST /open       the address of the site or of its GitLab project to open in a new tab ({site, target})
//    POST /rebuild    build one site again ({site}); a failed build keeps the earlier site serving
//    POST /shots      take the screenshots again ({site, page?}) and put them into the site
// =============================================================================

import type { FastifyPluginAsync } from 'fastify'
import { hasRole } from '../lib/roles'
import { sendFailure, sendRefusal } from '../lib/failure'
import { DocsRefusal, docsService, type DocsService } from '../lib/starlight/service'

export interface DocsRouteDeps { service?: () => DocsService }

export function buildDocsRoutes(deps: DocsRouteDeps = {}): FastifyPluginAsync {
  const service = deps.service ?? docsService
  const fail = (reply: any, e: unknown) => {
    if (e instanceof DocsRefusal) return sendRefusal(reply, e.status, e.code, e.message)
    if ((e as any)?.name === 'VaultLockedError') throw e
    const why = e instanceof Error ? e.message.replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 240) : ''
    return sendFailure(reply.request, reply, e, why ? `The Docs plug-in could not finish: ${why} The details are in the log.` : 'The Docs plug-in could not finish, and gave no reason. The details are in the log.', { status: 502 })
  }
  return async (fastify) => {
    const who = (req: any, reply: any, role: 'operator' | 'admin') => {
      if (req.apiToken) { sendRefusal(reply, 403, 'token_forbidden', 'API tokens cannot use this route.'); return null }
      const s = req.session
      if (!s || !hasRole(s.role, role)) { sendRefusal(reply, 403, 'forbidden', `This needs the ${role} role.`); return null }
      return s as { role: string; email: string }
    }
    const siteId = (reply: any, v: unknown) => {
      if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v)) { sendRefusal(reply, 400, 'bad_request', 'Say which docs site.'); return null }
      return v
    }

    fastify.get<{ Querystring: { fresh?: string } }>('/overview', async (req, reply) => {
      if (!who(req, reply, 'operator')) return
      try { return { success: true, data: await service().overview(req.query?.fresh === '1') } } catch (e) { return fail(reply, e) }
    })

    fastify.post<{ Body: { site?: unknown; target?: unknown } }>('/open', async (req, reply) => {
      const s = who(req, reply, 'operator'); if (!s) return
      const id = siteId(reply, req.body?.site); if (!id) return
      try { return { success: true, data: await service().open(id, req.body?.target, s.email) } } catch (e) { return fail(reply, e) }
    })

    fastify.post<{ Body: { site?: unknown } }>('/rebuild', async (req, reply) => {
      const s = who(req, reply, 'admin'); if (!s) return
      const id = siteId(reply, req.body?.site); if (!id) return
      try { return { success: true, data: await service().rebuild(id, s.email) } } catch (e) { return fail(reply, e) }
    })

    fastify.post<{ Body: { site?: unknown; page?: unknown } }>('/shots', async (req, reply) => {
      const s = who(req, reply, 'admin'); if (!s) return
      const id = siteId(reply, req.body?.site); if (!id) return
      try { return { success: true, data: await service().retake(id, req.body?.page, s.email) } } catch (e) { return fail(reply, e) }
    })
  }
}

export const docsRoutes: FastifyPluginAsync = buildDocsRoutes()
