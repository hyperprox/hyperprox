// =============================================================================
//  HyperProx — a person's own preferences (/api/auth/prefs)
//
//    GET /api/auth/prefs   the signed-in person's preferences
//    PUT /api/auth/prefs   { favourites?: string[], bellDismissed?: BellDismissal[] } — replace either list (or both);
//                          a field left out is kept
//
//  Personal: an API token has no person behind it, so it is refused here (and by the gate, which refuses tokens
//  everything under /api/auth). Any signed-in role may keep its own.
// =============================================================================

import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { PrefStore, validateFavourites, validateBellDismissed, type Prefs } from '../lib/users/prefs'

const isToken = (req: FastifyRequest) => !!(req as any).apiToken || String(req.session?.sid ?? '').startsWith('token:')

/** A JSON object, not an array, a string, a number or null. */
const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

export function buildPrefsRoutes(store: PrefStore = new PrefStore()): FastifyPluginAsync {
  return async (fastify) => {
    fastify.addHook('preHandler', async (req, reply) => {
      if (!req.session) return reply.status(401).send({ ok: false, code: 'unauthenticated', error: 'Authentication required' })
      if (isToken(req)) return reply.status(403).send({ ok: false, code: 'token_refused', error: 'Preferences belong to a person. Sign in to change them.' })
    })

    fastify.get('/', async (req) => ({ ok: true, data: store.get(req.session!.email) }))

    fastify.put<{ Body: { favourites?: unknown; bellDismissed?: unknown } }>('/', async (req, reply) => {
      const raw: unknown = req.body ?? {}
      if (!isPlainObject(raw)) return reply.status(400).send({ ok: false, error: 'Send an object: { favourites?, bellDismissed? }.' })
      const body = raw as { favourites?: unknown; bellDismissed?: unknown }
      const change: Partial<Prefs> = {}
      if ('favourites' in body) {
        const v = validateFavourites(body.favourites)
        if (!v.ok) return reply.status(400).send({ ok: false, error: v.error })
        change.favourites = v.value
      }
      if ('bellDismissed' in body) {
        const v = validateBellDismissed(body.bellDismissed)
        if (!v.ok) return reply.status(400).send({ ok: false, error: v.error })
        change.bellDismissed = v.value
      }
      if (!Object.keys(change).length) return reply.status(400).send({ ok: false, error: 'Nothing to change: send favourites or bellDismissed.' })
      return { ok: true, data: store.update(req.session!.email, change) }
    })
  }
}

export const prefsRoutes = buildPrefsRoutes()
