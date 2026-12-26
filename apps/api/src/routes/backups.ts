// =============================================================================
//  HyperProx — Backups and restores, cluster-wide (/api/backups)
//
//  The Proxmox backup pages in one place: jobs, the backups on every storage, backing a guest up now, restoring, the
//  guests no job covers, and stale numbers in jobs. Reads are for anyone who can see the cluster (they name guests);
//  listing a backup's files and every tracked run are admin. Every change is admin with an in-page confirmation
//  (lib/roles.ts), which keeps API tokens out; the service refuses a token again by name and audits every attempt.
//  Nothing here takes a path on a node: a single-file download streams what Proxmox's file-restore returns.
// =============================================================================

import crypto from 'node:crypto'
import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { actorOf } from '../lib/http/request-actor'
import { sendFailure, sendRefusal } from '../lib/failure'
import { BackupRefusal } from '../lib/pbs/guest-backups/context'
import { backupsArea } from '../lib/backups'
import { STORAGE_RE } from '../lib/backups/model'
import { pveFromEnv } from '../lib/pve-env'

const acksOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 20) : [])
const links = new Map<string, { sid: string; url: string; filename: string; exp: number }>()

function fail(reply: FastifyReply, e: any) {
  if (e instanceof BackupRefusal) return sendRefusal(reply, e.status, e.code, e.message, e.extra)
  if (e?.name === 'VaultLockedError') throw e
  return sendFailure(reply.request, reply, e, 'Reading or changing the backups did not work. The details are in the log.', { adminDetail: true })
}

