// Pure helpers for the Deck's file panel.

export interface FileRow { name: string; kind: 'dir' | 'file' | 'link' | 'other'; size: number; mtime: number; mode: number }

export function humanSize(n: number): string {
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${n} B`
  const u = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024, i = 0
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${u[i]}`
}

export function joinPath(dir: string, name: string): string { return dir === '/' ? `/${name}` : `${dir.replace(/\/+$/, '')}/${name}` }
export function parentOf(path: string): string { const i = path.replace(/\/+$/, '').lastIndexOf('/'); return i <= 0 ? '/' : path.slice(0, i) }

/** "/home/me/docs" -> [{name:'/', path:'/'}, {name:'home', path:'/home'}, ...] */
export function crumbs(path: string): Array<{ name: string; path: string }> {
  const out = [{ name: '/', path: '/' }]
  let acc = ''
  for (const part of path.split('/').filter(Boolean)) { acc += `/${part}`; out.push({ name: part, path: acc }) }
  return out
}

export function when(ms: number, now = Date.now()): string {
  if (!ms) return ''
  const d = new Date(ms)
  const sameYear = d.getFullYear() === new Date(now).getFullYear()
  return d.toLocaleDateString(undefined, sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' })
}

/** Filter rows by a typed fragment, case-insensitive; empty keeps everything. */
export function filterRows(rows: FileRow[], q: string): FileRow[] {
  const s = q.trim().toLowerCase()
  return s ? rows.filter(r => r.name.toLowerCase().includes(s)) : rows
}

export function downloadUrl(hostId: string, path: string): string {
  return `/api/terminal/sftp/${encodeURIComponent(hostId)}/download?path=${encodeURIComponent(path)}`
}

export interface Transfer {
  id: number; name: string; dir: string; size: number; sent: number; startedAt?: number
  state: 'queued' | 'sending' | 'done' | 'failed' | 'cancelled'
  error?: string
}

/** 0..100, never past 99 until the server has answered. */
export function percent(t: Pick<Transfer, 'sent' | 'size' | 'state'>): number {
  if (t.state === 'done') return 100
  if (!t.size) return t.state === 'sending' ? 5 : 0
  return Math.min(99, Math.floor((t.sent / t.size) * 100))
}

/** A file chosen or dropped, with where it sits under what was dropped ('' for a plain file, 'photos/2024' for one inside a folder). */
export interface Picked { file: File; rel: string }

async function walk(entry: any, rel: string, out: Picked[]): Promise<void> {
  if (entry.isFile) { const file: File = await new Promise((res, rej) => entry.file(res, rej)); out.push({ file, rel }); return }
  if (!entry.isDirectory) return
  const sub = rel ? `${rel}/${entry.name}` : entry.name
  const reader = entry.createReader()
  for (;;) {
    const batch: any[] = await new Promise((res, rej) => reader.readEntries(res, rej))
    if (!batch.length) break
    for (const e of batch) await walk(e, sub, out)
  }
}

/** Everything in a drop, folders included (recursively). The entries must be taken during the drop event itself. */
export function collectDropped(dt: DataTransfer): Promise<Picked[]> {
  const entries = Array.from(dt.items ?? []).filter(i => i.kind === 'file').map(i => (i as any).webkitGetAsEntry?.() ?? null)
  if (entries.length && entries.every(Boolean)) {
    const out: Picked[] = []
    return Promise.all(entries.map(e => walk(e, '', out))).then(() => out)
  }
  return Promise.resolve(Array.from(dt.files).map(file => ({ file, rel: '' })))
}

/** The folders to make, shallowest first, for uploads that sit inside dropped folders. */
export function dirsToMake(picked: Picked[]): string[] {
  const set = new Set<string>()
  for (const p of picked) { const parts = p.rel.split('/').filter(Boolean); for (let i = 1; i <= parts.length; i++) set.add(parts.slice(0, i).join('/')) }
  return [...set].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
}

/** "1.1 / 1.8 GB · 48 MB/s" */
export function progressText(t: Pick<Transfer, 'sent' | 'size'>, startedAt: number | undefined, now = Date.now()): string {
  const total = humanSize(t.size), sent = humanSize(t.sent)
  const same = total.split(' ')[1] === sent.split(' ')[1]
  const head = `${same ? sent.split(' ')[0] : sent} / ${total}`
  const secs = startedAt ? (now - startedAt) / 1000 : 0
  return secs > 0.5 && t.sent > 0 ? `${head} · ${humanSize(t.sent / secs)}/s` : head
}

/** The longest folder path an OSC 7 report may give; anything longer is ignored. */
export const MAX_CWD = 1024

/** Normalise a POSIX path: collapse //, drop ., resolve .. without going above /. */
export function normalisePath(path: string): string {
  const out: string[] = []
  for (const part of path.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') out.pop(); else out.push(part)
  }
  return `/${out.join('/')}`
}

// Control characters (C0, DEL, C1) and the bidirectional controls that can make a path display as something it is not.
const UNSAFE_IN_PATH = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/**
 * The folder a terminal says it is in (OSC 7: file://host/path), or null. Whatever a host prints is untrusted: the
 * path is normalised, stripped of control and bidi characters, and refused when longer than MAX_CWD.
 */
export function cwdFromOsc7(data: string): string | null {
  if (data.length > MAX_CWD * 3 + 256) return null
  const m = /^file:\/\/[^/]*(\/.*)$/.exec(data.trim())
  if (!m) return null
  let raw: string
  try { raw = decodeURIComponent(m[1]) } catch { return null }
  const clean = normalisePath(raw.replace(UNSAFE_IN_PATH, ''))
  return clean.length > MAX_CWD ? null : clean
}

/** A pane going through this state may come back in a different shell, so the folder it last reported is forgotten. */
export function forgetsCwd(state: string): boolean { return state === 'connecting' || state === 'dropped' }

/** Control character for one typed character (Ctrl+C -> \x03), or the text unchanged. */
export function ctrlOf(d: string): string {
  if (d.length !== 1) return d
  const c = d.toUpperCase().charCodeAt(0)
  return c >= 64 && c <= 95 ? String.fromCharCode(c - 64) : d
}

/**
 * Whether typed input may be copied to the other panes when broadcasting. xterm answers some things on its own (a
 * device-attributes or cursor-position query, focus in and out) and reports the mouse as input; those belong to the
 * pane they came from, and sent to another host they would arrive as stray keystrokes.
 */
export function broadcastable(d: string): boolean {
  if (/^\x1b\[[?>\d;]*[cRn]$/.test(d)) return false       // device attributes, cursor position, status reports
  if (/^\x1b\[\??[\d;]*\$y$/.test(d)) return false        // mode reports
  if (/^\x1b\[(<|M)/.test(d)) return false                // mouse reports (SGR and X10)
  if (d === '\x1b[I' || d === '\x1b[O') return false       // focus in and out
  return true
}
