// Which plug-ins the menu lists, and in what order. Pure, so it can be tested.

export interface ListedPlugin { id: string; name: string; description?: string; configured?: boolean }
export interface MenuPlugin { href: string; label: string; local: boolean; keywords: string; /** Set up (or local): listed in the menu. Every plug-in is in the palette. */ inMenu: boolean }

/** Built-in plug-ins first (by name), then every local one. Only the set-up ones and the local ones are in the menu; the rest are on the gallery and in the palette. */
export function menuPlugins(listed: ListedPlugin[], local: Array<{ id: string; name: string; description?: string }>): MenuPlugin[] {
  const built = listed.filter(p => p && p.id)
    .map(p => ({ href: `/plugins/${encodeURIComponent(p.id)}`, label: p.name || p.id, local: false, inMenu: p.configured !== false, keywords: `plugin integration ${p.description ?? ''}` }))
    .sort((a, b) => a.label.localeCompare(b.label))
  const mine = local.map(p => ({ href: `/plugins/local/${encodeURIComponent(p.id)}`, label: p.name, local: true, inMenu: true, keywords: `plugin local private ${p.description ?? ''}` }))
    .sort((a, b) => a.label.localeCompare(b.label))
  return [...built, ...mine]
}
