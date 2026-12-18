'use client'

// The dashboard's at-a-glance pieces: the cluster's verdict and its three dials, node tiles with small trend lines,
// storage rings and the short "what's happening" list. All of it is for the cluster this page is
// for (the dashboard is the home cluster; a remote cluster has its own pages). The figures are the ones the page
// already reads; the trend lines come from Prometheus, over a stated window, and are left empty when it has none.

import { useEffect, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { scopeOf, scopedHref } from '@/lib/cluster-scope'
import { RingGauge, Panel } from '@/components/visual/kit'
import { Sparkline } from './Viz'
import { formatBinaryPair } from './summaries'
import { LEVEL_COLOR, LEVEL_WORD, ageWords, levelOf, type EventRow, type Level, type StorageRow, type NoticeRow } from '@/lib/dashboard-glance'
import g from './glance.module.css'
import { CPU_BUSY_QUERY } from '@/lib/cpu-busy'

/** A link that follows the cluster this page is for: on a remote cluster's dashboard it stays on that cluster. */
export function useScoped(): (href: string) => string {
  const id = scopeOf(usePathname() ?? '')
  return (href: string) => scopedHref(href, id)
}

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
      <div className={g.dialRing}><RingGauge value={v / 100} size={108} stroke={10} sweep={0.75} color={LEVEL_COLOR[levelOf(v)]} text={`${v}%`} label={label} compact /></div>
      <strong>{label}</strong>
      <span>{caption}</span>
    </div>
  )
}

export interface AcceptAction { name: string; pct: number }

export function Verdict({ name, level, word, reasons, nodes, guests, accepted = 0, onAccept, acceptError, onSeeAccepted }: {
  name: string; level: Level; word: string; reasons: string[]; nodes: { online: number; total: number }; guests: { running: number; total: number }
  /** Things the owner accepted as they are; with only those left the verdict is "Healthy · N accepted". */
  accepted?: number
  /** Storages that can be accepted as full on purpose, with the action that does it (the API confirms and audits). */
  onAccept?: { items: AcceptAction[]; run: (name: string) => void; busy: string | null }
  acceptError?: string | null
  onSeeAccepted?: () => void
}) {
  return (
    <div className={g.verdict}>
      <RingGauge value={1} size={88} stroke={7} color={LEVEL_COLOR[level]} label={`${name}: ${word}`}
        text={<svg className={g.glyph} viewBox="0 0 24 24" fill="none" stroke={LEVEL_COLOR[level]} strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{GLYPH[level]}</svg>} compact />
      <div className={g.verdictText}>
        <h1>{word}{level === 'good' && accepted > 0 && <span className={g.acceptedCount}> · {accepted} accepted</span>}</h1>
        <p>{reasons.length ? reasons.join(' · ') : 'Every node is up and nothing is running hot.'}</p>
        <small>{nodes.online} of {nodes.total} nodes · {guests.running} of {guests.total} guests running</small>
        {(onAccept?.items.length || accepted > 0) ? (
          <span className={g.verdictActs}>
            {onAccept?.items.map(a => (
              <button key={a.name} type="button" className={g.acceptBtn} disabled={onAccept.busy !== null} onClick={() => onAccept.run(a.name)}
                title={`Accept that ${a.name} is ${a.pct}% full. It stays listed, marked accepted, and stops raising the verdict.`}>
                {onAccept.busy === a.name ? 'Saving…' : `Accept ${a.name} ${a.pct}% full`}
              </button>
            ))}
            {accepted > 0 && <a href="#dash-storage" className={g.acceptLink}>See what is accepted</a>}
          </span>
        ) : null}
        {acceptError && <span role="alert" className={g.acceptErr}>{acceptError}</span>}
      </div>
    </div>
  )
}

export { g as glance }
export { LEVEL_WORD }

// ── node tiles ───────────────────────────────────────────────────────────────

