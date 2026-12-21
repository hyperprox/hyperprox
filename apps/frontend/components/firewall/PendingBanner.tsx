'use client'

// "Keep these changes?": the server's pending change with its countdown. It comes from GET /api/firewall/pending, so it
// is the same after a reload, in another browser, and after this one was closed.
import { useState } from 'react'
import { atLeast, type Role } from '@/lib/api'
import { DangerButton, Notice, PrimaryButton } from '@/components/vault/ui'
import { clock, fallbackArmed, fallbackWhy, hhmm, secondsLeft, summaryLines, type Outcome, type Pending } from '@/lib/firewall-view'
import { Card, ErrorLine, Row, Small, useBusy, write } from './ui'

export function PendingBanner({ pending, now, role, last, onDone }: { pending: Pending | null; now: number; role: Role | undefined; last: Outcome | null; onDone: () => void }) {
  const b = useBusy()
  const [msg, setMsg] = useState('')
  const admin = atLeast(role, 'admin')
  if (!pending) {
    if (!last || last.outcome === 'kept' || now - last.at > 3_600_000) return null
    const lines = last.summary.length ? ` (${last.summary.join('; ')})` : ''
    if (last.outcome === 'conflict') return <Notice kind="warn">A firewall change was left as it was found at {hhmm(last.at)}. {last.words}{lines}</Notice>
    return last.outcome === 'failed'
      ? <Notice kind="error">The last firewall change failed at {hhmm(last.at)} and was put back. {last.words}{lines}</Notice>
      : <Notice kind="info">The last firewall change was not kept, so it was undone at {hhmm(last.at)}. The rules are back to how they were.{lines}</Notice>
  }
  const left = secondsLeft(pending, now)
  const act = async (what: 'keep' | 'undo') => {
    setMsg('')
    const r = await b.run(() => write<any>(`/pending/${encodeURIComponent(pending.id)}/${what}`, 'POST'))
    if (r.ok) { setMsg(pending.state === 'conflict' ? 'Closed. The rules were left as they were found.' : what === 'keep' ? 'Kept. The automatic undo is cancelled.' : 'Undone. The rules are back to how they were.'); onDone() }
  }
  const failed = pending.state === 'revert_failed'
  const conflict = pending.state === 'conflict'
  const reverting = pending.state === 'reverting'
  const lines = summaryLines(pending)
  return (
    <Card tone={failed || conflict ? 'bad' : 'warn'}>
      {conflict ? (
        <>
          <b style={{ color: 'var(--crit-soft)' }}>This change was NOT undone, because the rules were changed by someone else after it.</b>
          <Small>{pending.conflict ?? 'Putting the old rules back would have erased their edit, so HyperProx left everything as it is. Look at the rules on this page, then press "I have looked" to close this.'}</Small>
        </>
      ) : failed ? (
        <b style={{ color: 'var(--crit-soft)' }}>The automatic undo did not work yet. HyperProx keeps trying every 30 seconds.</b>
      ) : reverting ? (
        <b style={{ color: 'var(--text-bright)' }}>Undoing the change now…</b>
      ) : (
        <b style={{ color: 'var(--text-bright)' }} role="timer" aria-live="off">Keep these changes? Undone automatically in <span style={{ fontFamily: 'var(--font-mono)' }}>{clock(left)}</span></b>
      )}
      {lines.length > 0 && <ul className="text-sm" style={{ color: 'var(--text-soft)', paddingLeft: 18, listStyle: 'disc' }}>{lines.map((l, i) => <li key={i} style={{ overflowWrap: 'anywhere' }}>{l}</li>)}</ul>}
      {!conflict && <Small>{pending.by ? `Applied by ${pending.by}. ` : ''}{fallbackArmed(pending) ? 'A second undo is armed on the node itself, so the rules also go back if HyperProx stops.' : `No second undo on the node${fallbackWhy(pending) ? `: ${fallbackWhy(pending)}` : ''}. The undo runs from HyperProx only.`}</Small>}
          <ErrorLine error={b.error} />
      {msg && <Notice kind="info">{msg}</Notice>}
      {conflict ? (admin
        ? <Row><PrimaryButton disabled={b.busy} onClick={() => act('keep')}>I have looked</PrimaryButton></Row>
        : <Small>An admin can close this once the rules have been looked at.</Small>)
      : !reverting && (admin
        ? <Row><PrimaryButton disabled={b.busy || left === 0} onClick={() => act('keep')}>Keep these changes</PrimaryButton><DangerButton disabled={b.busy} onClick={() => act('undo')}>Undo now</DangerButton></Row>
        : <Small>An admin can keep or undo this change. If nobody does, it is undone on its own.</Small>)}
    </Card>
  )
}
