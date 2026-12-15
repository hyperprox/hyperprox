// =============================================================================
//  Favourites in the side menu: the pure rules, free of React and the browser so they can be tested.
//  A favourite is a nav id, which is the page's address ("/dashboard", "/plugins/gitlab"). The list is kept per person
//  on the server (/api/auth/prefs) and cached in this browser so the menu paints at once.
// =============================================================================

export const MAX_FAVOURITES = 20

export const favKey = (email?: string) => `hyperprox-nav-favs:${email || 'anon'}`

/** What the browser remembered (JSON array of ids); anything unreadable is an empty list. */
export function parseFavs(raw: unknown): string[] {
  let v: unknown = raw
  if (typeof raw === 'string') { try { v = JSON.parse(raw) } catch { return [] } }
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const x of v) if (typeof x === 'string' && x.startsWith('/') && !out.includes(x)) out.push(x)
  return out.slice(0, MAX_FAVOURITES)
}

export const isPinned = (favs: string[], id: string) => favs.includes(id)

/** Pins a page at the end of the list, or unpins it. The same list when the limit is reached. */
export function togglePin(favs: string[], id: string): string[] {
  if (favs.includes(id)) return favs.filter(x => x !== id)
  return favs.length >= MAX_FAVOURITES ? favs : [...favs, id]
}

/** Moves one favourite a step up (-1) or down (1). The same list at either end. */
export function moveFav(favs: string[], id: string, by: -1 | 1): string[] {
  const i = favs.indexOf(id)
  const j = i + by
  if (i < 0 || j < 0 || j >= favs.length) return favs
  const next = [...favs]
  ;[next[i], next[j]] = [next[j], next[i]]
  return next
}

/** Drag and drop: `id` takes the place of `onto` (the others shift). */
export function dropFav(favs: string[], id: string, onto: string): string[] {
  const from = favs.indexOf(id)
  const to = favs.indexOf(onto)
  if (from < 0 || to < 0 || from === to) return favs
  const next = favs.filter(x => x !== id)
  next.splice(to, 0, id)
  return next
}

/** The favourites that still exist, in order. Pages that are gone (an uninstalled plug-in) are left out of the display only. */
export function visibleFavs<T>(favs: string[], known: Map<string, T>): Array<{ id: string; item: T }> {
  const out: Array<{ id: string; item: T }> = []
  for (const id of favs) { const item = known.get(id); if (item) out.push({ id, item }) }
  return out
}

/** A new order of the visible favourites, written back without losing the hidden ones (they keep their place at the end). */
export function reorderVisible(favs: string[], visibleNext: string[]): string[] {
  const shown = new Set(visibleNext)
  return [...visibleNext, ...favs.filter(x => !shown.has(x))]
}
