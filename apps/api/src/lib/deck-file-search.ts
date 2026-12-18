// =============================================================================
//  HyperProx — file search for the Deck's Files panel
//
//  A search runs where the files are: `find` (with `grep` for "contains text") over the same SSH connection the panel
//  already holds, never a walk of the tree through SFTP from here. Only a host that gives no shell (an SFTP-only login)
//  falls back to walking it through SFTP, by name only.
//
//  Nothing from the browser is ever read by a shell as code: every value becomes one single-quoted word, numbers are
//  checked to be numbers, the start folder is an absolute path (so `find` cannot take it as an option), and the name
//  pattern and the text are arguments of -iname and grep -e, never options. Results are capped, the run is time-capped
//  on the host (timeout) and here, and stopping the request stops the search.
// =============================================================================

import type { SFTPWrapper } from 'ssh2'
import { posix } from 'node:path'
import { SftpRefusal, readDirCapped } from './sftp-session'

/** The most results a search returns. */
export const SEARCH_MAX_RESULTS = 1000
/** How long a search may run, in seconds, on the host and here. */
export const SEARCH_MAX_SECONDS = 60
/** Skipped unless asked for: kernel and device trees, endless and never what a person is looking for. */
export const SYSTEM_DIRS = ['/proc', '/sys', '/dev']

export interface SearchQuery {
  /** Absolute folder the search starts from. */
  root: string
  /** A name fragment, or a wildcard pattern (*, ?, [..]); case-insensitive. Empty matches every name. */
  name: string
  /** Only files whose contents hold this text (case-insensitive, literal; binaries skipped). */
  text?: string
  type?: 'f' | 'd'
  /** Only files larger than this many bytes. */
  largerThan?: number
  /** Only things modified within this many minutes. */
  withinMinutes?: number
  /** Stay on the start folder's filesystem. */
  oneFs: boolean
  /** Search /proc, /sys and /dev too. */
  system: boolean
}

export interface SearchHit { path: string; kind: 'file' | 'dir' | 'link' | 'other'; size: number; mtime: number }
export interface SearchEnd { count: number; truncated: boolean; timedOut: boolean; stopped: boolean; via: 'find' | 'sftp'; note?: string }

const isWild = (s: string) => /[*?[]/.test(s)

function num(raw: unknown, what: string, max: number): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const s = String(raw)
  if (!/^\d{1,16}$/.test(s)) throw new SftpRefusal(`${what} must be a whole number.`)
  const n = Number(s)
  if (n > max) throw new SftpRefusal(`${what} is too large.`)
  return n
}

/** The query from the browser, checked. Throws SftpRefusal with a plain reason. */
export function parseSearch(q: Record<string, unknown>, root: string): SearchQuery {
  const name = typeof q.name === 'string' ? q.name.trim() : ''
  const text = typeof q.text === 'string' && q.text !== '' ? q.text : undefined
  if (name.length > 255 || /[\/\0\n\r]/.test(name)) throw new SftpRefusal('A name to search for is one name, without a slash.')
  if (text !== undefined && (text.length > 500 || /[\0\n\r]/.test(text))) throw new SftpRefusal('The text to look for must be one line, at most 500 characters.')
  if (!name && text === undefined) throw new SftpRefusal('Type a name, or some text to look for.')
  const type = q.type === 'f' || q.type === 'd' ? q.type : undefined
  if (text !== undefined && type === 'd') throw new SftpRefusal('Only files have text inside them.')
  return {
    root, name, text, type,
    largerThan: num(q.larger, 'Larger than', 2 ** 53),
    withinMinutes: num(q.within, 'Modified within', 60 * 24 * 365 * 50),
    oneFs: q.onefs === '1' || q.onefs === true,
    system: q.system === '1' || q.system === true,
  }
}

