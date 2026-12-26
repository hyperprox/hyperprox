// =============================================================================
//  HyperProx — containers whose DNS server they cannot use (/api/infra/guest-dns)
//
//    GET  /            admin: the running containers with a DNS server they cannot reach, and those that could not be looked
//                      at. Kept for ten minutes per cluster (it looks inside containers); ?refresh=1 looks again.
//    POST /:node/:vmid admin, confirmed on the page (lib/roles.ts), never an API token (lib/api-tokens.ts). Body
//                      { nameserver? }: the server to use; without one, HyperProx's own choice (lib/guest-dns.ts). Audited.
// =============================================================================

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { sendFailure, sendRefusal } from '../lib/failure'
import { hasRole } from '../lib/roles'
import { auditBy } from '../lib/http/request-actor'
import { currentClusterId } from '../lib/clusters/context'
import { GuestBusy, withGuestLock } from '../lib/guest-lock'
import { GuestDnsRefusal, checkGuestDns, fixGuestDns, type DnsReport, type GuestDnsDeps } from '../lib/guest-dns-check'
import { liveNodeShell, livePveAdapter, prismaAudit } from '../lib/guest-config/pve-adapter'

const KEEP_MS = 10 * 60_000
const STATUS = { bad_request: 400, refused: 409, unreachable: 502 } as const

export function buildGuestDnsRoutes(deps: () => GuestDnsDeps, now: () => number = Date.now): FastifyPluginAsync {
  const kept = new Map<string, { at: number; report: Promise<DnsReport> }>()
  const refused = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (req.apiToken) { sendRefusal(reply, 403, 'token_forbidden', 'API tokens cannot use this route.'); return true }
    if (!req.session || !hasRole(req.session.role, 'admin')) { sendRefusal(reply, 403, 'forbidden', 'This needs the admin role.'); return true }
    return false
  }
  return async fastify => {
    fastify.get<{ Querystring: { refresh?: string } }>('/', async (req, reply) => {
      if (refused(req, reply)) return
      const id = currentClusterId()
      try {
        let k = kept.get(id)
        if (!k || req.query.refresh === '1' || now() - k.at > KEEP_MS) kept.set(id, k = { at: now(), report: checkGuestDns(deps()) })
        return { success: true, data: await k.report }
      } catch (e) { kept.delete(id); return sendFailure(reply.request, reply, e, 'The containers could not be checked. The details are in the log.', { status: 502 }) }
    })
    fastify.post<{ Params: { node: string; vmid: string }; Body: { nameserver?: unknown } }>('/:node/:vmid', async (req, reply) => {
      if (refused(req, reply)) return
      const { node, vmid } = req.params
      if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(node) || !/^\d{3,9}$/.test(vmid)) return sendRefusal(reply, 400, 'bad_request', 'That is not a container.')
      const g = { node, type: 'lxc' as const, vmid: Number(vmid) }
      try {
        const data = await withGuestLock(g.vmid, 'a DNS change', () => fixGuestDns(deps(), g, req.body?.nameserver, auditBy(req.session!.email)))
        kept.delete(currentClusterId())
        return { success: true, data }
      } catch (e) {
        if (e instanceof GuestDnsRefusal) return sendRefusal(reply, STATUS[e.code], e.code, e.message)
        if (e instanceof GuestBusy) return sendRefusal(reply, 409, 'busy', e.message)
        return sendFailure(reply.request, reply, e, 'The DNS server could not be changed. The details are in the log.', { status: 502 })
      }
    })
  }
}

export const guestDnsRoutes: FastifyPluginAsync = async fastify => {
  const audit = prismaAudit(fastify.prisma)
  await fastify.register(buildGuestDnsRoutes(() => ({ pve: livePveAdapter(), shell: liveNodeShell(audit), audit })))
}
