// =============================================================================
//  HyperProx — Deck: edit a text file on a host (hpx edit, Files > Edit, Edit in the viewer)
//
//  loadEditable / saveEditable work on any SFTP connection (a saved login, a remote cluster's container, or one opened
//  by openSftp for a test), so the same code is what the route runs and what a script can call.
//
//  Save never truncates: the new text goes in a temp file beside the original (same folder, same mode and owner), then
//  replaces it in one rename. Before that, the file is stat'ed again and compared with what was loaded (size, mtime and,
//  when both match, a checksum): a mismatch is a conflict and nothing is written unless the person chose Overwrite.
//  The open also records, on the server, where the path really led: the fully resolved real path, every link along the
//  way, and the file's device and inode when the host can say. A save is refused, even with Overwrite, if any of that has
//  changed, so a link swapped in after the open cannot redirect the write somewhere else.
//  Not kept across a save: extended attributes, ACLs, SELinux labels and hard links. The new file is a fresh inode with
//  the old mode, owner and group only; other names hard-linked to the old file keep the old text.
//  The server decides what is editable (a file, text, at most 5 MB, line endings and character set that round-trip
//  exactly); nothing the page sends about that is trusted.
// =============================================================================

import { posix } from 'node:path'
import { randomBytes, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { SFTPWrapper } from 'ssh2'
import { Client } from 'ssh2'
import { SftpRefusal, statPath, lstatPath, replaceFile } from './sftp-session'
import { codecFor, isCharset, type Charset } from './terminal-charset'

export const EDIT_MAX_BYTES = 5 * 1024 ** 2

export type Eol = 'lf' | 'crlf'
/** 'utf-8', or the host's character set when the file is not valid UTF-8. */
export type Encoding = 'utf-8' | Charset

export interface EditBase { size: number; mtime: number; hash: string }
export interface EditLoad {
  path: string
  text: string
  encoding: Encoding
  eol: Eol
  bom: boolean
  mode: number
  uid: number
  gid: number
  base: EditBase
}
/** Where an opened path really led. Kept on the server; never taken from the page. */
export interface EditIdentity {
  /** The path with every link in every component resolved. */
  real: string
  /** Each component of the path as opened, with its link target ('' when it is not a link). */
  links: Array<[string, string]>
  /** "device:inode" of the file, when the host can tell us (null over plain SFTP, which has no inode). */
  inode: string | null
}
/** Asks the host for a file's "device:inode" (null when it cannot). */
export type InodeOf = (realPath: string) => Promise<string | null>

/** Moved, replaced or redirected since it was opened: refused even with Overwrite. */
export class EditMoved extends SftpRefusal {
  constructor() { super('The file at that path is no longer the one you opened (it was replaced or moved, or a link in its path changed). Nothing was saved. Open it again.', 409, 'moved') }
}

export interface EditSaved { path: string; size: number; mtime: number; hash: string; mode: number; uid: number; gid: number; identity: EditIdentity }

/** The file changed on the host after it was opened. `current` is what is there now. */
export class EditConflict extends SftpRefusal {
  constructor(readonly current: { size: number; mtime: number }) {
    super('Changed on the server since you opened it.', 409, 'changed')
  }
}

const p = <T>(fn: (cb: (err: Error | null | undefined, v: T) => void) => void) => new Promise<T>((res, rej) => fn((e, v) => (e ? rej(e) : res(v))))
const pv = (fn: (cb: (err?: Error | null) => void) => void) => new Promise<void>((res, rej) => fn(e => (e ? rej(e) : res())))
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const isFile = (mode: number) => (mode & 0o170000) === 0o100000

async function readAll(sftp: SFTPWrapper, path: string, size: number): Promise<Buffer> {
  const parts: Buffer[] = []
  if (size > 0) for await (const c of (sftp as any).createReadStream(path, { start: 0, end: size - 1 })) parts.push(c as Buffer)
  return Buffer.concat(parts)
}

/** True for bytes that are not text: a NUL anywhere (UTF-16, images, archives and executables all have them). */
export const looksBinary = (b: Buffer): boolean => b.includes(0)

/** Where a path really is: a link is followed, so the link itself is kept and the file it points to is replaced. */
async function realTarget(sftp: SFTPWrapper, path: string): Promise<string> {
  const l = await lstatPath(sftp, path)
  if ((l.mode & 0o170000) !== 0o120000) return path
  return p<string>(cb => sftp.realpath(path, cb))
}

/** Record where a path leads now: every component's link target, the fully resolved path, and the inode if available. */
export async function identify(sftp: SFTPWrapper, path: string, inodeOf?: InodeOf): Promise<EditIdentity> {
  const links: Array<[string, string]> = []
  const parts = posix.normalize(path).split('/').filter(Boolean)
  let at = path.startsWith('/') ? '/' : ''
  for (const part of parts) {
    at = at ? posix.join(at, part) : part
    const l = await lstatPath(sftp, at)
    const link = (l.mode & 0o170000) === 0o120000 ? await p<string>(cb => (sftp as any).readlink(at, cb)) : ''
    links.push([at, link])
  }
  const real = await p<string>(cb => sftp.realpath(path, cb))
  const inode = inodeOf ? await inodeOf(real).catch(() => null) : null
  return { real, links, inode }
}

const sameIdentity = (a: EditIdentity, b: EditIdentity) =>
  a.real === b.real && a.inode === b.inode && a.links.length === b.links.length && a.links.every(([q, t], i) => b.links[i][0] === q && b.links[i][1] === t)

/** `stat` run on the host for "device:inode"; used when the connection can run HyperProx's own fixed commands. */
export const inodeByStat = (run: (command: string) => Promise<{ code: number | null; output: string }>): InodeOf => async real => {
  const r = await run(`stat -c '%d:%i' -- '${real.replace(/'/g, `'\\''`)}'`)
  const out = r.output.trim()
  return r.code === 0 && /^\d+:\d+$/.test(out) ? out : null
}

/** Detect line endings: every line break CRLF, or every one LF. Anything mixed (or a lone CR) is refused, never rewritten. */
export function eolOf(text: string): Eol | 'mixed' {
  let crlf = 0, lf = 0, cr = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 13) { if (text.charCodeAt(i + 1) === 10) { crlf++; i++ } else cr++ }
    else if (c === 10) lf++
  }
  if (cr || (crlf && lf)) return 'mixed'
  return crlf ? 'crlf' : 'lf'
}

/** Decode file bytes the way they will be encoded again, or say in words why they cannot be edited. */
export function decodeEditable(buf: Buffer, charset?: string): { text: string; encoding: Encoding; eol: Eol; bom: boolean } {
  if (buf.length > EDIT_MAX_BYTES) throw new SftpRefusal(`That file is over ${EDIT_MAX_BYTES / 1024 ** 2} MB: edit it on the host, or download it.`, 413, 'too_large')
  if (looksBinary(buf)) throw new SftpRefusal('That is not a text file (it contains binary data), so it is not opened for editing. Download it instead.', 415, 'binary')
  let encoding: Encoding = 'utf-8'
  let text: string
  let bom = false
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf)
    if (text.charCodeAt(0) === 0xfeff) { bom = true; text = text.slice(1) }
  } catch {
    if (!isCharset(charset) || charset === 'UTF-8') throw new SftpRefusal('That file is not valid UTF-8. Set this host\'s character set in its settings (More > Host settings), then open it again.', 415, 'encoding')
    const codec = codecFor(charset)
    text = codec.decode(buf)
    if (!codec.encode(text).equals(buf)) throw new SftpRefusal(`That file does not fit ${charset} exactly, so saving would change it. It is not opened for editing.`, 415, 'encoding')
    encoding = charset
  }
  const eol = eolOf(text)
  if (eol === 'mixed') throw new SftpRefusal('That file mixes line endings (or has lone carriage returns). Opening it here would change them, so it is not opened for editing.', 415, 'mixed_eol')
  return { text: eol === 'crlf' ? text.replace(/\r\n/g, '\n') : text, encoding, eol, bom }
}

/** Encode edited text for the host: the file's own line endings, BOM and character set, refusing anything that would not survive. */
export function encodeEditable(text: string, o: { encoding: Encoding; eol: Eol; bom: boolean }): Buffer {
  if (text.includes('\0')) throw new SftpRefusal('The text contains a NUL character: this is not a text edit. Nothing was saved.', 415, 'binary')
  if (text.includes('\r')) throw new SftpRefusal('The text contains a carriage return on its own. Nothing was saved.', 415, 'mixed_eol')
  const body = o.eol === 'crlf' ? text.replace(/\n/g, '\r\n') : text
  let buf: Buffer
  if (o.encoding === 'utf-8') buf = Buffer.from((o.bom ? '\uFEFF' : '') + body, 'utf8')
  else {
    const codec = codecFor(o.encoding)
    buf = codec.encode(body)
    if (codec.decode(buf) !== body) throw new SftpRefusal(`The text has a character that ${o.encoding} cannot hold, so saving would replace it with "?". Nothing was saved.`, 422, 'unencodable')
  }
  if (buf.length > EDIT_MAX_BYTES) throw new SftpRefusal(`The result is over ${EDIT_MAX_BYTES / 1024 ** 2} MB, the most the editor saves. Nothing was saved.`, 413, 'too_large')
  return buf
}

/** Open a file for editing. `charset` is the host's remote character set (used only if the file is not valid UTF-8). */
export async function loadEditable(sftp: SFTPWrapper, path: string, opts: { charset?: string; inodeOf?: InodeOf } = {}): Promise<EditLoad & { identity: EditIdentity }> {
  const real = await realTarget(sftp, path)
  const st = await statPath(sftp, real)
  if (!isFile(st.mode)) throw new SftpRefusal('Only a file can be edited.')
  const size = Number(st.size)
  if (size > EDIT_MAX_BYTES) throw new SftpRefusal(`That file is ${(size / 1024 ** 2).toFixed(1)} MB, over the ${EDIT_MAX_BYTES / 1024 ** 2} MB the editor opens: edit it on the host, or download it.`, 413, 'too_large')
  const buf = await readAll(sftp, real, size)
  const d = decodeEditable(buf, opts.charset)
  const identity = await identify(sftp, path, opts.inodeOf)
  return { path, ...d, mode: st.mode & 0o7777, uid: st.uid, gid: st.gid, base: { size: buf.length, mtime: Number(st.mtime), hash: sha(buf) }, identity }
}

export interface SaveInput {
  text: string
  encoding: Encoding
  eol: Eol
  bom: boolean
  base: EditBase
  /** Save over a changed file (the person chose Overwrite). */
  overwrite?: boolean
  /** What the open recorded (from the server's own store). Checked even with Overwrite. */
  identity: EditIdentity
}

/**
 * Save edited text back. Returns the new stat. Throws EditConflict when the file changed since it was loaded (unless
 * `overwrite`), SftpRefusal for anything not editable. `beforeCommit` runs after every check and before the file is
 * replaced (the route writes the audit row there, so a failed audit stops the save).
 */
export async function saveEditable(sftp: SFTPWrapper, path: string, input: SaveInput, hooks: { beforeCommit?: (info: { path: string; size: number; overwrite: boolean }) => Promise<void>; inodeOf?: InodeOf } = {}): Promise<EditSaved> {
  const buf = encodeEditable(input.text, input)
  const gone = (e: any) => { if (e?.code === 2) throw new SftpRefusal(`${path} no longer exists. Nothing was saved.`, 404, 'gone'); throw e }
  const real = await realTarget(sftp, path).catch(gone)
  const st = await statPath(sftp, real).catch(gone)
  if (!isFile(st.mode)) throw new SftpRefusal('Only a file can be edited.')
  const overwrite = input.overwrite === true
  const moved = async () => {
    const now = await identify(sftp, path, hooks.inodeOf).catch(gone)
    if (!sameIdentity(now, input.identity)) throw new EditMoved()
  }
  const conflict = async () => {
    await moved()
    if (overwrite) return
    const cur = await statPath(sftp, real).catch(() => null)
    if (!cur) throw new SftpRefusal(`${path} no longer exists. Nothing was saved.`, 404, 'gone')
    if (Number(cur.size) !== input.base.size || Number(cur.mtime) !== input.base.mtime) throw new EditConflict({ size: Number(cur.size), mtime: Number(cur.mtime) })
    // Same size and second: the checksum still tells a rewrite from no change.
    if (input.base.hash && sha(await readAll(sftp, real, Number(cur.size))) !== input.base.hash) throw new EditConflict({ size: Number(cur.size), mtime: Number(cur.mtime) })
  }
  await conflict()

  const dir = posix.dirname(real)
  const suffix = randomBytes(6).toString('hex')
  const part = posix.join(dir, `.${posix.basename(real)}.hpx-edit-${suffix}.part`)
  const mode = st.mode & 0o7777
  try {
    await new Promise<void>((res, rej) => {
      const w = (sftp as any).createWriteStream(part, { flags: 'wx', mode: mode & 0o777 })
      w.on('error', rej); w.on('close', res); w.end(buf)
    })
    const made = await statPath(sftp, part)
    if (made.uid !== st.uid || made.gid !== st.gid) {
      await pv(cb => sftp.chown(part, st.uid, st.gid, cb)).catch(() => { throw new SftpRefusal('This login cannot keep the file\'s owner and group when it replaces it, so nothing was saved. Edit it as its owner, or as root.', 403, 'owner') })
    }
    await pv(cb => sftp.chmod(part, mode, cb))
    // The last look before the swap: someone writing while we wrote the temp file is still caught.
    await conflict()
    await hooks.beforeCommit?.({ path: real, size: buf.length, overwrite })
    await replaceFile(sftp, part, real, suffix)
  } catch (e) {
    await new Promise<void>(res => sftp.unlink(part, () => res()))
    throw e
  }
  const now = await statPath(sftp, real)
  // The rename made a new inode: what the next save is checked against is the file just written.
  const identity = await identify(sftp, path, hooks.inodeOf)
  return { path, size: Number(now.size), mtime: Number(now.mtime), hash: sha(buf), mode: now.mode & 0o7777, uid: now.uid, gid: now.gid, identity }
}

/** A throwaway SFTP connection to any SSH host with a private key file, for a script or a real-host test (not used by the app). */
export function openSftp(o: { host: string; user?: string; port?: number; keyPath: string }): Promise<{ sftp: SFTPWrapper; close: () => void }> {
  return new Promise((res, rej) => {
    const c = new Client()
    c.on('ready', () => c.sftp((e, sftp) => (e ? rej(e) : res({ sftp, close: () => c.end() }))))
    c.on('error', rej)
    c.connect({ host: o.host, port: o.port ?? 22, username: o.user ?? 'root', privateKey: readFileSync(o.keyPath), readyTimeout: 15_000 })
  })
}
