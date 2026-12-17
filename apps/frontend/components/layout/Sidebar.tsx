'use client'

// =============================================================================
//  HyperProx — the side menu
//
//  Navigation and nothing else. Pages sit in sections that fold (the choice is
//  remembered per person) and the section of the page you are on opens by
//  itself. Settings is the only thing pinned at the foot; the rest scrolls on its
//  own, so it works on a short laptop screen. It folds to icons on a wide
//  screen; under 900 px it is a drawer opened from the top bar's hamburger.
//  Plug-ins register at run time (and local ones at build time) and are listed
//  under Plug-ins. Any page can be pinned (the star, or right-click) into Favourites at the very top:
//  kept per person on the server, reordered by drag or from the menu.
// =============================================================================

import { useEffect, useRef, useState, type RefObject } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { NAV, isActive, type NavItem } from './nav'
import { useClusters } from '@/lib/clusters'
import { homeEquivalent, navActive, scopeOf, scopedHref } from '@/lib/cluster-scope'
import { useSession } from '@/lib/session'
import { navHasMoreBelow } from '@/lib/nav-scroll'
import { useMenuPlugins } from '@/lib/menu-plugins'
import { parseFolds, isOpen, toggleFold, openSection, sectionOf, foldKey, railKey, drawerKey, trapTab, reachable, drawerOwnsKey, OPEN_SECTION_EVENT, type Folds } from '@/lib/shell-nav'
import { useFavourites } from '@/lib/use-favourites'
import { togglePin, moveFav, dropFav, visibleFavs, reorderVisible, isPinned } from '@/lib/favourites'
import s from './shell.module.css'

const PLUGIN_SECTION = 'plugins'

/** Top of the menu while a remote cluster is chosen: whose pages the Cluster section is showing, and the way out. */
function ScopeBadge({ id, collapsed }: { id: string; collapsed: boolean }) {
  const { clusters } = useClusters()
  const name = clusters?.find(c => c.id === id)?.name ?? 'remote cluster'
  return (
    <div className={s.scopeSide} role="status" title={`You are on: ${name}`}>
      <span className={s.scopeSideTag}>{collapsed ? '●' : 'You are on'}</span>
      {!collapsed && <strong>{name}</strong>}
      {!collapsed && <Link href="/clusters" className={s.scopeSideBack}>‹ Command center</Link>}
    </div>
  )
}

