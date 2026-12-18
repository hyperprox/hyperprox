'use client'

// =============================================================================
//  HyperProx — the page head: where you are (crumb and page title), under the
//  top bar (AppBar.tsx). It is the first thing in the page's scroller and
//  sticks to its top, shrinking once the page has scrolled.
// =============================================================================

import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react'
import { usePathname } from 'next/navigation'
import Link from 'next/link'
import { pageMeta } from './nav'
import { useClusterName } from '@/lib/cluster-name'
import { scopeOf } from '@/lib/cluster-scope'
import { ScopeBar } from './ScopeBar'
import { pluginIdOf, resolvePageMeta } from '@/lib/page-title'
import { LOCAL_PLUGINS } from '@local-plugins'
import { nextCompact } from '@/lib/head-compact'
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

/** The nearest ancestor that scrolls (the shell's <main>); null when the page itself scrolls. */
function scrollerOf(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement ?? null; p && p !== document.body; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY
    if (o === 'auto' || o === 'scroll') return p
  }
  return null
}

/**
 * Keeps the head's place in the page the same height whether it is full or shrunk: measured full, the height is
 * remembered; shrunk, the difference becomes its bottom margin. So shrinking never moves the page under it.
 */
function holdFlow(el: HTMLElement, fullH: MutableRefObject<number>) {
  const h = el.getBoundingClientRect().height
  if (el.dataset.compact !== 'true') { fullH.current = h; el.style.marginBottom = ''; return }
  el.style.marginBottom = `${Math.max(0, Math.round(fullH.current - h))}px`
}

export function TopBar({ full = false }: { full?: boolean }) {
  const pathname = usePathname()
  const { crumb, title, crumbHref } = resolvePageMeta(pageMeta(pathname), pathname, usePluginNames(pathname), LOCAL_NAMES)
  // On a remote cluster's pages the strip above says which cluster; the home cluster's name (cached from the first load) must not be shown there.
  const homeName = useClusterName()
  const scope = scopeOf(pathname)
  const CLUSTER = scope ? '' : homeName
  // Once the page has scrolled, the title shrinks (the head is sticky and tall pages need the room). Two rules keep it
  // from flickering at the threshold (it did, on every page, in a loop: the head shrank, the page under it moved up,
  // the browser's scroll anchoring pulled the scroll position back under the threshold, the head grew, and so on):
  //  - the head's place in the page never changes height: when it shrinks, a bottom margin makes up the difference
  //    (holdFlow), so nothing below it moves and the scroll position never jumps; the content simply scrolls up under
  //    the smaller head;
  //  - hysteresis (lib/head-compact.ts): it shrinks past 64 px and grows again only under 16 px, so scrolling slowly, or a
  //    trackpad resting near the line, cannot toggle it.
  // Only the scroller the head sits in counts: a table or log box scrolling inside the page must not shrink it.
  const [compact, setCompact] = useState(false)
  const bar = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (full) { setCompact(false); return undefined }
    const scroller = scrollerOf(bar.current)
    const read = () => {
      const y = scroller ? scroller.scrollTop : window.scrollY
      setCompact(was => nextCompact(was, y))
    }
    const onScroll = (e: Event) => {
      const t = e.target
      if (scroller ? t === scroller : (t === document || t === document.documentElement)) read()
    }
    read()
    document.addEventListener('scroll', onScroll, { capture: true, passive: true })
    return () => document.removeEventListener('scroll', onScroll, { capture: true } as EventListenerOptions)
  }, [full, pathname])

  // The full head's height, measured while it is full; the shrunk head is given the rest as a bottom margin.
  const fullH = useRef(0)
  useLayoutEffect(() => { if (bar.current) holdFlow(bar.current, fullH) }, [compact, full, title, crumb, scope])

  // The head's height, published as --hx-top-h, so a page can park its own tab bar just under it (position: sticky).
  useEffect(() => {
    const el = bar.current
    if (!el) return undefined
    const root = document.documentElement
    const set = () => {
      holdFlow(el, fullH)
      root.style.setProperty('--hx-top-h', full ? '0px' : `${Math.round(el.getBoundingClientRect().height)}px`)
    }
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
