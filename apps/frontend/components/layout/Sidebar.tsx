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
//  under Plug-ins.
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
  const [collapsed, setCollapsed] = useState(false)
  const [folds, setFolds] = useState<Folds>({})
  const railRef = useRef<HTMLElement>(null)
  const plugins = useMenuPlugins(true)

  // What this person chose last time. Before it is read, the defaults stand.
  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem(railKey(email)) === '1' || (!email && localStorage.getItem('hyperprox-rail') === '1'))
      setFolds(parseFolds(localStorage.getItem(foldKey(email))))
    } catch { /* private mode: nothing is remembered */ }
  }, [email])
  const remember = (next: Folds) => { setFolds(next); try { localStorage.setItem(foldKey(email), JSON.stringify(next)) } catch { /* private mode */ } }
  const setFold = (v: boolean) => { setCollapsed(v); try { localStorage.setItem(railKey(email), v ? '1' : '0') } catch { /* private mode */ } }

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

  const link = (item: Pick<NavItem, 'href' | 'label'> & { icon?: React.ReactNode }, on: boolean, extra?: string) => (
    <Link key={item.href} href={scopedHref(item.href, scope)} className={`${s.navLink} ${extra ?? ''}`} aria-current={on ? 'page' : undefined} title={collapsed ? item.label : undefined}>
      {item.icon}<span>{item.label}</span>
    </Link>
  )
  const menuPlugins = plugins.filter(p => p.inMenu)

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
    </>
  )
}
