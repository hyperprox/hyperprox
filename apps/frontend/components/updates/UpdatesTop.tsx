'use client'

// The top of the Updates page: one plain status line with Update now and Choose machines…; the slim bar while a run is live;
// the short summary after one; and the machines that need a restart. Each is a small view over what lib/updates-machines.ts
// computes, so the numbers here and in the list are one thing.

import type { ReactNode } from 'react'
import Link from 'next/link'
import type { UpdatesRebootStatus, UpdatesRestartPlan } from '@hyperprox/types'
import { Badge, Btn, Notice } from './ui'
import { RUN_NAME, type AfterRun, type Machine, type OutcomeRow, type RunBar as RunBarModel } from '@/lib/updates-machines'

export function StatusTop({ eyebrow, tag, headline, sub, auto, last, held, notice, buttonLabel, canUpdate, onUpdateNow, choosing, chosenCount, onChoose, onRunChosen, onStopChoosing, canCheck, checking, onCheck }: {
  eyebrow: string
  tag?: ReactNode
  headline: string
  /** "checked 2 min ago", and whatever else is true of the read. */
  sub: string
  auto: { text: string; caveat: string | null; settingsLink: boolean } | null
  last: { text: string; tone: 'warn' | 'good' | 'muted' } | null
  held: string | null
  notice?: ReactNode
  buttonLabel: string
  canUpdate: boolean
  onUpdateNow: () => void
  choosing: boolean
  chosenCount: number
  onChoose: () => void
  onRunChosen: () => void
  onStopChoosing: () => void
  canCheck: boolean
  checking: boolean
  onCheck: () => void
}) {
  return (
    <section aria-label="Update status" className="space-y-3 rounded-xl border p-4" style={{ background: 'var(--surface-raised)', borderColor: 'var(--border-soft)' }}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs uppercase tracking-widest" style={{ color: 'var(--text-muted)' }}>{eyebrow}</span>{tag}
      </div>
      <h2 className="font-display font-semibold" style={{ fontSize: 24, lineHeight: 1.2, color: 'var(--text-bright)' }}>{headline}</h2>
      <p className="text-sm" style={{ color: 'var(--text-soft)' }}>
        {[sub, auto?.text].filter(Boolean).join(' · ')}
      </p>
      {auto?.caveat && (
        <p className="text-xs" style={{ color: 'var(--warn-2)' }}>
          {auto.caveat}{' '}
          {auto.settingsLink && <Link href="/settings" className="underline" style={{ color: 'var(--accent)' }}>Vault settings</Link>}
        </p>
      )}
      {last && <p className="text-xs" style={{ color: last.tone === 'warn' ? 'var(--warn-2)' : 'var(--text-muted)' }}>{last.text}</p>}
      {held && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{held}</p>}
      {notice}
      <div className="flex flex-wrap items-center gap-2">
        {choosing ? (
          <>
            <Btn kind="primary" onClick={onRunChosen} disabled={!canUpdate || !chosenCount}>{chosenCount ? `Update ${chosenCount} chosen` : 'Choose machines below'}</Btn>
            <Btn onClick={onStopChoosing}>Cancel</Btn>
          </>
        ) : (
          <>
            <Btn kind="primary" onClick={onUpdateNow} disabled={!canUpdate}>{buttonLabel}</Btn>
            <Btn onClick={onChoose} disabled={!canUpdate}>Choose machines…</Btn>
            <Btn onClick={onCheck} disabled={!canCheck}>{checking ? 'Checking…' : 'Check now'}</Btn>
          </>
        )}
      </div>
    </section>
  )
}

/** The slim bar while a run is live. The raw output is under "Show output". */
export function RunBar({ bar, canStop, stopping, onCancel, onAnyway, output }: { bar: RunBarModel; canStop: boolean; stopping: boolean; onCancel: () => void; onAnyway?: () => void; output: ReactNode }) {
  const pct = bar.total ? Math.round((bar.done / bar.total) * 100) : 0
  return (
    <section aria-label={bar.kind === 'restart' ? 'Restart progress' : 'Update progress'} className="space-y-2 rounded-xl border p-3" style={{ background: 'var(--surface-raised)', borderColor: bar.waiting ? 'var(--warn)' : 'var(--accent)' }}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <RunKindBadge kind={bar.kind ?? 'update'} />
        <p className="min-w-0 flex-1 basis-60 text-sm font-semibold" style={{ color: 'var(--text-bright)', overflowWrap: 'anywhere' }} role="status">{bar.text}</p>
        {canStop && <Btn small kind="danger" onClick={onCancel} disabled={stopping}>{stopping ? 'Cancelling…' : 'Cancel run'}</Btn>}
      </div>
      {bar.viewers && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <p className="min-w-0 flex-1 basis-60 text-xs" style={{ color: 'var(--text-soft)', overflowWrap: 'anywhere' }}>
            Why: {bar.viewers.why}.{!bar.viewers.canSkip && ' This run started on its own, so it keeps waiting.'}
          </p>
          {bar.viewers.canSkip && onAnyway && <Btn small onClick={onAnyway} disabled={stopping}>Restart now anyway</Btn>}
        </div>
      )}
      <div className="h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--border-dim)' }} aria-hidden>
        <div className="h-full rounded-full" style={{ width: `${pct}%`, background: 'var(--accent)', transition: 'width 300ms' }} />
      </div>
      <details>
        <summary className="min-h-[32px] cursor-pointer text-xs" style={{ color: 'var(--text-muted)' }}>Show output</summary>
        <div className="mt-2">{output}</div>
      </details>
    </section>
  )
}

