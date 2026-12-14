// =============================================================================
//  HyperProx — Redirect routes (NPM redirection hosts), under /api/proxy/redirects
//
//  Same shape as the proxy's own writes: a preview that checks and describes, then an apply of that preview by id.
//  Roles are the proxy's: every route here is admin (lib/roles.ts PROXY; a GET that is not listed as a viewer
//  read is admin, and redirect targets can hold tokens in their query). Every write leaves an audit row, written
//  by the service. The preview is the confirmation: the page shows what will happen and asks before it applies.
// =============================================================================

import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { answerData, type RefusalAnswer } from '../lib/http/answer'
import { codeForStatus } from '../lib/failure'
import { VaultLockedError } from '../lib/credentials'
import { contextActor, contextIsAdmin } from '../lib/http/request-actor'
import { proxyService, ProxyRefusal, LEGACY_NPM_ID } from '../lib/proxy'
import { NpmProvider } from '../lib/proxy/providers/npm'
import { RedirectService, type RedirectDeps } from '../lib/redirects'

function refusal(e: any): RefusalAnswer {
  const status = e instanceof ProxyRefusal ? e.status : e instanceof VaultLockedError ? 423 : 502
  const error = e instanceof ProxyRefusal || e instanceof VaultLockedError || contextIsAdmin() ? (e?.message ?? String(e)) : 'The proxy did not answer as expected.'
  return { status, code: codeForStatus(status), error }
}
const wrap = (reply: FastifyReply, fn: () => Promise<unknown>) => answerData(reply, fn, { refusal })

/** The production wiring: the proxy service's NPM, the DNS router, Let's Encrypt's address, the long-job markers. */
export async function productionRedirectDeps(db: any): Promise<RedirectDeps> {
  const { dnsRouter, proxiedProblem } = await import('../lib/dns-providers')
  const { GoDaddyClient } = await import('../lib/godaddy-client')
  const { auditCredentialUse } = await import('../lib/audit')
  const { registerLongJob, endLongJob } = await import('../lib/long-jobs')
  return {
    async npm(instanceId) {
      const { instance, provider } = await proxyService(db).provider(instanceId)
      if (!(provider instanceof NpmProvider)) throw new ProxyRefusal('Redirects are made on Nginx Proxy Manager; this proxy is not one.', 400)
      return { instanceId: instance.id, name: instance.name, client: provider.client }
    },
    dns: async () => (await dnsRouter().catch(() => null)) as any,
    wanIp: async () => (await GoDaddyClient.getWanIP()).ip,
    resolve4: async d => {
      const { Resolver } = await import('node:dns/promises')
      const r = new Resolver()
      r.setServers((process.env.DNS_PROPAGATION_RESOLVERS ?? '1.1.1.1,8.8.8.8').split(',').map(s => s.trim()).filter(Boolean))
      return r.resolve4(d)
    },
    wait: ms => new Promise(r => setTimeout(r, ms)),
    letsEncryptEmail: () => process.env.LETSENCRYPT_EMAIL ?? process.env.NPM_EMAIL ?? '',
    audit: auditCredentialUse,
    busy: { start: (id, label) => registerLongJob({ id, owner: 'proxy', label, detached: false }), end: endLongJob },
    proxiedProblem,
  }
}

export function buildRedirectRoutes(deps: { service?: () => RedirectService } = {}): FastifyPluginAsync {
  return async (fastify) => {
    let real: RedirectService | null = null
    const svc = async (): Promise<RedirectService> => {
      if (deps.service) return deps.service()
      return (real ??= new RedirectService(await productionRedirectDeps((fastify as any).prisma)))
    }

    // GET /api/proxy/redirects[?instanceId=] — every redirect on the NPM instance
    fastify.get<{ Querystring: { instanceId?: string } }>('/', async (q, r) =>
      wrap(r, async () => ({ redirects: await (await svc()).list(q.query.instanceId || LEGACY_NPM_ID) })))

    // POST /api/proxy/redirects/preview — { action: 'create', instanceId?, redirect: { domain, targetUrl, httpCode?, preservePath? } }
    //                                  or { action: 'update', instanceId?, hostId, redirect: { domains[], targetUrl, httpCode?, preservePath?, enabled?, ssl? } }
    //                                  or { action: 'delete', instanceId?, hostId }
    fastify.post<{ Body: any }>('/preview', async (q, r) =>
      wrap(r, async () => (await svc()).preview((q.body ?? {}) as any, contextActor())))

    // POST /api/proxy/redirects/plans/:planId/apply — a create or an edit answers with the job to poll; a delete answers when done
    fastify.post<{ Params: { planId: string }; Body: { deleteCertificate?: unknown } }>('/plans/:planId/apply', async (q, r) =>
      wrap(r, async () => (await svc()).apply(q.params.planId, contextActor(), { deleteCertificate: (q.body as any)?.deleteCertificate === true })))

    // GET /api/proxy/redirects/jobs/:jobId — the create's steps so far
    fastify.get<{ Params: { jobId: string } }>('/jobs/:jobId', async (q, r) =>
      wrap(r, async () => {
        const job = (await svc()).job(q.params.jobId)
        if (!job) throw new ProxyRefusal('No such job. It may be older than an hour, or the API restarted.', 404)
        return job
      }))
  }
}

export const redirectRoutes: FastifyPluginAsync = buildRedirectRoutes()
