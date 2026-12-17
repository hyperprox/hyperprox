// =============================================================================
//  HyperProx — SFTP for the Deck
//
//  A file panel beside the terminal. It signs in exactly as the terminal does: the same saved login (key before
//  password, read from the vault on the server), the same address worked out from the host's id and never taken from
//  the browser, and the same host key pin. The browser never sees a credential.
//
//  One SSH connection per person and host is kept for a short while so browsing a folder is not a handshake each
//  time. It is closed when idle, when the session that opened it ends, when the vault locks, and (by the Terminal
//  routes calling closeAllSftp) when a saved login, a host's settings or a pinned host key is saved, removed or re-pinned.
// =============================================================================

import type { SFTPWrapper, FileEntry } from 'ssh2'
import type { Client } from 'ssh2'
import { posix } from 'node:path'
import { connect, isAuthRefusal, HostKeyChangedError, JumpError } from './ssh-broker'
import { loadHostSettings, loginsFor, resolveJump } from './terminal-host-settings'
import { onSessionEnd, currentContext } from './auth'
import { onLock } from './vault/state'
import { resolveTerminalTarget, terminalIdProblem, terminalTargetDeps } from './terminal-targets'

export class SftpRefusal extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) { super(message); this.name = 'SftpRefusal' }
}

export interface Entry { name: string; kind: 'dir' | 'file' | 'link' | 'other'; size: number; mtime: number; mode: number }

interface Live { sftp: SFTPWrapper; client: Client; home: string; sid: string; timer: ReturnType<typeof setTimeout>; host: string }
const live = new Map<string, Live>()
const opening = new Map<string, Promise<Live>>()
export const IDLE_MS = 90_000

function drop(key: string) {
  const l = live.get(key)
  if (!l) return
  clearTimeout(l.timer)
  live.delete(key)
  try { l.client.end() } catch { /* already gone */ }
}

// A sign-out or a lock ends the held connections: files are as sensitive as a shell, and a shell ends with its session.
// A session ending closes only the connections it opened; a lock ends every session, so it closes them all.
// The next use reconnects (a second or so).
onSessionEnd(sid => { if (sid === null) closeAllSftp(); else for (const [k, l] of [...live]) if (l.sid === sid) drop(k) })
onLock(() => closeAllSftp())

/** Close everything held for one person (they signed out, or the vault locked). */
export function closeSftpFor(who: string): void {
  for (const k of [...live.keys()]) if (k.startsWith(`${who}\u0000`)) drop(k)
}

/** Close every held connection: a saved login, host settings or a pinned host key changed, or the vault locked. */
export function closeAllSftp(): void { for (const k of [...live.keys()]) drop(k) }

