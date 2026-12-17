// Saved-session bookkeeping for the Deck tree: favourites, recent, folders and tags. Kept per person on the server
// (GET/PUT /api/terminal/session-meta). Pure functions only, so the tree is easy to test.
import type { DeckEntry, SessionSource } from './sources'

export interface SessionMeta {
  favourites: string[]
  recent: string[]
  /** entry id -> folder name */
  folders: Record<string, string>
  /** entry id -> tags */
  tags: Record<string, string[]>
}

export const RECENT_MAX = 8

export const emptyMeta = (): SessionMeta => ({ favourites: [], recent: [], folders: {}, tags: {} })

export function toggleFavourite(m: SessionMeta, id: string): SessionMeta {
  const has = m.favourites.includes(id)
  return { ...m, favourites: has ? m.favourites.filter(x => x !== id) : [...m.favourites, id] }
}

export function touchRecent(m: SessionMeta, id: string): SessionMeta {
  return { ...m, recent: [id, ...m.recent.filter(x => x !== id)].slice(0, RECENT_MAX) }
}

export function setFolder(m: SessionMeta, id: string, folder: string): SessionMeta {
  const f = folder.trim().slice(0, 40)
  const folders = { ...m.folders }
  if (f) folders[id] = f; else delete folders[id]
  return { ...m, folders }
}

export function parseTags(text: string): string[] {
  return [...new Set(text.split(',').map(t => t.trim().toLowerCase().slice(0, 24)).filter(Boolean))].slice(0, 12)
}

export function setTags(m: SessionMeta, id: string, tags: string[]): SessionMeta {
  const next = { ...m.tags }
  if (tags.length) next[id] = tags; else delete next[id]
  return { ...m, tags: next }
}

export interface TreeGroup { key: string; title: string | null; entries: DeckEntry[] }
export interface TreeSection {
  key: string
  title: string
  kind: 'favourites' | 'recent' | 'folder' | 'source'
  groups: TreeGroup[]
  count: number
}

/** True when the search text matches the name, address, group, folder or a tag. */
export function matches(e: DeckEntry, m: SessionMeta, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const hay = [e.name, e.address ?? '', e.group, e.subtitle ?? '', m.folders[e.id] ?? '', ...(m.tags[e.id] ?? [])]
  return hay.some(h => h.toLowerCase().includes(q))
}

/**
 * Favourites, Recent, then the person's folders, then one section per source (grouped by node or remote). An entry
 * filed into a folder lives there rather than under its source heading; favourites and recent are shortcuts and
 * repeat it. A search hides empty sections.
 */
export function buildTree(sources: SessionSource[], m: SessionMeta, query = ''): TreeSection[] {
  const sorted = [...sources].sort((a, b) => a.order - b.order)
  const byId = new Map<string, DeckEntry>()
  for (const s of sorted) for (const e of s.entries) byId.set(e.id, e)
  const shown = (e: DeckEntry) => matches(e, m, query)
  const out: TreeSection[] = []
  const flat = (key: string, title: string, kind: TreeSection['kind'], entries: DeckEntry[]) => {
    if (!entries.length) return
    out.push({ key, title, kind, groups: [{ key, title: null, entries }], count: entries.length })
  }

  flat('favourites', 'Favourites', 'favourites', m.favourites.map(i => byId.get(i)).filter((e): e is DeckEntry => !!e && shown(e)))
  flat('recent', 'Recent', 'recent', m.recent.map(i => byId.get(i)).filter((e): e is DeckEntry => !!e && shown(e)))

  const folderNames = [...new Set(Object.entries(m.folders).filter(([id]) => byId.has(id)).map(([, f]) => f))].sort((a, b) => a.localeCompare(b))
  for (const f of folderNames) {
    const entries = Object.entries(m.folders).filter(([id, name]) => name === f && byId.has(id)).map(([id]) => byId.get(id)!).filter(shown)
    flat(`folder:${f}`, f, 'folder', entries.sort((a, b) => a.name.localeCompare(b.name)))
  }

  for (const s of sorted) {
    const groups = new Map<string, DeckEntry[]>()
    for (const e of s.entries) {
      if (m.folders[e.id] || !shown(e)) continue
      if (!groups.has(e.group)) groups.set(e.group, [])
      groups.get(e.group)!.push(e)
    }
    const list = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))
      .map(([title, entries]) => ({ key: `${s.id}:${title}`, title, entries: entries.sort((a, b) => a.name.localeCompare(b.name)) }))
    const count = list.reduce((n, g) => n + g.entries.length, 0)
    if (count || (!query.trim() && !s.loading && s.emptyHint)) out.push({ key: `source:${s.id}`, title: s.label, kind: 'source', groups: list, count })
  }
  return out
}

/** Tidy anything read back from the server into a SessionMeta. */
export function normaliseMeta(raw: unknown): SessionMeta {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const strs = (v: unknown, max: number) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max) : [])
  const folders: Record<string, string> = {}
  if (r.folders && typeof r.folders === 'object') for (const [k, v] of Object.entries(r.folders)) if (typeof v === 'string' && v.trim()) folders[k] = v.trim().slice(0, 40)
  const tags: Record<string, string[]> = {}
  if (r.tags && typeof r.tags === 'object') for (const [k, v] of Object.entries(r.tags)) { const t = strs(v, 12); if (t.length) tags[k] = t }
  return { favourites: strs(r.favourites, 500), recent: strs(r.recent, RECENT_MAX), folders, tags }
}