/** One word for a POSIX shell: single-quoted, with any single quote closed, escaped and reopened. */
export function shq(s: string): string { return `'${s.replace(/'/g, `'\\''`)}'` }

/** What -iname is given: the pattern as typed when it has wildcards, else the fragment anywhere in the name. */
export function namePattern(name: string): string { return !name ? '*' : isWild(name) ? name : `*${name}*` }

/** The system folders at or below the start folder (a search started inside /proc searches it, as asked). */
function skipped(q: SearchQuery): string[] {
  if (q.system) return []
  return SYSTEM_DIRS.filter(d => q.root === '/' || d.startsWith(`${q.root}/`))
}

/** The arguments of the find, each one word. */
export function findArgs(q: SearchQuery): string[] {
  const a = ['find', q.root, '-mindepth', '1']
  if (q.oneFs) a.push('-xdev')
  const skip = skipped(q)
  if (skip.length) {
    a.push('(')
    skip.forEach((d, i) => { if (i) a.push('-o'); a.push('-path', d) })
    a.push(')', '-prune', '-o')
  }
  if (q.type || q.text !== undefined) a.push('-type', q.text !== undefined ? 'f' : q.type!)
  a.push('-iname', namePattern(q.name))
  if (q.largerThan !== undefined) a.push('-size', `+${q.largerThan}c`)
  if (q.withinMinutes !== undefined) a.push('-mmin', `-${q.withinMinutes}`)
  // grep: -q quiet, -I skip binaries, -i any case, -F the text literally, -s no complaints; -e so text starting with a
  // dash is still the text, -- so a file name never is an option.
  if (q.text !== undefined) a.push('-exec', 'grep', '-qIisF', '-e', q.text, '--', '{}', ';')
  a.push('-printf', '%y\\t%s\\t%T@\\t%P\\0')
  return a
}

/** What the host prints (on stderr, exit NO_TIMEOUT_EXIT) when a text search is refused for want of `timeout`. */
export const NO_TIMEOUT_MARK = 'hpx-no-timeout'
export const NO_TIMEOUT_EXIT = 3

/**
 * The whole command for `sh -c`: time-capped on the host when it has `timeout`. A name search without it still runs
 * (find alone ends on its own, and closing the channel stops it); a text search does not: grep over every file can
 * run on for a very long time after this side gave up, so it is refused there.
 */
export function findCommand(q: SearchQuery, seconds = SEARCH_MAX_SECONDS): string {
  const find = findArgs(q).map(shq).join(' ')
  const without = q.text !== undefined ? `echo ${NO_TIMEOUT_MARK} >&2; exit ${NO_TIMEOUT_EXIT}` : `exec ${find}`
  const script = `if command -v timeout >/dev/null 2>&1; then exec timeout -k 2 ${seconds} ${find}; else ${without}; fi`
  return `sh -c ${shq(script)}`
}

const KIND: Record<string, SearchHit['kind']> = { f: 'file', d: 'dir', l: 'link' }

/** Splits find's NUL-ended records ("%y\t%s\t%T@\t%P") as they arrive, across chunk boundaries. */
export function recordSplitter(onHit: (h: SearchHit) => void): (chunk: Buffer) => void {
  let rest = Buffer.alloc(0)
  return chunk => {
    let buf = rest.length ? Buffer.concat([rest, chunk]) : chunk
    let i: number
    while ((i = buf.indexOf(0)) !== -1) {
      const rec = buf.subarray(0, i).toString('utf8')
      buf = buf.subarray(i + 1)
      const t1 = rec.indexOf('\t'), t2 = rec.indexOf('\t', t1 + 1), t3 = rec.indexOf('\t', t2 + 1)
      if (t1 < 0 || t2 < 0 || t3 < 0) continue
      const path = rec.slice(t3 + 1)
      if (!path) continue
      onHit({ kind: KIND[rec.slice(0, t1)] ?? 'other', size: Number(rec.slice(t1 + 1, t2)) || 0, mtime: Math.round(Number(rec.slice(t2 + 1, t3)) * 1000) || 0, path })
    }
    rest = buf.length > 64 * 1024 ? Buffer.alloc(0) : Buffer.from(buf) // a record past 64 KiB is not a path
  }
}

/** A channel as ssh2 gives it for an exec: output, errors, an exit code, and a way to stop it. */
export interface ExecChannel {
  on(ev: 'data', fn: (d: Buffer) => void): unknown
  on(ev: 'exit', fn: (code: number | null, signal?: string) => void): unknown
  on(ev: 'close', fn: () => void): unknown
  stderr?: { on(ev: 'data', fn: (d: Buffer) => void): unknown }
  close(): void
  signal?(name: string): void
}
export type Exec = (command: string) => Promise<ExecChannel>

/** Thrown when the host gave no shell to run find in (or find there cannot do this): walk it through SFTP instead. */
export class NoShell extends Error { constructor(m: string) { super(m); this.name = 'NoShell' } }

export interface RunOpts { max?: number; seconds?: number; signal?: AbortSignal; onHit: (h: SearchHit) => void }

/** Runs the search with find on the host. Resolves when it ends, is stopped, times out or reaches the cap. */
export async function searchWithFind(exec: Exec, q: SearchQuery, o: RunOpts): Promise<SearchEnd> {
  const max = o.max ?? SEARCH_MAX_RESULTS, seconds = o.seconds ?? SEARCH_MAX_SECONDS
  if (o.signal?.aborted) return { count: 0, truncated: false, timedOut: false, stopped: true, via: 'find' }
  let ch: ExecChannel
  try { ch = await exec(findCommand(q, seconds)) }
  catch (e: any) { throw new NoShell(String(e?.message ?? 'no shell')) }
  return new Promise((resolve, reject) => {
    let count = 0, truncated = false, timedOut = false, stopped = false, code: number | null = null, err = '', settled = false
    const stop = () => { try { ch.signal?.('KILL') } catch { /* gone */ } try { ch.close() } catch { /* gone */ } }
    const timer = setTimeout(() => { timedOut = true; stop() }, seconds * 1000 + 3000)
    const onAbort = () => { stopped = true; stop() }
    o.signal?.addEventListener('abort', onAbort)
    const split = recordSplitter(h => {
      if (count >= max) { if (!truncated) { truncated = true; stop() } return }
      count++
      o.onHit(h)
    })
    ch.on('data', (d: Buffer) => { if (!truncated && !stopped) split(d) })
    ch.stderr?.on('data', (d: Buffer) => { if (err.length < 4096) err += d.toString('utf8') })
    ch.on('exit', (c: number | null) => { code = c })
    ch.on('close', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      if (code === 124 || code === 137) timedOut = true
      if (code === NO_TIMEOUT_EXIT && err.includes(NO_TIMEOUT_MARK)) {
        reject(new SftpRefusal('This host has no timeout command, so HyperProx will not look inside files there (the search could not be stopped on time). Search by name instead.', 400, 'no_timeout'))
        return
      }
      const end: SearchEnd = { count, truncated, timedOut, stopped, via: 'find' }
      // No find, or one without -printf (BusyBox): the caller walks it through SFTP instead, when nothing came back yet.
      if (!count && !stopped && !timedOut && (code === 127 || /unrecognized|unknown predicate|invalid predicate|applet not found/i.test(err))) {
        reject(new NoShell(err.trim().split('\n')[0] || `exit ${code}`))
        return
      }
      resolve(end)
    })
  })
}

/** A wildcard (or fragment) as a case-insensitive whole-name RegExp, for the SFTP walk. */
export function nameRegExp(name: string): RegExp {
  const pat = namePattern(name)
  let re = ''
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i]
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else if (c === '[') {
      const j = pat.indexOf(']', i + 2)
      if (j < 0) { re += '\\['; continue }
      let body = pat.slice(i + 1, j).replace(/\\/g, '\\\\')
      if (body.startsWith('!')) body = `^${body.slice(1)}`
      re += `[${body}]`; i = j
    } else re += c.replace(/[.+^${}()|\\\]]/g, '\\$&')
  }
  try { return new RegExp(`^${re}$`, 'is') } catch { return new RegExp(`^${namePattern(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'is') }
}

