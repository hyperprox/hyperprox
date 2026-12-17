// Pure helpers for the Docs page: the shapes the server sends (lib/starlight/docs.ts DocsSiteView), words for ages and
// build times, and how a site's screenshots split into fresh, old and missing for the strip on its card.

export interface ShotRow { id: string; state: 'fresh' | 'stale' | 'missing'; takenAt: string | null }
export interface ShotPage { slug: string; path: string; title: string; stale: boolean; shots: ShotRow[] }
export interface DocsSite {
  id: string; name: string; url: string | null; guest: string
  git: { project: string; branch: string; mode: 'webhook' | 'polling'; webUrl: string | null } | null
  reachable: boolean; error: string | null
  build: { state: 'ok' | 'failed' | 'none'; at: number | null; seconds: number | null; commit: string | null; error: string | null; servingSince: number | null }
  pages: number | null
  search: { builtAt: number | null; pages: number; version: string | null } | null
  links: { checked: number; brokenCount: number; broken: Array<{ page: string; href: string }> }
  shots: { total: number; fresh: number; stalePages: ShotPage[]; okPages: number; problems: Array<{ page: string; problem: string }> }
  release: { version: string; date: string } | null
  tone: 'good' | 'warn' | 'bad'
  issues: string[]
}
export interface Overview { sites: DocsSite[]; gitlab: boolean; readAt: number }

export const TONE_WORD: Record<DocsSite['tone'], string> = { good: 'Healthy', warn: 'Needs a look', bad: 'Needs fixing' }

/** "just now", "4 min ago", "3 h ago", "2 d ago" from the clock passed in (tests fix it). */
export function ago(at: number | null, now: number): string {
  if (at === null || !Number.isFinite(at)) return 'never'
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 45) return 'just now'
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

export function seconds(v: number | null): string {
  if (v === null) return '--'
  if (v < 60) return `${v} s`
  return `${Math.floor(v / 60)} min ${String(v % 60).padStart(2, '0')} s`
}

/** The figures of the screenshot strip: how many pictures are fresh, old and missing. */
export function shotCounts(s: DocsSite['shots']): { fresh: number; stale: number; missing: number; total: number } {
  const rows = s.stalePages.flatMap(p => p.shots)
  const stale = rows.filter(r => r.state === 'stale').length
  const missing = rows.filter(r => r.state === 'missing').length
  // Pages with a stale shot also hold fresh ones; s.fresh counts every fresh picture on the site.
  return { fresh: s.fresh, stale, missing, total: Math.max(s.total, s.fresh + stale + missing) }
}

/** Width of each segment of the strip, in whole percent, adding up to 100 (or all zero when there are no pictures). */
export function stripWidths(c: { fresh: number; stale: number; missing: number; total: number }): { fresh: number; stale: number; missing: number } {
  if (!c.total) return { fresh: 0, stale: 0, missing: 0 }
  const f = Math.round((c.fresh / c.total) * 100), s = Math.round((c.stale / c.total) * 100)
  return { fresh: f, stale: s, missing: Math.max(0, 100 - f - s) }
}

/** The share of internal links that work, 0 to 100, for the ring (100 when none were checked). */
export function linkHealth(l: DocsSite['links']): number {
  if (!l.checked) return 100
  return Math.max(0, Math.round(((l.checked - l.brokenCount) / l.checked) * 100))
}

/** The site's whole answer for the ring on its card: pages built, or a word when there is none. */
export function pageWord(s: DocsSite): string {
  return s.pages === null ? '--' : String(s.pages)
}

/** A short line under a site's name: its source and how it publishes. */
export function sourceWord(s: DocsSite): string {
  if (!s.git) return 'Built in its own container'
  return `GitLab ${s.git.project} · ${s.git.branch} · ${s.git.mode === 'webhook' ? 'rebuilds on push' : 'checks every few minutes'}`
}

/** Pages worth naming on the card, with a cap so a long list never takes over. */
export function capped<T>(rows: T[], n: number): { shown: T[]; more: number } {
  return { shown: rows.slice(0, n), more: Math.max(0, rows.length - n) }
}
