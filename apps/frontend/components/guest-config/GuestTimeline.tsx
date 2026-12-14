'use client'
// The History tab: everything that happened to a guest, newest first, by day. One read when the drawer opens;
// "Load older" reads the next page. Config diffs keep their revert buttons.
import { useEffect, useState } from 'react'
import { apiJson } from '@/lib/api'
import { GhostButton, BusyNote } from '@/components/vault/ui'
import { PreviewDialog } from './PreviewDialog'
import { API, gpath, type GuestView, type TimelineItem, type TimelinePageData } from './types'
import { TIMELINE_FILTERS, filterItems, groupByDay, timeOf } from './timeline-view'

const DOT: Record<string, string> = { ok: 'var(--good)', failed: 'var(--crit-soft)', running: 'var(--accent)' }

export function TimelineRow({ it, canAdmin, onRevert, logOf }: { it: TimelineItem; canAdmin: boolean; onRevert: (id: string, which: 'before' | 'after') => void; logOf: (it: TimelineItem) => void }) {
  const meta = [it.actor, it.node, it.outcome === 'failed' ? 'failed' : it.outcome === 'running' ? 'running' : it.outcome === 'ok' ? 'ok' : null].filter(Boolean)
  return (
    <div className="flex gap-3 py-2 min-w-0" data-event={it.category}>
      <span className="font-mono text-[11px] w-[4.5rem] shrink-0 pt-0.5 whitespace-nowrap" style={{ color: 'var(--text-dimmer)' }}>{timeOf(it.at)}</span>
      <span className="mt-1.5 h-2 w-2 rounded-full shrink-0" style={{ background: it.outcome ? DOT[it.outcome] : 'var(--border-dim)' }} />
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-sm break-words" style={{ color: 'var(--text-bright)' }}>{it.words}</p>
        <p className="text-[12px] break-words" style={{ color: it.outcome === 'failed' ? 'var(--crit-soft)' : 'var(--text-dimmer)' }}>
          {meta.join(' · ')}{it.ha && <span className="font-mono text-[10px] rounded px-1.5 ml-2" style={{ color: 'var(--accent)', border: '1px solid var(--border-dim)' }}>HA</span>}
        </p>
        {it.problem && <p className="text-[12px] break-words" style={{ color: 'var(--crit-soft)' }}>{it.problem}</p>}
        {it.config && <ul className="text-[13px] break-words" style={{ color: 'var(--text-muted)' }}>{it.config.changes.map((c, i) => <li key={i}>· {c.words}</li>)}</ul>}
        {it.config?.problems.map((p, i) => <p key={i} className="text-[12px] break-words" style={{ color: 'var(--crit-soft)' }}>{p}</p>)}
        {canAdmin && (it.config || (it.upid && it.node)) && (
          <div className="flex gap-2 flex-wrap items-center">
            {it.config && it.config.kind !== 'restart' && <GhostButton style={{ height: 30 }} onClick={() => onRevert(it.config!.id, 'before')}>Revert this change</GhostButton>}
            {it.config && it.config.kind !== 'restart' && it.outcome === 'ok' && <GhostButton style={{ height: 30 }} onClick={() => onRevert(it.config!.id, 'after')}>Return to this version</GhostButton>}
            {it.upid && it.node && <button type="button" className="text-[12px] underline h-6" style={{ color: 'var(--accent)' }} onClick={() => logOf(it)}>Task log</button>}
          </div>
        )}
      </div>
    </div>
  )
}