async function open(id: string, key: string): Promise<Live> {
  if (/^(remote|cluster)[:-]/.test(id) || id.includes(':')) throw new SftpRefusal('Files are not available on a host of a connected remote server yet.', 400, 'not_supported')
  const refused = terminalIdProblem(id)
  if (refused) throw new SftpRefusal(refused, 400)
  let creds
  const settings = await loadHostSettings(id).catch(() => ({} as Awaited<ReturnType<typeof loadHostSettings>>))
  try { creds = await loginsFor(id, settings) }
  catch (e: any) { throw new SftpRefusal(e?.name === 'VaultLockedError' ? 'HyperProx is locked. Sign in again.' : 'The saved login could not be read.', e?.name === 'VaultLockedError' ? 423 : 500) }
  if (!creds.length) throw new SftpRefusal(`No saved login for ${id}. Open its terminal and save one first.`, 409, 'no_login')
  let target
  try { target = await resolveTerminalTarget(id, settings.port ?? creds[0].port, terminalTargetDeps()) }
  catch (e: any) { throw new SftpRefusal(e.message, 400) }

  let jump
  if (settings.jump) { try { jump = await resolveJump(settings.jump) } catch (e: any) { throw new SftpRefusal(e?.message ?? 'The jump host could not be prepared.', 502, 'jump') } }
  let result
  const tried: string[] = []
  for (const c of creds) {
    try { result = await connect({ host: target.host, port: target.port, cred: c, cols: 80, rows: 24, sftp: true, ...(jump ? { jump } : {}) }); break }
    catch (e: any) {
      if (e instanceof JumpError) {
        if (e.inner instanceof HostKeyChangedError) throw new SftpRefusal(`The key the jump host ${e.host}:${e.port} offered is not the one pinned for it. Open its terminal to check the key with Proxmox before using files.`, 409, 'host_key_changed')
        throw new SftpRefusal(isAuthRefusal(e.inner) ? `The jump host ${e.host}:${e.port} refused its saved login.` : `Could not reach the jump host ${e.host}:${e.port}.`, isAuthRefusal(e.inner) ? 401 : 502, 'jump')
      }
      if (e instanceof HostKeyChangedError) throw new SftpRefusal(`The key ${target.host} offered is not the one pinned for it. Open its terminal to check the key with Proxmox before using files.`, 409, 'host_key_changed')
      if (!isAuthRefusal(e)) throw new SftpRefusal(/ECONNREFUSED/.test(String(e?.message)) ? `Nothing is accepting SSH at ${target.host}:${target.port}.` : `Could not connect to ${target.host}:${target.port}.`, 502, 'unreachable')
      tried.push(c.privateKey ? 'a saved key' : 'a saved password')
    }
  }
  if (!result?.sftp) throw new SftpRefusal(`${target.host}:${target.port} refused ${[...new Set(tried)].join(' and ')} for ${creds[0].username}.`, 401, 'refused')
  const { sftp, client } = result
  const home = await new Promise<string>(res => sftp.realpath('.', (err, p) => res(err ? '/' : p)))
  const l: Live = { sftp, client, home, sid: currentContext()?.sid ?? '', host: `${target.host}:${target.port}`, timer: setTimeout(() => drop(key), IDLE_MS) }
  client.on('close', () => { if (live.get(key) === l) { clearTimeout(l.timer); live.delete(key) } })
  client.on('error', () => drop(key))
  live.set(key, l)
  return l
}

/** Test hook: serve this instead of opening a connection (an in-memory SFTP). */
let fakeOpener: ((id: string) => Live) | null = null
export function setSftpOpenerForTest(fn: ((id: string) => Pick<Live, 'sftp' | 'home' | 'host'>) | null): void { fakeOpener = fn as any }
/** Test hook: how many connections are held, and for which session ids. */
export function heldSftp(): string[] { return [...live.values()].map(l => l.sid) }
export function holdForTest(key: string, l: Pick<Live, 'sftp' | 'client' | 'home' | 'host' | 'sid'>): void { live.set(key, { ...l, timer: setTimeout(() => undefined, 0) }) }

/** The held SFTP connection for this person and host, opened on first use. */
export async function sftpFor(who: string, id: string): Promise<Live> {
  if (fakeOpener) return fakeOpener(id)
  const key = `${who}\u0000${id}`
  const l = live.get(key)
  if (l) { clearTimeout(l.timer); l.timer = setTimeout(() => drop(key), IDLE_MS); return l }
  let p = opening.get(key)
  if (!p) { p = open(id, key).finally(() => opening.delete(key)); opening.set(key, p) }
  return p
}

/** A path from the browser, cleaned: absolute, no NUL, no parent tricks. Relative paths are taken from the home folder. */
export function cleanPath(raw: unknown, home: string): string {
  const s = typeof raw === 'string' ? raw : ''
  if (s.includes('\0') || s.length > 4096) throw new SftpRefusal('That path is not valid.')
  const abs = s ? (s.startsWith('/') ? s : posix.join(home, s)) : home
  return posix.normalize(abs).replace(/(.)\/+$/, '$1')
}

/** A single file name (an upload's), never a path. */
export function cleanName(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s || s === '.' || s === '..' || /[\/\0]/.test(s) || s.length > 255) throw new SftpRefusal('That file name is not valid.')
  return s
}

