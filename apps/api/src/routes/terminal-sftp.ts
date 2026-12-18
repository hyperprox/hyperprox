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
import { PassThrough, Transform } from 'node:stream'
import { validateHeaderValue } from 'node:http'
import { actorOf, auditBy } from '../lib/http/request-actor'
import { auditCredentialUse, auditOrThrow } from '../lib/audit'
import { requireConfirm } from '../lib/confirm'
import exifr from 'exifr'
import {
  OFFER_DIR, NONCE, OFFER_MAX_AGE_MS, HELPER_SCRIPT, HELPER_VERSION, HELPER_NAMES, parseOffer, viewContentType, VIEW_HEADERS, parseRange,
  RAW_EXT, HEIC_EXT, largestEmbeddedJpeg, heicToJpeg, exifSummary, helperDir, withPathLine, helperCheck, helperFound, helperProbe, parseHelperProbe, HELPER_COMMAND, HELPER_ALIASES, aliasScript, type HelperAlias, helperVersionOf, pathLine, PATH_TAG,
} from '../lib/deck-file-view'
import { loadHelperNever, setHelperNever } from '../lib/deck-helper-prefs'
import { loadEditable, saveEditable, EditConflict, inodeByStat, type EditIdentity, type Encoding, type Eol } from '../lib/deck-file-edit'
import { loadHostSettings } from '../lib/terminal-host-settings'
import {
  sftpFor, deleteRefusal, deleteLands, replaceFile, cleanPath, cleanName, sftpText, SftpRefusal, listDir, statPath, contentDisposition, lstatPath, renamePath, makeDir, removeTree,
} from '../lib/sftp-session'
import { sftpReadStream, sftpWriteStream } from '../lib/sftp-transfer'
import { parseSearch, searchWithFind, searchWithSftp, NoShell, type SearchHit, type SearchEnd } from '../lib/deck-file-search'
import { MissLimiter } from '../lib/plex-art'

export const MAX_UPLOAD = 8 * 1024 ** 3
let maxUpload = MAX_UPLOAD
/** Test hook: a smaller upload cap. No argument puts the real one back. */
export function setMaxUploadForTest(bytes?: number): void { maxUpload = bytes ?? MAX_UPLOAD }

/**
 * Counts the bytes of an upload as they pass and fails the stream past `max`. The body is a raw stream (no parser
 * reads it), so Fastify's bodyLimit never sees it: this is the cap, whatever Content-Length said.
 */
export function uploadCap(max: number, onBytes: (n: number) => void = () => {}): Transform {
  let bytes = 0
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      bytes += chunk.length
      onBytes(bytes)
      if (bytes > max) return done(new SftpRefusal(`The file is larger than HyperProx accepts (${Math.round(max / 1024 ** 2)} MiB at most).`, 413, 'too_large'))
      done(null, chunk)
    },
  })
}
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

/** Searches a person may start in a minute, across all hosts. */
export const SEARCHES_PER_MINUTE = 20
let searchLimiter = new MissLimiter(SEARCHES_PER_MINUTE)
/** Test hook: a fresh limit (many searches in one test file). */
export function resetSearchLimiterForTest(perMinute = SEARCHES_PER_MINUTE): void { searchLimiter = new MissLimiter(perMinute) }

