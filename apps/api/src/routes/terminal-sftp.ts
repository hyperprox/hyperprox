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
import exifr from 'exifr'
import {
  OFFER_DIR, NONCE, OFFER_MAX_AGE_MS, HELPER_SCRIPT, HELPER_VERSION, parseOffer, viewContentType, VIEW_HEADERS, parseRange,
  RAW_EXT, HEIC_EXT, largestEmbeddedJpeg, heicToJpeg, exifSummary,
} from '../lib/deck-file-view'
import {
  sftpFor, deleteRefusal, deleteLands, replaceFile, cleanPath, cleanName, sftpText, SftpRefusal, listDir, statPath, contentDisposition, lstatPath, renamePath, makeDir, removeTree,
} from '../lib/sftp-session'

const MAX_UPLOAD = 8 * 1024 ** 3
// A photo converted on this server (HEIC, camera RAW) is read whole into memory: capped, and at most two at a time
// across the whole API; a third gets 429 and the browser tries again shortly.
const MAX_PREVIEW = 64 * 1024 ** 2
export const MAX_DECODES = 2
let decoding = 0
// Where EXIF (and its thumbnail) lives in JPEG, HEIC, TIFF and RAW files.
const EXIF_HEAD = 2 * 1024 ** 2
// An offer file dated this far ahead of this server's clock is refused.
const OFFER_MAX_SKEW_MS = 60_000

