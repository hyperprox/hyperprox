'use client'

// The plug-ins that appear in the side menu and the command palette. The built-in ones are read from /api/plugins (those
// that are set up); local ones (a private plug-in's own folder) come from the build and are always listed. Read once per
// page load and again when the menu asks (a plug-in just added shows up on the next page).

import { useEffect, useState } from 'react'
import { LOCAL_PLUGINS } from '@local-plugins'
import { menuPlugins, type MenuPlugin, type ListedPlugin } from './menu-plugins-pure'

export type { MenuPlugin }

let cache: { at: number; list: ListedPlugin[] } | null = null

export function useMenuPlugins(enabled = true): MenuPlugin[] {
  const [list, setList] = useState<ListedPlugin[]>(cache?.list ?? [])
  useEffect(() => {
    if (!enabled || (cache && Date.now() - cache.at < 60_000)) return
    let alive = true
    fetch('/api/plugins').then(r => (r.ok ? r.json() : null)).then(j => {
      if (!j?.success || !Array.isArray(j.data)) return
      cache = { at: Date.now(), list: j.data }
      if (alive) setList(j.data)
    }).catch(() => { /* the local plug-ins and the gallery link still stand */ })
    return () => { alive = false }
  }, [enabled])
  return menuPlugins(list, LOCAL_PLUGINS)
}
