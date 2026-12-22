'use client'

// One list of machines, nodes and guests together, grouped by what a person wants to know: what needs updates (security
// first), what is up to date (closed), what is skipped and why (closed). Each row shows the name, what it is, ONE plain
// status and, while choosing, a checkbox. Everything else (snapshot first, HA, apps, holds, packages) is behind the row.
// While a run is live the rows themselves show waiting, running with the live step, done or failed with Retry.

import type { ReactNode } from 'react'
import { groupMachines, restartBadge, type Machine, type RowRun } from '@/lib/updates-machines'
import { Btn, Chevron, StepIcon } from './ui'

const KIND: Record<Machine['kind'], string> = { node: 'node', ct: 'CT', vm: 'VM' }

function Status({ m, run, onRetry }: { m: Machine; run?: RowRun; onRetry?: (m: Machine) => void }) {
  if (run?.state === 'waiting') return <span className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--text-muted)' }}><StepIcon status="pending" />Waiting</span>
  if (run?.state === 'running') return <span className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--accent)' }}><StepIcon status="running" />{run.step}</span>
  const rb = restartBadge(m)
  if (run?.state === 'done' && rb) return <span className="flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--warn-2)' }}><StepIcon status="ok" />{rb}{run.applied ? ` · ${run.applied} applied` : ''}</span>
  if (run?.state === 'done' && run.restarted) return <span className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--good)' }}><StepIcon status="ok" />Restarted</span>
  if (run?.state === 'done') return <span className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--good)' }}><StepIcon status="ok" />Up to date{run.applied ? ` · ${run.applied} applied` : ''}</span>
  if (run?.state === 'skipped') return <span className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--warn-2)' }}><StepIcon status="skipped" />Skipped</span>
  if (run?.state === 'failed') {
    return (
      <span className="flex flex-wrap items-center gap-2 text-xs" style={{ color: 'var(--crit-soft)' }}>
        <StepIcon status="failed" /><span style={{ overflowWrap: 'anywhere' }}>Failed</span>
        {onRetry && <Btn small onClick={e => { e.preventDefault(); e.stopPropagation(); onRetry(m) }} aria-label={`Retry ${m.name}`}>Retry</Btn>}
      </span>
    )
  }
  const color = m.group === 'current' ? 'var(--good)' : m.group === 'skipped' ? 'var(--text-muted)' : m.security > 0 ? 'var(--crit-soft)' : 'var(--warn-2)'
  return <span className="text-xs font-semibold" style={{ color }}>{m.restartOnly ? rb : m.status}</span>
}

function Row({ m, run, choose, checked, onToggle, onRetry, details }: {
  m: Machine; run?: RowRun; choose: boolean; checked: boolean; onToggle: (key: string) => void; onRetry?: (m: Machine) => void; details: ReactNode
}) {
  const selectable = m.group === 'needs'
  return (
    <details className="group border-t first:border-t-0" style={{ borderColor: 'var(--hx-line)' }} data-machine={m.key}>
      <summary className="flex min-h-[44px] cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 py-2 [&::-webkit-details-marker]:hidden">
        {choose && selectable && (
          <input type="checkbox" checked={checked} onChange={() => onToggle(m.key)} onClick={e => e.stopPropagation()} aria-label={`Choose ${m.name}`} className="h-4 w-4 shrink-0" />
        )}
        <span className="group-open:rotate-90" aria-hidden style={{ transition: 'transform 120ms' }}><Chevron open={false} /></span>
        <span className="min-w-0 flex-1 basis-[calc(100%-6rem)] text-sm sm:basis-0" style={{ overflowWrap: 'anywhere' }}>
          <span className="font-semibold" style={{ color: 'var(--text-bright)' }}>{m.name}</span>{' '}
          <span className="font-mono text-xs" style={{ color: 'var(--text-muted)' }}>{KIND[m.kind]}{m.vmid !== undefined ? ` ${m.vmid}` : ''}</span>
        </span>
        <span className="ml-auto pl-6 text-right sm:pl-0"><Status m={m} run={run} onRetry={onRetry} /></span>
      </summary>
      <div className="pb-2 pl-6 text-sm" style={{ color: 'var(--text-soft)' }}>
        {run?.state === 'skipped' && <p className="mb-1 text-xs" style={{ color: 'var(--warn-2)', overflowWrap: 'anywhere' }}>Skipped: {run.reason}</p>}
        {run?.state === 'failed' && <p className="mb-1 text-xs" style={{ color: 'var(--crit-soft)', overflowWrap: 'anywhere' }}>{run.reason}</p>}
        {details}
      </div>
    </details>
  )
}

function Section({ title, count, open, children }: { title: string; count: number; open: boolean; children: ReactNode }) {
  return (
    <details open={open} className="group/sec" data-section={title}>
      <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-2 py-2 [&::-webkit-details-marker]:hidden">
        <span className="group-open/sec:rotate-90" aria-hidden style={{ transition: 'transform 120ms' }}><Chevron open={false} /></span>
        <h3 className="font-display text-base font-semibold" style={{ color: 'var(--text-bright)' }}>{title}</h3>
        <span className="font-mono text-xs" style={{ color: 'var(--text-muted)' }}>{count}</span>
      </summary>
      <div>{children}</div>
    </details>
  )
}

export function MachineList({ machines, run, choose, chosen, onToggle, onRetry, detailsFor, restartRun }: {
  machines: Machine[]
  /** Per machine, while a run is live (and a failed one afterwards). */
  run: Map<string, RowRun>
  choose: boolean
  chosen: Set<string>
  onToggle: (key: string) => void
  onRetry?: (m: Machine) => void
  detailsFor: (m: Machine) => ReactNode
  /** The live run only restarts machines: its section says so. */
  restartRun?: boolean
}) {
  const inRun = machines.filter(m => run.has(m.key))
  const live = inRun.some(m => { const s = run.get(m.key)?.state; return s === 'waiting' || s === 'running' || s === 'done' || s === 'skipped' })
  const rest = live ? machines.filter(m => !run.has(m.key)) : machines
  const g = groupMachines(rest)
  const row = (m: Machine) => <Row key={m.key} m={m} run={run.get(m.key)} choose={choose} checked={chosen.has(m.key)} onToggle={onToggle} onRetry={onRetry} details={detailsFor(m)} />
  return (
    <div className="space-y-1" data-testid="machine-list">
      {live && (
        <Section title={restartRun ? 'In this restart' : 'In this update'} count={inRun.length} open>{inRun.map(row)}</Section>
      )}
      {(!live || g.needs.length > 0) && (
        <Section title="Needs updates" count={g.needs.length} open>
          {g.needs.length ? g.needs.map(row) : <p className="py-2 text-sm" style={{ color: 'var(--text-muted)' }}>Nothing needs updating.</p>}
        </Section>
      )}
      <Section title="Up to date" count={g.current.length} open={false}>{g.current.map(row)}</Section>
      {g.skipped.length > 0 && (
        <Section title="Skipped" count={g.skipped.length} open={false}>{g.skipped.map(row)}</Section>
      )}
    </div>
  )
}
