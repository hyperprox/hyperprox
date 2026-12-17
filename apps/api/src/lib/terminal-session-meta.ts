// =============================================================================
//  HyperProx — Deck saved-session bookkeeping
//
//  Favourites, recent sessions, folders and tags for the Deck's session tree, one small JSON document per person.
//  Nothing secret lives here: the ids are host ids, and logins stay in the vault. Kept in the credential store like
//  manual hosts, so this needs no schema migration.
// =============================================================================

import { getCredential, setCredential } from './credentials'
import { CREDENTIAL_CATEGORY } from './terminal-hosts'

const PROVIDER = 'sessionmeta'

export interface SessionMeta {
  favourites: string[]
  recent:     string[]
  folders:    Record<string, string>
  tags:       Record<string, string[]>
}

export const emptySessionMeta = (): SessionMeta => ({ favourites: [], recent: [], folders: {}, tags: {} })

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 120

/** Accepts whatever the browser sent and keeps only well-formed, bounded values. */
export function normaliseSessionMeta(raw: unknown): SessionMeta {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const ids = (v: unknown, max: number) => (Array.isArray(v) ? [...new Set(v.filter(isId))].slice(0, max) : [])
  const folders: Record<string, string> = {}
  if (r.folders && typeof r.folders === 'object') {
    for (const [k, v] of Object.entries(r.folders as object).slice(0, 1000)) {
      if (isId(k) && typeof v === 'string' && v.trim()) folders[k] = v.trim().slice(0, 40)
    }
  }
  const tags: Record<string, string[]> = {}
  if (r.tags && typeof r.tags === 'object') {
    for (const [k, v] of Object.entries(r.tags as object).slice(0, 1000)) {
      if (!isId(k) || !Array.isArray(v)) continue
      const t = [...new Set(v.filter((x): x is string => typeof x === 'string').map(x => x.trim().toLowerCase().slice(0, 24)).filter(Boolean))].slice(0, 12)
      if (t.length) tags[k] = t
    }
  }
  return { favourites: ids(r.favourites, 500), recent: ids(r.recent, 8), folders, tags }
}

const keyFor = (email: string) => email.toLowerCase().slice(0, 200) || 'anonymous'

export async function loadSessionMeta(email: string): Promise<SessionMeta> {
  const raw = await getCredential(CREDENTIAL_CATEGORY, PROVIDER, keyFor(email))
  if (!raw) return emptySessionMeta()
  try { return normaliseSessionMeta(JSON.parse(raw)) } catch { return emptySessionMeta() }
}

export async function saveSessionMeta(email: string, meta: SessionMeta): Promise<void> {
  await setCredential(CREDENTIAL_CATEGORY, PROVIDER, keyFor(email), JSON.stringify(meta), false)
}

// ---------------------------------------------------------------------------
//  Snippets: named commands a person keeps to send to a terminal. Their own list; never shared, never a secret store
//  (the panel says so).
// ---------------------------------------------------------------------------

export interface Snippet { id: string; name: string; command: string; folder?: string }

const SNIPPET_PROVIDER = 'snippets'
export const SNIPPETS_MAX = 200

export function normaliseSnippets(raw: unknown): Snippet[] {
  const list = Array.isArray(raw) ? raw : []
  const seen = new Set<string>()
  const out: Snippet[] = []
  for (const r of list.slice(0, SNIPPETS_MAX)) {
    if (!r || typeof r !== 'object') continue
    const o = r as Record<string, unknown>
    const name = typeof o.name === 'string' ? o.name.trim().slice(0, 60) : ''
    const command = typeof o.command === 'string' ? o.command.replace(/\r\n?/g, '\n').slice(0, 4000) : ''
    if (!name || !command.trim()) continue
    let id = typeof o.id === 'string' && /^[a-z0-9-]{1,40}$/i.test(o.id) ? o.id : ''
    if (!id || seen.has(id)) id = `s${out.length + 1}-${Math.random().toString(36).slice(2, 8)}`
    seen.add(id)
    const folder = typeof o.folder === 'string' ? o.folder.trim().slice(0, 40) : ''
    out.push({ id, name, command, ...(folder ? { folder } : {}) })
  }
  return out
}

export async function loadSnippets(email: string): Promise<Snippet[]> {
  const raw = await getCredential(CREDENTIAL_CATEGORY, SNIPPET_PROVIDER, keyFor(email))
  if (!raw) return []
  try { return normaliseSnippets(JSON.parse(raw)) } catch { return [] }
}

export async function saveSnippets(email: string, list: Snippet[]): Promise<void> {
  await setCredential(CREDENTIAL_CATEGORY, SNIPPET_PROVIDER, keyFor(email), JSON.stringify(list), false)
}
