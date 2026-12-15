'use client'
// One progress view for long jobs made of steps (the runner deploy, and any installer that reports the same shape):
// an overall bar, each step with its state and seconds, the running step's stage line and a collapsible log tail.
// It only draws what the server reports. It never estimates a percentage or invents a stage.
import { useState } from 'react'
import s from './StepProgress.module.css'

export interface ProgressStep { id: string; label: string; status: string; note?: string; elapsedSec?: number; stage?: string; sub?: { done: number; total: number } }
export interface ProgressData { status: 'running' | 'done' | 'failed'; steps: ProgressStep[]; percent: number; stage?: string | null; log?: string[]; elapsedSec?: number; error?: string }

export function secondsText(n: number | undefined): string {
  if (n === undefined) return ''
  if (n < 60) return `${n}s`
  return `${Math.floor(n / 60)}m ${String(n % 60).padStart(2, '0')}s`
}
const MARK: Record<string, string> = { pending: 'Waiting', running: 'Running', done: 'Done', failed: 'Failed' }

export function StepProgress({ data }: { data: ProgressData }) {
  const [open, setOpen] = useState(false)
  const pct = Math.max(0, Math.min(100, Math.round(data.percent)))
  return (
    <div className={s.wrap} data-testid="step-progress">
      <div className={s.top}><b className={s.pct}>{pct}%</b><span className={s.dim}>{data.status === 'running' ? 'in progress' : data.status}{data.elapsedSec !== undefined ? ` · ${secondsText(data.elapsedSec)}` : ''}</span></div>
      <div className={s.bar} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}><span className={`${s.fill} ${data.status === 'failed' ? s.bad : ''}`} style={{ width: `${pct}%` }} /></div>
      <ol className={s.list}>
        {data.steps.map((st, i) => (
          <li key={st.id} className={`${s.step} ${s[st.status] ?? ''}`} data-status={st.status}>
            <span className={s.n}>{st.status === 'done' ? '✓' : st.status === 'failed' ? '!' : i + 1}</span>
            <span className={s.body}>
              <span className={s.row}><span className={s.label}>{st.label}</span><span className={s.state}>{MARK[st.status] ?? st.status}{st.elapsedSec !== undefined ? ` · ${secondsText(st.elapsedSec)}` : ''}</span></span>
              {st.status === 'running' && st.stage && <span className={s.stage}>{st.stage}</span>}
              {st.status === 'running' && st.sub && <span className={s.sub} aria-hidden="true"><span style={{ width: `${Math.round(st.sub.done / Math.max(1, st.sub.total) * 100)}%` }} /></span>}
              {st.note && <span className={s.note}>{st.note}</span>}
            </span>
          </li>
        ))}
      </ol>
      {data.log && data.log.length > 0 && <>
        <button type="button" className={s.toggle} aria-expanded={open} onClick={() => setOpen(o => !o)}>{open ? 'Hide' : 'Show'} the last {data.log.length} lines of output</button>
        {open && <pre className={s.log}>{data.log.join('\n')}</pre>}
      </>}
    </div>
  )
}
