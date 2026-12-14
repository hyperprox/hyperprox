'use client'

// The vault lock button. A green open lock while the vault is unlocked; one click locks it (and signs everyone
// out), with a confirmation only when a job is running (an update, a plug-in job, a file copy), because locking
// then can stop it half way. Only an admin or the owner can lock; for anyone else it is a plain status light.

import { useEffect, useState } from 'react'
import { useSession } from '@/lib/session'
import { lockState } from '@/lib/shell-nav'
import { lockVault } from './shell-actions'
import s from './shell.module.css'

export function VaultLock() {
  const { status, role, refresh } = useSession()
  const [stalled, setStalled] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (status) { setStalled(false); return }
    const t = setTimeout(() => setStalled(true), 10_000)
    return () => clearTimeout(t)
  }, [status])
  const st = lockState({ status, role, stalled })

  async function lock() {
    if (!st.canLock || busy) return
    setBusy(true)
    if (!(await lockVault().catch(() => false))) setBusy(false)
  }

  if (st.kind === 'unreachable') {
    return <button type="button" className={s.barBtn} data-lock="unreachable" title={`${st.title}. Click to try again`} aria-label={`${st.label}. Try again`} onClick={() => void refresh()}>
      <LockIcon open={false} /></button>
  }
  return (
    <button type="button" className={s.barBtn} data-lock={st.kind} data-vault="lock" data-tour="vault" disabled={busy}
      aria-disabled={!st.canLock} title={st.title} aria-label={st.label} aria-live="polite" onClick={() => void lock()}>
      <LockIcon open={st.kind === 'unlocked'} />
    </button>
  )
}

function LockIcon({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d={open ? 'M8 11V7a4 4 0 0 1 7.5-2' : 'M8 11V7a4 4 0 0 1 8 0v4'} />
    </svg>
  )
}
