'use client'

// =============================================================================
//  Settings → Monitoring history
//
//  How much disk Prometheus' history uses, how far back it goes and how fast it grows (all from Prometheus' own
//  database metrics), and the two limits that decide what it keeps: days (14, 30, 90, 180) and a maximum size.
//  Saving restarts Prometheus, so graphs blink for a few seconds; Prometheus then deletes what is too old itself.
//  "Purge older than…" is the same with a shorter window, and the page reports the disk freed once Prometheus has
//  made its retention pass. Admin, confirmed on the page (the server asks first).
// =============================================================================

import { useCallback, useEffect, useState } from 'react'
import { apiJson, atLeast } from '@/lib/api'
import { useSession } from '@/lib/session'
import { GhostButton, INPUT, LABEL, Notice, PrimaryButton } from '@/components/vault/ui'
import { HudHeader, Page, Panel } from '@/components/visual/kit'

interface HistoryView {
  limits: { days: number; maxGb: number }
  defaults: { days: number; maxGb: number }
  options: number[]
  maxGbRange: { min: number; max: number }
  stats: { reachable: boolean; usedBytes: number | null; historySeconds: number | null; growthBytesPerDay: number | null; headSeries: number | null }
  lastPurge: { at: string; days: number; usedBytesBefore: number; freedBytes: number | null } | null
}

