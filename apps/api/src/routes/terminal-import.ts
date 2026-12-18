// =============================================================================
//  HyperProx — Deck import: sessions from PuTTY / Solar-PuTTY, keys from .ppk files
//
//  Admin only (POST under /api/terminal, lib/roles.ts), refused to API tokens, and audited with counts, ids, key types
//  and fingerprints only. The uploaded file, any password, passphrase or key never reaches a log, an audit row or a
//  reply. The import routes parse the file again on the server: host data sent back by the browser is not trusted.
// =============================================================================

import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { actorOf, auditBy } from '../lib/http/request-actor'
import { auditOrThrow } from '../lib/audit'
import { isTokenContext } from '../lib/auth'
import { sendFailure } from '../lib/failure'
import { loadCredentials, saveCredential } from '../lib/ssh-broker'
import { listManualHosts, saveManualHost, manualHostId, type ManualHost } from '../lib/terminal-hosts'
import { loadHostSettings, saveHostSettings, normaliseHostSettings } from '../lib/terminal-host-settings'
import { loadSessionMeta, saveSessionMeta, normaliseSessionMeta } from '../lib/terminal-session-meta'
import { isHostAddress, isNodeLoginId, terminalIdKind, terminalIdProblem } from '../lib/terminal-targets'
import { closeAllSftp } from '../lib/sftp-session'
import { parseSessionFile, convertPpk, previewPpk, PpkError, ImportError, type ImportSession } from '../lib/deck-import'

const BODY_LIMIT = 4 * 1024 * 1024
const FILE_MAX = 1024 * 1024
const ITEMS_MAX = 20
const LIMITS = { bodyLimit: BODY_LIMIT, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }

class BadRequest extends Error {
  constructor(message: string, public code: string, public index?: number) { super(message) }
}

function bytesOf(content: unknown, what = 'The file'): Buffer {
  if (typeof content !== 'string' || !content) throw new BadRequest(`${what} is missing.`, 'no-file')
  if (content.length > Math.ceil(FILE_MAX / 3) * 4 + 4) throw new BadRequest(`${what} is too big (1 MB at most).`, 'too-big')
  const buf = Buffer.from(content, 'base64')
  if (!buf.length) throw new BadRequest(`${what} is empty.`, 'no-file')
  return buf
}

function fail(reply: FastifyReply, e: any) {
  if (e instanceof BadRequest) return reply.status(400).send({ success: false, error: e.message, code: e.code, ...(e.index !== undefined ? { index: e.index } : {}) })
  if (e instanceof ImportError || e instanceof PpkError) return reply.status(400).send({ success: false, error: e.message, code: e.code })
  return sendFailure(reply.request, reply, e)
}

const tokenRefused = (reply: FastifyReply) => reply.status(403).send({ success: false, error: 'An API token cannot import sessions or keys.', code: 'token_forbidden' })

const optString = (v: unknown) => (typeof v === 'string' && v ? v : undefined)

function withExisting(sessions: ImportSession[], manual: ManualHost[]): ImportSession[] {
  return sessions.map(s => {
    const id = manualHostId(s.name)
    const hit = manual.find(m => m.id === id) ?? manual.find(m => m.address.toLowerCase() === s.host.toLowerCase() && m.port === s.port)
    return hit ? { ...s, existing: { id: hit.id, name: hit.name } } : s
  })
}

