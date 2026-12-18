'use client'

// =============================================================================
//  HyperProx — the Updates panel on a website card
//
//  What is outdated on this site (WordPress core, plug-ins and themes; Ghost), "Up to date" or "N updates", the last
//  run and how it ended, and the optional weekly window. Operating-system packages are the Updates page's. Updating
//  asks for confirmation (the shared confirm), then the server snapshots, updates, checks and rolls back by itself.
//  Every problem shown has a button that does something about it.
// =============================================================================

import type React from 'react'
import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson } from '@/lib/api'
import { Pill, styles } from '@/components/visual/kit'

export interface PlanItem { kind: string; name: string; from: string; to: string; major: boolean }
export interface Step { label: string; ok: boolean | null; note?: string }
export interface RunView { state: 'running' | 'ok' | 'rolled-back' | 'rollback-failed' | 'stopped' | 'failed'; summary: string; startedAt: number; finishedAt?: number; steps: Step[]; fix?: 'retry' | 'backup' | 'rollback' | 'check'; snapshot?: { name: string; deleteAt: number | null; removed?: boolean } }
export interface Settings { enabled: boolean; mode: 'minor' | 'all'; day: number; hour: number; hours: number; keepHours: number }
export interface UpdatesCard {
  siteId: string; engine: string; note: string | null; source?: 'gitlab' | null; running: boolean; settings: Settings; last: RunView | null
  plan: { checkedAt: number; items: PlanItem[]; problem?: string } | null
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const KIND: Record<string, string> = { core: 'WordPress', plugin: 'plug-in', theme: 'theme', ghost: 'Ghost' }
const TONE: Record<RunView['state'], 'good' | 'warn' | 'bad' | 'accent'> = { running: 'accent', ok: 'good', 'rolled-back': 'warn', 'rollback-failed': 'bad', stopped: 'warn', failed: 'bad' }
const WORD: Record<RunView['state'], string> = { running: 'Running', ok: 'Updated', 'rolled-back': 'Rolled back', 'rollback-failed': 'Needs you', stopped: 'Not started', failed: 'Failed' }

const field: React.CSSProperties = { background: 'rgba(255,255,255,.06)', color: 'inherit', border: '1px solid rgba(255,255,255,.25)', borderRadius: 4, padding: '2px 6px' }
const when = (t?: number) => (t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '')

export function SiteUpdatesCard({ siteId, name, initial }: { siteId: string; name: string; initial?: UpdatesCard }) {
  const [c, setC] = useState<UpdatesCard | null>(initial ?? null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'minor' | 'all'>('minor')
  const [draft, setDraft] = useState<Settings | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const base = `/api/sites/${encodeURIComponent(siteId)}/updates`

  const load = useCallback(async (refresh = false) => {
    if (refresh) setBusy('check')
    const r = await apiJson<{ data: UpdatesCard }>(`${base}${refresh ? '?refresh=1' : ''}`)
    setBusy(b => (b === 'check' ? '' : b))
    if (!r.ok || !r.body) { setError(r.error ?? 'Could not read the update state.'); return }
    setError(''); setC(r.body.data)
  }, [base])

  useEffect(() => { if (!initial) void load() }, [load, initial])
  // While a run is going the card follows it every few seconds.
  useEffect(() => {
    if (!c?.running) return
    timer.current = setTimeout(() => void load(), 4000)
    return () => { if (timer.current) clearTimeout(timer.current) }
  }, [c, load])

  const run = async () => {
    setBusy('run'); setError('')
    const r = await apiJson(`${base}/run`, 'POST', { mode })
    setBusy('')
    if (!r.ok) { if (!/cancel/i.test(r.error ?? '')) setError(r.error ?? 'The update did not start.'); return }
    await load()
  }
  const rollback = async () => {
    setBusy('rollback'); setError('')
    const r = await apiJson(`${base}/rollback`, 'POST')
    setBusy('')
    if (!r.ok) { if (!/cancel/i.test(r.error ?? '')) setError(r.error ?? 'The roll back did not start.'); return }
    await load()
  }
  const save = async () => {
    if (!draft) return
    setBusy('save'); setError('')
    const r = await apiJson<{ data: UpdatesCard }>(`${base}/settings`, 'PUT', draft)
    setBusy('')
    if (!r.ok || !r.body) { setError(r.error ?? 'Could not save.'); return }
    setC(r.body.data); setDraft(null)
  }

  if (!c) return <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>{error || 'Reading update state…'}</div>

  const items = c.plan?.items ?? []
  const supported = c.engine === 'wordpress' || c.engine === 'ghost'
  const minor = items.filter(i => !i.major).length
  const headline = !supported ? (c.note ?? 'Nothing to update.')
    : c.plan === null ? 'Not checked yet'
    : c.plan.problem ? 'Could not check'
    : items.length === 0 ? 'Up to date' : `${items.length} update${items.length === 1 ? '' : 's'}`
  const tone = !supported ? 'accent' : c.plan?.problem ? 'bad' : items.length ? 'warn' : c.plan ? 'good' : 'accent'
  const s = draft ?? c.settings

  return (
    <section aria-label={`${name} updates`} style={{ display: 'grid', gap: 8, borderTop: '1px solid var(--border, rgba(255,255,255,.1))', paddingTop: 8 }}>
      <div className={styles.row} style={{ flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <b style={{ fontSize: 13 }}>Website updates</b>
        <Pill tone={tone}>{supported ? headline : c.source === 'gitlab' ? 'Updates from GitLab' : 'Nothing to update'}</Pill>
        {c.plan && supported && <small style={{ color: 'var(--text-muted)' }}>checked {when(c.plan.checkedAt)}</small>}
        {c.settings.enabled && <Pill tone="accent" title="The weekly window is on">{DAYS[c.settings.day].slice(0, 3)} {String(c.settings.hour).padStart(2, '0')}:00</Pill>}
      </div>
      {!supported && <small style={{ color: 'var(--text-muted)' }}>{c.note}</small>}

      {c.plan?.problem && (
        <div role="alert" style={{ display: 'grid', gap: 6 }}>
          <span>{c.plan.problem}</span>
          <span><button type="button" className={styles.btn} disabled={busy === 'check'} onClick={() => void load(true)}>Check again</button></span>
        </div>
      )}

      {items.length > 0 && (
        <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, display: 'grid', gap: 2 }}>
          {items.map(i => (
            <li key={`${i.kind}:${i.name}:${i.to}`}>
              <b>{i.name}</b> <small style={{ color: 'var(--text-muted)' }}>{KIND[i.kind] ?? i.kind}</small> {i.from} → {i.to}
              {i.major && <> <Pill tone="warn" title="A major version: only an All run takes it">major</Pill></>}
            </li>
          ))}
        </ul>
      )}

      {c.last && (
        <div style={{ display: 'grid', gap: 4, fontSize: 13 }}>
          <div className={styles.row} style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <Pill tone={TONE[c.last.state]}>{WORD[c.last.state]}</Pill>
            <small style={{ color: 'var(--text-muted)' }}>last run {when(c.last.finishedAt ?? c.last.startedAt)}</small>
          </div>
          <span>{c.last.summary}</span>
          {c.last.steps.length > 0 && (
            <details>
              <summary style={{ cursor: 'pointer' }}>What happened</summary>
              <ol style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                {c.last.steps.map((st, i) => <li key={i}>{st.ok === false ? '✕' : st.ok ? '✓' : '·'} {st.label}{st.note ? ` — ${st.note}` : ''}</li>)}
              </ol>
            </details>
          )}
          {c.last.snapshot && !c.last.snapshot.removed && c.last.snapshot.deleteAt && <small style={{ color: 'var(--text-muted)' }}>Snapshot {c.last.snapshot.name} is kept until {when(c.last.snapshot.deleteAt)}.</small>}
          <span className={styles.row} style={{ gap: 8, flexWrap: 'wrap' }}>
            {c.last.fix === 'rollback' && <button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={!!busy} onClick={() => void rollback()}>Roll back to the snapshot</button>}
            {c.last.fix === 'backup' && <Link className={`${styles.btn} ${styles.btnPri}`} href="/backups">Back this site up first</Link>}
            {c.last.fix === 'check' && <button type="button" className={styles.btn} disabled={busy === 'check'} onClick={() => void load(true)}>Check the site again</button>}
          </span>
        </div>
      )}

      {supported && (
        <div className={styles.row} style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {items.length > 0 && !c.running && (
            <>
              <label style={{ fontSize: 13 }}>
                <span className="sr-only">Which updates</span>
                <select style={field} value={mode} onChange={e => setMode(e.target.value as 'minor' | 'all')} aria-label="Which updates">
                  <option value="minor">Minor and security only ({minor})</option>
                  <option value="all">All ({items.length})</option>
                </select>
              </label>
              <button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={!!busy || (mode === 'minor' && minor === 0)} onClick={() => void run()}>Update now</button>
            </>
          )}
          {c.running && <Pill tone="accent">Updating…</Pill>}
          <button type="button" className={styles.btn} disabled={!!busy || c.running} onClick={() => void load(true)}>{busy === 'check' ? 'Checking…' : 'Check for updates'}</button>
          <button type="button" className={styles.btn} onClick={() => setOpen(o => !o)} aria-expanded={open}>Schedule</button>
        </div>
      )}

      {open && supported && (
        <fieldset style={{ display: 'grid', gap: 6, border: '1px solid var(--border, rgba(255,255,255,.1))', padding: 8, fontSize: 13 }}>
          <legend>Weekly window (off by default)</legend>
          <label><input type="checkbox" checked={s.enabled} onChange={e => setDraft({ ...s, enabled: e.target.checked })} /> Update this site by itself</label>
          <label>Takes <select style={field} value={s.mode} onChange={e => setDraft({ ...s, mode: e.target.value as 'minor' | 'all' })}><option value="minor">minor and security only</option><option value="all">all</option></select></label>
          <label>Every <select style={field} value={s.day} onChange={e => setDraft({ ...s, day: Number(e.target.value) })}>{DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}</select>
            {' '}from <input type="number" min={0} max={23} value={s.hour} onChange={e => setDraft({ ...s, hour: Number(e.target.value) })} style={{ ...field, width: 56 }} />:00
            {' '}for <input type="number" min={1} max={12} value={s.hours} onChange={e => setDraft({ ...s, hours: Number(e.target.value) })} style={{ ...field, width: 52 }} /> h (server time)</label>
          <label>Keep the snapshot <input type="number" min={0} max={168} value={s.keepHours} onChange={e => setDraft({ ...s, keepHours: Number(e.target.value) })} style={{ ...field, width: 60 }} /> hours after a good update (0 removes it at once)</label>
          <small style={{ color: 'var(--text-muted)' }}>It waits while anything else is running, never overlaps an Updates run, and tries each site once per window.</small>
          <span className={styles.row} style={{ gap: 8 }}>
            <button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={!draft || busy === 'save'} onClick={() => void save()}>Save</button>
            {draft && <button type="button" className={styles.btn} onClick={() => setDraft(null)}>Cancel</button>}
          </span>
        </fieldset>
      )}

      <small style={{ color: 'var(--text-muted)' }}>Operating-system packages are on the <Link href="/updates">Updates page</Link>.</small>
      {error && <div role="alert">{error} <button type="button" className={styles.btn} onClick={() => void load(true)}>Try again</button></div>}
    </section>
  )
}