/**
 * The Content-Disposition for a download: a plain ASCII name for old clients (anything outside printable ASCII, and
 * quotes and backslashes, become _) and the real name as RFC 5987 filename*. Never throws on a strange name.
 */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_') || 'download'
  let real: string
  try { real = encodeURIComponent(name) } catch { real = encodeURIComponent(ascii) } // a lone surrogate cannot be encoded
  return `attachment; filename="${ascii}"; filename*=UTF-8''${real.replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`
}

const p = <T>(fn: (cb: (err: Error | null | undefined, v: T) => void) => void) => new Promise<T>((res, rej) => fn((e, v) => (e ? rej(e) : res(v))))
const pv = (fn: (cb: (err?: Error | null) => void) => void) => new Promise<void>((res, rej) => fn(e => (e ? rej(e) : res())))

/** The SFTP library's errors in plain words. */
export function sftpText(e: any, path: string): string {
  const code = e?.code
  if (code === 2) return `${path} does not exist.`
  if (code === 3) return `Permission denied for ${path}.`
  if (code === 4) return `The host could not do that to ${path}.`
  return `That did not work on ${path}.`
}

function kindOf(mode: number): Entry['kind'] {
  const t = mode & 0o170000
  return t === 0o040000 ? 'dir' : t === 0o120000 ? 'link' : t === 0o100000 ? 'file' : 'other'
}

/** The most entries a listing returns, and the most a delete will walk. Past it the listing says so; a delete refuses. */
export const MAX_ENTRIES = 20_000
/** How many links are looked up at once to see whether they lead to folders. */
export const LINK_STAT_CONCURRENCY = 16

/**
 * A folder's entries without . and .., read a batch at a time and stopped once past `cap`, so a folder with millions
 * of files is never read to the end. `truncated` is true when there were more than `cap`.
 */
export async function readDirCapped(sftp: SFTPWrapper, path: string, cap = MAX_ENTRIES): Promise<{ items: FileEntry[]; truncated: boolean }> {
  const handle = await p<Buffer>(cb => sftp.opendir(path, cb))
  const items: FileEntry[] = []
  let truncated = false
  try {
    for (;;) {
      const batch = await new Promise<FileEntry[] | false>((res, rej) => sftp.readdir(handle, (err: any, list: any) => {
        if (err) return err.code === 1 ? res(false) : rej(err) // 1 = end of the folder
        res(list || false)
      }))
      if (!batch) break
      for (const i of batch) if (i.filename !== '.' && i.filename !== '..') items.push(i)
      if (items.length > cap) { truncated = true; items.length = cap; break }
    }
  } finally {
    await new Promise<void>(res => sftp.close(handle, () => res()))
  }
  return { items, truncated }
}

