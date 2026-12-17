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

/** The folder a terminal says it is in (OSC 7: file://host/path), or null. */
export function cwdFromOsc7(data: string): string | null {
  const m = /^file:\/\/[^/]*(\/.*)$/.exec(data.trim())
  if (!m) return null
  try { return decodeURIComponent(m[1]) } catch { return null }
}

/** Control character for one typed character (Ctrl+C -> \x03), or the text unchanged. */
export function ctrlOf(d: string): string {
  if (d.length !== 1) return d
  const c = d.toUpperCase().charCodeAt(0)
  return c >= 64 && c <= 95 ? String.fromCharCode(c - 64) : d
}
