'use client'

import { useState } from 'react'
import type { UpdatesJob, UpdatesStep } from '@hyperprox/types'
import { ACTION_LABEL, StepIcon } from './ui'
import { isSettled, machinesOf, stageColumns, cellFor, type Machine } from './run-view'

/** Short column heads; the stepper above carries the full names. */
const SHORT: Record<string, string> = { apt: 'Upgrade', snapshot: 'Snapshot', docker: 'Images', check: 'Check', 'node-upgrade': 'Upgrade', 'node-reboot': 'Reboot', 'kernel-cleanup': 'Kernels', self: 'HyperProx', preflight: 'Preflight', refresh: 'Refresh', ceph: 'Ceph' }
const short = (a: string) => SHORT[a] ?? ACTION_LABEL[a] ?? a
/** Phone-width heads. */
const ABBR: Record<string, string> = { apt: 'Upg', snapshot: 'Snap', docker: 'Img', check: 'Chk', 'node-upgrade': 'Upg', 'node-reboot': 'Boot', 'kernel-cleanup': 'Kern', self: 'HPX', preflight: 'Pre', refresh: 'Ref', ceph: 'Ceph' }
const abbr = (a: string) => ABBR[a] ?? short(a)

const CELL = 'var(--cell)'

function Cell({ s, action, open, onOpen }: { s: UpdatesStep | null; action: string; open: boolean; onOpen: () => void }) {
  if (!s) return <span title="not needed" aria-label={`${short(action)}: not needed`} role="img" data-na className="inline-flex items-center justify-center" style={{ width: CELL, minHeight: 32, color: 'var(--text-muted)', opacity: 0.45 }}>–</span>
  const why = s.reason ?? s.detail ?? s.status
  const label = `${short(action)}: ${s.status}${why && why !== s.status ? ` (${why})` : ''}`
  const common = { title: label, 'aria-label': label, style: { width: CELL, minHeight: 32, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } as const }
  return s.output
    ? <button type="button" {...common} onClick={onOpen} aria-expanded={open} className="rounded hover:bg-[var(--ground-inset)]"><StepIcon status={s.status} /></button>
    : <span {...common}><StepIcon status={s.status} /></span>
}

function Row({ m, cols, onRollback, tpl, colTpl, selected, onSelect }: { m: Machine; cols: string[]; onRollback?: (target: string) => void; tpl: string; colTpl: string; selected?: string | null; onSelect?: (t: string) => void }) {
  const [open, setOpen] = useState<string | null>(null)
  const bad = m.steps.filter(s => s.status === 'failed')
  const shown = m.steps.find(s => s.id === open)
  return (
    <li data-machine={m.target} data-status={m.status} className="rounded-md border px-3 py-1"
        style={{ borderColor: m.status === 'failed' ? 'var(--crit)' : 'var(--border-dim)', background: m.status === 'failed' ? 'var(--surface-notice)' : undefined }}>
      <div className="run-row" style={{ ['--tpl' as string]: tpl, ['--cols' as string]: colTpl }}>
        <span className="flex min-w-0 items-baseline gap-2 text-sm">
          {onSelect
            ? <button type="button" onClick={() => onSelect(m.target)} aria-pressed={selected === m.target} className="truncate text-left hover:underline" style={{ color: selected === m.target ? 'var(--accent)' : 'var(--text-bright)', minHeight: 32 }} title={`Show the output of ${m.label}`}>{m.label}</button>
            : <span className="truncate" style={{ color: 'var(--text-bright)' }} title={m.label}>{m.label}</span>}
          {m.note && <span className="shrink-0 font-mono text-xs" style={{ color: 'var(--text-muted)' }}>{m.note}</span>}
        </span>
        <span className="run-cells">
          {cols.map(a => { const s = cellFor(m, a); return <Cell key={a} s={s} action={a} open={!!s && open === s.id} onOpen={() => s && setOpen(open === s.id ? null : s.id)} /> })}
        </span>
      </div>
      {bad.map(s => (
        <div key={s.id} className="flex flex-wrap items-center gap-2 pb-1 text-xs" style={{ color: 'var(--crit-soft)' }}>
          <span>{short(s.action)}: {s.reason ?? s.detail ?? 'This step failed.'}</span>
          {onRollback && (s.action === 'app' || s.action === 'app-config') && (
            <button type="button" onClick={() => onRollback(s.target)} className="rounded border px-2 py-1" style={{ borderColor: 'var(--crit)', minHeight: 32 }}>Roll back {s.target}</button>
          )}
        </div>
      ))}
      {shown?.output && <pre className="mb-1 max-h-64 overflow-auto px-3 py-2 font-mono text-xs" style={{ background: 'var(--ground-inset)', color: 'var(--text)' }}>{shown.output}</pre>}
    </li>
  )
}

