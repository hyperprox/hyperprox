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
  id: number; name: string; dir: string; size: number; sent: number
  state: 'queued' | 'sending' | 'done' | 'failed' | 'cancelled'
  error?: string
}

/** 0..100, never past 99 until the server has answered. */
export function percent(t: Pick<Transfer, 'sent' | 'size' | 'state'>): number {
  if (t.state === 'done') return 100
  if (!t.size) return t.state === 'sending' ? 5 : 0
  return Math.min(99, Math.floor((t.sent / t.size) * 100))
}
