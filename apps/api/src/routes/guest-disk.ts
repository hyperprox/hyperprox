// =============================================================================
//  HyperProx — grow a guest's disk (/api/infra/guest-disk)
//
//    GET  /:node/:type/:vmid          admin: the guest's disks, each with its size, the free space on its storage and
//                                     (a container's root disk) what is used.
//    POST /:node/:type/:vmid/shrink   container only: stop, back up, restore smaller, check. GET /jobs/:id, POST /jobs/:id/undo, /accept.
//    POST /:node/:type/:vmid/resize   admin, confirmed on the page (lib/roles.ts), never an API token (lib/api-tokens.ts
//                                     tokenForbidden). Body { disk, size }: size is "+10G" (add) or "60G" (make it).
//                                     Grow only; the logic and its refusals are lib/guest-disk.ts. Audited.
//  No master password: a disk only gets bigger, nothing is lost.
// =============================================================================

import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import type { PrismaClient } from '@prisma/client'
import { sendFailure, sendRefusal } from '../lib/failure'
import { hasRole } from '../lib/roles'
import { auditBy } from '../lib/http/request-actor'
import { VM_SHRINK_LINE } from '../lib/guest-shrink'
import { DiskRefusal, diskKeyOk, growDisk, readDisks, type GuestRef } from '../lib/guest-disk'
import type { GuestPve } from '../lib/guest-config/service'
import { SELF_LINE, SHRINK_LINE, acceptShrink, keepLonger, keptJobFor, unresolvedFor, restoreOriginal, startIt, withGuestLock, recoverJobs, sweepKept, jobById, planShrink, runningShrinks, startShrink, undoShrink, type ShrinkJob } from '../lib/guest-shrink'
import { parseSize } from '../lib/guest-disk'
import { homeOwnGuest } from '../lib/guest-resolve'
import { isRemoteContext } from '../lib/clusters/context'
import { registerBusySource } from '../lib/busy'
import { isUnlocked } from '../lib/vault/state'
import { publish } from '../lib/notify'
import { livePveAdapter, prismaAudit } from '../lib/guest-config/pve-adapter'

export interface GuestDiskDeps {
  pve: () => GuestPve
  audit: (action: string, resource: string, details: Record<string, unknown>) => Promise<void>
  /** The critical notice for a container that may be down. */
  notify?: (j: ShrinkJob, kind: 'down') => Promise<void>
  /** The container HyperProx itself runs in, or null when it cannot be told: it is never stopped by a job of its own. */
  self?: () => Promise<number | null>
}

/** A job as the page sees it: the steps, the state, and whether the backup is still there. */
const view = (j: ShrinkJob) => ({ id: j.id, guest: j.guest, disk: j.disk, fromGiB: j.fromGiB, toGiB: j.toGiB, steps: j.steps, state: j.state, message: j.message, note: j.note, hasBackup: !!j.backup || j.safety.length > 0, down: j.down, warning: j.warning, expiresAt: j.expiresAt })

const STATUS = { bad_request: 400, refused: 422, not_found: 404, no_room: 422 } as const

/** How long an undo is waited for in its own request. After that the answer is the running job, and the page follows it. */
const UNDO_WAIT_MS = 15_000