function bytesWords(n: number | null): string {
  if (n === null) return 'not known'
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`
  return `${Math.max(0, Math.round(n / 1024 ** 2))} MB`
}
function spanWords(sec: number | null): string {
  if (sec === null) return 'no data yet'
  const d = Math.floor(sec / 86_400)
  return d >= 1 ? `${d} day${d === 1 ? '' : 's'}` : 'under a day'
}

function Figure({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-lg border p-3" style={{ borderColor: 'var(--border-soft)', minWidth: 0 }}>
      <div style={LABEL}>{label}</div>
      <div className="text-lg" style={{ color: 'var(--text-bright)', fontFamily: 'var(--font-mono, monospace)' }}>{value}</div>
      {sub && <div className="text-xs" style={{ color: 'var(--text-dim)' }}>{sub}</div>}
    </div>
  )
}

export default function MonitoringHistoryPage() {
  const { role } = useSession()
  const [v, setV] = useState<HistoryView | null>(null)
  const [days, setDays] = useState(90)
  const [maxGb, setMaxGb] = useState(40)
  const [purgeDays, setPurgeDays] = useState<number | null>(null)
  const [msg, setMsg] = useState<{ kind: 'error' | 'info'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (resetForm: boolean) => {
    const r = await apiJson<{ data: HistoryView }>('/api/settings/monitoring-history')
    if (r.ok && r.body) {
      setV(r.body.data)
      if (resetForm) { setDays(r.body.data.limits.days); setMaxGb(r.body.data.limits.maxGb) }
    } else setMsg({ kind: 'error', text: r.error ?? 'Could not read the monitoring history.' })
  }, [])
  useEffect(() => { void load(true) }, [load])
  // After a restart the figures settle as Prometheus removes old blocks: look again while a purge is waiting.
  useEffect(() => {
    if (!v?.lastPurge) return
    const t = setInterval(() => void load(false), 30_000)
    return () => clearInterval(t)
  }, [v?.lastPurge, load])

  if (role && !atLeast(role, 'admin')) {
    return <Page><Panel title="Monitoring history"><p className="text-sm" style={{ margin: 0, color: 'var(--text-muted)' }}>Only owners and admins can change how long monitoring history is kept.</p></Panel></Page>
  }

  const dirty = !!v && (days !== v.limits.days || maxGb !== v.limits.maxGb)
  const sizeOk = !!v && Number.isInteger(maxGb) && maxGb >= v.maxGbRange.min && maxGb <= v.maxGbRange.max

  const send = async (path: string, method: string, payload: unknown, done: string) => {
    setBusy(true); setMsg(null)
    const r = await apiJson<{ data: HistoryView }>(path, method, payload)
    setBusy(false)
    if (r.ok && r.body) { setV(r.body.data); setDays(r.body.data.limits.days); setMaxGb(r.body.data.limits.maxGb); setPurgeDays(null); setMsg({ kind: 'info', text: done }) }
    else setMsg({ kind: 'error', text: r.error ?? 'Not applied.' })
  }
  const save = () => send('/api/settings/monitoring-history', 'PUT', { days, maxGb }, 'Saved. Prometheus restarted with the new limits and removes anything older itself.')
  const purge = () => purgeDays !== null && send('/api/settings/monitoring-history/purge', 'POST', { days: purgeDays }, `Prometheus restarted to keep ${purgeDays} days. The disk freed shows below once it has made its next retention pass.`)

  const shorter = (v?.options ?? []).filter(d => d < (v?.limits.days ?? 0))
  const s = v?.stats

  return (
    <Page>
      <HudHeader level={2} icon="check" eyebrow="Settings" title="Monitoring history" label="Monitoring history settings" />
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      {!v && !msg && <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Reading…</p>}
      {v && s && (
        <>
          <Panel title="What it holds now" sub="from Prometheus' own database">
            {!s.reachable ? (
              <p className="text-sm" style={{ margin: 0, color: 'var(--text-muted)' }}>Prometheus did not answer, so the figures are not available. The limits below still apply the next time it starts.</p>
            ) : (
              <div className="grid gap-3 sm:grid-cols-3">
                <Figure label="Disk used" value={bytesWords(s.usedBytes)} sub={`limit ${v.limits.maxGb} GB`} />
                <Figure label="Goes back" value={spanWords(s.historySeconds)} sub={`keeps ${v.limits.days} days`} />
                <Figure label="Growth" value={s.growthBytesPerDay === null ? 'not enough data yet' : `${bytesWords(s.growthBytesPerDay)} a day`} sub={s.headSeries === null ? undefined : `${s.headSeries.toLocaleString()} series now`} />
              </div>
            )}
            {v.lastPurge && (
              <p className="text-sm" style={{ margin: '12px 0 0', color: 'var(--text-soft)' }}>
                Last purge, to {v.lastPurge.days} days, on {new Date(v.lastPurge.at).toLocaleString()}: the history used {bytesWords(v.lastPurge.usedBytesBefore)} then
                {v.lastPurge.freedBytes === null ? '.' : `; ${bytesWords(v.lastPurge.freedBytes)} freed so far. Prometheus removes old data in its own passes, so this can still grow.`}
              </p>
            )}
          </Panel>

          <Panel title="How much to keep" sub="Prometheus drops whichever limit is reached first">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Days to keep">
                <span style={LABEL}>Keep</span>
                {v.options.map(d => (
                  <button key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)} className="rounded px-2 py-1 text-xs"
                    style={{ border: '1px solid var(--border-strong)', background: days === d ? 'var(--accent)' : 'transparent', color: days === d ? 'var(--accent-ink)' : 'var(--text-soft)' }}>{d} days</button>
                ))}
              </div>
              <label className="grid gap-1" style={{ maxWidth: 220 }}>
                <span style={LABEL}>Maximum size (GB)</span>
                <input type="number" min={v.maxGbRange.min} max={v.maxGbRange.max} step={1} value={maxGb} style={INPUT} onChange={e => setMaxGb(Number(e.target.value))} />
              </label>
              {!sizeOk && <Notice kind="error">Use a whole number from {v.maxGbRange.min} to {v.maxGbRange.max} GB.</Notice>}
              <p className="text-xs" style={{ margin: 0, color: 'var(--text-dim)' }}>The default is {v.defaults.days} days and {v.defaults.maxGb} GB. Saving restarts Prometheus, so graphs blink for a few seconds; the checks and alerts pick up again by themselves. Anything older than the new window is deleted by Prometheus and cannot be brought back.</p>
              <div className="flex flex-wrap gap-2">
                <PrimaryButton type="button" disabled={busy || !dirty || !sizeOk} onClick={save}>{busy ? 'Applying…' : 'Save'}</PrimaryButton>
                {dirty && <GhostButton type="button" disabled={busy} onClick={() => { setDays(v.limits.days); setMaxGb(v.limits.maxGb) }}>Undo</GhostButton>}
              </div>
            </div>
          </Panel>

          <Panel title="Purge older than…" sub="free the disk now">
            {shorter.length === 0 ? (
              <p className="text-sm" style={{ margin: 0, color: 'var(--text-muted)' }}>It already keeps the shortest window ({v.limits.days} days), so there is nothing shorter to purge to.</p>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Purge older than">
                  <span style={LABEL}>Keep only</span>
                  {shorter.map(d => (
                    <button key={d} type="button" aria-pressed={purgeDays === d} onClick={() => setPurgeDays(d)} className="rounded px-2 py-1 text-xs"
                      style={{ border: '1px solid var(--border-strong)', background: purgeDays === d ? 'var(--accent)' : 'transparent', color: purgeDays === d ? 'var(--accent-ink)' : 'var(--text-soft)' }}>{d} days</button>
                  ))}
                </div>
                <p className="text-xs" style={{ margin: 0, color: 'var(--text-dim)' }}>Sets the shorter window and restarts Prometheus, which then removes the older data itself. HyperProx never deletes the files by hand. The disk freed is reported here after Prometheus&apos; next retention pass.</p>
                <GhostButton type="button" disabled={busy || purgeDays === null} onClick={purge}>{busy ? 'Applying…' : `Purge older than ${purgeDays ?? '…'} days`}</GhostButton>
              </div>
            )}
          </Panel>
        </>
      )}
    </Page>
  )
}
