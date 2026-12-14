'use client'

// =============================================================================
//  HyperProx — the top bar
//
//  One bar across the whole window, above the menu and the page: the logo, the
//  command palette (Ctrl/Cmd+K), the alerts bell, the vault lock and the
//  account menu. On a phone it also carries the hamburger that opens the menu
//  drawer. Nothing in it needs the menu to be open. The palette itself is
//  owned by AppShell, which draws it over everything and closes the drawer first.
// =============================================================================

import { useEffect, useState, type RefObject } from 'react'
import Link from 'next/link'
import { useSession } from '@/lib/session'
import { AlertsBell } from './AlertsBell'
import { VaultLock } from './VaultLock'
import { AccountMenu } from './AccountMenu'
import { UpdateChip } from './UpdateChip'
import { DemoBadge } from './DemoBadge'
import { useLive } from './useLive'
import s from './shell.module.css'

export function AppBar({ drawerOpen, onMenu, onPalette, menuBtn }: { drawerOpen: boolean; onMenu: () => void; onPalette: () => void; menuBtn: RefObject<HTMLButtonElement | null> }) {
  const { status } = useSession()
  const live = useLive()
  // The shortcut's name depends on the platform. Read after the first render, so the server's markup and the
  // browser's first render match (a Mac would otherwise differ on every load).
  const [mac, setMac] = useState(false)
  useEffect(() => { setMac(/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '')) }, [])

  return (
    <header className={s.appBar} data-tour="appbar">
      <button ref={menuBtn} type="button" className={`${s.barBtn} ${s.hamburger}`} onClick={onMenu} aria-label="Open the menu" aria-expanded={drawerOpen} aria-controls="hp-rail">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden><path d="M4 7h16M4 12h16M4 17h16" /></svg>
      </button>
      <Link href="/dashboard" className={s.logo} aria-label="HyperProx dashboard">
        <span className={s.logoMark} aria-hidden>HP</span><span className={s.logoWord}>HYPER<i>PROX</i></span>
      </Link>
      <button type="button" className={s.search} onClick={onPalette} aria-haspopup="dialog" aria-keyshortcuts="Control+K Meta+K" aria-label="Search or jump to (Ctrl+K)">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
        <span className={s.searchText}>Search or jump to…</span><kbd aria-hidden>{mac ? '⌘K' : 'Ctrl K'}</kbd>
      </button>
      <div className={s.barTools}>
        {status?.demo ? <DemoBadge /> : <UpdateChip />}
        <span className={s.live} data-state={live} role="status" title={live === 'live' ? 'HyperProx is answering' : live === 'offline' ? 'HyperProx is not answering' : 'Connecting'}>
          <i aria-hidden /><span className={s.liveText}>{live === 'live' ? 'Live' : live === 'offline' ? 'Offline' : 'Connecting'}</span>
        </span>
        <AlertsBell />
        <VaultLock />
        <AccountMenu />
      </div>
    </header>
  )
}
