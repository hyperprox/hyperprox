// =============================================================================
//  HyperProx — The firewall: datacenter, nodes, guests and security groups (/api/firewall)
//
//  Reading names guests and addresses, so it is operator; what is waiting to be kept or undone is viewer (everyone on
//  the page should see a countdown). Checking a change is admin (it is the start of one) but writes nothing. Applying,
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
/** Who is asking and what they asked for: the browser's address, and the port of the page they are on. */
function ctxOf(req: FastifyRequest) {
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '')
  const m = /:(\d{1,5})$/.exec(host)
  const proto = String(req.headers['x-forwarded-proto'] ?? '')
  return { adminIp: req.ip ?? null, webPort: m ? Number(m[1]) : proto === 'http' ? 80 : 443 }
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