export const backupsRoutes: FastifyPluginAsync = async (fastify) => {
  const svc = () => backupsArea((fastify as any).prisma)

  // ── reads ──────────────────────────────────────────────────────────────
  fastify.get('/overview', async (_req, reply) => { try { return { success: true, data: await svc().overview() } } catch (e) { return fail(reply, e) } })
  fastify.get<{ Params: { storage: string } }>('/storages/:storage/contents', async (req, reply) => {
    if (!STORAGE_RE.test(req.params.storage)) return sendRefusal(reply, 400, 'bad_input', 'That is not a storage name.')
    try { return { success: true, data: await svc().contents(req.params.storage) } } catch (e) { return fail(reply, e) }
  })
  fastify.get<{ Querystring: { node?: string } }>('/restore/options', async (req, reply) => { try { return { success: true, data: await svc().restoreOptions(req.query.node) } } catch (e) { return fail(reply, e) } })
  fastify.get('/runs', async (_req, reply) => { try { return { success: true, data: { jobs: await svc().recent() } } } catch (e) { return fail(reply, e) } })
  fastify.get<{ Params: { id: string } }>('/runs/:id', async (req, reply) => {
    try { const j = await svc().job(req.params.id); return j ? { success: true, data: j } : sendRefusal(reply, 404, 'no_run', 'No such run.') } catch (e) { return fail(reply, e) }
  })
  fastify.get<{ Querystring: Record<string, string> }>('/files', async (req, reply) => {
    try { const q = req.query; return { success: true, data: await svc().files(String(q.storage ?? ''), q.volid, q.node, q.path) } } catch (e) { return fail(reply, e) }
  })

  // ── jobs ───────────────────────────────────────────────────────────────
  type B = { Body: Record<string, unknown> }
  const body = (req: { body?: unknown }): Record<string, unknown> => (req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {})
  fastify.post<B>('/jobs/preview', async (req, reply) => {
    try { const b = body(req); return { success: true, data: await svc().previewJob(b.job, typeof b.id === 'string' ? b.id : undefined) } } catch (e) { return fail(reply, e) }
  })
  fastify.post<B>('/jobs', async (req, reply) => {
    try { const b = body(req); return reply.status(201).send({ success: true, data: await svc().createJob(actorOf(req), b.job, acksOf(b.acks)) }) } catch (e) { return fail(reply, e) }
  })
  fastify.put<B & { Params: { id: string } }>('/jobs/:id', async (req, reply) => {
    try { const b = body(req); return { success: true, data: await svc().updateJob(actorOf(req), req.params.id, b.job, acksOf(b.acks)) } } catch (e) { return fail(reply, e) }
  })
  fastify.delete<{ Params: { id: string } }>('/jobs/:id', async (req, reply) => {
    try { return { success: true, data: await svc().deleteJob(actorOf(req), req.params.id) } } catch (e) { return fail(reply, e) }
  })
  fastify.post<{ Params: { id: string } }>('/jobs/:id/enable', async (req, reply) => { try { return { success: true, data: await svc().setEnabled(actorOf(req), req.params.id, true) } } catch (e) { return fail(reply, e) } })
  fastify.post<{ Params: { id: string } }>('/jobs/:id/disable', async (req, reply) => { try { return { success: true, data: await svc().setEnabled(actorOf(req), req.params.id, false) } } catch (e) { return fail(reply, e) } })
  fastify.post<{ Params: { id: string } }>('/jobs/:id/run', async (req, reply) => { try { return reply.status(202).send({ success: true, data: await svc().runNow(actorOf(req), req.params.id) }) } catch (e) { return fail(reply, e) } })
  fastify.post<B>('/jobs/add-guest', async (req, reply) => {
    try { const b = body(req); return { success: true, data: await svc().addToJob(actorOf(req), String(b.job ?? ''), Number(b.vmid), acksOf(b.acks)) } } catch (e) { return fail(reply, e) }
  })
  fastify.post<B>('/jobs/remove-guest', async (req, reply) => {
    try { const b = body(req); return { success: true, data: await svc().removeFromJob(actorOf(req), String(b.job ?? ''), Number(b.vmid), b.deleteIfEmpty === true) } } catch (e) { return fail(reply, e) }
  })
  fastify.post('/jobs/fix-dead', async (req, reply) => { try { return { success: true, data: await svc().fixDead(actorOf(req)) } } catch (e) { return fail(reply, e) } })

  // ── a guest, now ───────────────────────────────────────────────────────
  fastify.post<B>('/backup-now', async (req, reply) => { try { return reply.status(202).send({ success: true, data: await svc().backupNow(actorOf(req), body(req)) }) } catch (e) { return fail(reply, e) } })

  // ── the backups on a storage ───────────────────────────────────────────
  fastify.post<B>('/contents/notes', async (req, reply) => { try { const b = body(req); return { success: true, data: await svc().setNotes(actorOf(req), String(b.storage ?? ''), b.volid, b.notes) } } catch (e) { return fail(reply, e) } })
  fastify.post<B>('/contents/protect', async (req, reply) => { try { const b = body(req); return { success: true, data: await svc().setProtected(actorOf(req), String(b.storage ?? ''), b.volid, b.protected === true) } } catch (e) { return fail(reply, e) } })
  fastify.post<B>('/contents/delete', async (req, reply) => { try { return reply.status(202).send({ success: true, data: await svc().deleteBackup(actorOf(req), body(req)) }) } catch (e) { return fail(reply, e) } })

  // ── restore ────────────────────────────────────────────────────────────
  fastify.post<B>('/restore/new', async (req, reply) => { try { return reply.status(202).send({ success: true, data: await svc().restoreAsNew(actorOf(req), body(req)) }) } catch (e) { return fail(reply, e) } })
  fastify.post<B>('/restore/over', async (req, reply) => { try { return reply.status(202).send({ success: true, data: await svc().restoreOverOriginal(actorOf(req), body(req)) }) } catch (e) { return fail(reply, e) } })

  fastify.post<{ Params: { id: string } }>('/runs/:id/stop-looking', async (req, reply) => { try { return { success: true, data: await svc().stopLooking(actorOf(req), req.params.id) } } catch (e) { return fail(reply, e) } })

  // A download is two steps: a confirmed POST names the file and returns a one-use link; the GET streams it.
  fastify.post<B>('/files/download', async (req, reply) => {
    try {
      const b = body(req)
      const d = await svc().downloadFile(actorOf(req), b, b.tar === true)
      const token = crypto.randomBytes(24).toString('hex')
      for (const [k, v] of links) if (v.exp < Date.now()) links.delete(k)
      links.set(token, { sid: actorOf(req).sid, url: d.pveUrl, filename: d.filename, exp: Date.now() + 60_000 })
      return { success: true, data: { link: `/api/backups/download/${token}`, filename: d.filename } }
    } catch (e) { return fail(reply, e) }
  })
  fastify.get<{ Params: { token: string } }>('/download/:token', async (req, reply) => {
    const l = links.get(req.params.token)
    links.delete(req.params.token)
    if (!l || l.exp < Date.now() || l.sid !== actorOf(req).sid) return sendRefusal(reply, 410, 'link_expired', 'That download link has expired or was already used. Start it again.')
    try {
      const res = await pveFromEnv().rawGet(l.url, 600_000)
      reply.raw.on('close', () => res.destroy())
      const safe = l.filename.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100) || 'download'
      return reply.header('Content-Type', 'application/octet-stream').header('Content-Disposition', `attachment; filename="${safe}"`).header('Cache-Control', 'no-store').send(res)
    } catch (e: any) { return sendRefusal(reply, 502, 'download_failed', `Proxmox's file-restore helper timed out or failed (${String(e?.message ?? '').slice(0, 120)}). Single-file download is beta; restore the whole guest as new instead.`) }
  })
}
