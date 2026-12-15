// =============================================================================
//  HyperProx — website updates: the optional weekly window
//
//  Off by default. A window opens on one weekday at one hour (the server's clock) and lasts a few hours; a site
//  is attempted once per window. "minor" takes only updates that do not change the major version, "all" takes
//  everything. A site is never attempted while anything else is busy (an Updates run, an install, another site).
// =============================================================================

import type { UpdateMode } from './plan'

export interface SiteSettings { enabled: boolean; mode: UpdateMode; day: number; hour: number; hours: number; keepHours: number }
export const DEFAULT_SETTINGS: SiteSettings = { enabled: false, mode: 'minor', day: 0, hour: 3, hours: 3, keepHours: 24 }

const int = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi

export function checkSettings(raw: unknown): { value?: SiteSettings; error?: string } {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const v: SiteSettings = { ...DEFAULT_SETTINGS, ...(r as Partial<SiteSettings>) }
  if (typeof v.enabled !== 'boolean') return { error: 'Enabled is on or off.' }
  if (v.mode !== 'minor' && v.mode !== 'all') return { error: 'The mode is "minor" (minor and security only) or "all".' }
  if (!int(v.day, 0, 6)) return { error: 'The day is 0 (Sunday) to 6 (Saturday).' }
  if (!int(v.hour, 0, 23)) return { error: 'The start hour is 0 to 23.' }
  if (!int(v.hours, 1, 12)) return { error: 'The window is 1 to 12 hours long.' }
  if (!int(v.keepHours, 0, 168)) return { error: 'The snapshot is kept 0 to 168 hours.' }
  return { value: { enabled: v.enabled, mode: v.mode, day: v.day, hour: v.hour, hours: v.hours, keepHours: v.keepHours } }
}

/** The start (ms) of the window that contains `now`, or null. A window may run past midnight. */
export function windowStart(now: Date, s: SiteSettings): number | null {
  for (let back = 0; back <= 1; back++) {
    const c = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, s.hour, 0, 0, 0)
    if (c.getDay() !== s.day) continue
    const t = c.getTime()
    if (t <= now.getTime() && now.getTime() < t + s.hours * 3_600_000) return t
  }
  return null
}

/** Whether a scheduled attempt is due: the window is open, the site has not been tried in it, and nothing else is busy. */
export function dueNow(now: Date, s: SiteSettings, lastWindow: number | null, busy: boolean): { due: boolean; window: number | null; why?: string } {
  if (!s.enabled) return { due: false, window: null }
  const w = windowStart(now, s)
  if (w === null) return { due: false, window: null }
  if (lastWindow === w) return { due: false, window: w, why: 'already tried in this window' }
  if (busy) return { due: false, window: w, why: 'something else is running; waiting' }
  return { due: true, window: w }
}