export function buildGuestDiskRoutes(deps: () => GuestDiskDeps): FastifyPluginAsync {
  const refuseSelf = async (g: GuestRef) => { if (await deps().self?.().catch(() => null) === g.vmid) throw new DiskRefusal(SELF_LINE) }
  const fail = (reply: FastifyReply, e: unknown) => e instanceof DiskRefusal
    ? sendRefusal(reply, STATUS[e.code], e.code, e.message)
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
        const pve = deps().pve()
        const data = await readDisks(pve, ok.g)
        // Whether a container can be shrunk right now, and the one-line reason when it cannot (the smallest size is the page's to show).
        let shrinkWhy: string | null = null
        if (ok.g.type === 'qemu') shrinkWhy = VM_SHRINK_LINE
        else {
          const root = data.disks.find(d => d.key === 'rootfs')
          if (!root?.bytes) shrinkWhy = 'This container’s root disk could not be read.'
          else try { await refuseSelf(ok.g); await planShrink(pve, ok.g, 'rootfs', Math.max(1, Math.round(root.bytes / 1024 ** 3) - 1)) } catch (e) { if (!(e instanceof DiskRefusal) || !/smallest size that works|not smaller/.test(e.message)) shrinkWhy = e instanceof DiskRefusal ? e.message : 'It could not be checked.' }
        }
        const kept = keptJobFor(ok.g)
        return { success: true, data: { ...data, shrinkWhy, keptJob: kept ? view(kept) : null, unresolved: unresolvedFor(ok.g).map(view) } }
      } catch (e) { return fail(reply, e) }
    })

    // Shrink a container's disk (lib/guest-shrink.ts): a job that stops it, backs it up, restores it smaller and checks, with progress.
    fastify.post('/:node/:type/:vmid/shrink', async (req: any, reply) => {
      const ok = guard(req, reply); if (!ok) return
      const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {}
      try {
        const d = deps()
        if (ok.g.type !== 'lxc') throw new DiskRefusal(VM_SHRINK_LINE)
        if (!diskKeyOk('lxc', b.disk)) throw new DiskRefusal('Name rootfs or a mount point such as mp0.', 'bad_request')
        const size = parseSize(b.size)
        if (size.add) throw new DiskRefusal('Give the size the disk should become, like 6G.', 'bad_request')
        await refuseSelf(ok.g)
        const plan = await planShrink(d.pve(), ok.g, b.disk, size.gib)
        return { success: true, data: view(startShrink({ pve: d.pve(), audit: d.audit, notify: d.notify }, ok.g, plan, ok.session.email)), line: SHRINK_LINE }
      } catch (e) { return fail(reply, e) }
    })

    const jobGuard = (req: any, reply: FastifyReply): ShrinkJob | null => {
      if (req.apiToken) { sendRefusal(reply, 403, 'token_forbidden', 'API tokens cannot use this route.'); return null }
      if (!req.session || !hasRole(req.session.role, 'admin')) { sendRefusal(reply, 403, 'forbidden', 'This needs the admin role.'); return null }
      const j = /^[0-9a-f-]{36}$/.test(String(req.params.id)) ? jobById(req.params.id) : null
      if (!j) { sendRefusal(reply, 404, 'not_found', 'No such job.'); return null }
      return j
    }
    fastify.get('/jobs/:id', async (req: any, reply) => { const j = jobGuard(req, reply); if (j) return { success: true, data: view(j) } })
    fastify.post('/jobs/:id/undo', async (req: any, reply) => {
      const j = jobGuard(req, reply); if (!j) return
      try {
        await refuseSelf(j.guest)
        const d = deps(), undo = undoShrink({ pve: d.pve(), audit: d.audit, notify: d.notify }, j)
        undo.catch(() => {})   // once the answer has gone, how it ended is in the job
        let timer: NodeJS.Timeout | undefined
        await Promise.race([undo, new Promise(res => { timer = setTimeout(res, UNDO_WAIT_MS) })]).finally(() => clearTimeout(timer))
        return { success: true, data: view(j) }
      } catch (e) { return fail(reply, e) }
    })
    fastify.post('/jobs/:id/keep', async (req: any, reply) => {
      const j = jobGuard(req, reply); if (!j) return
      try { keepLonger(j); return { success: true, data: view(j) } } catch (e) { return fail(reply, e) }
    })
    fastify.post('/jobs/:id/restore-original', async (req: any, reply) => {
      const j = jobGuard(req, reply); if (!j) return
      try { await refuseSelf(j.guest); const d = deps(); await restoreOriginal({ pve: d.pve(), audit: d.audit, notify: d.notify }, j); return { success: true, data: view(j) } } catch (e) { return fail(reply, e) }
    })
    fastify.post('/jobs/:id/start', async (req: any, reply) => {
      const j = jobGuard(req, reply); if (!j) return
      try { const d = deps(); await startIt({ pve: d.pve(), audit: d.audit, notify: d.notify }, j); return { success: true, data: view(j) } } catch (e) { return fail(reply, e) }
    })
    fastify.post('/jobs/:id/accept', async (req: any, reply) => {
      const j = jobGuard(req, reply); if (!j) return
      try { const d = deps(); await acceptShrink({ pve: d.pve(), audit: d.audit, notify: d.notify }, j); return { success: true, data: view(j) } } catch (e) { return fail(reply, e) }
    })

    fastify.post('/:node/:type/:vmid/resize', async (req: any, reply) => {
      const ok = guard(req, reply); if (!ok) return
      const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {}
      try {
        const d = deps()
        return { success: true, data: await withGuestLock(ok.g, () => growDisk(d.pve(), ok.g, b, d.audit, auditBy(ok.session.email))) }
      } catch (e) { return fail(reply, e) }
    })
  }
}

export const guestDiskRoutes: FastifyPluginAsync = async (fastify) => {
  const db: PrismaClient = fastify.prisma
  // A restart mid-shrink must never leave a container down: finish or undo it as soon as Proxmox can be asked (the
  // token is in the vault, so until it is unlocked this retries each minute). The same timer runs the 7-day clean-up.
  const notify = (j: ShrinkJob) => publish({ type: 'jobs.disk.shrink-down', severity: 'critical', title: `Container ${j.guest.vmid} may be stopped after a failed shrink: Restore it`, lines: ['A shrink of its disk failed and HyperProx could not bring it back. Open the guest’s Overview: Restore original, or Start it.'], link: '/infrastructure', where: 'Infrastructure page', subject: { kind: 'guest', name: String(j.guest.vmid) }, fingerprint: `shrink-down:${j.id}` })
  const deps = { pve: livePveAdapter(), audit: prismaAudit(db), notify }
  const offBusy = registerBusySource('disk-shrink', runningShrinks)
  await fastify.register(buildGuestDiskRoutes(() => ({ pve: livePveAdapter, audit: prismaAudit(db), notify, self: async () => (isRemoteContext() ? null : homeOwnGuest()) })))
  // A container is off for the whole job: a deploy or an update of HyperProx waits for it.
  fastify.addHook('onClose', async () => offBusy())
  let recovered = false, nextTry = 0, tries = 0
  const tick = async () => {
    if (!isUnlocked()) return
    try {
      if (!recovered && Date.now() >= nextTry) { recovered = await recoverJobs(deps); if (!recovered) nextTry = Date.now() + Math.min(600_000, 60_000 * 2 ** Math.min(tries++, 4)) }
      if (recovered) await sweepKept(deps, (j, days) => publish({ type: 'jobs.disk.backup-expiring', severity: 'info', title: `The backup kept from shrinking container ${j.guest.vmid} goes in ${days} day`, lines: ['Open the guest’s Resize disk to keep it longer, undo the shrink, or confirm it looks good.'], link: '/infrastructure', where: 'Infrastructure page', subject: { kind: 'guest', name: String(j.guest.vmid) }, fingerprint: `shrink-expiry:${j.id}:${j.expiresAt}` }))
    } catch (err: any) { fastify.log.warn({ err: err?.message }, '[guest-disk] shrink job check failed') }
  }
  void tick()
  const timer = setInterval(() => { void tick() }, 60_000); timer.unref()
  fastify.addHook('onClose', async () => clearInterval(timer))
}
