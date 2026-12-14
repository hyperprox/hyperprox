'use client'

// The account menu: the person's initials in the top bar; opened, their email and role, Settings, the theme,
// Sign out, and About (the version and the build commit).

import { useRef, useState } from 'react'
import Link from 'next/link'
import { PopPanel } from '@/components/Popover'
import { useSession } from '@/lib/session'
import type { Role } from '@/lib/api'
import { initials, accountItems } from '@/lib/shell-nav'
import { versionLabel, GIT_DESCRIBE } from './version'
import { signOut } from './shell-actions'
import { ThemeToggle } from './ThemeToggle'
import { RoleBadge } from './RoleBadge'
import s from './shell.module.css'

export function AccountMenu() {
  const { email, role } = useSession()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  if (!email || !role) return null
  const leave = () => { setBusy(true); void signOut().catch(() => setBusy(false)) }
  return (
    <>
      <button ref={btn} type="button" className={s.avatar} aria-haspopup="dialog" aria-expanded={open} aria-label={`Account: ${email}`} title={email} onClick={() => setOpen(o => !o)}>
        {initials(email)}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden><path d="m6 9 6 6 6-6" /></svg>
      </button>
      {open && (
        <PopPanel anchor={btn} onClose={() => setOpen(false)} role="dialog" label="Account" className={s.pop}>
          <AccountDetails email={email} role={role} busy={busy} onSignOut={leave} onNavigate={() => setOpen(false)} />
        </PopPanel>
      )}
    </>
  )
}

/** The opened menu's contents: who is signed in, Settings, Sign out, the theme, and About (the product version). */
export function AccountDetails({ email, role, busy, onSignOut, onNavigate }: { email: string; role: Role; busy: boolean; onSignOut: () => void; onNavigate: () => void }) {
  return (
    <>
      <div className={s.acctWho}>
        <span className={s.acctEmail} title={email}>{email}</span>
        <RoleBadge role={role} />
      </div>
      <div className={s.acctList}>
        {accountItems().map(it => it.href
          ? <Link key={it.id} href={it.href} className={s.acctItem} onClick={() => onNavigate()}>{it.label}</Link>
          : <button key={it.id} type="button" className={s.acctItem} onClick={onSignOut} disabled={busy}>{busy ? 'Signing out…' : it.label}</button>)}
      </div>
      <div className={s.acctTheme}><span>Theme</span><ThemeToggle /></div>
      <div className={s.acctAbout}>
        <b>About</b>
        <Link href="/updates#hyperprox" onClick={() => onNavigate()} title={GIT_DESCRIBE ? `Build ${GIT_DESCRIBE}` : undefined}>HyperProx {versionLabel()}</Link>
      </div>
    </>
  )
}