/** Which of the two kinds of run this is: the page shows both, and a restart installs nothing. */
export function RunKindBadge({ kind }: { kind: 'update' | 'restart' }) {
  return <Badge tone={kind === 'restart' ? 'violet' : 'accent'} title={kind === 'restart' ? 'This run only restarts machines. It installs no packages.' : 'This run installs updates.'}>{RUN_NAME[kind]}</Badge>
}

const OUTCOME: Record<OutcomeRow['outcome'], { word: string; color: string }> = {
  failed: { word: 'Failed', color: 'var(--crit-soft)' }, skipped: { word: 'Skipped', color: 'var(--warn-2)' },
  updated: { word: 'Updated', color: 'var(--good)' }, restarted: { word: 'Restarted', color: 'var(--good)' },
}

/** Every machine of a finished run, the ones that need a look first. */
export function OutcomeList({ rows }: { rows: OutcomeRow[] }) {
  const order: OutcomeRow['outcome'][] = ['failed', 'skipped', 'updated', 'restarted']
  return (
    <ul className="space-y-1 text-xs" aria-label="Every machine in this run">
      {[...rows].sort((a, b) => order.indexOf(a.outcome) - order.indexOf(b.outcome)).map(r => (
        <li key={r.target} className="flex flex-wrap gap-x-2" style={{ color: 'var(--text-soft)', overflowWrap: 'anywhere' }}>
          <span className="w-16 shrink-0 font-semibold" style={{ color: OUTCOME[r.outcome].color }}>{OUTCOME[r.outcome].word}</span>
          <span className="min-w-0 flex-1"><span style={{ color: 'var(--text-bright)' }}>{r.name}</span>{r.name !== r.target && <span className="font-mono" style={{ color: 'var(--text-muted)' }}> {r.target}</span>}{r.reason && <span> · {r.reason}</span>}</span>
        </li>
      ))}
    </ul>
  )
}

/** After a run that finished, failed or was cancelled: what happened, and Continue with what is left. */
export function AfterRunCard({ after, remaining, canContinue, onContinue, lead }: { after: AfterRun; remaining: number; canContinue: boolean; onContinue: () => void; lead?: string }) {
  return (
    <section aria-label="Last update" className="flex flex-wrap items-center gap-3 rounded-xl border p-3" style={{ background: 'var(--surface-raised)', borderColor: after.failed ? 'var(--crit-2)' : 'var(--border-soft)' }}>
      <RunKindBadge kind={after.kind ?? 'update'} />
      <p className="min-w-0 flex-1 basis-60 text-sm" style={{ color: 'var(--text-bright)' }}>
        {lead && <span style={{ color: 'var(--text-muted)' }}>{lead} </span>}
        <span className="font-semibold">{after.text}</span>
        {after.kind === 'restart' && remaining > 0 && <span className="block text-xs" style={{ color: 'var(--text-muted)' }}>That run installed nothing. {remaining === 1 ? '1 machine still needs' : `${remaining} machines still need`} updates.</span>}
      </p>
      {remaining > 0 && <Btn kind="primary" onClick={onContinue} disabled={!canContinue}>{after.kind === 'restart' ? `Update the ${remaining} left` : `Continue with the ${remaining} left`}</Btn>}
      {!!after.rows?.length && (
        <details className="w-full" open={after.rows.some(r => r.outcome === 'failed' || r.outcome === 'skipped')}>
          <summary className="min-h-[32px] cursor-pointer text-xs" style={{ color: 'var(--text-muted)' }}>Every machine in this run ({after.rows.length})</summary>
          <div className="mt-1"><OutcomeList rows={after.rows} /></div>
        </details>
      )}
    </section>
  )
}

