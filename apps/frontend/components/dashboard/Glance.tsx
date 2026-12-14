'use client'

// The dashboard's at-a-glance pieces: the cluster's verdict and its three dials, node tiles with small trend lines,
// storage rings, the short "what's happening" list and the plug-in tiles. All of it is for the cluster this page is
// for (the dashboard is the home cluster; a remote cluster has its own pages). The figures are the ones the page
// already reads; the trend lines come from Prometheus, over a stated window, and are left empty when it has none.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { RingGauge, Panel, Icon } from '@/components/visual/kit'
import { Sparkline } from './Viz'
import { PLUGIN_ICON } from '@/components/plugins/visual/plugin-kit'
import { formatBinaryPair } from './summaries'
import { LEVEL_COLOR, LEVEL_WORD, ageWords, levelOf, type EventRow, type Level, type PluginTileModel, type StorageRow } from '@/lib/dashboard-glance'
import g from './glance.module.css'

/** Re-renders now and then so "3 min ago" and "read 2 min ago" do not go stale on a page left open. */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), everyMs); return () => clearInterval(t) }, [everyMs])
  return now
}

/** When the numbers were read, and a warning colour once they are older than two minutes. */
export function ReadStamp({ at, now }: { at: number | null; now: number }) {
  if (!at) return null
  const old = now - at > 120_000
  return <span className={`${g.sub} ${old ? g.subOld : ''}`}>{old ? `last read ${ageWords(at, now)}` : `read ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}</span>
}

const GLYPH: Record<Level, ReactNode> = {
  good: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  warn: <path d="M12 7v6M12 17h.01" />,
  bad: <path d="M7 7l10 10M17 7 7 17" />,
}

// ── verdict + dials ──────────────────────────────────────────────────────────

export function Dial({ label, pct, caption }: { label: string; pct: number; caption: string }) {
  const v = Math.max(0, Math.min(100, Math.round(pct)))
  return (
    <div className={g.dial}>
      <RingGauge value={v / 100} size={96} stroke={9} sweep={0.75} color={LEVEL_COLOR[levelOf(v)]} text={`${v}%`} label={label} compact />
      <strong>{label}</strong>
      <span>{caption}</span>
    </div>
  )
}

export function Verdict({ name, level, word, reasons, nodes, guests }: {
  name: string; level: Level; word: string; reasons: string[]; nodes: { online: number; total: number }; guests: { running: number; total: number }
}) {
  return (
    <div className={g.verdict}>
      <RingGauge value={1} size={88} stroke={7} color={LEVEL_COLOR[level]} label={`${name}: ${word}`}
        text={<svg className={g.glyph} viewBox="0 0 24 24" fill="none" stroke={LEVEL_COLOR[level]} strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{GLYPH[level]}</svg>} compact />
      <div className={g.verdictText}>
        <h1>{word}</h1>
        <p>{reasons.length ? reasons.join(' · ') : 'Every node is up and nothing is running hot.'}</p>
        <small>{nodes.online} of {nodes.total} nodes · {guests.running} of {guests.total} guests running</small>
      </div>
    </div>
  )
}

export { g as glance }
export { LEVEL_WORD }

// ── node tiles ───────────────────────────────────────────────────────────────

export interface NodeHistory { cpu: Record<string, number[]>; mem: Record<string, number[]>; minutes: number }

const CPU_Q = '100 * (1 - avg by(node) (rate(node_cpu_seconds_total{mode="idle"}[5m])) - avg by(node) (rate(node_cpu_seconds_total{mode="iowait"}[5m])))'
const MEM_Q = '(1 - (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)) * 100'

/** Per-node CPU and memory over the last half hour, from Prometheus; null when it does not answer. */
export function useNodeHistory(minutes = 30): NodeHistory | null {
  const [h, setH] = useState<NodeHistory | null>(null)
  useEffect(() => {
    let alive = true
    const read = async (q: string): Promise<Record<string, number[]>> => {
      const end = Math.floor(Date.now() / 1000), start = end - minutes * 60
      const r = await (await fetch(`/api/prometheus/range?q=${encodeURIComponent(q)}&start=${start}&end=${end}&step=60`)).json()
      if (!r?.success) throw new Error('no history')
      const out: Record<string, number[]> = {}
      for (const s of r.data?.result ?? []) {
        const node = s.metric?.node ?? s.metric?.instance
        if (node) out[node] = (s.values ?? []).map((v: [number, string]) => Number(v[1])).filter(Number.isFinite)
      }
      return out
    }
    const go = async () => {
      try {
        const [cpu, mem] = await Promise.all([read(CPU_Q), read(MEM_Q)])
        if (alive) setH({ cpu, mem, minutes })
      } catch { /* the tiles keep their last trend, or show none */ }
    }
    void go()
    const t = setInterval(go, 60_000)
    return () => { alive = false; clearInterval(t) }
  }, [minutes])
  return h
}

export interface NodeTileData { node: string; online: boolean; cpuPct: number; memPct: number; running: number; total: number }

export function NodeGrid({ nodes, history }: { nodes: NodeTileData[]; history: NodeHistory | null }) {
  return (
    <ul className={g.nodes} aria-label="Nodes">
      {nodes.map(n => {
        const cpuH = history?.cpu[n.node] ?? [], memH = history?.mem[n.node] ?? []
        return (
          <li key={n.node} style={{ minWidth: 0 }}>
            <Link href="/infrastructure" className={g.node} data-state={n.online ? 'on' : 'off'}>
              <span className={g.nodeHead}>
                <i className={g.dot} data-state={n.online ? 'on' : 'off'} aria-hidden />
                <h3>{n.node}</h3>
                <small>{n.online ? 'online' : 'offline'}</small>
              </span>
              {n.online ? (
                <>
                  <span className={g.metric} title={`CPU now ${Math.round(n.cpuPct)}%`}>CPU<span className={g.spark} aria-hidden><Sparkline data={cpuH} color={LEVEL_COLOR[levelOf(n.cpuPct)]} width={120} height={22} baseline="zero" /></span><b>{Math.round(n.cpuPct)}%</b></span>
                  <span className={g.metric} title={`Memory now ${Math.round(n.memPct)}%`}>RAM<span className={g.spark} aria-hidden><Sparkline data={memH} color={LEVEL_COLOR[levelOf(n.memPct)]} width={120} height={22} baseline="zero" /></span><b>{Math.round(n.memPct)}%</b></span>
                </>
              ) : <span className={g.nodeOff}>Not answering</span>}
              <span className={g.nodeFoot}>{n.running} of {n.total} guest{n.total === 1 ? '' : 's'} running</span>
            </Link>
          </li>
        )
      })}
    </ul>
  )
}

export function NodesPanel({ nodes, history, now }: { nodes: NodeTileData[]; history: NodeHistory | null; now: number }) {
  void now
  return (
    <Panel title="Nodes" sub={history ? `trend: last ${history.minutes} min` : 'no trend available'} href="/infrastructure" linkLabel="Infrastructure">
      <NodeGrid nodes={nodes} history={history} />
    </Panel>
  )
}

// ── storage ──────────────────────────────────────────────────────────────────

export function StorageRings({ rows, at, now }: { rows: StorageRow[]; at: number | null; now: number }) {
  return (
    <Panel title="Storage" sub={<ReadStamp at={at} now={now} />} href="/storage" linkLabel="Storage">
      {rows.length === 0 ? <p className={g.more}>No storage in use yet.</p> : (
        <ul className={g.rings} aria-label="Storage in use, fullest first">
          {rows.map(r => (
            <li key={r.key} className={g.ringItem} title={r.note}>
              <RingGauge value={r.pct / 100} size={68} stroke={7} color={LEVEL_COLOR[levelOf(r.pct)]} text={`${r.pct}%`} label={`${r.name} used`} compact />
              <b>{r.name}</b>
              <small>{formatBinaryPair(r.used, r.total)}</small>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}

// ── what is happening ────────────────────────────────────────────────────────

const WARN_ICON = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 3 2.5 20h19zM12 10v4M12 17h.01" /></svg>
const BAD_ICON = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="12" cy="12" r="9" /><path d="M12 7v6M12 16.5h.01" /></svg>
const OK_ICON = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="12" cy="12" r="9" /><path d="m8 12.5 3 3 5-6" /></svg>

export function HappeningPanel({ events, now, loading, note, max = 5 }: { events: EventRow[]; now: number; loading?: boolean; note?: string | null; max?: number }) {
  return (
    <Panel title="What's happening" sub="now" href="/monitoring" linkLabel="Monitoring">
      {events.length === 0 ? (
        <p className={g.quiet}>{OK_ICON}<span>{loading ? <b>Checking…</b> : <><b>All quiet.</b> Nothing is going on that needs you.</>}</span></p>
      ) : (
        <ul className={g.events} aria-label="What is happening now">
          {events.slice(0, max).map(e => {
            const inner = <><span aria-hidden style={{ display: 'flex' }}>{e.tone === 'bad' ? BAD_ICON : WARN_ICON}</span><span><i style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>{e.tone === 'bad' ? 'Problem: ' : 'Warning: '}</i>{e.title}</span><time>{ageWords(e.at, now)}</time></>
            return <li key={e.key} data-tone={e.tone} style={{ display: 'contents' }}>
              {e.href ? <Link href={e.href} className={g.event} data-tone={e.tone} style={{ position: 'relative' }}>{inner}</Link> : <div className={g.event} data-tone={e.tone} style={{ position: 'relative' }}>{inner}</div>}
            </li>
          })}
        </ul>
      )}
      {events.length > max && <p className={g.more}>and {events.length - max} more in Monitoring.</p>}
      {note && <p className={g.more}>{note}</p>}
    </Panel>
  )
}

// ── plug-ins ─────────────────────────────────────────────────────────────────

const DOT_WORD = { good: 'working', warn: 'needs a look', bad: 'not working', unknown: 'not read yet' } as const

export function PluginGrid({ tiles, notSetUp, stale }: { tiles: PluginTileModel[]; notSetUp: number; stale: boolean }) {
  const hdot = (t: string) => ({ width: 8, height: 8, borderRadius: '50%', flex: '0 0 auto', background: t === 'good' ? 'var(--good)' : t === 'warn' ? 'var(--warn)' : t === 'bad' ? 'var(--crit)' : 'var(--text-dimmer)' })
  return (
    <Panel title="Plug-ins" sub={stale ? 'could not refresh: showing the last reading' : undefined} href="/plugins" linkLabel="All">
      <ul className={g.plugs} aria-label="Plug-ins that are set up">
        {tiles.map(t => (
          <li key={t.id} style={{ minWidth: 0 }}>
            <Link href={t.href} className={g.plug} title={t.words}>
              <Icon name={PLUGIN_ICON[t.id] ?? 'plugin'} size={22} />
              <span className={g.plugName}><i style={hdot(t.health)} aria-hidden /><span>{t.name}</span></span>
              <span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>{DOT_WORD[t.health]}{t.problems ? `, ${t.problems} problem${t.problems === 1 ? '' : 's'}` : ''}</span>
              {t.problems > 0 && <span className={g.plugBadge} data-tone={t.health === 'bad' ? 'bad' : 'warn'} aria-hidden>{t.problems}</span>}
            </Link>
          </li>
        ))}
        <li style={{ minWidth: 0 }}>
          <Link href="/plugins" className={`${g.plug} ${g.add}`} title={notSetUp ? `${notSetUp} more can be set up` : 'Browse the plug-ins'}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden><path d="M12 5v14M5 12h14" /></svg>
            <span className={g.plugName}><span>Add a plug-in</span></span>
          </Link>
        </li>
      </ul>
    </Panel>
  )
}


