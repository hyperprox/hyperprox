'use client'

// The guest drill-down's network chart: the last 24 hours in and out, from Proxmox's rrd data. Read once when the
// drill-down opens (one request for this one guest), not on every list refresh.

import { useEffect, useState } from 'react'
import { apiJson } from '@/lib/api'
import { formatRate } from './net'
import { gpath, type GuestRow } from './types'

export interface NetPoint { t: number; in: number; out: number }

/** SVG path for one series across the chart's width; y grows downward. */
export function seriesPath(pts: number[], top: number, w: number, h: number): string {
  if (pts.length < 2) return ''
  return pts.map((v, i) => `${i ? 'L' : 'M'}${(i / (pts.length - 1) * w).toFixed(1)},${(h - Math.min(1, v / top) * (h - 2) - 1).toFixed(1)}`).join(' ')
}

export function NetChart({ row }: { row: GuestRow }) {
  const [pts, setPts] = useState<NetPoint[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    apiJson<{ data: NetPoint[] }>(`${gpath(row)}/net`).then(r => { if (!live) return; if (r.ok) setPts(r.body?.data ?? []); else setFailed(true) })
    return () => { live = false }
  }, [row.node, row.type, row.vmid])   // eslint-disable-line react-hooks/exhaustive-deps
  const W = 600, H = 90
  const top = pts ? Math.max(...pts.map(p => Math.max(p.in, p.out)), 1) : 1
  const peak = pts?.length ? pts.reduce((a, p) => (p.in + p.out > a.in + a.out ? p : a)) : null
  return (
    <section aria-label="Network, last 24 hours" className="rounded-md border p-3" style={{ borderColor: 'var(--border-dim)', background: 'var(--ground-deep)' }}>
      <div className="flex items-baseline justify-between gap-2 flex-wrap">
        <div className="font-mono uppercase" style={{ fontSize: 10, letterSpacing: '0.14em', color: 'var(--text-dimmer)' }}>Network, last 24 hours</div>
        <div className="font-mono text-[11px] flex gap-3" style={{ color: 'var(--text-muted)' }}>
          <span><span style={{ color: 'var(--accent)' }}>↓</span> in</span><span><span style={{ color: 'var(--violet)' }}>↑</span> out</span>
          {pts && <span>peak {formatRate(top)}</span>}
        </div>
      </div>
      {failed ? <p className="text-sm mt-2" style={{ color: 'var(--text-muted)' }}>Proxmox has no network history for this guest.</p>
        : !pts ? <p className="text-sm mt-2" style={{ color: 'var(--text-muted)' }} role="status">Reading…</p>
        : pts.length < 2 ? <p className="text-sm mt-2" style={{ color: 'var(--text-muted)' }}>Nothing recorded yet.</p>
        : (
          <svg data-testid="net-chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full mt-2" style={{ height: 90 }} role="img" aria-label={`In peaked at ${formatRate(peak!.in)}, out at ${formatRate(peak!.out)}`}>
            <path d={seriesPath(pts.map(p => p.in), top, W, H)} fill="none" stroke="var(--accent)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
            <path d={seriesPath(pts.map(p => p.out), top, W, H)} fill="none" stroke="var(--violet)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
          </svg>
        )}
    </section>
  )
}
