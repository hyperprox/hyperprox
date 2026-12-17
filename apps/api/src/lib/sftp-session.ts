// =============================================================================
//  HyperProx — SFTP for the Deck
//
//  A file panel beside the terminal. It signs in exactly as the terminal does: the same saved login (key before
//  password, read from the vault on the server), the same address worked out from the host's id and never taken from
//  the browser, and the same host key pin. The browser never sees a credential.
//
//  One SSH connection per person and host is kept for a short while so browsing a folder is not a handshake each
//  time, and closed when idle, when the person's session ends or when the host key changes.
// =============================================================================

import type { SFTPWrapper, FileEntry } from 'ssh2'
import type { Client } from 'ssh2'
import { posix } from 'node:path'
import { connect, isAuthRefusal, HostKeyChangedError } from './ssh-broker'
import { loadHostSettings, loginsFor, resolveJump } from './terminal-host-settings'
import { onSessionEnd } from './auth'
import { onLock } from './vault/state'
import { resolveTerminalTarget, terminalIdProblem, terminalTargetDeps } from './terminal-targets'

export class SftpRefusal extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) { super(message); this.name = 'SftpRefusal' }
}

export interface Entry { name: string; kind: 'dir' | 'file' | 'link' | 'other'; size: number; mtime: number; mode: number }

interface Live { sftp: SFTPWrapper; client: Client; home: string; timer: ReturnType<typeof setTimeout>; host: string }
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
// Any session ending closes all of them; the next use reconnects (a second or so).
onSessionEnd(() => closeAllSftp())
onLock(() => closeAllSftp())

/** Close everything held for one person (they signed out, or the vault locked). */
export function closeSftpFor(who: string): void {
  for (const k of [...live.keys()]) if (k.startsWith(`${who}\u0000`)) drop(k)
}

/** Test hook. */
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
      if (e instanceof HostKeyChangedError) throw new SftpRefusal(`The key ${target.host} offered is not the one pinned for it. Open its terminal to check the key with Proxmox before using files.`, 409, 'host_key_changed')
      if (!isAuthRefusal(e)) throw new SftpRefusal(/ECONNREFUSED/.test(String(e?.message)) ? `Nothing is accepting SSH at ${target.host}:${target.port}.` : `Could not connect to ${target.host}:${target.port}.`, 502, 'unreachable')
      tried.push(c.privateKey ? 'a saved key' : 'a saved password')
    }
  }
  if (!result?.sftp) throw new SftpRefusal(`${target.host}:${target.port} refused ${[...new Set(tried)].join(' and ')} for ${creds[0].username}.`, 401, 'refused')
  const { sftp, client } = result
  const home = await new Promise<string>(res => sftp.realpath('.', (err, p) => res(err ? '/' : p)))
  const l: Live = { sftp, client, home, host: `${target.host}:${target.port}`, timer: setTimeout(() => drop(key), IDLE_MS) }
  client.on('close', () => { if (live.get(key) === l) { clearTimeout(l.timer); live.delete(key) } })
  client.on('error', () => drop(key))
  live.set(key, l)
  return l
}

/** The held SFTP connection for this person and host, opened on first use. */
export async function sftpFor(who: string, id: string): Promise<Live> {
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

export async function listDir(sftp: SFTPWrapper, path: string): Promise<Entry[]> {
  const items = await p<FileEntry[]>(cb => sftp.readdir(path, cb))
  const out = items.filter(i => i.filename !== '.' && i.filename !== '..').map(i => ({
    name: i.filename, kind: kindOf(i.attrs.mode), size: i.attrs.size ?? 0, mtime: (i.attrs.mtime ?? 0) * 1000, mode: i.attrs.mode & 0o7777,
  }))
  // A link to a folder is browsable as one.
  await Promise.all(out.filter(e => e.kind === 'link').map(async e => {
    try { const st = await p<any>(cb => sftp.stat(posix.join(path, e.name), cb)); if (kindOf(st.mode) === 'dir') e.kind = 'dir' } catch { /* a dangling link stays a link */ }
  }))
  return out.sort((a, b) => (a.kind === 'dir' ? 0 : 1) - (b.kind === 'dir' ? 0 : 1) || a.name.localeCompare(b.name))
}

export const statPath = (sftp: SFTPWrapper, path: string) => p<any>(cb => sftp.stat(path, cb))
export const lstatPath = (sftp: SFTPWrapper, path: string) => p<any>(cb => sftp.lstat(path, cb))
export const renamePath = (sftp: SFTPWrapper, from: string, to: string) => pv(cb => sftp.rename(from, to, cb))
export const makeDir = (sftp: SFTPWrapper, path: string) => pv(cb => sftp.mkdir(path, cb))

/** Delete a file, a link, or a folder and everything under it. Returns how many entries went. */
export async function removeTree(sftp: SFTPWrapper, path: string, depth = 0): Promise<number> {
  if (depth > 40) throw new SftpRefusal('That folder is nested too deeply to delete here.')
  const st = await lstatPath(sftp, path)
  if (kindOf(st.mode) !== 'dir') { await pv(cb => sftp.unlink(path, cb)); return 1 }
  let n = 0
  for (const e of await p<FileEntry[]>(cb => sftp.readdir(path, cb))) {
    if (e.filename === '.' || e.filename === '..') continue
    n += await removeTree(sftp, posix.join(path, e.filename), depth + 1)
  }
  await pv(cb => sftp.rmdir(path, cb))
  return n + 1
}