export function Sidebar({ open, onClose, menuBtn }: { open: boolean; onClose: () => void; menuBtn: RefObject<HTMLButtonElement | null> }) {
  const pathname = usePathname()
  const { email } = useSession()
  // The Terminal wants the width, so there the menu starts folded to icons. That choice is its own (opening it there is
  // remembered for the Terminal only); every other page keeps the person's usual choice.
  const onDeck = pathname === '/terminal'
  const [collapsedGlobal, setCollapsed] = useState(false)
  const [deckFolded, setDeckFolded] = useState(true)
  const collapsed = onDeck ? deckFolded : collapsedGlobal
  const [folds, setFolds] = useState<Folds>({})
  const railRef = useRef<HTMLElement>(null)
  const plugins = useMenuPlugins(true)
  const { favs, set: setFavs } = useFavourites(email)
  const [ctx, setCtx] = useState<{ id: string; x: number; y: number } | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)
  const [overId, setOverId] = useState<string | null>(null)

  // What this person chose last time. Before it is read, the defaults stand.
  useEffect(() => {
    try {
      setDeckFolded(localStorage.getItem(`${railKey(email)}:deck`) !== '0')
      setCollapsed(localStorage.getItem(railKey(email)) === '1' || (!email && localStorage.getItem('hyperprox-rail') === '1'))
      setFolds(parseFolds(localStorage.getItem(foldKey(email))))
    } catch { /* private mode: nothing is remembered */ }
  }, [email])
  const remember = (next: Folds) => { setFolds(next); try { localStorage.setItem(foldKey(email), JSON.stringify(next)) } catch { /* private mode */ } }
  const setFold = (v: boolean) => {
    if (onDeck) { setDeckFolded(v); try { localStorage.setItem(`${railKey(email)}:deck`, v ? '1' : '0') } catch { /* private mode */ } return }
    setCollapsed(v); try { localStorage.setItem(railKey(email), v ? '1' : '0') } catch { /* private mode */ }
  }

  const main = NAV.slice(0, -1)
  const pinned = NAV[NAV.length - 1]
  const sections = NAV.map(g => ({ id: g.id, label: g.section, items: g.items.map(i => ({ href: i.href, label: i.label })) }))
  // A plug-in page's own address is not in NAV; it belongs to the Plug-ins section.
  const scope = scopeOf(pathname)
  const active = pathname.startsWith('/plugins') ? PLUGIN_SECTION : sectionOf(sections, scope ? homeEquivalent(pathname) : pathname)

  // Going to a page opens its section (the others stay as they were).
  useEffect(() => {
    setFolds(prev => { const next = openSection(prev, active); if (next !== prev) { try { localStorage.setItem(foldKey(email), JSON.stringify(next)) } catch { /* private mode */ } } return next })
  }, [active, email])

  // The demo tour points at links inside folded sections: it asks for the section to open (not remembered).
  useEffect(() => {
    const onOpen = (e: Event) => { const id = String((e as CustomEvent<string>).detail ?? ''); if (id) setFolds(prev => openSection(prev, id)) }
    window.addEventListener(OPEN_SECTION_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_SECTION_EVENT, onOpen)
  }, [])

  // A page chosen in the drawer ends the drawer's job.
  useEffect(() => { onClose() }, [pathname]) // eslint-disable-line react-hooks/exhaustive-deps

  // An open drawer: focus goes in and stays in (Tab wraps), Escape closes it and focus goes back to the hamburger.
  useEffect(() => {
    if (!open) return
    const back = menuBtn.current
    const rail = railRef.current
    const focusable = () => reachable(Array.from(rail?.querySelectorAll<HTMLElement>('a[href], button:not([disabled])') ?? []))
    focusable()[0]?.focus()
    const onKey = (e: KeyboardEvent) => {
      // Another dialog (the palette, a confirmation) has the keyboard: leave its keys alone.
      const act = document.activeElement
      if (!drawerOwnsKey(e, !!act && !rail?.contains(act) && !!act.closest('[aria-modal="true"]'))) return
      if (drawerKey(e.key, true) === 'close') { onClose(); return }
      if (e.key !== 'Tab') return
      const els = focusable()
      const to = trapTab(els.indexOf(document.activeElement as HTMLElement), els.length, e.shiftKey)
      if (to !== null) { e.preventDefault(); els[to].focus() }
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey); back?.focus() }
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  // More of the menu below the fold: a fade and a small cue, so nothing is hidden without a sign.
  const navRef = useRef<HTMLElement>(null)
  const [more, setMore] = useState(false)
  useEffect(() => {
    const el = navRef.current
    if (!el) return
    const check = () => setMore(navHasMoreBelow(el))
    check()
    el.addEventListener('scroll', check, { passive: true })
    window.addEventListener('resize', check)
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(check) : null
    ro?.observe(el)
    return () => { el.removeEventListener('scroll', check); window.removeEventListener('resize', check); ro?.disconnect() }
  }, [collapsed, folds, plugins.length])

  const menuPlugins = plugins.filter(p => p.inMenu)
  const pluginIcon = NAV.find(g => g.id === PLUGIN_SECTION)?.items[0]?.icon
  // Every page that can be pinned: the menu's own pages (not Settings, which is pinned already) and the plug-ins in it.
  const pinnable = new Map<string, { href: string; label: string; icon?: React.ReactNode; plugin: boolean }>()
  for (const g of main) for (const i of g.items) pinnable.set(i.href, { href: i.href, label: i.label, icon: i.icon, plugin: g.id === PLUGIN_SECTION })
  for (const p of menuPlugins) pinnable.set(p.href, { href: p.href, label: p.label, icon: pluginIcon, plugin: true })
  const shown = visibleFavs(favs, pinnable)
  const onFor = (href: string, plugin: boolean) => plugin
    ? pathname === href || (pathname.startsWith('/plugins/') && !menuPlugins.some(p => p.href === pathname) && href === '/plugins')
    : scope ? href !== '/clusters' && navActive(pathname, href, scope) : isActive(pathname, href)
  const reorder = (id: string, by: -1 | 1) => {
    const vis = shown.map(f => f.id)
    const moved = moveFav(vis, id, by)
    if (moved !== vis) setFavs(reorderVisible(favs, moved))
  }

  const pinStar = (id: string, label: string) => {
    const on = isPinned(favs, id)
    return (
      <button type="button" className={s.pinBtn} data-on={on ? 'true' : undefined} aria-pressed={on}
        aria-label={on ? `Unpin ${label} from favourites` : `Pin ${label} to favourites`} title={on ? 'Unpin from favourites' : 'Pin to favourites'}
        onClick={() => setFavs(togglePin(favs, id))}>
        <svg viewBox="0 0 24 24" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={2} strokeLinejoin="round" aria-hidden><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z" /></svg>
      </button>
    )
  }

  // One page in the menu. A page that can be pinned has its star at the right and a right-click menu; a favourite also drags.
  const link = (item: Pick<NavItem, 'href' | 'label'> & { icon?: React.ReactNode }, on: boolean, extra?: string, fav = false) => {
    const can = pinnable.has(item.href)
    return (
      <div key={(fav ? 'fav:' : '') + item.href} className={s.navRow} data-fav={fav ? 'true' : undefined} data-over={fav && overId === item.href && dragId !== item.href ? 'true' : undefined}
        draggable={fav && !collapsed ? true : undefined}
        onDragStart={fav ? e => { setDragId(item.href); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', item.href) } : undefined}
        onDragOver={fav && dragId ? e => { e.preventDefault(); setOverId(item.href) } : undefined}
        onDrop={fav ? e => { e.preventDefault(); if (dragId) { const vis = shown.map(f => f.id); const next = dropFav(vis, dragId, item.href); if (next !== vis) setFavs(reorderVisible(favs, next)) } setDragId(null); setOverId(null) } : undefined}
        onDragEnd={fav ? () => { setDragId(null); setOverId(null) } : undefined}
        onContextMenu={can ? e => {
          e.preventDefault()
          const r = e.currentTarget.getBoundingClientRect()
          setCtx({ id: item.href, x: e.clientX || r.left + 24, y: e.clientY || r.bottom })
        } : undefined}
        onKeyDown={fav ? e => { if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); reorder(item.href, e.key === 'ArrowUp' ? -1 : 1); requestAnimationFrame(() => (e.currentTarget.querySelector('a') as HTMLElement | null)?.focus()) } } : undefined}>
        <Link href={scopedHref(item.href, scope)} className={`${s.navLink} ${extra ?? ''}`} aria-current={on ? 'page' : undefined} title={collapsed ? item.label : undefined}>
          {item.icon}<span>{item.label}</span>
        </Link>
        {can && pinStar(item.href, item.label)}
      </div>
    )
  }

  // The right-click menu: closes on Escape, a click anywhere, a scroll or a resize.
  useEffect(() => {
    if (!ctx) return
    const close = () => setCtx(null)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close() } }
    window.addEventListener('click', close); window.addEventListener('resize', close); window.addEventListener('scroll', close, true); window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('click', close); window.removeEventListener('resize', close); window.removeEventListener('scroll', close, true); window.removeEventListener('keydown', onKey, true) }
  }, [ctx])
  const ctxRef = useRef<HTMLDivElement>(null)
  useEffect(() => { ctxRef.current?.querySelector<HTMLElement>('button')?.focus() }, [ctx])
  const ctxPos = shown.findIndex(f => f.id === ctx?.id)

  return (
    <>
      {open && <button className={s.veil} aria-label="Close the menu" tabIndex={-1} onClick={onClose} />}
      <aside id="hp-rail" ref={railRef} role={open ? 'dialog' : undefined} aria-modal={open ? true : undefined} className={`${s.rail} ${collapsed ? s.railCollapsed : ''} ${open ? s.railOpen : ''}`} aria-label="Side menu">
        <div className={s.railTop}>
          <button type="button" className={`${s.ghostBtn} ${s.collapseBtn}`} onClick={() => setFold(!collapsed)} aria-pressed={collapsed}
            aria-label={collapsed ? 'Expand the side menu' : 'Fold the side menu to icons'} title={collapsed ? 'Expand' : 'Fold to icons'}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden><path d={collapsed ? 'M9 5l7 7-7 7' : 'M15 5l-7 7 7 7'} /></svg>
          </button>
          {open && (
            <button type="button" className={`${s.ghostBtn} ${s.drawerClose}`} onClick={onClose} aria-label="Close the menu">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden><path d="M6 6l12 12M18 6 6 18" /></svg>
            </button>
          )}
        </div>

        {scope && <ScopeBadge id={scope} collapsed={collapsed} />}
        <nav ref={navRef} className={`${s.nav} ${s.navScroll}`} data-more={more ? 'true' : undefined} aria-label="Main">
          {shown.length > 0 && (
            <div className={s.section} data-section="favourites">
              {collapsed
                ? <div className={s.navRule} aria-hidden />
                : <div className={`${s.navHead} ${s.navHeadStatic}`}><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z" /></svg><span>Favourites</span></div>}
              <div role="group" aria-label="Favourites" className={s.sectionBody}>
                {shown.map(({ id, item }) => link(item, onFor(id, item.plugin), undefined, true))}
              </div>
            </div>
          )}
          {main.map(g => {
            const isPlug = g.id === PLUGIN_SECTION
            const expanded = collapsed || isOpen(folds, g.id)
            const panel = `hp-sec-${g.id}`
            return (
              <div key={g.id} className={s.section} data-section={g.id}>
                {collapsed
                  ? <div className={s.navRule} aria-hidden />
                  : (
                    <button type="button" className={s.navHead} aria-expanded={expanded} aria-controls={panel} onClick={() => remember(toggleFold(folds, g.id))}>
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden data-open={expanded}><path d="m9 6 6 6-6 6" /></svg>
                      <span>{g.section}</span>
                    </button>
                  )}
                <div id={panel} role="group" aria-label={g.section} hidden={!expanded} className={s.sectionBody}>
                  {g.items.map(item => link(item, isPlug ? pathname === item.href || (pathname.startsWith('/plugins/') && !menuPlugins.some(p => p.href === pathname)) : scope ? item.href !== '/clusters' && navActive(pathname, item.href, scope) : isActive(pathname, item.href)))}
                  {isPlug && !collapsed && menuPlugins.map(p => link({ href: p.href, label: p.label }, pathname === p.href, s.navSub))}
                </div>
              </div>
            )
          })}
        </nav>
        {more && (
          <button type="button" className={s.navMore} onClick={() => navRef.current?.scrollBy({ top: navRef.current.clientHeight * 0.8, behavior: 'smooth' })} aria-label="Scroll the menu: more below">
            <span>More</span> <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden><path d="m6 9 6 6 6-6" /></svg>
          </button>
        )}
        <nav className={`${s.nav} ${s.navPinned}`} aria-label="Settings">
          {pinned.items.map(item => link(item, isActive(pathname, item.href)))}
        </nav>
      </aside>
      {ctx && (
        <div ref={ctxRef} className={s.ctxMenu} role="menu" aria-label="Favourites" style={{ left: Math.min(ctx.x, (typeof window === 'undefined' ? 9999 : window.innerWidth) - 200), top: Math.min(ctx.y, (typeof window === 'undefined' ? 9999 : window.innerHeight) - 130) }} onClick={e => e.stopPropagation()}>
          <button type="button" role="menuitem" onClick={() => { setFavs(togglePin(favs, ctx.id)); setCtx(null) }}>{isPinned(favs, ctx.id) ? 'Unpin' : 'Pin to favourites'}</button>
          {ctxPos >= 0 && <button type="button" role="menuitem" disabled={ctxPos === 0} onClick={() => { reorder(ctx.id, -1); setCtx(null) }}>Move up</button>}
          {ctxPos >= 0 && <button type="button" role="menuitem" disabled={ctxPos === shown.length - 1} onClick={() => { reorder(ctx.id, 1); setCtx(null) }}>Move down</button>}
        </div>
      )}
    </>
  )
}
