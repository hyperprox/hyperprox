// =============================================================================
//  HyperProx — clearing bell items
//
//  A bell item is a live condition, not a message, so clearing one hides it as it stands now. It comes back when
//  it changes or gets worse:
//    - its tone gets worse (info → warning → critical),
//    - a number in it goes up (3 guests → 4 guests; 91% → 93%),
//    - its words change (anything other than its numbers), or its key changes (a new item),
//    - it is critical and was cleared 24 hours ago or more, and is still there.
//  A number going down keeps it hidden: it is getting better.
//
//  Dismissals are a person's own, kept on the server with their preferences (PUT /api/auth/prefs { bellDismissed }).
// =============================================================================

import type { BellItem, BellTone } from './bell-items'

export interface BellDismissal { key: string; sig: string; nums: number[]; tone: BellTone; at: number }

export const CRIT_COMES_BACK_MS = 24 * 60 * 60_000
export const MAX_DISMISSED = 300

const RANK: Record<BellTone, number> = { crit: 0, warn: 1, info: 2 }
const NUM = /\d+(?:\.\d+)?/g

/** FNV-1a, 32 bits, as hex: a short stand-in for the item's words, so the server keeps no text. */
function fnv(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }
  return h.toString(16)
}

/** What a dismissal remembers of an item: the shape of its words (numbers blanked) and the numbers themselves. */
export function itemShape(item: Pick<BellItem, 'title' | 'detail'>): { sig: string; nums: number[] } {
  const text = `${item.title}\n${item.detail ?? ''}`
  return { sig: fnv(text.replace(NUM, '#')), nums: (text.match(NUM) ?? []).slice(0, 20).map(Number) }
}

export function dismissalFor(item: BellItem, now: number): BellDismissal {
  return { key: item.key, ...itemShape(item), tone: item.tone, at: now }
}

/** True while `item` is still the thing that was cleared, and not worse. */
export function stillCleared(item: BellItem, d: BellDismissal | undefined, now: number): boolean {
  if (!d || d.key !== item.key) return false
  if (RANK[item.tone] < RANK[d.tone]) return false
  const { sig, nums } = itemShape(item)
  if (sig !== d.sig || nums.length !== d.nums.length) return false
  if (nums.some((n, i) => n > d.nums[i])) return false
  if (item.tone === 'crit' && now - d.at >= CRIT_COMES_BACK_MS) return false
  return true
}

/** The items to show, and the ones the person cleared that are still as they were. */
export function splitCleared(items: BellItem[] | null, dismissed: BellDismissal[], now: number): { shown: BellItem[] | null; cleared: BellItem[] } {
  if (items === null) return { shown: null, cleared: [] }
  const byKey = new Map(dismissed.map(d => [d.key, d]))
  const shown: BellItem[] = [], cleared: BellItem[] = []
  for (const it of items) (stillCleared(it, byKey.get(it.key), now) ? cleared : shown).push(it)
  return { shown, cleared }
}

/**
 * The dismissal list after clearing `clear`: those items as they stand now replace any older entry for the same key,
 * and entries for items that are no longer on the bell at all are dropped (when the condition comes back it is new).
 */
export function withCleared(dismissed: BellDismissal[], clear: BellItem[], current: BellItem[], now: number): BellDismissal[] {
  const live = new Set(current.map(i => i.key))
  const fresh = new Map(clear.map(i => [i.key, dismissalFor(i, now)]))
  const kept = dismissed.filter(d => live.has(d.key) && !fresh.has(d.key))
  return [...kept, ...fresh.values()].slice(-MAX_DISMISSED)
}

/** The dismissal list after bringing `restore` back (by key). */
export function withRestored(dismissed: BellDismissal[], restore: Array<Pick<BellItem, 'key'>>): BellDismissal[] {
  const keys = new Set(restore.map(i => i.key))
  return dismissed.filter(d => !keys.has(d.key))
}

/** Whatever the server sent, as a list the bell can use (anything malformed is left out). */
export function normaliseDismissed(raw: unknown): BellDismissal[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((d: any) => d && typeof d.key === 'string' && typeof d.sig === 'string' && Array.isArray(d.nums)
    && (d.tone === 'crit' || d.tone === 'warn' || d.tone === 'info') && typeof d.at === 'number') as BellDismissal[]
}
