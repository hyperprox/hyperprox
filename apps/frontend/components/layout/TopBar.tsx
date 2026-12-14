'use client'

// =============================================================================
//  HyperProx — the page head: where you are (crumb and page title), under the
//  top bar (AppBar.tsx). It is the first thing in the page's scroller and
//  sticks to its top, shrinking once the page has scrolled.
// =============================================================================

import { useEffect, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import Link from 'next/link'
import { pageMeta } from './nav'
import { useClusterName } from '@/lib/cluster-name'
import { scopeOf } from '@/lib/cluster-scope'
import { ScopeBar } from './ScopeBar'
import { pluginIdOf, resolvePageMeta } from '@/lib/page-title'
import { LOCAL_PLUGINS } from '@local-plugins'
import s from './shell.module.css'

const LOCAL_NAMES: Record<string, string> = Object.fromEntries(LOCAL_PLUGINS.map(p => [p.id, p.name]))

// The plug-in list, read once per page load and only on a plug-in page, for the page's title.
let pluginNames: Record<string, string> | null = null
function usePluginNames(pathname: string): Record<string, string> | null {
  const [names, setNames] = useState(pluginNames)
  const want = pluginIdOf(pathname) !== null
  useEffect(() => {
    if (!want || pluginNames) return
    let alive = true
    fetch('/api/plugins').then(r => r.json()).then(j => {
      if (!j?.success || !Array.isArray(j.data)) return
      pluginNames = Object.fromEntries(j.data.map((p: { id: string; name: string }) => [p.id, p.name]))
      if (alive) setNames(pluginNames)
    }).catch(() => { /* the built-in names stand in */ })
    return () => { alive = false }
  }, [want])
  return names
}

export function TopBar({ full = false }: { full?: boolean }) {
  const pathname = usePathname()
  const { crumb, title, crumbHref } = resolvePageMeta(pageMeta(pathname), pathname, usePluginNames(pathname), LOCAL_NAMES)
  // On a remote cluster's pages the strip above says which cluster; the home cluster's name (cached from the first load) must not be shown there.
  const homeName = useClusterName()
  const scope = scopeOf(pathname)
  const CLUSTER = scope ? '' : homeName
  // Once the page has scrolled, the title shrinks (the head is sticky and tall pages need the room).
  const [compact, setCompact] = useState(false)
  useEffect(() => {
    const onScroll = (e: Event) => {
      const t = e.target as { scrollTop?: number } | Document | null
      const y = t && 'scrollTop' in t && typeof t.scrollTop === 'number' ? t.scrollTop : window.scrollY
      setCompact(y > 60)
    }
    document.addEventListener('scroll', onScroll, { capture: true, passive: true })
    return () => document.removeEventListener('scroll', onScroll, { capture: true } as EventListenerOptions)
  }, [])

  // The head's height, published as --hx-top-h, so a page can park its own tab bar just under it (position: sticky).
  const bar = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = bar.current
    if (!el) return undefined
    const root = document.documentElement
    const set = () => root.style.setProperty('--hx-top-h', full ? '0px' : `${Math.round(el.getBoundingClientRect().height)}px`)
    set()
    if (typeof ResizeObserver === 'undefined') return () => root.style.removeProperty('--hx-top-h')
    const ro = new ResizeObserver(set)
    ro.observe(el)
    return () => { ro.disconnect(); root.style.removeProperty('--hx-top-h') }
  }, [full])

  return (
    <div ref={bar} className={`${s.top} ${full ? s.topFull : ''}`} data-compact={compact && !full ? 'true' : undefined}>
      {scope && !full && <ScopeBar />}
      <div className={s.titleBlock}>
        {crumbHref
          ? <Link href={crumbHref} className={s.crumb}>← {crumb}</Link>
          : <span className={s.crumb}>{crumb}{CLUSTER ? ` · ${CLUSTER}` : ''}</span>}
        <h1 className={s.title}>{title}</h1>
      </div>
    </div>
  )
}