function Group({ title, rows, onRollback, startOpen, selected, onSelect }: { title: string; rows: Machine[]; onRollback?: (t: string) => void; startOpen?: boolean; selected?: string | null; onSelect?: (t: string) => void }) {
  const [showDone, setShowDone] = useState(!!startOpen)
  if (!rows.length) return null
  const cols = stageColumns(rows)
  const tpl = `minmax(0,1fr) auto`
  const colTpl = `repeat(${cols.length}, ${CELL})`
  const active = rows.filter(m => !isSettled(m))
  const settled = rows.filter(isSettled)
  const done = settled.filter(m => m.status === 'ok').length
  return (
    <section aria-label={title} className="space-y-1">
      <div className="run-row run-head text-xs uppercase tracking-wider" style={{ ['--tpl' as string]: tpl, ['--cols' as string]: colTpl, color: 'var(--text-muted)' }}>
        <h3 className="font-semibold">{title}</h3>
        <span className="run-cells" aria-hidden>{cols.map(a => <span key={a} data-head className="text-center" title={short(a)} style={{ fontSize: 10, minWidth: 0, whiteSpace: 'nowrap' }}><span className="run-full">{short(a)}</span><span className="run-abbr">{abbr(a)}</span></span>)}</span>
      </div>
      {active.length > 0 && <ul className="space-y-1">{active.map(m => <Row key={m.target} m={m} cols={cols} tpl={tpl} colTpl={colTpl} onRollback={onRollback} selected={selected} onSelect={onSelect} />)}</ul>}
      {settled.length > 0 && (
        <>
          <button type="button" onClick={() => setShowDone(v => !v)} aria-expanded={showDone} className="inline-flex items-center text-sm underline-offset-2 hover:underline"
                  style={{ color: 'var(--text-soft)', minHeight: 44 }}>
            {[done ? `${done} done ✓` : '', settled.length - done ? `${settled.length - done} skipped` : ''].filter(Boolean).join(' · ')} · {showDone ? 'hide' : 'show'}
          </button>
          {showDone && <ul className="space-y-1">{settled.map(m => <Row key={m.target} m={m} cols={cols} tpl={tpl} colTpl={colTpl} onRollback={onRollback} selected={selected} onSelect={onSelect} />)}</ul>}
        </>
      )}
    </section>
  )
}

/** The steps of a run as a matrix: one row per machine, one column per stage, a mark in each cell. */
export function RunView({ job, onRollback, startOpen, selected, onSelect }: { job: Pick<UpdatesJob, 'plan' | 'steps'>; onRollback?: (target: string) => void; startOpen?: boolean; selected?: string | null; onSelect?: (target: string) => void }) {
  const rows = machinesOf(job.steps, job.plan)
  return (
    <div className="space-y-4" data-runview>
      <style>{`[data-runview]{--cell:72px}.run-row{display:grid;grid-template-columns:var(--tpl);align-items:center;column-gap:8px}
        .run-cells{display:grid;grid-template-columns:var(--cols);column-gap:4px;justify-content:end;justify-items:center}.run-abbr{display:none}
        @media (max-width:640px){[data-runview]{--cell:42px}.run-cells{column-gap:2px}.run-full{display:none}.run-abbr{display:inline}}`}</style>
      <Group title="Guests" rows={rows.filter(m => m.kind === 'guest')} onRollback={onRollback} startOpen={startOpen} selected={selected} onSelect={onSelect} />
      <Group title="Nodes and cluster" rows={rows.filter(m => m.kind === 'node')} onRollback={onRollback} startOpen={startOpen} selected={selected} onSelect={onSelect} />
    </div>
  )
}