export const terminalImportRoutes: FastifyPluginAsync = async (fastify) => {
  // -- Sessions ------------------------------------------------------------------------------------------------------
  fastify.post<{ Body: { fileName?: string; content?: string; password?: string } }>('/sessions/preview', LIMITS, async (req, reply) => {
    if (isTokenContext()) return tokenRefused(reply)
    try {
      const b = req.body ?? {}
      const parsed = parseSessionFile(bytesOf(b.content), optString(b.fileName), optString(b.password))
      const sessions = withExisting(parsed.sessions, await listManualHosts())
      await auditOrThrow('deck.import.sessions.preview', 'deck:import', {
        ...auditBy(req.session ? actorOf(req) : null), format: parsed.format, sessionCount: sessions.length,
        skippedCount: parsed.skipped.length, existingCount: sessions.filter(s => s.existing).length,
      })
      return { success: true, data: { format: parsed.format, sessions, skipped: parsed.skipped, notes: parsed.notes } }
    } catch (e: any) { return fail(reply, e) }
  })

  fastify.post<{ Body: { fileName?: string; content?: string; password?: string; keys?: unknown } }>('/sessions', LIMITS, async (req, reply) => {
    if (isTokenContext()) return tokenRefused(reply)
    try {
      const b = req.body ?? {}
      if (!Array.isArray(b.keys) || !b.keys.length) throw new BadRequest('Pick at least one session to import.', 'nothing-picked')
      const picked = [...new Set(b.keys.filter((k): k is string => typeof k === 'string'))].slice(0, 1000)
      const parsed = parseSessionFile(bytesOf(b.content), optString(b.fileName), optString(b.password))
      const sessions = withExisting(parsed.sessions, await listManualHosts())
      const byKey = new Map(sessions.map(s => [s.key, s]))
      const imported: Array<{ key: string; id: string; name: string; folder?: string }> = []
      const skipped: Array<{ key: string; reason: string }> = []
      const toSave: Array<{ s: ImportSession; id: string; name: string }> = []
      for (const key of picked) {
        const s = byKey.get(key)
        if (!s) { skipped.push({ key, reason: 'That session is not in the file.' }); continue }
        if (!isHostAddress(s.host)) { skipped.push({ key, reason: 'The address is not an IP address or host name.' }); continue }
        const name = s.existing?.name ?? s.name
        const id = s.existing?.id ?? manualHostId(name)
        if (!terminalIdKind(id) || toSave.some(t => t.id === id)) { skipped.push({ key, reason: 'Another picked session has the same name.' }); continue }
        toSave.push({ s, id, name })
      }
      await auditOrThrow('deck.import.sessions', 'deck:import', {
        ...auditBy(req.session ? actorOf(req) : null), format: parsed.format, importedCount: toSave.length,
        skippedCount: skipped.length, hostIds: toSave.map(t => t.id),
      })
      const email = String(req.session?.email ?? '')
      const meta = await loadSessionMeta(email)
      for (const { s, id, name } of toSave) {
        await saveManualHost({ name, address: s.host, port: s.port })
        const current = await loadHostSettings(id)
        const merged = normaliseHostSettings({ ...current, ...(s.user ? { username: s.user } : {}), ...(s.charset ? { charset: s.charset } : {}) }, id)
        await saveHostSettings(id, merged)
        if (s.folder) meta.folders[id] = s.folder
        imported.push({ key: s.key, id, name, ...(s.folder ? { folder: s.folder } : {}) })
      }
      if (toSave.some(t => t.s.folder)) await saveSessionMeta(email, normaliseSessionMeta(meta))
      closeAllSftp()
      return { success: true, data: { imported, skipped } }
    } catch (e: any) { return fail(reply, e) }
  })

  // -- Keys ----------------------------------------------------------------------------------------------------------
  fastify.post<{ Body: { files?: unknown } }>('/keys/preview', LIMITS, async (req, reply) => {
    if (isTokenContext()) return tokenRefused(reply)
    try {
      const files = req.body?.files
      if (!Array.isArray(files) || !files.length) throw new BadRequest('Choose at least one key file.', 'no-file')
      if (files.length > ITEMS_MAX) throw new BadRequest(`At most ${ITEMS_MAX} key files at once.`, 'too-many')
      const keys: any[] = [], errors: any[] = []
      files.forEach((f: any, index: number) => {
        const name = typeof f?.name === 'string' ? f.name.slice(0, 200) : `key ${index + 1}`
        try { keys.push({ index, name, ...previewPpk(bytesOf(f?.content, 'The key file')) }) }
        catch (e: any) {
          if (e instanceof PpkError || e instanceof BadRequest) errors.push({ index, name, error: e.message, code: e.code })
          else throw e
        }
      })
      await auditOrThrow('deck.import.keys.preview', 'deck:import', {
        ...auditBy(req.session ? actorOf(req) : null), fileCount: files.length, errorCount: errors.length,
        keyTypes: keys.map(k => k.type), fingerprints: keys.map(k => k.fingerprint),
      })
      return { success: true, data: { keys, errors } }
    } catch (e: any) { return fail(reply, e) }
  })

  fastify.post<{ Body: { items?: unknown } }>('/keys', LIMITS, async (req, reply) => {
    if (isTokenContext()) return tokenRefused(reply)
    try {
      const items = req.body?.items
      if (!Array.isArray(items) || !items.length) throw new BadRequest('Choose at least one key to import.', 'no-file')
      if (items.length > ITEMS_MAX) throw new BadRequest(`At most ${ITEMS_MAX} keys at once.`, 'too-many')

      // Everything is checked and converted before anything is saved: one bad item saves nothing.
      const manual = await listManualHosts()
      const plans: Array<{ index: number; hostIds: string[]; username: string; port: number; key: Awaited<ReturnType<typeof convertPpk>> }> = []
      for (let index = 0; index < items.length; index++) {
        const it = items[index] ?? {}
        const hostIds = Array.isArray(it.hostIds) ? [...new Set(it.hostIds.filter((h: unknown): h is string => typeof h === 'string'))] as string[] : []
        if (!hostIds.length) throw new BadRequest('Pick at least one host for each key.', 'no-host', index)
        for (const h of hostIds) {
          const problem = terminalIdProblem(h)
          if (problem) {
            if (isNodeLoginId(h)) return reply.status(403).send({ success: false, error: problem, code: 'node-login', index })
            throw new BadRequest(problem, 'bad-host', index)
          }
        }
        let key
        try { key = await convertPpk(bytesOf(it.content, 'The key file'), optString(it.passphrase)) }
        catch (e: any) {
          if (e instanceof PpkError || e instanceof BadRequest) throw new BadRequest(e.message, e.code, index)
          throw e
        }
        const first = hostIds[0]
        const settings = await loadHostSettings(first)
        const typed = typeof it.username === 'string' ? it.username.trim() : ''
        if (typed && !/^[a-z_][a-z0-9_.-]{0,63}$/i.test(typed)) throw new BadRequest('That user name is not valid.', 'bad-username', index)
        const own = await loadCredentials(first).catch(() => [])
        const username = typed || settings.username || own[0]?.username || ''
        if (!username) throw new BadRequest(`Enter the user name to sign in to ${first} with.`, 'username-required', index)
        const port = settings.port ?? manual.find(m => m.id === first)?.port ?? own[0]?.port ?? 22
        plans.push({ index, hostIds, username, port, key })
      }

      await auditOrThrow('deck.import.keys', 'deck:import', {
        ...auditBy(req.session ? actorOf(req) : null), keyCount: plans.length,
        keyTypes: plans.map(p => p.key.type), fingerprints: plans.map(p => p.key.fingerprint),
        hostIds: [...new Set(plans.flatMap(p => p.hostIds))],
      })
      const saved = []
      for (const p of plans) {
        const [first, ...others] = p.hostIds
        await saveCredential(first, { username: p.username, port: p.port, privateKey: p.key.openssh })
        for (const h of others) {
          const current = await loadHostSettings(h)
          await saveHostSettings(h, normaliseHostSettings({ ...current, keyFrom: first }, h))
        }
        saved.push({ index: p.index, type: p.key.type, comment: p.key.comment, fingerprint: p.key.fingerprint, hostIds: p.hostIds })
      }
      closeAllSftp()
      return { success: true, data: { saved } }
    } catch (e: any) { return fail(reply, e) }
  })
}
