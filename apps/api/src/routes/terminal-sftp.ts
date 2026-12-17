// =============================================================================
//  HyperProx — Deck files (SFTP)
//
//  /api/terminal/sftp/:id/...  browse, download, upload, make a folder, rename, delete. :id is a Terminal host id and
//  the connection is made as the terminal makes it (lib/sftp-session.ts): saved login from the vault, address from
//  the id, host key pin. Everything that reads or changes a file is audited with who, which host and which path;
//  deleting asks for an in-page confirmation first and is written to the audit log before anything is removed.
// =============================================================================

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { posix } from 'node:path'
import { randomBytes } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { validateHeaderValue } from 'node:http'
import { actorOf, auditBy } from '../lib/http/request-actor'
import { auditCredentialUse, auditOrThrow } from '../lib/audit'
import { requireConfirm } from '../lib/confirm'
import {
  sftpFor, deleteRefusal, deleteLands, replaceFile, cleanPath, cleanName, sftpText, SftpRefusal, listDir, statPath, contentDisposition, lstatPath, renamePath, makeDir, removeTree,
} from '../lib/sftp-session'

const MAX_UPLOAD = 8 * 1024 ** 3

export const terminalSftpRoutes: FastifyPluginAsync = async (fastify) => {
  // An upload is the raw file as the request body: no multipart parsing, nothing buffered in memory.
  fastify.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload))

  // The same request, seen without its body: for a stream the confirmation cannot hash.
  const noBody = (req: FastifyRequest): FastifyRequest => new Proxy(req, { get: (t, k) => (k === 'body' ? undefined : Reflect.get(t, k, t)) })
  const who = (req: FastifyRequest) => String(req.session?.email ?? '').toLowerCase()
  const audit = (req: FastifyRequest, action: string, id: string, details: Record<string, unknown>) =>
    auditCredentialUse(`deck.sftp.${action}`, `host:${id}`, { ...auditBy(req.session ? actorOf(req) : null), ...details })

  const fail = (reply: FastifyReply, e: any, path = '') => {
    if (e instanceof SftpRefusal) return reply.status(e.status).send({ success: false, error: e.message, code: e.code })
    reply.request.log.warn({ err: e }, '[sftp] failed')
    return reply.status(e?.code === 2 ? 404 : e?.code === 3 ? 403 : 502).send({ success: false, error: sftpText(e, path) })
  }

  fastify.get<{ Params: { id: string }; Querystring: { path?: string } }>('/:id/list', async (req, reply) => {
    try {
      const s = await sftpFor(who(req), req.params.id)
      const path = cleanPath(req.query.path, s.home)
      const { entries, truncated } = await listDir(s.sftp, path)
      return { success: true, data: { path, home: s.home, host: s.host, entries, truncated } }
    } catch (e: any) { return fail(reply, e, req.query.path ?? '') }
  })

  fastify.get<{ Params: { id: string }; Querystring: { path?: string } }>('/:id/download', async (req, reply) => {
    let path = ''
    try {
      const s = await sftpFor(who(req), req.params.id)
      path = cleanPath(req.query.path, s.home)
      const st = await statPath(s.sftp, path)
      if ((st.mode & 0o170000) === 0o040000) throw new SftpRefusal('That is a folder. Open it, or download the files inside.')
      // The headers are built and checked first: a name that cannot go in a header must fail before the audit row says
      // a download happened, not after.
      const disposition = contentDisposition(posix.basename(path))
      validateHeaderValue('Content-Disposition', disposition)
      await audit(req, 'download', req.params.id, { path, size: st.size })
      reply.header('Content-Type', 'application/octet-stream')
      reply.header('Content-Length', String(st.size))
      reply.header('Content-Disposition', disposition)
      reply.header('X-Content-Type-Options', 'nosniff')
      return reply.send(s.sftp.createReadStream(path))
    } catch (e: any) { return fail(reply, e, path) }
  })

  fastify.post<{ Params: { id: string }; Querystring: { dir?: string; name?: string; overwrite?: string } }>(
    '/:id/upload', { bodyLimit: MAX_UPLOAD }, async (req, reply) => {
      let target = ''
      try {
        if (!req.body || typeof (req.body as any).pipe !== 'function') throw new SftpRefusal('Send the file as the request body.')
        const s = await sftpFor(who(req), req.params.id)
        const dir = cleanPath(req.query.dir, s.home)
        target = posix.join(dir, cleanName(req.query.name))
        const exists = await statPath(s.sftp, target).then(() => true, () => false)
        if (exists && req.query.overwrite !== '1') throw new SftpRefusal(`${posix.basename(target)} already exists there.`, 409, 'exists')
        // Replacing a file is a decision about someone's data: confirmed on the page. The body is a stream, so the
        // confirmation is bound to the request without it (the path, the name and the host are in the URL).
        if (exists && !(await requireConfirm(noBody(req), reply, `Replace ${target} on ${s.host} with the file you chose? The old one is gone afterwards.`))) return
        const suffix = randomBytes(6).toString('hex')
        const part = `${target}.hpx-${suffix}.part`
        let bytes = 0
        const body = req.body as NodeJS.ReadableStream
        body.on('data', (c: Buffer) => { bytes += c.length })
        try {
          await pipeline(body, s.sftp.createWriteStream(part, { flags: 'wx', mode: 0o644 }))
          if (exists) await replaceFile(s.sftp, part, target, suffix)
          else await renamePath(s.sftp, part, target)
        } catch (e) {
          await new Promise<void>(res => s.sftp.unlink(part, () => res()))
          throw e
        }
        await audit(req, 'upload', req.params.id, { path: target, size: bytes, replaced: exists })
        return { success: true, data: { path: target, size: bytes } }
      } catch (e: any) { return fail(reply, e, target) }
    })

  fastify.post<{ Params: { id: string }; Body: { path?: string } }>('/:id/mkdir', async (req, reply) => {
    let path = ''
    try {
      const s = await sftpFor(who(req), req.params.id)
      path = cleanPath(req.body?.path, s.home)
      await makeDir(s.sftp, path)
      await audit(req, 'mkdir', req.params.id, { path })
      return { success: true, data: { path } }
    } catch (e: any) { return fail(reply, e, path) }
  })

  fastify.post<{ Params: { id: string }; Body: { from?: string; to?: string } }>('/:id/rename', async (req, reply) => {
    let from = ''
    try {
      const s = await sftpFor(who(req), req.params.id)
      from = cleanPath(req.body?.from, s.home)
      const to = cleanPath(req.body?.to, s.home)
      if (to === from) return { success: true, data: { path: to } }
      if (await statPath(s.sftp, to).then(() => true, () => false)) throw new SftpRefusal(`${posix.basename(to)} already exists there.`, 409, 'exists')
      // Moving a folder moves everything in it (and whatever points at it): confirmed on the page. A file is not.
      const st = await lstatPath(s.sftp, from)
      if ((st.mode & 0o170000) === 0o040000 && !(await requireConfirm(req, reply, `Move the folder ${from} to ${to} on ${s.host}? Everything inside it moves too.`))) return
      await renamePath(s.sftp, from, to)
      await audit(req, 'rename', req.params.id, { from, to })
      return { success: true, data: { path: to } }
    } catch (e: any) { return fail(reply, e, from) }
  })

  fastify.post<{ Params: { id: string }; Body: { path?: string } }>('/:id/delete', async (req, reply) => {
    let path = ''
    try {
      const s = await sftpFor(who(req), req.params.id)
      path = cleanPath(req.body?.path, s.home)
      const refused = deleteRefusal(path, await deleteLands(s.sftp, path), s.home)
      if (refused) throw new SftpRefusal(refused)
      const st = await lstatPath(s.sftp, path)
      const isDir = (st.mode & 0o170000) === 0o040000
      if (!(await requireConfirm(req, reply, `Delete ${isDir ? 'the folder' : ''} ${path} on ${s.host}${isDir ? ' and everything inside it' : ''}? This cannot be undone.`))) return
      // Written down before anything is removed: no delete without a record.
      await auditOrThrow('deck.sftp.delete', `host:${req.params.id}`, { ...auditBy(req.session ? actorOf(req) : null), path, folder: isDir })
      const removed = await removeTree(s.sftp, path)
      return { success: true, data: { removed } }
    } catch (e: any) { return fail(reply, e, path) }
  })
}