/** Machines that need a restart. "Restart now" uses the same safe path as every reboot; the quiet window is the Automatic reboots feature. */
export function RestartCard({ machines, reboots, canAct, onRestartNode, onRestartGuest, onRestartEverything, onRestartAllNodes, onTurnOn, windowText }: {
  machines: Machine[]
  reboots: UpdatesRebootStatus | null
  canAct: boolean
  onRestartNode: (m: Machine) => void
  onRestartGuest: (m: Machine) => void
  onRestartEverything: () => void
  onRestartAllNodes: () => void
  onTurnOn: (what: 'nodes' | 'guests') => void
  windowText: string | null
}) {
  if (!machines.length) return null
  const s = reboots?.available ? reboots.settings : null
  const nodes = machines.filter(m => m.kind === 'node')
  const guests = machines.filter(m => m.kind !== 'node')
  const nodesAuto = !!s?.nodes, guestsAuto = !!s?.guests
  return (
    <section aria-label="Restart needed" className="space-y-2 rounded-xl border p-3" style={{ background: 'var(--surface-raised)', borderColor: 'var(--warn)' }}>
      <h3 className="font-display text-base font-semibold" style={{ color: 'var(--text-bright)' }}>{machines.length === 1 ? '1 machine needs a restart' : `${machines.length} machines need a restart`}</h3>
      <button type="button" disabled={!canAct} onClick={onRestartEverything} className="w-full rounded-lg px-4 py-3 font-display text-lg font-semibold disabled:opacity-50" style={{ background: 'var(--accent)', color: 'var(--accent-ink)' }}>Restart everything that needs it</button>
      <ul className="space-y-1">
        {machines.map(m => (
          <li key={m.key} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <span className="min-w-0 flex-1 basis-40" style={{ color: 'var(--text-bright)', overflowWrap: 'anywhere' }}>{m.name} <span className="font-mono text-xs" style={{ color: 'var(--text-muted)' }}>{m.kind === 'node' ? 'node' : m.kind === 'ct' ? 'CT' : 'VM'}</span></span>
            <Btn small disabled={!canAct} onClick={() => (m.kind === 'node' ? onRestartNode(m) : onRestartGuest(m))} aria-label={`Restart ${m.name} now`}>Restart now</Btn>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
        {nodes.length > 1 && <Btn small disabled={!canAct} onClick={onRestartAllNodes}>Restart all {nodes.length} nodes, one at a time</Btn>}
        {nodes.length > 0 && (nodesAuto
          ? <span>At the next quiet window{windowText ? ` (${windowText})` : ''}: already set for nodes.</span>
          : <Btn small disabled={!canAct} onClick={() => onTurnOn('nodes')}>Restart nodes at the next quiet window</Btn>)}
        {guests.length > 0 && (guestsAuto
          ? <span>Guests restart in the quiet window too, where their policy allows.</span>
          : <Btn small disabled={!canAct} onClick={() => onTurnOn('guests')}>Restart guests at the next quiet window</Btn>)}
      </div>
    </section>
  )
}

/** The plan, per node: what reboots (and which guests that restarts), what is restarted on its own, the order and a rough time. */
export function RestartPlanView({ plan }: { plan: UpdatesRestartPlan }) {
  const mins = plan.minutes < 2 ? 'about a minute' : `about ${plan.minutes} minutes`
  return (
    <div className="space-y-2 text-sm" style={{ color: 'var(--text-soft)' }}>
      <ol className="space-y-2" aria-label="Restart order">
        {/* The order the run has: the other nodes, the guests, and HyperProx's own node at the very end. */}
        {plan.nodes.filter(n => !n.self).map((n, i) => (
          <li key={n.node}>
            <span style={{ color: 'var(--text-bright)' }}>{i + 1}. Reboot node {n.node}</span>
            <span className="block text-xs" style={{ color: 'var(--text-muted)' }}>{n.why}. Its guests move or stop first, HA keeps them running where it can.</span>
            {n.withGuests.length > 0 && <span className="block text-xs" style={{ overflowWrap: 'anywhere' }}>restarted with {n.node}: {n.withGuests.map(g => g.name).join(', ')}</span>}
          </li>
        ))}
        {plan.guests.length > 0 && (
          <li>
            <span style={{ color: 'var(--text-bright)' }}>{plan.nodes.filter(n => !n.self).length + 1}. Restart {plan.guests.length === 1 ? '1 guest' : `${plan.guests.length} guests`}, one at a time</span>
            <span className="block text-xs" style={{ overflowWrap: 'anywhere' }}>{plan.guests.map(g => `${g.name} on ${g.node}${g.ha ? ' (through HA)' : ''}`).join(', ')}</span>
          </li>
        )}
        {plan.nodes.filter(n => n.self).map(n => (
          <li key={n.node}>
            <span style={{ color: 'var(--text-bright)' }}>{plan.nodes.length + (plan.guests.length ? 1 : 0)}. Reboot node {n.node}</span> (runs HyperProx, last)
            <span className="block text-xs" style={{ color: 'var(--text-muted)' }}>{n.why}. Its guests move or stop first, HA keeps them running where it can.</span>
            {n.withGuests.length > 0 && <span className="block text-xs" style={{ overflowWrap: 'anywhere' }}>restarted with {n.node}: {n.withGuests.map(g => g.name).join(', ')}</span>}
          </li>
        ))}
      </ol>
      {!plan.nodes.length && !plan.guests.length && <p>Nothing can be restarted on its own.</p>}
      {plan.selfNote && <p style={{ color: 'var(--warn)' }}>{plan.selfNote}</p>}
      {plan.skipped.length > 0 && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Left out: {plan.skipped.map(x => `${x.target} (${x.reason})`).join('; ')}</p>}
      <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Nodes go one at a time, each waiting for Ceph and HA to settle before the next. Roughly {mins} in all. This installs no updates.</p>
    </div>
  )
}

export { Notice }
