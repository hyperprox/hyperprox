// =============================================================================
//  HyperProx — The firewall: datacenter, nodes, guests and security groups (/api/firewall)
//
//  Reading names guests and addresses, so it is operator, and so is what is waiting to be kept or undone (who changed
//  what, and when). Checking a change is admin (it is the start of one) but writes nothing. Applying,
//  keeping and undoing are admin with an in-page confirmation (lib/roles.ts), which keeps API tokens out; the service
//  refuses a token again by name and audits every attempt.
// =============================================================================

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { actorOf } from '../lib/http/request-actor'
import { sendFailure, sendRefusal } from '../lib/failure'
import { firewallArea, resumeFirewall } from '../lib/firewall'
import { FwRefusal } from '../lib/firewall/model'
import { setConfirmNames } from '../lib/confirm-text'

function fail(reply: FastifyReply, e: any) {
  if (e instanceof FwRefusal) return sendRefusal(reply, e.status, e.code, e.message, e.extra)
  if (e?.name === 'VaultLockedError') throw e
  return sendFailure(reply.request, reply, e, 'Reading or changing the firewall did not work. The details are in the log.', { adminDetail: true })
}
const body = (req: { body?: unknown }): Record<string, any> => (req.body && typeof req.body === 'object' ? req.body as Record<string, any> : {})
/**
 * Who is asking and what they asked for: the browser's address, and the port of the page they are on. When the request came
 * through a proxy hop (the connection's own address is not the browser's), that hop's address and the port this server really
 * listens on as well: those are the packets HyperProx's guest firewall sees, so the lock-out check tests them too.
 */
export function ctxOf(req: FastifyRequest) {
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '')
  const m = /:(\d{1,5})$/.exec(host)
  const proto = String(req.headers['x-forwarded-proto'] ?? '')
  const webPort = m ? Number(m[1]) : proto === 'http' ? 80 : 443
  const peer = String(req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '') || null
  const listen = Number(req.socket?.localPort)
  const viaHop = !!peer && peer !== req.ip
  const forwarded = req.headers['x-forwarded-for'] !== undefined || req.headers['x-forwarded-host'] !== undefined
  // A hop that is itself the browser's address as Fastify sees it (a proxy it does not trust) is still a hop when it forwarded the
  // request: the page's port is then the proxy's, not this server's.
  const proxyIp = viaHop ? peer : forwarded ? peer : null
  return { adminIp: req.ip ?? null, webPort, ...(proxyIp && Number.isInteger(listen) && listen > 0 ? { proxyIp, listenPort: listen } : {}) }
}

export const firewallRoutes: FastifyPluginAsync = async (fastify) => {
  const svc = () => firewallArea()
  setConfirmNames({ firewallPlan: (id, overrides) => svc().planWords(id, overrides) })
  // A change left waiting when the server stopped is undone, or its countdown carries on, as soon as the server is back.
  void resumeFirewall()

  fastify.get('/overview', async (_req, reply) => { try { return { success: true, data: await svc().overview() } } catch (e) { return fail(reply, e) } })
  fastify.get<{ Querystring: Record<string, string> }>('/level', async (req, reply) => { try { return { success: true, data: await svc().level(req.query ?? {}) } } catch (e) { return fail(reply, e) } })
  fastify.get('/pending', async (_req, reply) => { try { return { success: true, data: await svc().pendingAnswer() } } catch (e) { return fail(reply, e) } })

  fastify.post('/preview', async (req, reply) => { try { return { success: true, data: await svc().preview(actorOf(req), { ops: body(req).ops }, ctxOf(req)) } } catch (e) { return fail(reply, e) } })
  fastify.post('/apply', async (req, reply) => {
    try { const b = body(req); return reply.status(202).send({ success: true, data: await svc().apply(actorOf(req), { previewId: b.previewId, overrides: b.overrides, phrase: b.phrase }, ctxOf(req)) }) } catch (e) { return fail(reply, e) }
  })
  fastify.post<{ Params: { id: string } }>('/pending/:id/keep', async (req, reply) => { try { return { success: true, data: await svc().keep(actorOf(req), req.params.id) } } catch (e) { return fail(reply, e) } })
  fastify.post<{ Params: { id: string } }>('/pending/:id/undo', async (req, reply) => { try { return { success: true, data: await svc().undo(actorOf(req), req.params.id) } } catch (e) { return fail(reply, e) } })
}