export interface NodeHistory { cpu: Record<string, number[]>; mem: Record<string, number[]>; minutes: number }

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
        const [cpu, mem] = await Promise.all([read(CPU_BUSY_QUERY), read(MEM_Q)])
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
  const to = useScoped()
  return (
    <ul className={g.nodes} aria-label="Nodes">
      {nodes.map(n => {
        const cpuH = history?.cpu[n.node] ?? [], memH = history?.mem[n.node] ?? []
        return (
          <li key={n.node} style={{ minWidth: 0 }}>
            <Link href={to('/infrastructure')} className={g.node} data-state={n.online ? 'on' : 'off'}>
              <span className={g.nodeHead}>
                <i className={g.dot} data-state={n.online ? 'on' : 'off'} aria-hidden />
                <h3>{n.node}</h3>
                <small>{n.online ? 'online' : 'offline'}</small>
              </span>
              {n.online ? (
                <>
                  <span className={g.metric} title={`CPU now ${Math.round(n.cpuPct)}%`}>CPU<span className={g.spark} aria-hidden><Sparkline data={cpuH} color={LEVEL_COLOR[levelOf(n.cpuPct)]} width={160} height={32} range={[0, 100]} guides /></span><b>{Math.round(n.cpuPct)}%</b></span>
                  <span className={g.metric} title={`Memory now ${Math.round(n.memPct)}%`}>RAM<span className={g.spark} aria-hidden><Sparkline data={memH} color={LEVEL_COLOR[levelOf(n.memPct)]} width={160} height={32} range={[0, 100]} guides /></span><b>{Math.round(n.memPct)}%</b></span>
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
  const to = useScoped()
  return (
    <Panel title="Nodes" sub={history ? `trend: last ${history.minutes} min` : 'no trend available'} href={to('/infrastructure')} linkLabel="Infrastructure">
      <NodeGrid nodes={nodes} history={history} />
    </Panel>
  )
}

// ── storage ──────────────────────────────────────────────────────────────────

export function StorageRings({ rows, at, now, onUnaccept }: { rows: StorageRow[]; at: number | null; now: number; onUnaccept?: (name: string) => void }) {
  const to = useScoped()
  return (
    <Panel id="dash-storage" title="Storage" sub={<ReadStamp at={at} now={now} />} href={to('/storage')} linkLabel="Storage">
      {rows.length === 0 ? <p className={g.more}>Proxmox has not listed any storage yet.</p> : (
        <ul className={g.rings} aria-label="Storage, fullest first">
          {rows.map(r => (
            <li key={r.key} className={g.ringItem} title={r.note}>
              <RingGauge value={r.pct / 100} size={68} stroke={7} color={LEVEL_COLOR[levelOf(r.pct)]} text={`${r.pct}%`} label={`${r.name} used`} compact />
              <b title={r.name}>{r.name}</b>
              <small>{formatBinaryPair(r.used, r.total)}</small>
              {r.accepted && (onUnaccept
                ? <button type="button" className={g.acceptedMark} onClick={() => onUnaccept(r.name)} title="Accepted as full on purpose, so it no longer raises the verdict. Click to stop accepting it.">accepted</button>
                : <em className={g.acceptedMark} title="Accepted as full on purpose; it no longer raises the verdict">accepted</em>)}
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

export interface AcceptedRow { code: string; label: string }
export interface AcceptControls { accept: (code: string) => void; unaccept: (code: string) => void; busy: string | null }

/** What a notice's fix buttons need: the reason (when the API told us) and the actions on offer. */
export interface NoticeFix {
  words?: string
  error?: string
  fixes: Array<'install-exporter' | 'use-address'>
}
export const FIX_LABEL: Record<NoticeFix['fixes'][number], string> = {
  'install-exporter': 'Install the exporter',
  'use-address': 'Use an address that answers',
}

const INFO_ICON = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg>

/** Notices: worth knowing and fixable, never counted as a problem. Each says why, with a fix button when one exists. */
export function NoticeList({ notices, fixFor, onFix, busy, result }: {
  notices: NoticeRow[]
  fixFor?: (node: string) => NoticeFix | undefined
  onFix?: (node: string, fix: NoticeFix['fixes'][number]) => void
  busy?: string | null
  result?: string | null
}) {
  if (!notices.length) return null
  return (
    <div className={g.notices} aria-label="Notices">
      <p className={g.noticeHead}>Notice{notices.length === 1 ? '' : 's'} · not a problem</p>
      <ul className={g.events}>
        {notices.map(n => {
          const f = fixFor?.(n.node)
          return (
            <li key={n.key} data-tone="note" className={g.noticeRow}>
              <div className={g.event} data-tone="note">
                <span aria-hidden style={{ display: 'flex' }}>{INFO_ICON}</span>
                <span>{n.title}{(f?.words || n.detail) && <small className={g.noticeWhy}>{f?.words ?? n.detail}{f?.error ? ` (${f.error})` : ''}</small>}</span>
              </div>
              {onFix && f && f.fixes.length > 0 && (
                <div className={g.noticeFixes}>
                  {f.fixes.map(x => (
                    <button key={x} type="button" className={g.rowAccept} disabled={busy !== null && busy !== undefined} onClick={() => onFix(n.node, x)}>
                      {busy === `${n.node}:${x}` ? 'Working…' : FIX_LABEL[x]}
                    </button>
                  ))}
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {result && <p className={g.more} role="status">{result}</p>}
    </div>
  )
}

export function HappeningPanel({ events, now, loading, note, max = 5, acceptedRows = [], controls, open, onOpen, notices }: {
  events: EventRow[]; now: number; loading?: boolean; note?: string | null; max?: number
  /** Notices (node stats unreadable and the like), shown under the events and never counted. */
  notices?: ReactNode
  /** What the owner accepted and is still relevant; listed under "accepted (N)" with an undo for those who may. */
  acceptedRows?: AcceptedRow[]
  /** Accept and undo: only given to roles the API lets do it, so others never see a button that would be refused. */
  controls?: AcceptControls
  open?: boolean; onOpen?: (open: boolean) => void
}) {
  const to = useScoped()
  return (
    <Panel title="What's happening" sub="now" href={to('/monitoring')} linkLabel="Monitoring">
      {events.length === 0 ? (
        <p className={g.quiet}>{OK_ICON}<span>{loading ? <b>Checking…</b> : <><b>All quiet.</b> Nothing is going on that needs you.</>}</span></p>
      ) : (
        <ul className={g.events} aria-label="What is happening now">
          {events.slice(0, max).map(e => {
            const inner = <><span aria-hidden style={{ display: 'flex' }}>{e.tone === 'bad' ? BAD_ICON : WARN_ICON}</span><span><i style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>{e.tone === 'bad' ? 'Problem: ' : 'Warning: '}</i>{e.title}</span><time>{ageWords(e.at, now)}</time></>
            return <li key={e.key} data-tone={e.tone} className={g.eventRow}>
              {e.href ? <Link href={e.href} className={g.event} data-tone={e.tone} style={{ position: 'relative' }}>{inner}</Link> : <div className={g.event} data-tone={e.tone} style={{ position: 'relative' }}>{inner}</div>}
              {controls && e.code && <button type="button" className={g.rowAccept} disabled={controls.busy !== null} onClick={() => controls.accept(e.code!)}
                title="Accept this warning: it stays listed under accepted and stops counting toward the verdict." aria-label={`Accept: ${e.title}`}>{controls.busy === e.code ? 'Saving…' : 'Accept'}</button>}
            </li>
          })}
        </ul>
      )}
      {events.length > max && <p className={g.more}>and {events.length - max} more in Monitoring.</p>}
      {note && <p className={g.more}>{note}</p>}
      {events.length > 0 && !loading && <p className={g.calm}>{OK_ICON}<span>Nothing else going on.</span></p>}
      {notices}
      {acceptedRows.length > 0 && (
        <details id="dash-accepted" className={g.acceptedBox} open={open} onToggle={e => onOpen?.((e.currentTarget as HTMLDetailsElement).open)}>
          <summary>accepted ({acceptedRows.length})</summary>
          <ul>
            {acceptedRows.map(r => (
              <li key={r.code}>
                <span>{r.label}</span>
                {controls && <button type="button" className={g.rowAccept} disabled={controls.busy !== null} onClick={() => controls.unaccept(r.code)} aria-label={`Stop accepting: ${r.label}`}>{controls.busy === r.code ? 'Saving…' : 'Undo'}</button>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Panel>
  )
}
