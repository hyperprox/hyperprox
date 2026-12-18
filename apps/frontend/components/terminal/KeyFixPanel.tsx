'use client'

// =============================================================================
//  HyperProx — Deck: a pane whose saved key was refused
//
//  Shown over the pane instead of the plain error box. It asks the API what can be done (GET .../key-fix):
//    fix       a Proxmox container HyperProx manages: "Add HyperProx's key" (operator, confirmed), then reconnect
//    refused   the container is tagged public, demo or untrusted: why, and nothing to press
//    manual    a VM, a machine outside the clusters, another user: the one-line command, with a copy button
//    none      no key is saved, so there is nothing to add
//  Only the public key is ever added; the API works out the container, its node and the key from the pane's id.
// =============================================================================

import { useCallback, useEffect, useState } from 'react'
import { styles } from '@/components/visual/kit'
import { CopyButton } from '@/components/visual/CopyButton'
import { useSession } from '@/lib/session'
import { atLeast, failureText } from '@/lib/api'

export type KeyFixPlan =
  | { offer: 'fix'; words: string; container: { clusterName: string; node: string; vmid: number; name: string } }
  | { offer: 'refused'; words: string }
  | { offer: 'manual'; words: string; command: string }
  | { offer: 'none'; words: string }

export function KeyFixPanel({ hostId, message, onFixed, onClose }: {
  hostId: string
  /** What the pane was told: the refusal itself. */
  message: string
  onFixed: (message: string) => void
  onClose: () => void
}) {
  const { role } = useSession()
  const operator = atLeast(role, 'operator')
  const [plan, setPlan] = useState<KeyFixPlan | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setError(null); setPlan(null); setConfirming(false)
    try {
      const res = await fetch(`/api/terminal/hosts/${encodeURIComponent(hostId)}/key-fix`).then(r => r.json())
      if (!res.success) return setError(res.error ?? 'HyperProx could not work out what to offer.')
      setPlan(res.data)
    } catch (e: any) { setError(failureText(e, 'HyperProx could not work out what to offer.')) }
  }, [hostId])

  useEffect(() => { if (operator) void load() }, [load, operator])

  const add = async () => {
    setBusy(true); setError(null)
    try {
      const res = await fetch(`/api/terminal/hosts/${encodeURIComponent(hostId)}/key-fix`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmed: true }),
      }).then(r => r.json())
      if (!res.success) { setConfirming(false); return setError(res.error ?? 'The key was not added.') }
      onFixed(res.data?.words ?? 'HyperProx\'s key was added. Reconnecting.')
    } catch (e: any) { setError(failureText(e, 'The key was not added.')) }
    finally { setBusy(false) }
  }

  const tone = plan?.offer === 'refused' ? 'var(--crit)' : plan?.offer === 'fix' ? 'var(--warn)' : 'var(--border-strong)'

  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center p-4" style={{ background: 'color-mix(in srgb, var(--ground) 82%, transparent)' }}>
      <div role="alert" data-testid="key-fix-panel" className="w-full max-w-lg rounded-md border px-4 py-4 text-[13.5px] leading-relaxed"
        style={{ borderColor: tone, background: 'var(--surface)', color: 'var(--text-soft)' }}>
        <p className="font-semibold" style={{ color: 'var(--text-bright)' }}>This machine refused HyperProx&apos;s key.</p>
        <p className="mt-1 text-[12.5px] break-words" style={{ color: 'var(--text-dim)' }}>{message}</p>

        {!operator && <p className="mt-3">Ask an operator or admin to add HyperProx&apos;s key to this machine.</p>}
        {operator && !plan && !error && <p className="mt-3">Checking what HyperProx can do…</p>}
        {plan && <p className="mt-3">{plan.words}</p>}

        {plan?.offer === 'manual' && (
          <div className="mt-2">
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded border px-2 py-1.5 font-mono text-[11.5px]"
              style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}>{plan.command}</pre>
            <div className="mt-1.5"><CopyButton text={plan.command} label="Copy command" /></div>
          </div>
        )}

        {plan?.offer === 'fix' && confirming && (
          <p className="mt-3 text-[12.5px]" style={{ color: 'var(--text-dim)' }}>
            Add HyperProx&apos;s public key to root on {plan.container.name} (CT {plan.container.vmid}, {plan.container.node}
            {plan.container.clusterName ? `, ${plan.container.clusterName}` : ''})? Nothing else in the file changes, and this is recorded in the audit log.
          </p>
        )}

        {error && <p className="mt-3 text-[13px]" style={{ color: 'var(--crit-soft)' }}>{error}</p>}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          {plan?.offer === 'fix' && !confirming && (
            <button onClick={() => setConfirming(true)} className={`${styles.btn} ${styles.btnPri}`}>Add HyperProx&apos;s key</button>
          )}
          {plan?.offer === 'fix' && confirming && (
            <>
              <button onClick={() => void add()} disabled={busy} className={`${styles.btn} ${styles.btnPri}`}>{busy ? 'Adding…' : 'Yes, add it and reconnect'}</button>
              <button onClick={() => setConfirming(false)} disabled={busy} className={styles.btn}>Cancel</button>
            </>
          )}
          {plan?.offer === 'manual' && <button onClick={() => onFixed('Reconnecting.')} className={styles.btn}>Reconnect</button>}
          {error && operator && <button onClick={() => void load()} disabled={busy} className={styles.btn}>Check again</button>}
          <button onClick={onClose} className={`${styles.btn} ml-auto`}>Close</button>
        </div>
      </div>
    </div>
  )
}

/** What the panel says when it was opened from a red row in the host picker rather than from a refused pane. */
export function pickerRefusalText(name: string, reason?: string): string {
  const why = reason?.trim()
  return `The login check could not sign in to ${name} with its saved login.${why ? ` ${why}` : ''}`
}

/**
 * The same add-key panel, over the whole page: opened from a "Refused" row in the host picker, where there is no pane
 * to lay it over. Escape closes it, as it does the picker.
 */
export function KeyFixDialog({ host, reason, onFixed, onClose }: {
  host: { id: string; name: string }
  reason?: string
  onFixed: (message: string) => void
  onClose: () => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div role="dialog" aria-modal="true" aria-label={`Add HyperProx's key to ${host.name}`} data-testid="key-fix-dialog"
      data-host={host.id} className="fixed inset-0 z-50">
      <KeyFixPanel hostId={host.id} message={pickerRefusalText(host.name, reason)} onFixed={onFixed} onClose={onClose} />
    </div>
  )
}
