// =============================================================================
//  HyperProx — grow a guest's disk (/api/infra/guest-disk)
//
//    GET  /:node/:type/:vmid          admin: the guest's disks, each with its size, the free space on its storage and
//                                     (a container's root disk) what is used.
//    POST /:node/:type/:vmid/resize   admin, confirmed on the page (lib/roles.ts), never an API token (lib/api-tokens.ts
//                                     tokenForbidden). Body { disk, size }: size is "+10G" (add) or "60G" (make it).
//                                     Grow only; the logic and its refusals are lib/guest-disk.ts. Audited.
//  No master password: a disk only gets bigger, nothing is lost. A disk is never made smaller here: see lib/shrink-leftovers.ts.
// =============================================================================

import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import type { PrismaClient } from '@prisma/client'
import { sendFailure, sendRefusal } from '../lib/failure'
import { hasRole } from '../lib/roles'
import { auditBy } from '../lib/http/request-actor'
import { DiskRefusal, diskKeyOk, growDisk, readDisks, type GuestRef } from '../lib/guest-disk'
import type { GuestPve } from '../lib/guest-config/service'
import { GuestBusy, withGuestLock } from '../lib/guest-lock'
import { shrinkLeftovers, type Leftover } from '../lib/shrink-leftovers'
import { isRemoteContext } from '../lib/clusters/context'
import { isUnlocked } from '../lib/vault/state'
import { publish } from '../lib/notify'
import { livePveAdapter, prismaAudit } from '../lib/guest-config/pve-adapter'

export interface GuestDiskDeps {
  pve: () => GuestPve
  audit: (action: string, resource: string, details: Record<string, unknown>) => Promise<void>
  /** Shrinks an older version left behind (tests give their own). */
  leftovers?: () => Leftover[]
}

const STATUS = { bad_request: 400, refused: 422, not_found: 404, no_room: 422 } as const

export function buildGuestDiskRoutes(deps: () => GuestDiskDeps): FastifyPluginAsync {
  const fail = (reply: FastifyReply, e: unknown) => e instanceof DiskRefusal
    ? sendRefusal(reply, STATUS[e.code], e.code, e.message)
    : e instanceof GuestBusy ? sendRefusal(reply, 409, 'busy', e.message)
    : /HyperProx is locked|VaultLocked/i.test(String((e as Error)?.message ?? '')) || (e as Error)?.name === 'VaultLockedError'
      ? sendRefusal(reply, 423, 'locked', 'HyperProx is locked — sign in first.', { locked: true })
      : sendFailure(reply.request, reply, e, 'The disk could not be read or grown. The details are in the log.', { status: 502 })

  function guard(req: any, reply: FastifyReply): { session: any; g: GuestRef } | null {
    if (req.apiToken) { sendRefusal(reply, 403, 'token_forbidden', 'API tokens cannot use this route.'); return null }
    const s = req.session
    if (!s || !hasRole(s.role, 'admin')) { sendRefusal(reply, 403, 'forbidden', 'This needs the admin role.'); return null }
    const p = req.params as { node: string; type: string; vmid: string }
    if ((p.type !== 'lxc' && p.type !== 'qemu') || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(p.node) || !/^\d{3,9}$/.test(p.vmid)) {
      sendRefusal(reply, 400, 'bad_request', 'That is not a guest.'); return null
    }
    return { session: s, g: { node: p.node, type: p.type, vmid: Number(p.vmid) } }
  }

  return async (fastify) => {
    fastify.get('/:node/:type/:vmid', async (req: any, reply) => {
      const ok = guard(req, reply); if (!ok) return
      try {
        const data = await readDisks(deps().pve(), ok.g)
        let leftovers: string[] = []
        if (!isRemoteContext()) try { leftovers = (deps().leftovers ?? shrinkLeftovers)().filter(x => x.vmid === ok.g.vmid).map(x => x.words) } catch (e) { leftovers = [(e as Error).message] }
        return { success: true, data: { ...data, leftovers } }
      } catch (e) { return fail(reply, e) }
    })

    fastify.post('/:node/:type/:vmid/resize', async (req: any, reply) => {
      const ok = guard(req, reply); if (!ok) return
      const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {}
      try {
        const d = deps()
        return { success: true, data: await withGuestLock(ok.g.vmid, 'a disk change', () => growDisk(d.pve(), ok.g, b, d.audit, auditBy(ok.session.email))) }
      } catch (e) { return fail(reply, e) }
    })
  }
}

export const guestDiskRoutes: FastifyPluginAsync = async (fastify) => {
  const db: PrismaClient = fastify.prisma
  await fastify.register(buildGuestDiskRoutes(() => ({ pve: livePveAdapter, audit: prismaAudit(db) })))
  // An update cannot normally cut a shrink off (it waited for one), but a power cut can: say so once HyperProx is unlocked.
  let told = false
  const tell = async () => {
    if (told || !isUnlocked()) return
    told = true
    try { for (const j of shrinkLeftovers().filter(x => x.interrupted)) await publish({ type: 'jobs.disk.interrupted', severity: 'critical', title: `Check container ${j.vmid}: a disk change was cut off`, lines: [j.words], link: '/infrastructure', where: 'Infrastructure page', subject: { kind: 'guest', name: String(j.vmid) }, fingerprint: `shrink-cut:${j.vmid}` }) }
    catch (err: any) { fastify.log.warn({ err: err?.message }, '[guest-disk] old disk shrinks could not be checked') }
  }
  const timer = setInterval(() => { void tell() }, 60_000); timer.unref()
  fastify.addHook('onClose', async () => clearInterval(timer))
}