/** The fallback for a host without a shell: a breadth-first walk through SFTP, by name, size, age and type only. */
export async function searchWithSftp(sftp: SFTPWrapper, q: SearchQuery, o: RunOpts & { now?: number }): Promise<SearchEnd> {
  const max = o.max ?? SEARCH_MAX_RESULTS, deadline = Date.now() + (o.seconds ?? SEARCH_MAX_SECONDS) * 1000
  const re = nameRegExp(q.name), skip = new Set(skipped(q)), now = o.now ?? Date.now()
  const end = (x: Partial<SearchEnd>): SearchEnd => ({ count, truncated: false, timedOut: false, stopped: false, via: 'sftp', ...x })
  if (q.text !== undefined) throw new SftpRefusal('This host gives no shell, so HyperProx cannot look inside files there. Search by name instead.', 400, 'no_shell')
  let count = 0
  const queue: Array<{ dir: string; depth: number }> = [{ dir: q.root, depth: 0 }]
  while (queue.length) {
    if (o.signal?.aborted) return end({ stopped: true })
    if (Date.now() > deadline) return end({ timedOut: true })
    const { dir, depth } = queue.shift()!
    let items
    try { items = (await readDirCapped(sftp, dir)).items } catch { continue }
    for (const it of items) {
      const full = posix.join(dir, it.filename), mode = it.attrs.mode & 0o170000
      const kind: SearchHit['kind'] = mode === 0o040000 ? 'dir' : mode === 0o100000 ? 'file' : mode === 0o120000 ? 'link' : 'other'
      if (kind === 'dir' && depth < 40 && !skip.has(full)) queue.push({ dir: full, depth: depth + 1 })
      if (q.type === 'f' && kind !== 'file') continue
      if (q.type === 'd' && kind !== 'dir') continue
      if (!re.test(it.filename)) continue
      const size = it.attrs.size ?? 0, mtime = (it.attrs.mtime ?? 0) * 1000
      if (q.largerThan !== undefined && !(size > q.largerThan)) continue
      if (q.withinMinutes !== undefined && now - mtime > q.withinMinutes * 60_000) continue
      if (count >= max) return end({ truncated: true })
      count++
      o.onHit({ path: posix.relative(q.root, full), kind, size, mtime })
    }
  }
  return end({})
}
