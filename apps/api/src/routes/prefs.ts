// =============================================================================
//  HyperProx — a person's own preferences (/api/auth/prefs)
//
//    GET /api/auth/prefs   the signed-in person's preferences
//    PUT /api/auth/prefs   { favourites: string[] } — replace the list of pinned menu pages
//
//  Personal: an API token has no person behind it, so it is refused here (and by the gate, which refuses tokens
//  everything under /api/auth). Any signed-in role may keep its own.
// =============================================================================

import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { PrefStore, validateFavourites } from '../lib/users/prefs'

const isToken = (req: FastifyRequest) => !!(req as any).apiToken || String(req.session?.sid ?? '').startsWith('token:')

export function buildPrefsRoutes(store: PrefStore = new PrefStore()): FastifyPluginAsync {
  return async (fastify) => {
    fastify.addHook('preHandler', async (req, reply) => {
      if (!req.session) return reply.status(401).send({ ok: false, code: 'unauthenticated', error: 'Authentication required' })
      if (isToken(req)) return reply.status(403).send({ ok: false, code: 'token_refused', error: 'Preferences belong to a person. Sign in to change them.' })
    })

    fastify.get('/', async (req) => ({ ok: true, data: store.get(req.session!.email) }))

    fastify.put<{ Body: { favourites?: unknown } }>('/', async (req, reply) => {
      const v = validateFavourites(req.body?.favourites)
      if (!v.ok) return reply.status(400).send({ ok: false, error: v.error })
      return { ok: true, data: store.setFavourites(req.session!.email, v.value) }
    })
  }
}

export const prefsRoutes = buildPrefsRoutes()