export const terminalSftpRoutes: FastifyPluginAsync = async (fastify) => {
  const searches = new Map<string, AbortController>()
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

  // -- Search ------------------------------------------------------------------------------------------------------
  // Recursive, from a folder, by name (fragment or wildcard), optionally by text inside, type, size and age. find runs on
  // the host over the held connection; results stream back as one JSON object per line, then a last line that says how
  // it ended. Closing the request (the Stop button) stops it on the host. Audited once per search, rate-limited per
  // person, and one search at a time per person and host: a new one stops the one before.
  fastify.get<{ Params: { id: string }; Querystring: Record<string, string | undefined> }>('/:id/search', async (req, reply) => {
    let path = ''
    try {
      if (!searchLimiter.allow(who(req))) throw new SftpRefusal('Too many searches in a minute. Wait a moment and try again.', 429, 'rate_limited')
      const s = await sftpFor(who(req), req.params.id)
      path = cleanPath(req.query.path, s.home)
      const q = parseSearch(req.query, path)
      const st = await statPath(s.sftp, path)
      if ((st.mode & 0o170000) !== 0o040000) throw new SftpRefusal('Search starts from a folder.')
      // The text itself is not written down (it may be a secret someone is hunting for); its length is.
      await audit(req, 'search', req.params.id, {
        path, name: q.name, ...(q.text !== undefined ? { textLength: q.text.length } : {}), ...(q.type ? { type: q.type } : {}),
        ...(q.largerThan !== undefined ? { largerThan: q.largerThan } : {}), ...(q.withinMinutes !== undefined ? { withinMinutes: q.withinMinutes } : {}),
        oneFs: q.oneFs, system: q.system,
      })
      const key = `${who(req)}\u0000${req.params.id}`
      searches.get(key)?.abort()
      const ac = new AbortController()
      searches.set(key, ac)
      // The response closing (finished, or the browser stopped or went away) stops the search on the host.
      reply.raw.on('close', () => ac.abort())
      const out = new PassThrough()
      reply.header('Content-Type', 'application/x-ndjson; charset=utf-8')
      reply.header('Cache-Control', 'no-store')
      reply.header('X-Accel-Buffering', 'no')
      reply.send(out)
      const line = (o: unknown) => { if (!out.destroyed) out.write(`${JSON.stringify(o)}\n`) }
      const onHit = (h: SearchHit) => line({ hit: h })
      void (async () => {
        let end: SearchEnd | null = null
        try {
          if (s.exec) {
            try { end = await searchWithFind(s.exec, q, { signal: ac.signal, onHit }) }
            catch (e) { if (!(e instanceof NoShell)) throw e }
          }
          if (!end) end = await searchWithSftp(s.sftp, q, { signal: ac.signal, onHit })
          line({ end: { ...end, root: path } })
        } catch (e: any) {
          line({ error: e instanceof SftpRefusal ? e.message : sftpText(e, path), code: e?.code })
        } finally {
          if (searches.get(key) === ac) searches.delete(key)
          out.end()
        }
      })()
      return reply
    } catch (e: any) { return fail(reply, e, path) }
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
      // Resume: a byte range is honoured when the file is still the one the download started on (If-Range names its
      // ETag or date; without If-Range the range is taken as asked, as curl -C does).
      const size = Number(st.size)
      const mtime = Number(st.mtime ?? 0)
      const etag = `"${size.toString(16)}-${mtime.toString(16)}"`
      const lastModified = new Date(mtime * 1000).toUTCString()
      const ifRange = req.headers['if-range']
      const rangeHeader = ifRange && ifRange !== etag && ifRange !== lastModified ? undefined : req.headers.range
      const range = size > 0 ? parseRange(rangeHeader, size) : null
      if (range === 'bad') { reply.header('Content-Range', `bytes */${size}`); return reply.status(416).send() }
      await audit(req, 'download', req.params.id, { path, size: st.size, ...(range ? { range: `${range.start}-${range.end}` } : {}) })
      reply.header('Content-Type', 'application/octet-stream')
      reply.header('Content-Disposition', disposition)
      reply.header('X-Content-Type-Options', 'nosniff')
      reply.header('Accept-Ranges', 'bytes')
      reply.header('ETag', etag)
      reply.header('Last-Modified', lastModified)
      // Streamed as it arrives: a proxy in front (nginx) must not hold it back to buffer.
      reply.header('X-Accel-Buffering', 'no')
      if (size === 0) { reply.header('Content-Length', '0'); return reply.send('') }
      const start = range ? range.start : 0, end = range ? range.end : size - 1
      reply.header('Content-Length', String(end - start + 1))
      if (range) { reply.status(206); reply.header('Content-Range', `bytes ${start}-${end}/${size}`) }
      return reply.send(sftpReadStream(s.sftp, path, { start, end }))
    } catch (e: any) { return fail(reply, e, path) }
  })

  fastify.post<{ Params: { id: string }; Querystring: { dir?: string; name?: string; overwrite?: string } }>(
    '/:id/upload', { bodyLimit: MAX_UPLOAD }, async (req, reply) => {
      let target = ''
      try {
        if (!req.body || typeof (req.body as any).pipe !== 'function') throw new SftpRefusal('Send the file as the request body.')
        const declared = Number(req.headers['content-length'])
        if (Number.isFinite(declared) && declared > maxUpload) throw new SftpRefusal(`The file is larger than HyperProx accepts (${Math.round(maxUpload / 1024 ** 2)} MiB at most).`, 413, 'too_large')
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
        try {
          await pipeline(body, uploadCap(maxUpload, n => { bytes = n }), sftpWriteStream(s.sftp, part, { flags: 'wx', mode: 0o644 }))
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
      reply.header('X-Accel-Buffering', 'no')
      return reply.send(sftpReadStream(s.sftp, path, { start, end }))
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

  // -- Edit a text file ---------------------------------------------------------------------------------------------
  // Open: the text, with the file's own character set, line endings and BOM, and what the page must send back (size,
  // mtime, checksum) so a save can tell the file changed. Save: a temp file beside it, then a rename; mode and owner
  // kept. Only the person's Save click reaches this: an hpx edit offer never saves. Every open and save is audited.
  // Where each opened file really led is kept here, on the server, under a random token the page sends back with Save.
  const hostCharset = async (id: string) => (await loadHostSettings(id).catch(() => ({} as { charset?: string }))).charset
  const opened = new Map<string, { who: string; id: string; path: string; identity: EditIdentity; until: number }>()
  const OPEN_TTL_MS = 12 * 3600_000, OPEN_MAX = 1000
  const remember = (token: string, v: { who: string; id: string; path: string; identity: EditIdentity }) => {
    const now = Date.now()
    for (const [k, o] of opened) if (o.until < now) opened.delete(k)
    while (opened.size >= OPEN_MAX) opened.delete(opened.keys().next().value as string)
    opened.set(token, { ...v, until: now + OPEN_TTL_MS })
  }
  const EDIT_LIMIT = { rateLimit: { max: 60, timeWindow: '1 minute' } }
  fastify.get<{ Params: { id: string }; Querystring: { path?: string } }>('/:id/edit', { config: EDIT_LIMIT }, async (req, reply) => {
    let path = ''
    try {
      const s = await sftpFor(who(req), req.params.id)
      path = cleanPath(req.query.path, s.home)
      const { identity, ...d } = await loadEditable(s.sftp, path, { charset: await hostCharset(req.params.id), inodeOf: s.run ? inodeByStat(s.run) : undefined })
      await audit(req, 'edit_open', req.params.id, { path, host: s.host, size: d.base.size })
      const editToken = randomBytes(18).toString('base64url')
      remember(editToken, { who: who(req), id: req.params.id, path, identity })
      reply.header('Cache-Control', 'private, no-store')
      return { success: true, data: { ...d, editToken } }
    } catch (e: any) { return fail(reply, e, path) }
  })

  fastify.post<{ Params: { id: string }; Body: { path?: string; text?: unknown; encoding?: string; eol?: string; bom?: unknown; base?: { size?: unknown; mtime?: unknown; hash?: unknown }; overwrite?: unknown; editToken?: unknown } }>(
    '/:id/edit', { bodyLimit: 8 * 1024 ** 2, config: EDIT_LIMIT }, async (req, reply) => {
      let path = ''
      try {
        const b = req.body ?? {}
        if (typeof b.text !== 'string' || !b.base || typeof b.base.size !== 'number' || typeof b.base.mtime !== 'number') throw new SftpRefusal('That save request is not valid.')
        if (b.eol !== 'crlf' && b.eol !== 'lf') throw new SftpRefusal('That save request is not valid.')
        const s = await sftpFor(who(req), req.params.id)
        path = cleanPath(b.path, s.home)
        // The character set is the host's setting, not whatever the page says: only utf-8 or that setting is accepted.
        const charset = await hostCharset(req.params.id)
        const encoding: Encoding | null = b.encoding === 'utf-8' ? 'utf-8' : (charset && charset !== 'UTF-8' && b.encoding === charset ? (charset as Encoding) : null)
        if (!encoding) throw new SftpRefusal('That save request is not valid.')
        const token = typeof b.editToken === 'string' ? b.editToken : ''
        const o = opened.get(token)
        if (!o || o.until < Date.now() || o.who !== who(req) || o.id !== req.params.id || o.path !== path) {
          throw new SftpRefusal('This editor is no longer linked to an open of that file (it expired, or the server restarted). Copy your text, open the file again and paste it. Nothing was saved.', 409, 'reopen')
        }
        const { identity, ...saved } = await saveEditable(s.sftp, path, {
          text: b.text, encoding, eol: b.eol as Eol, bom: b.bom === true, overwrite: b.overwrite === true, identity: o.identity,
          base: { size: b.base.size, mtime: b.base.mtime, hash: typeof b.base.hash === 'string' ? b.base.hash : '' },
        }, {
          inodeOf: s.run ? inodeByStat(s.run) : undefined,
          beforeCommit: info => auditOrThrow('deck.sftp.edit_save', `host:${req.params.id}`, { ...auditBy(req.session ? actorOf(req) : null), path: info.path, host: s.host, size: info.size, overwrite: info.overwrite }),
        })
        o.identity = identity; o.until = Date.now() + OPEN_TTL_MS
        return { success: true, data: saved }
      } catch (e: any) {
        if (e instanceof EditConflict) return reply.status(409).send({ success: false, error: e.message, code: 'changed', current: e.current })
        return fail(reply, e, path)
      }
    })

  // -- "Send a file to my screen" -------------------------------------------------------------------------------------
  // The Deck saw an hpx open sequence with this nonce. The offer file must be in the user's own ~/.cache/hpx-offers,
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

  // -- The file helper (hpx) ------------------------------------------------------------------------------------------
  // Installed only when the person clicks Install. Root's copy goes in /usr/local/bin, which root's shells always have;
  // anyone else's in ~/.local/bin, with that folder put on PATH in ~/.profile and ~/.bashrc (one guarded line) when a
  // login shell does not already look there. Success is reported only once a login shell really finds it.
  const MAX_RC = 1024 ** 2
  const readText = async (sftp: any, path: string, cap: number): Promise<string | null> => {
    const st = await statPath(sftp, path).catch(() => null)
    if (!st) return null
    if ((st.mode & 0o170000) !== 0o100000 || Number(st.size) > cap) throw new SftpRefusal(`${path} is not a file HyperProx will change.`, 409, 'not_changed')
    return Number(st.size) ? (await readBytes(sftp, path, 0, Number(st.size) - 1)).toString('utf8') : ''
  }
  const writeText = (sftp: any, path: string, text: string, mode: number) =>
    new Promise<void>((res, rej) => sftp.writeFile(path, text, { mode }, (e: any) => (e ? rej(e) : res())))
  /** Where a login shell finds `name` now; undefined when it cannot be asked (no command channel). */
  const lookup = async (s: Awaited<ReturnType<typeof sftpFor>>, name: string = HELPER_COMMAND): Promise<string | null | undefined> => {
    if (!s.run) return undefined
    try { return helperFound((await s.run(helperCheck(name))).output, name) } catch { return undefined }
  }
  /**
   * Where the helper stands. When the host can run a command, one login-shell lookup (helperProbe) says where the
   * person's shells really find hpx and the dashed names, and each copy found is read for its version stamp; this is
   * the answer whatever put the folder on PATH. Someone else's hpx (no HyperProx mark) is never counted: the dashed
   * names are then the helper. The version is the lowest of our copies the shell finds, so one stale name still gets
   * updated. Without a command channel the files in the folder this login's shells use are read instead.
   * `ours` is true when what is installed carries our mark: only then is it updated without asking.
   */
  const helperState = async (s: Awaited<ReturnType<typeof sftpFor>>) => {
    const dir = helperDir(s.user, s.home)
    const local = posix.join(s.home, '.local/bin')
    const ours = async (path: string) => { const t = await readText(s.sftp, path, 64 * 1024).catch(() => null); return t == null ? 0 : helperVersionOf(t) }
    const legacyCopy = async () => dir !== local && (await ours(posix.join(local, 'hpx-open'))) > 0
    const probe = s.run ? await s.run(helperProbe()).then(r => parseHelperProbe(r.output), () => null) : null
    if (probe) {
      const v: Record<string, number> = {}
      for (const name of HELPER_NAMES) v[name] = probe[name] ? await ours(posix.join(probe[name]!, name)) : 0
      const clash = probe[HELPER_COMMAND] != null && v[HELPER_COMMAND] === 0
      const main = probe[HELPER_COMMAND] != null && !clash ? HELPER_COMMAND : 'hpx-open'
      const names = main === HELPER_COMMAND ? HELPER_NAMES : Object.keys(HELPER_ALIASES)
      const installed = v[main] > 0
      const version = installed ? Math.min(...names.filter(n => v[n] > 0).map(n => v[n])) : 0
      // Ours in the folder but not found by a login shell: "command not found" today.
      const unseen = !installed && ((await ours(posix.join(dir, HELPER_COMMAND))) > 0 || (await ours(posix.join(dir, 'hpx-open'))) > 0)
      return {
        dir, found: installed ? probe[main] : null, installed, version, current: installed && version >= HELPER_VERSION,
        ours: installed, clash, legacy: !installed && (unseen || await legacyCopy()), probed: true, user: s.user,
      }
    }
    const version = await ours(posix.join(dir, 'hpx-open'))
    const onPath = dir !== local || (((await readText(s.sftp, posix.join(s.home, '.profile'), MAX_RC).catch(() => null)) ?? '').includes(PATH_TAG))
    const legacy = version === 0 && await legacyCopy()
    const installed = version > 0 && onPath
    return { dir, found: installed ? dir : null, installed, version, current: installed && version >= HELPER_VERSION, ours: installed, clash: false, legacy: legacy || (version > 0 && !onPath), probed: false, user: s.user }
  }

  // Is the helper there, current, and found by a login shell? And did this person say "Never" for this host?
  fastify.get<{ Params: { id: string } }>('/:id/helper', async (req, reply) => {
    try {
      const never = (await loadHelperNever(who(req))).includes(req.params.id)
      if (never) return { success: true, data: { choice: 'never' } }
      const s = await sftpFor(who(req), req.params.id)
      return { success: true, data: { choice: null, ...(await helperState(s)) } }
    } catch (e: any) { return fail(reply, e) }
  })

  // The answer to "Enable hpx on this host?": Not now (written down only), Never (kept), or ask again. Audited.
  fastify.post<{ Params: { id: string }; Body: { choice?: string } }>('/:id/helper-choice', async (req, reply) => {
    try {
      const choice = String(req.body?.choice ?? '')
      if (!['never', 'later', 'ask'].includes(choice)) throw new SftpRefusal('Choose never, later or ask.')
      await audit(req, 'helper_choice', req.params.id, { choice })
      if (choice !== 'later') await setHelperNever(who(req), req.params.id, choice === 'never')
      return { success: true, data: { choice } }
    } catch (e: any) { return fail(reply, e) }
  })

  // Body { update: true }: the Deck's quiet update of an older copy of ours, found when a pane connected. It goes ahead
  // only when the host still has an older HyperProx hpx (never a first install, never over anyone else's), and then
  // through every check below, audited the same way.
  fastify.post<{ Params: { id: string }; Body: { update?: boolean } }>('/:id/helper', async (req, reply) => {
    try {
      const s = await sftpFor(who(req), req.params.id)
      const update = req.body?.update === true
      if (update) {
        const st = await helperState(s)
        if (!st.installed || !st.ours || st.current) throw new SftpRefusal('There is no older HyperProx hpx on this host to update. Nothing was changed.', 409, 'not_needed')
      }
      const dir = helperDir(s.user, s.home)
      const local = posix.join(s.home, '.local/bin')
      // Never over someone else's program of the same name: only a missing file, or a plain file that is ours, is written.
      // 'missing', 'ours', or 'theirs' (anything else: a link, a folder, too big to read, or no HyperProx mark).
      const whose = async (at: string): Promise<'missing' | 'ours' | 'theirs'> => {
        const lst = await lstatPath(s.sftp, at).catch((e: any) => (e?.code === 2 ? null : 'theirs' as const))
        if (lst === 'theirs') return 'theirs'
        if (!lst) return 'missing'
        if ((lst.mode & 0o170000) !== 0o100000) return 'theirs'
        const text = await readText(s.sftp, at, 64 * 1024).catch(() => null)
        return text && helperVersionOf(text) > 0 ? 'ours' : 'theirs'
      }
      // Another program called hpx (here, or wherever a login shell finds one) is left alone: the older names are then
      // installed as the full helper instead, and the person is told once.
      let clash: string | null = null
      const target = posix.join(dir, HELPER_COMMAND)
      if (await whose(target) === 'theirs') clash = target
      else {
        const other = await lookup(s)
        const at = other ? posix.join(other, HELPER_COMMAND) : null
        if (at && at !== target && await whose(at) === 'theirs') clash = at
      }
      const names = clash ? Object.keys(HELPER_ALIASES) : HELPER_NAMES
      for (const name of names) {
        const at = posix.join(dir, name)
        if (await whose(at) === 'theirs') throw new SftpRefusal(`${at} is already there and is not HyperProx's. Nothing was changed.`, 409, 'not_ours')
      }
      for (const d of dir === local ? [posix.join(s.home, '.local'), dir] : [dir]) await makeDir(s.sftp, d).catch(() => undefined)
      await auditOrThrow('deck.sftp.helper_install', `host:${req.params.id}`, { ...auditBy(req.session ? actorOf(req) : null), dir, user: s.user, version: HELPER_VERSION, ...(update ? { update: true } : {}) })
      const written: string[] = []
      for (const name of names) {
        const at = posix.join(dir, name)
        await writeText(s.sftp, at, name === HELPER_COMMAND || clash ? HELPER_SCRIPT : aliasScript(name as HelperAlias), 0o755)
        await new Promise<void>((res, rej) => s.sftp.chmod(at, 0o755, (e: any) => (e ? rej(e) : res())))
        written.push(at)
      }
      // An earlier version went in ~/.local/bin even for root, where root's shells never look: those copies (only ours) go.
      const removed: string[] = []
      if (dir !== local) {
        for (const name of HELPER_NAMES) {
          const old = posix.join(local, name)
          const text = await readText(s.sftp, old, 64 * 1024).catch(() => null)
          if (text && helperVersionOf(text) > 0 && await new Promise<boolean>(r => s.sftp.unlink(old, (e: any) => r(!e)))) removed.push(old)
        }
      }
      // Check with a login shell; when it does not find this copy, put the folder on PATH and check again.
      const cmd = clash ? 'hpx-open' : HELPER_COMMAND
      let found = await lookup(s, cmd)
      const profiles: string[] = []
      if (found !== undefined && found !== dir) {
        const edits: Array<{ path: string; next: string; mode: number }> = []
        for (const f of ['.profile', '.bashrc']) {
          const path = posix.join(s.home, f)
          const lst = await lstatPath(s.sftp, path).catch(() => null)
          if (lst && (lst.mode & 0o170000) !== 0o100000) continue // a link or anything but a plain file: left alone
          if (!lst && f === '.bashrc') continue
          let text: string | null
          try { text = lst ? await readText(s.sftp, path, MAX_RC) : '' } catch { continue } // huge: left alone
          const next = withPathLine(text ?? '', dir)
          if (next != null) edits.push({ path, next, mode: lst ? lst.mode & 0o7777 : 0o644 })
        }
        if (edits.length) {
          // Written down before anything changes; each file is written whole beside the old one and swapped in.
          await auditOrThrow('deck.sftp.helper_path', `host:${req.params.id}`, { ...auditBy(req.session ? actorOf(req) : null), dir, files: edits.map(e => e.path) })
          for (const e of edits) {
            const suffix = randomBytes(6).toString('hex'), part = `${e.path}.hpx-${suffix}.part`
            try {
              await writeText(s.sftp, part, e.next, e.mode)
              if (await lstatPath(s.sftp, e.path).then(() => true, () => false)) await replaceFile(s.sftp, part, e.path, suffix)
              else await renamePath(s.sftp, part, e.path)
            } catch (err) { await new Promise<void>(r => s.sftp.unlink(part, () => r())); throw err }
            profiles.push(e.path)
          }
        }
        found = await lookup(s, cmd)
      }
      const verified = found === undefined ? null : found === dir
      const here = `export PATH="${dir}:$PATH"`
      pathLine(dir) // validates the folder before it is shown as a command
      const note = clash ? `Another program called hpx is already at ${clash}, so it was left alone: on this host the commands are hpx-open, hpx-edit and hpx-get. ` : ''
      const words = note + (verified === false
        ? `${cmd} was installed in ${dir}, but a login shell on ${s.host} ${found ? `finds another ${cmd} first (${found})` : 'does not find it'}. Run this in the shell: ${here}`
        : profiles.length
          ? `${cmd} is installed in ${dir} and new shells find it. In a shell that is already open, run: ${here}`
          : `${cmd} is installed in ${dir}. Try: ${clash ? 'hpx-open' : 'hpx open'} report.pdf`)
      return { success: true, data: { dir, files: written, version: HELPER_VERSION, verified, found: found ?? null, profiles, removed, words, clash, ...(verified === false || profiles.length ? { command: here } : {}) } }
    } catch (e: any) { return fail(reply, e) }
  })
}
