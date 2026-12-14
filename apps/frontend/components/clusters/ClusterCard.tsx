'use client'

// One cluster on the Command center: a health ring, three small gauges, the node and guest counts, and one line that
// needs the owner. The whole card opens that cluster (its dashboard, with the side menu then acting on it). What the
// card says is worked out in lib/cluster-card.ts; the full list of what is wrong is the bell's.

import Link from 'next/link'
import { RingGauge } from '@/components/visual/kit'
import { LEVEL_COLOR, type Level } from '@/lib/dashboard-glance'
import { cardSummary } from '@/lib/cluster-card'
import { clusterColor, type ClusterPanel } from '@/lib/clusters'
import { KindPill } from './CommandCenter'
import c from './cards.module.css'

const GLYPH: Record<Level, string> = { good: 'm5 12.5 4.5 4.5L19 7.5', warn: 'M12 7v6M12 17h.01', bad: 'M7 7l10 10M17 7 7 17' }

export function ClusterCard({ p }: { p: ClusterPanel }) {
  const s = cardSummary(p)
  const col = LEVEL_COLOR[s.level]
  return (
    <Link href={s.href} className={`${c.card} ${s.reachable ? '' : c.off}`} style={{ ['--kind' as string]: clusterColor(p.kind) }}
      aria-label={`${p.name}, ${p.kind === 'remote' ? 'remote' : 'home'} cluster: ${s.word}. ${s.nodesLine}, ${s.guestsLine}. ${s.needsYou} Open it.`}>
      <div className={c.head}>
        <RingGauge value={1} size={64} stroke={6} color={col} label={`${p.name}: ${s.word}`} compact
          text={<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke={col} strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={GLYPH[s.level]} /></svg>} />
        <div className={c.headText}>
          <h3 className={c.name} title={p.name}>{p.name}</h3>
          <span className={c.row}><KindPill kind={p.kind} /><span className={c.word} style={{ color: col }}>{s.word}</span></span>
        </div>
      </div>
      <div className={c.gauges}>
        {s.gauges.map(g => (
          <span key={g.label} className={c.gauge}>
            <RingGauge value={(g.pct ?? 0) / 100} size={54} stroke={5} sweep={0.75} compact label={`${g.label}${g.pct === null ? ' not read' : ''}`}
              color={g.pct === null ? 'var(--text-dimmer)' : LEVEL_COLOR[g.level]} text={g.pct === null ? '—' : `${g.pct}%`} />
            {g.label}
          </span>
        ))}
      </div>
      <p className={c.counts}><span><b>{p.nodes.online}</b> of <b>{p.nodes.total}</b> {p.nodes.total === 1 ? 'node' : 'nodes'} online</span><span><b>{p.guests.running}</b> {p.guests.running === 1 ? 'guest' : 'guests'} running</span></p>
      <p className={c.needs} data-act={s.needsAction}>
        <svg viewBox="0 0 24 24" fill="none" stroke={s.needsAction ? LEVEL_COLOR[s.level === 'good' ? 'warn' : s.level] : 'var(--accent)'} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          {s.needsAction ? <path d="M12 3 2.5 20h19zM12 10v4M12 17h.01" /> : <><circle cx="12" cy="12" r="9" /><path d="m8 12.5 3 3 5-6" /></>}
        </svg>
        <span>{s.needsYou}</span>
        <span className={c.open} aria-hidden>Open →</span>
      </p>
    </Link>
  )
}
