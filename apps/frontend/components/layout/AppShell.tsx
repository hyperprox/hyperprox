'use client'

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { usePathname } from 'next/navigation'
import { Sidebar } from './Sidebar'
import { AppBar } from './AppBar'
import { Palette } from './Palette'
import { isPaletteChord, isSlashChord } from '@/lib/shell-nav'
import { TopBar } from './TopBar'
import { SessionProvider } from '@/lib/session'
import { DemoBanner, DemoLayer } from '@/components/demo/DemoLayer'
import { ConfirmHost } from '@/components/vault/ConfirmHost'
import { AiPanelProvider } from '@/components/ai/panel/PanelProvider'
import { AiPanel } from '@/components/ai/panel/AiPanel'
import s from './shell.module.css'

/** Pages that fill the whole window (the Deck's terminals) get the frame without the page padding or scroll. */
const FULL = ['/terminal']

/** The sign-in page stands alone: no navigation to a vault that is locked. */
export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const [drawer, setDrawer] = useState(false)
  const [palette, setPalette] = useState(false)
  const menuBtn = useRef<HTMLButtonElement>(null)
  const bare = pathname === '/login' || pathname === '/join'
  const full = FULL.some(p => pathname === p || pathname.startsWith(p + '/'))
  // The palette opens over everything: an open drawer closes first, so the two never fight over the keyboard.
  const openPalette = () => { setDrawer(false); setPalette(true) }
  // Ctrl/Cmd+K from anywhere; "/" when nobody is typing. Not on the sign-in pages.
  useEffect(() => {
    // The Deck owns these keys on its own page: Ctrl/Cmd+K opens its host quick-open and "/" searches its session list.
    // The top bar's search stays one click away there.
    if (bare || pathname === '/terminal') return
    const onKey = (e: KeyboardEvent) => {
      if (isPaletteChord(e) || isSlashChord(e, e.target as HTMLElement | null)) { e.preventDefault(); setDrawer(false); setPalette(true) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [bare, pathname])
  if (bare) {
    return (
      <SessionProvider>
        <main className="flex-1 min-h-0 min-w-0 overflow-y-auto" style={{ height: '100dvh' }}>{children}</main>
      </SessionProvider>
    )
  }
  return (
    <SessionProvider>
      <AiPanelProvider>
      <div className={s.app}>
        <AppBar drawerOpen={drawer} onMenu={() => setDrawer(true)} onPalette={openPalette} menuBtn={menuBtn} />
        <div className={s.body}>
          <Sidebar open={drawer} onClose={() => setDrawer(false)} menuBtn={menuBtn} />
          <div className={s.col}>
            <main id="main" className={`${s.main} ${full ? s.mainFull : ''}`}>
              <DemoBanner />
              <TopBar full={full} />
              <div className={`${s.content} ${full ? s.contentFull : ''}`}>{children}</div>
            </main>
          </div>
          {/* The AI panel, on every page: it keeps its conversation while the page changes (components/ai/panel).
              It sits in the row beside the page, as before: its rail is 100% tall and would squeeze the row to nothing in the column. */}
          <AiPanel />
        </div>
      </div>
      {/* On the page body, not inside the top bar: its own stacking order then puts it above the drawer and the AI button. */}
      {palette && createPortal(<Palette onClose={() => setPalette(false)} />, document.body)}
      </AiPanelProvider>
      <DemoLayer />
      {/* The one confirmation dialog for every page (lib/confirm-bus.ts). */}
      <ConfirmHost />
    </SessionProvider>
  )
}
