'use client'

// What is happening inside the step an install is on. A percentage appears only when the server counted one
// (apt's packages: downloaded, unpacked, set up); anything it cannot count gets a moving bar and the time spent,
// never a number. The last few lines of output sit under "Show details", closed until asked for.

import { useEffect, useState } from 'react'
import { ProgressBar, styles } from '@/components/visual/kit'

export interface StepProgressData {
  kind: 'packages' | 'working'
  percent?: number
  stage: string
  done?: number
  total?: number
  tail: string[]
}
export interface ProgressStep { id: string; label: string; status: string; startedAt?: number; progress?: StepProgressData }

/** 75 → "1m 15s", 3725 → "1h 2m". */
export function elapsedText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60
  return h ? `${h}h ${m}m` : m ? `${m}m ${sec}s` : `${sec}s`
}

/**
 * What to show for a running step at `now` (the server's clock: the page's own clock plus the offset it read).
 * `percent` is null unless the server counted it.
 */
export function stepProgressView(step: ProgressStep, now: number): { percent: number | null; stage: string; elapsed: string | null; tail: string[] } {
  const p = step.progress
  const counted = p?.kind === 'packages' && typeof p.percent === 'number' && Number.isFinite(p.percent)
  return {
    percent: counted ? Math.max(0, Math.min(100, p!.percent!)) : null,
    stage: p?.stage ?? step.label,
    elapsed: typeof step.startedAt === 'number' ? elapsedText(now - step.startedAt) : null,
    tail: p?.tail ?? [],
  }
}

/** The running step, or nothing when no step is running. */
export const runningStep = <T extends { status: string }>(steps: T[]): T | undefined => steps.find(s => s.status === 'running')

export function StepProgress({ step, clockOffsetMs = 0 }: { step: ProgressStep; /** server clock minus this page's clock */ clockOffsetMs?: number }) {
  const [now, setNow] = useState(() => Date.now() + clockOffsetMs)
  useEffect(() => {
    setNow(Date.now() + clockOffsetMs)
    const t = setInterval(() => setNow(Date.now() + clockOffsetMs), 1000)
    return () => clearInterval(t)
  }, [clockOffsetMs])
  const v = stepProgressView(step, now)
  const counts = step.progress?.kind === 'packages' && step.progress.total ? ` (${step.progress.done}/${step.progress.total} package steps)` : ''
  return (
    <div aria-label={`${step.label} progress`} style={{ marginBottom: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13, marginBottom: 6 }}>
        <b style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{step.label}</b>
        <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }} data-testid="step-progress-figure">
          {v.percent !== null ? `${v.percent}%` : v.elapsed ?? ''}
        </span>
      </div>
      <ProgressBar value={v.percent} label={`${step.label}: ${v.percent !== null ? `${v.percent}%` : 'in progress'}`} />
      <div className={styles.empty} role="status" style={{ margin: '6px 0 0', fontSize: 12, overflowWrap: 'anywhere' }}>
        {v.stage}{v.percent !== null ? counts : ''}{v.percent !== null && v.elapsed ? ` · ${v.elapsed}` : ''}
      </div>
      {v.tail.length > 0 && (
        <details style={{ marginTop: 6 }}>
          <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--text-muted)' }}>Show details</summary>
          <pre className="font-mono" aria-label="Latest output"
            style={{ margin: '6px 0 0', borderRadius: 8, padding: 10, fontSize: 10, lineHeight: 1.6, background: 'var(--ground-deep)', color: 'var(--text-muted)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {v.tail.join('\n')}
          </pre>
        </details>
      )}
    </div>
  )
}

/**
 * After a reload, which install to show in full again: the one the address names (?job=), if it is still the
 * caller's; else the newest one running now. Nothing when neither exists.
 */
export function jobToRestore(urlJob: string | null, running: Array<{ jobId: string; startedAt?: number }>): string | null {
  if (urlJob && /^[0-9a-f-]{36}$/i.test(urlJob)) return urlJob
  const newest = [...running].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0]
  return newest?.jobId ?? null
}

/** Put the job in the address (or take it out), so a reload comes back to the same install. */
export function rememberJob(jobId: string | null): void {
  if (typeof window === 'undefined') return
  const u = new URL(window.location.href)
  if (jobId) u.searchParams.set('job', jobId); else u.searchParams.delete('job')
  window.history.replaceState(window.history.state, '', u.toString())
}
