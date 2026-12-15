// =============================================================================
//  HyperProx — each person's own preferences (so they follow them across devices)
//
//  Today: the favourites pinned at the top of the side menu, an ordered list of nav ids (the page's address, e.g.
//  "/dashboard" or "/plugins/gitlab"). Kept per sign-in email in data/users/prefs.json, mode 0600.
//  The server checks the shape (a short list of site-relative paths, no repeats); which of them still exist is
//  the menu's business, since plug-ins come and go.
// =============================================================================

import fs from 'node:fs'
import path from 'node:path'
import { normalizeEmail } from '../vault/bw-crypto'

export const MAX_FAVOURITES = 20
const NAV_ID = /^\/[A-Za-z0-9._~\-/%]{0,119}$/

export interface Prefs { favourites: string[] }

export function defaultPrefsFile(): string {
  const root = process.env.HYPERPROX_DATA_DIR || path.resolve(__dirname, '..', '..', '..', '..', '..', 'data')
  return path.join(root, 'users', 'prefs.json')
}

/** The cleaned list, or the plain reason it was refused. */
export function validateFavourites(v: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(v)) return { ok: false, error: 'favourites must be a list.' }
  if (v.length > MAX_FAVOURITES) return { ok: false, error: `At most ${MAX_FAVOURITES} favourites.` }
  const seen = new Set<string>()
  for (const x of v) {
    if (typeof x !== 'string' || !NAV_ID.test(x) || x.includes('..') || x.includes('//')) return { ok: false, error: 'Every favourite must be a page address such as /dashboard.' }
    if (seen.has(x)) return { ok: false, error: 'A favourite is listed twice.' }
    seen.add(x)
  }
  return { ok: true, value: [...v] as string[] }
}

export class PrefStore {
  constructor(private file: string = defaultPrefsFile()) {}

  private readAll(): Record<string, Prefs> {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (!j || typeof j !== 'object' || Array.isArray(j)) return {}
      const out: Record<string, Prefs> = {}
      for (const [k, v] of Object.entries(j as Record<string, any>)) {
        const f = validateFavourites(v?.favourites)
        out[k] = { favourites: f.ok ? f.value : [] }
      }
      return out
    } catch { return {} }
  }

  get(email: string): Prefs { return this.readAll()[normalizeEmail(email)] ?? { favourites: [] } }

  setFavourites(email: string, favourites: string[]): Prefs {
    const all = this.readAll()
    const next = { favourites }
    all[normalizeEmail(email)] = next
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, this.file)
    return next
  }
}