/** Run `fn` over `items`, at most `limit` at a time. */
async function eachLimited<T>(items: T[], limit: number, fn: (t: T) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async () => { while (next < items.length) await fn(items[next++]) }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

export async function listDir(sftp: SFTPWrapper, path: string): Promise<{ entries: Entry[]; truncated: boolean }> {
  const { items, truncated } = await readDirCapped(sftp, path)
  const out: Entry[] = items.map(i => ({
    name: i.filename, kind: kindOf(i.attrs.mode), size: i.attrs.size ?? 0, mtime: (i.attrs.mtime ?? 0) * 1000, mode: i.attrs.mode & 0o7777,
  }))
  // A link to a folder is browsable as one. Looked up a few at a time, not all at once.
  await eachLimited(out.filter(e => e.kind === 'link'), LINK_STAT_CONCURRENCY, async e => {
    try { const st = await p<any>(cb => sftp.stat(posix.join(path, e.name), cb)); if (kindOf(st.mode) === 'dir') e.kind = 'dir' } catch { /* a dangling link stays a link */ }
  })
  out.sort((a, b) => (a.kind === 'dir' ? 0 : 1) - (b.kind === 'dir' ? 0 : 1) || a.name.localeCompare(b.name))
  return { entries: out, truncated }
}

export const statPath = (sftp: SFTPWrapper, path: string) => p<any>(cb => sftp.stat(path, cb))
export const lstatPath = (sftp: SFTPWrapper, path: string) => p<any>(cb => sftp.lstat(path, cb))
export const renamePath = (sftp: SFTPWrapper, from: string, to: string) => pv(cb => sftp.rename(from, to, cb))
export const makeDir = (sftp: SFTPWrapper, path: string) => pv(cb => sftp.mkdir(path, cb))

/**
 * Delete a file, a link, or a folder and everything under it. Returns how many entries went.
 * The whole tree is read first, within the same caps as a listing (MAX_ENTRIES entries, 40 levels); past either the
 * delete is refused before anything is removed, rather than reading on without end.
 */
export async function removeTree(sftp: SFTPWrapper, path: string): Promise<number> {
  const tooMany = () => new SftpRefusal(`That folder holds more than ${MAX_ENTRIES.toLocaleString('en-US')} files and folders. Delete it from the terminal instead.`, 413, 'too_many')
  // Post-order: everything inside a folder comes before the folder.
  const plan: Array<{ path: string; dir: boolean }> = []
  const walk = async (q: string, depth: number): Promise<void> => {
    if (depth > 40) throw new SftpRefusal('That folder is nested too deeply to delete here.')
    const st = await lstatPath(sftp, q)
    if (kindOf(st.mode) === 'dir') {
      const { items, truncated } = await readDirCapped(sftp, q, Math.max(0, MAX_ENTRIES - plan.length))
      if (truncated) throw tooMany()
      for (const e of items) await walk(posix.join(q, e.filename), depth + 1)
    }
    plan.push({ path: q, dir: kindOf(st.mode) === 'dir' })
    if (plan.length > MAX_ENTRIES) throw tooMany()
  }
  await walk(path, 0)
  for (const e of plan) await (e.dir ? pv(cb => sftp.rmdir(e.path, cb)) : pv(cb => sftp.unlink(e.path, cb)))
  return plan.length
}

const segments = (p: string) => p.split('/').filter(Boolean)
/** true when `p` is `home` or a folder above it. */
const holdsHome = (p: string, home: string) => p === '/' || home === p || home.startsWith(p.endsWith('/') ? p : `${p}/`)

/**
 * Why a delete must be refused, or null. A shallow path (/, /etc, /home) and any folder that holds the home folder
 * go, judged on the path as typed AND on where it really leads (a link to / must not be a way round).
 */
export function deleteRefusal(path: string, real: string, home: string): string | null {
  for (const q of new Set([path, real].map(x => posix.normalize(x).replace(/(.)\/+$/, '$1')))) {
    if (segments(q).length <= 1) return 'HyperProx will not delete the root or a top-level folder such as /etc or /home.'
    if (holdsHome(q, home)) return 'HyperProx will not delete the home folder or a folder that contains it.'
  }
  return null
}

/** Where a delete really lands: the path itself, or for a link the link's own place (the link is what goes, not its target). */
export async function deleteLands(sftp: SFTPWrapper, path: string): Promise<string> {
  const st = await lstatPath(sftp, path)
  const target = kindOf(st.mode) === 'link' ? posix.dirname(path) : path
  const real = await p<string>(cb => sftp.realpath(target, cb))
  return kindOf(st.mode) === 'link' ? posix.join(real, posix.basename(path)) : real
}

/**
 * Move `part` onto `target`, replacing it, without a moment when the target is gone. OpenSSH's posix-rename does it in
 * one step. A server without it gets the careful way: the old file is set aside, the new one moved in, and the old one
 * put back if that fails.
 */
export async function replaceFile(sftp: SFTPWrapper, part: string, target: string, suffix: string): Promise<void> {
  try {
    await pv(cb => (sftp as any).ext_openssh_rename(part, target, cb))
    return
  } catch (e: any) {
    if (!/does not support|not supported|unsupported/i.test(String(e?.message))) throw e
  }
  const aside = `${target}.hpx-old-${suffix}`
  await renamePath(sftp, target, aside)
  try { await renamePath(sftp, part, target) }
  catch (e) { await renamePath(sftp, aside, target).catch(() => undefined); throw e }
  await pv(cb => sftp.unlink(aside, cb)).catch(() => undefined)
}
