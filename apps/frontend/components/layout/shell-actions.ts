'use client'

// The two account actions the top bar offers in more than one place (the vault lock button, the account menu and
// the command palette), so each place does exactly the same thing.

import { apiJson } from '@/lib/api'
import { askConfirm } from '@/lib/confirm-bus'
import { lockConfirmText } from '@/lib/shell-nav'

/** Signs this person out and goes to the sign-in page. */
export async function signOut(): Promise<void> {
  await apiJson('/api/auth/sign-out', 'POST')
  window.location.assign('/login')
}

/**
 * Locks the vault (which signs everyone out). When an update, a plug-in job or a file copy is running it asks first,
 * because locking then can stop the job half way. Resolves false when the person said no or the lock failed.
 */
export async function lockVault(): Promise<boolean> {
  let jobs: string[] = []
  try {
    const j = await (await fetch('/api/self-update/running-jobs')).json()
    if (Array.isArray(j?.jobs)) jobs = j.jobs
  } catch { /* nothing known: treat as nothing running */ }
  const ask = lockConfirmText(jobs)
  if (ask && !(await askConfirm({ summary: `${ask} Lock HyperProx anyway?` }))) return false
  if (!(await apiJson('/api/auth/lock', 'POST')).ok) return false
  window.location.assign('/login?locked=1')
  return true
}
