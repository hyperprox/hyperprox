// =============================================================================
//  HyperProx — Settings → Monitoring history (/api/settings/monitoring-history)
//
//    GET  /        admin (every /api/settings read): the limits, the disk used, how far back it goes, growth per day
//    PUT  /        admin + an in-page confirmation, never an API token: {days, maxGb}; Prometheus restarts
//    POST /purge   the same, {days}: a shorter window than the one kept now; reports the disk freed afterwards
//
//  Prometheus deletes the old blocks itself after the restart; HyperProx never touches the TSDB files.
// =============================================================================

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { sendFailure, sendRefusal } from '../lib/failure'
import { hasRole } from '../lib/roles'
import { requireConfirm } from '../lib/confirm'
import { auditOrThrow } from '../lib/audit'
import { actorOf, auditBy } from '../lib/http/request-actor'
import * as history from '../lib/monitoring-history'
import { RETENTION_DAYS, parseLimits, type HistoryDeps } from '../lib/monitoring-history'

export function buildMonitoringHistoryRoutes(deps: { history?: HistoryDeps } = {}): FastifyPluginAsync {
  return async (fastify) => {
    const hd = () => deps.history ?? history.productionHistoryDeps()

    /** An admin who is a person, not a token, and who confirmed on the page. */
    async function allowed(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
      if (!req.session || !hasRole(req.session.role, 'admin')) { sendRefusal(reply, 403, 'forbidden', 'Only an admin can change how long monitoring history is kept.'); return false }
      if (req.apiToken || String(req.session.sid).startsWith('token:')) { sendRefusal(reply, 403, 'token_forbidden', 'An API token cannot change how long monitoring history is kept.'); return false }
      return requireConfirm(req, reply)
    }

    fastify.get('/', async (req, reply) => {
      if (!req.session || !hasRole(req.session.role, 'admin')) return sendRefusal(reply, 403, 'forbidden', 'Only an admin can read the monitoring history settings.')
      try { return { success: true, data: await history.view(hd()) } } catch (e) { return sendFailure(req, reply, e, 'The monitoring history could not be read. The details are in the log.') }
    })

    fastify.put<{ Body: { days?: unknown; maxGb?: unknown } }>('/', async (req, reply) => {
      const limits = parseLimits(req.body)
      if (!limits) return sendRefusal(reply, 400, 'bad_input', `Keep ${RETENTION_DAYS.join(', ')} days, with a size limit of ${history.MIN_MAX_GB} to ${history.MAX_MAX_GB} GB.`)
      if (!(await allowed(req, reply))) return reply
      try {
        const was = history.readLimits(hd().envFile)
        await auditOrThrow('monitoring.history', 'prometheus', { ...auditBy(actorOf(req)), days: limits.days, maxGb: limits.maxGb, wasDays: was.days, wasMaxGb: was.maxGb })
        return { success: true, data: await history.apply(hd(), limits) }
      } catch (e) { return sendFailure(req, reply, e, 'That could not be applied. The details are in the log.') }
    })

    fastify.post<{ Body: { days?: unknown } }>('/purge', async (req, reply) => {
      const was = history.readLimits(hd().envFile)
      const limits = parseLimits({ days: req.body?.days, maxGb: was.maxGb })
      if (!limits) return sendRefusal(reply, 400, 'bad_input', `Purge to ${RETENTION_DAYS.join(', ')} days.`)
      if (limits.days >= was.days) return sendRefusal(reply, 400, 'not_shorter', `That is not shorter than the ${was.days} days kept now, so nothing would be removed.`)
      if (!(await allowed(req, reply))) return reply
      try {
        await auditOrThrow('monitoring.history.purge', 'prometheus', { ...auditBy(actorOf(req)), days: limits.days, wasDays: was.days })
        return { success: true, data: await history.apply(hd(), limits, { purge: true }) }
      } catch (e) { return sendFailure(req, reply, e, 'That could not be applied. The details are in the log.') }
    })
  }
}

export const monitoringHistoryRoutes = buildMonitoringHistoryRoutes()