/** Bytes `start`..`end` (inclusive) of a remote file, in memory. Callers cap the size. */
async function readBytes(sftp: any, path: string, start: number, end: number): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const c of sftp.createReadStream(path, { start, end })) parts.push(c as Buffer)
  return Buffer.concat(parts)
}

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

  // -- Viewers ----------------------------------------------------------------------------------------------------
  // The bytes of one file for an in-browser viewer: an allow-listed type (text as text/plain), a sandbox CSP, and byte
  // ranges so a video starts at once and seeks without a full download. Audited once per opening (the first range).
  fastify.get<{ Params: { id: string }; Querystring: { path?: string; text?: string } }>('/:id/view', async (req, reply) => {
    let path = ''
    try {
      const s = await sftpFor(who(req), req.params.id)
      path = cleanPath(req.query.path, s.home)
      const st = await statPath(s.sftp, path)
      if ((st.mode & 0o170000) !== 0o100000) throw new SftpRefusal('Only a file can be shown.')
      const size = Number(st.size)
      const range = parseRange(req.headers.range, size)
      if (range === 'bad') { reply.header('Content-Range', `bytes */${size}`); return reply.status(416).send() }
      const start = range ? range.start : 0, end = range ? range.end : size - 1
      if (start === 0) await audit(req, 'view', req.params.id, { path, size })
      for (const [k, v] of Object.entries(VIEW_HEADERS)) reply.header(k, v)
      reply.header('Content-Type', viewContentType(path, req.query.text === '1'))
      reply.header('Accept-Ranges', 'bytes')
      reply.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(posix.basename(path))}`)
      if (size === 0) { reply.header('Content-Length', '0'); return reply.send('') }
      reply.header('Content-Length', String(end - start + 1))
      if (range) { reply.status(206); reply.header('Content-Range', `bytes ${start}-${end}/${size}`) }
      return reply.send(s.sftp.createReadStream(path, { start, end }))
    } catch (e: any) { return fail(reply, e, path) }
  })

  // A JPEG preview of a photo the browser cannot show: HEIC/HEIF (decoded by libheif in a worker, time-capped) or
  // camera RAW (the JPEG the camera embedded; no RAW decoder runs on the file). `thumb=1` is for the gallery strip: only
  // the small thumbnail in the file's EXIF, read from its first 2 MB, never a full decode; 404 when there is none.
  fastify.get<{ Params: { id: string }; Querystring: { path?: string; thumb?: string } }>('/:id/preview', async (req, reply) => {
    let path = '', held = false
    try {
      const s = await sftpFor(who(req), req.params.id)
      path = cleanPath(req.query.path, s.home)
      const ext = posix.extname(path).slice(1).toLowerCase()
      if (!RAW_EXT.has(ext) && !HEIC_EXT.has(ext)) throw new SftpRefusal('Only HEIC and camera RAW photos get a converted preview.')
      const st = await statPath(s.sftp, path)
      if ((st.mode & 0o170000) !== 0o100000) throw new SftpRefusal('Only a file can be shown.')
      const size = Number(st.size)
      if (req.query.thumb === '1') {
        const head = size ? await readBytes(s.sftp, path, 0, Math.min(size, EXIF_HEAD) - 1) : Buffer.alloc(0)
        const t = await exifr.thumbnail(head).catch(() => undefined)
        if (!t?.length) throw new SftpRefusal('That photo carries no thumbnail.', 404, 'no_thumbnail')
        for (const [k, v] of Object.entries(VIEW_HEADERS)) reply.header(k, v)
        reply.header('Content-Type', 'image/jpeg')
        return reply.send(Buffer.from(t))
      }
      if (size > MAX_PREVIEW) throw new SftpRefusal(`That photo is over ${MAX_PREVIEW / 1024 ** 2} MB: download it instead.`, 413, 'too_large')
      if (decoding >= MAX_DECODES) { reply.header('Retry-After', '1'); throw new SftpRefusal('Other photos are being converted. Trying again shortly.', 429, 'busy') }
      decoding++; held = true
      await audit(req, 'view', req.params.id, { path, size, preview: true })
      const buf = await readBytes(s.sftp, path, 0, Math.max(0, size - 1))
      const jpeg = RAW_EXT.has(ext) ? largestEmbeddedJpeg(buf) : await heicToJpeg(buf)
      if (!jpeg) throw new SftpRefusal('That RAW file carries no preview picture. Download it to open it in your photo editor.', 422, 'no_preview')
      for (const [k, v] of Object.entries(VIEW_HEADERS)) reply.header(k, v)
      reply.header('Content-Type', 'image/jpeg')
      return reply.send(jpeg)
    } catch (e: any) {
      if (!(e instanceof SftpRefusal) && /megapixels/.test(String(e?.message))) return reply.status(413).send({ success: false, error: String(e.message), code: 'too_large' })
      if (!(e instanceof SftpRefusal) && /convert|decode|picture|too large|too long/i.test(String(e?.message))) return reply.status(422).send({ success: false, error: String(e.message), code: 'no_preview' })
      return fail(reply, e, path)
    } finally { if (held) decoding-- }
  })

  // A photo's EXIF: camera, date, size, and GPS when the file has it (the viewer hides it on request). Reads the
  // first 2 MB only, where EXIF lives in JPEG, HEIC, TIFF and RAW files.
  fastify.get<{ Params: { id: string }; Querystring: { path?: string } }>('/:id/exif', async (req, reply) => {
    let path = ''
    try {
      const s = await sftpFor(who(req), req.params.id)
      path = cleanPath(req.query.path, s.home)
      const st = await statPath(s.sftp, path)
      if ((st.mode & 0o170000) !== 0o100000) throw new SftpRefusal('Only a file has photo details.')
      const size = Number(st.size)
      const head = await readBytes(s.sftp, path, 0, Math.min(size, EXIF_HEAD) - 1)
      const x = await exifr.parse(head, { gps: true, tiff: true, exif: true, xmp: false, icc: false, iptc: false, jfif: false }).catch(() => null)
      return { success: true, data: exifSummary(x, size) }
    } catch (e: any) { return fail(reply, e, path) }
  })

  // -- "Send a file to my screen" -------------------------------------------------------------------------------------
  // The Deck saw an hpx-open sequence with this nonce. The offer file must be in the user's own ~/.cache/hpx-offers,
  // a plain file (not a link), fresh, and well formed; it is used up on the first read. Then the named file is stat'ed
  // so the prompt can show its name and size. Nothing is fetched until the person says Open or Save.
  fastify.post<{ Params: { id: string }; Body: { nonce?: string } }>('/:id/offer', async (req, reply) => {
    try {
      const nonce = String(req.body?.nonce ?? '')
      if (!NONCE.test(nonce)) throw new SftpRefusal('That request to send a file is not valid.')
      const s = await sftpFor(who(req), req.params.id)
      const at = posix.join(s.home, OFFER_DIR, nonce)
      const lst = await lstatPath(s.sftp, at).catch(() => null)
      if (!lst || (lst.mode & 0o170000) !== 0o100000 || Number(lst.size) > 4200) throw new SftpRefusal('The server did not really ask to send a file (no matching offer). Ignored.', 404, 'no_offer')
      // Written by the signed-in user (the owner of their home folder), not by someone else who could write there.
      const home = await statPath(s.sftp, s.home).catch(() => null)
      if (!home || lst.uid !== home.uid) throw new SftpRefusal('That request to send a file was not written by you. Ignored.', 403, 'foreign_offer')
      const text = (await readBytes(s.sftp, at, 0, Math.max(0, Number(lst.size) - 1))).toString('utf8')
      // Used up before it is trusted: an offer that cannot be removed could be replayed, so it is refused.
      const gone = await new Promise<boolean>(r => s.sftp.unlink(at, (e: any) => r(!e)))
      if (!gone) throw new SftpRefusal('That request to send a file could not be used up on the server. Ignored.', 409, 'offer_not_removed')
      const age = Date.now() - Number(lst.mtime) * 1000
      if (age < -OFFER_MAX_SKEW_MS) throw new SftpRefusal('That request to send a file is dated in the future. Check the server clock.', 400, 'future_offer')
      if (age > OFFER_MAX_AGE_MS) throw new SftpRefusal('That request to send a file is too old. Run the command again.', 410, 'stale_offer')
      const offer = parseOffer(text)
      if (!offer) throw new SftpRefusal('That request to send a file is not valid.')
      const st = await statPath(s.sftp, offer.path)
      if ((st.mode & 0o170000) !== 0o100000) throw new SftpRefusal(`${offer.path} is not a file.`)
      await audit(req, 'offer', req.params.id, { path: offer.path, size: Number(st.size), action: offer.action })
      return { success: true, data: { action: offer.action, path: offer.path, name: posix.basename(offer.path), size: Number(st.size) } }
    } catch (e: any) { return fail(reply, e) }
  })

  // Install hpx-open and hpx-get into ~/.local/bin of the signed-in user on the host: no root, nothing else changed.
  fastify.post<{ Params: { id: string } }>('/:id/helper', async (req, reply) => {
    try {
      const s = await sftpFor(who(req), req.params.id)
      const bin = posix.join(s.home, '.local/bin')
      for (const d of [posix.join(s.home, '.local'), bin]) await makeDir(s.sftp, d).catch(() => undefined)
      await auditOrThrow('deck.sftp.helper_install', `host:${req.params.id}`, { ...auditBy(req.session ? actorOf(req) : null), dir: bin, version: HELPER_VERSION })
      const written: string[] = []
      for (const name of ['hpx-open', 'hpx-get']) {
        const target = posix.join(bin, name)
        await new Promise<void>((res, rej) => s.sftp.writeFile(target, HELPER_SCRIPT, { mode: 0o755 }, (e: any) => (e ? rej(e) : res())))
        await new Promise<void>((res, rej) => s.sftp.chmod(target, 0o755, (e: any) => (e ? rej(e) : res())))
        written.push(target)
      }
      return { success: true, data: { dir: bin, files: written, version: HELPER_VERSION } }
    } catch (e: any) { return fail(reply, e) }
  })
}
