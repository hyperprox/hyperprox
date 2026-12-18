// =============================================================================
//  HyperProx — each person's own preferences (so they follow them across devices)
//
//  The favourites pinned at the top of the side menu, an ordered list of nav ids (the page's address, e.g.
//  "/dashboard" or "/plugins/gitlab"), and the bell items this person cleared (bellDismissed: each item's key, the
//  shape of its text, its numbers, its tone and when; the bell decides from those whether it has changed since). Kept per sign-in email in data/users/prefs.json, mode 0600.
//  The server checks the shape (a short list of site-relative paths, no repeats); which of them still exist is
//  the menu's business, since plug-ins come and go.
// =============================================================================

import fs from 'node:fs'
import path from 'node:path'
import { normalizeEmail } from '../vault/bw-crypto'

export const MAX_FAVOURITES = 20
const NAV_ID = /^\/[A-Za-z0-9._~\-/%]{0,119}$/

export const MAX_BELL_DISMISSED = 300

/** A bell item cleared as it stood: it stays hidden until its text, a number in it, or its tone gets worse. */
export interface BellDismissal { key: string; sig: string; nums: number[]; tone: 'crit' | 'warn' | 'info'; at: number }

export interface Prefs { favourites: string[]; bellDismissed: BellDismissal[] }

const emptyPrefs = (): Prefs => ({ favourites: [], bellDismissed: [] })

/** The cleaned list of cleared bell items, or the plain reason it was refused. */
export function validateBellDismissed(v: unknown): { ok: true; value: BellDismissal[] } | { ok: false; error: string } {
  if (!Array.isArray(v)) return { ok: false, error: 'bellDismissed must be a list.' }
  if (v.length > MAX_BELL_DISMISSED) return { ok: false, error: `At most ${MAX_BELL_DISMISSED} cleared items.` }
  const out: BellDismissal[] = []
  const seen = new Set<string>()
  for (const x of v) {
    const ok = x && typeof x === 'object'
      && typeof x.key === 'string' && x.key.length > 0 && x.key.length <= 300
      && typeof x.sig === 'string' && /^[0-9a-f]{1,16}$/.test(x.sig)
      && Array.isArray(x.nums) && x.nums.length <= 20 && x.nums.every((n: unknown) => typeof n === 'number' && Number.isFinite(n))
      && (x.tone === 'crit' || x.tone === 'warn' || x.tone === 'info')
      && typeof x.at === 'number' && Number.isFinite(x.at) && x.at > 0
    if (!ok) return { ok: false, error: 'A cleared item is not in the expected shape.' }
    if (seen.has(x.key)) return { ok: false, error: 'A cleared item is listed twice.' }
    seen.add(x.key)
    out.push({ key: x.key, sig: x.sig, nums: [...x.nums], tone: x.tone, at: x.at })
  }
  return { ok: true, value: out }
}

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
        const b = validateBellDismissed(v?.bellDismissed ?? [])
        out[k] = { favourites: f.ok ? f.value : [], bellDismissed: b.ok ? b.value : [] }
      }
      return out
    } catch { return {} }
  }

  get(email: string): Prefs { return this.readAll()[normalizeEmail(email)] ?? emptyPrefs() }

  setFavourites(email: string, favourites: string[]): Prefs { return this.update(email, { favourites }) }

  setBellDismissed(email: string, bellDismissed: BellDismissal[]): Prefs { return this.update(email, { bellDismissed }) }

  /** Change the fields given and keep the rest. */
  update(email: string, change: Partial<Prefs>): Prefs {
    const all = this.readAll()
    const next = { ...(all[normalizeEmail(email)] ?? emptyPrefs()), ...change }
    all[normalizeEmail(email)] = next
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, this.file)
    return next
  }
}