export function HistoryTab({ view, canAdmin, onSaved }: { view: GuestView; canAdmin: boolean; onSaved: () => void }) {
  const [page, setPage] = useState<TimelinePageData | null>(null)
  const [items, setItems] = useState<TimelineItem[]>([])
  const [filter, setFilter] = useState<(typeof TIMELINE_FILTERS)[number]['id']>('all')
  const [failed, setFailed] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  const [revert, setRevert] = useState<null | { id: string; which: 'before' | 'after' }>(null)
  const [log, setLog] = useState<null | { id: string; lines: string[] | null }>(null)
  const base = `${gpath(view.guest)}/timeline`

  useEffect(() => {
    setPage(null); setFailed(null)
    apiJson<{ data: TimelinePageData }>(base).then(r => { if (r.ok) { setPage(r.body!.data); setItems(r.body!.data.events) } else setFailed(r.error ?? 'Could not read the history') })
  }, [base, view.digest])

  const older = async () => {
    if (!page?.nextBefore || more) return
    setMore(true)
    const r = await apiJson<{ data: TimelinePageData }>(`${base}?before=${encodeURIComponent(items[items.length - 1].at)}`)
    if (r.ok) { setItems(x => [...x, ...r.body!.data.events]); setPage(p => p && { ...p, nextBefore: r.body!.data.nextBefore }) }
    setMore(false)
  }
  const openLog = async (it: TimelineItem) => {
    if (log?.id === it.id) { setLog(null); return }
    setLog({ id: it.id, lines: null })
    const r = await apiJson<{ data: { lines: string[] } }>(`${API}/tasks/${encodeURIComponent(it.node!)}/${encodeURIComponent(it.upid!)}/log`)
    setLog({ id: it.id, lines: r.ok ? r.body!.data.lines : [r.error ?? 'The log could not be read.'] })
  }

  if (failed) return <p className="text-sm" style={{ color: 'var(--crit-soft)' }}>{failed}</p>
  if (!page) return <BusyNote>Reading history…</BusyNote>
  const shown = filterItems(items, filter)
  const groups = groupByDay(shown)
  return (
    <div className="space-y-3 min-w-0">
      <p className="text-[12px]" style={{ color: 'var(--text-dimmer)' }}>Everything that happened to this guest: Proxmox tasks on every node, HA decisions, and what HyperProx did. Reverting a config change is itself a previewed, digest-checked change.</p>
      <div className="flex gap-1.5 flex-wrap" role="tablist" aria-label="Filter history">
        {TIMELINE_FILTERS.map(f => (
          <button key={f.id} type="button" role="tab" aria-selected={filter === f.id} onClick={() => setFilter(f.id)}
            className="rounded-full border px-3 h-8 text-[12px]" style={{ borderColor: filter === f.id ? 'var(--accent)' : 'var(--border-dim)', color: filter === f.id ? 'var(--accent)' : 'var(--text-muted)', background: 'var(--ground-deep)' }}>
            {f.label} <span className="font-mono text-[10px]" style={{ color: 'var(--text-dimmer)' }}>{page.counts[f.id]}</span>
          </button>
        ))}
      </div>
      {page.counts.all === 0 && <p className="text-sm" style={{ color: 'var(--text-dimmer)' }}>Nothing recorded for this guest yet: no Proxmox tasks, HA events or HyperProx actions.</p>}
      {page.counts.all > 0 && shown.length === 0 && <p className="text-sm" style={{ color: 'var(--text-dimmer)' }}>Nothing under {TIMELINE_FILTERS.find(f => f.id === filter)!.label} in what is loaded{page.nextBefore ? '; load older to look further back.' : '.'}</p>}
      {groups.map(g => (
        <section key={g.day} className="rounded-md border px-3" style={{ borderColor: 'var(--border-dim)', background: 'var(--ground-deep)' }}>
          <h3 className="font-mono text-[11px] uppercase tracking-wide pt-2" style={{ color: 'var(--text-dimmer)' }}>{g.label}</h3>
          <div className="divide-y" style={{ borderColor: "var(--border-dim)" }}>
            {g.items.map(it => (
              <div key={it.id}>
                <TimelineRow it={it} canAdmin={canAdmin} onRevert={(id, which) => setRevert({ id, which })} logOf={openLog} />
                {log?.id === it.id && <pre className="text-[11px] font-mono rounded p-2 mb-2 overflow-x-auto max-h-60 whitespace-pre-wrap break-words" style={{ background: 'var(--ground)', color: 'var(--text-muted)' }}>{log.lines ? log.lines.join('\n') : 'Reading the log…'}</pre>}
              </div>
            ))}
          </div>
        </section>
      ))}
      {page.nextBefore && <GhostButton onClick={older} disabled={more}>{more ? 'Loading…' : 'Load older'}</GhostButton>}
      {revert && <PreviewDialog guest={view.guest} change={{ kind: 'revert', historyId: revert.id, which: revert.which }} title={revert.which === 'before' ? 'Revert this change' : 'Return to this version'} onClose={() => setRevert(null)} onApplied={onSaved} />}
    </div>
  )
}
