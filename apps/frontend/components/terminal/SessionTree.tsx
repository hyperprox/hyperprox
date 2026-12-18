'use client'

// =============================================================================
//  HyperProx — the Deck's session tree
//
//  The saved-session list down the left edge: search, Favourites, Recent, the person's folders, then one section per
//  source. Keyboard first: "/" or Ctrl-F focuses the search, Up and Down walk the rows, Enter connects, Space selects,
//  Left and Right fold a section, and F stars the row.
// =============================================================================

import { useEffect, useMemo, useRef, useState } from 'react'
import { buildTree, type SessionMeta, type TreeSection } from '@/lib/deck/meta'
import type { DeckEntry, SessionSource } from '@/lib/deck/sources'

const ACCENT = 'var(--accent)'

export function StatusDot({ status, open }: { status: string; open?: boolean }) {
  const color = status === 'running' ? 'var(--good)' : status === 'stopped' ? 'var(--text-dimmer)' : 'var(--warn)'
  return (
    <span className="relative inline-flex h-2 w-2 flex-shrink-0 rounded-full" style={{ background: color }}
      title={open ? `${status} · open` : status}>
      {open && <span className="absolute -inset-[3px] rounded-full" style={{ border: `1px solid ${ACCENT}` }} />}
    </span>
  )
}

const KIND: Record<DeckEntry['kind'], string> = { node: 'NODE', lxc: 'CT', qemu: 'VM', manual: 'SSH', device: 'DEV' }

function Star({ on }: { on: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={1.4} aria-hidden>
      <path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z" strokeLinejoin="round" />
    </svg>
  )
}

export function SessionTree({
  sources, meta, selectedId, openIds, query, onQuery, onSelect, onConnect, onToggleFavourite, onAddManual, onImport, loading, error, onRetry, searchRef,
}: {
  sources: SessionSource[]
  meta: SessionMeta
  selectedId: string | null
  openIds: Set<string>
  query: string
  onQuery: (q: string) => void
  onSelect: (e: DeckEntry) => void
  onConnect: (e: DeckEntry) => void
  onToggleFavourite: (e: DeckEntry) => void
  onAddManual: () => void
  /** Shown only when given (admins): import sessions and keys from PuTTY / Solar-PuTTY. */
  onImport?: () => void
  loading: boolean
  error?: string | null
  onRetry?: () => void
  searchRef: React.RefObject<HTMLInputElement | null>
}) {
  const sections = useMemo(() => buildTree(sources, meta, query), [sources, meta, query])
  const [folded, setFolded] = useState<Set<string>>(() => new Set())
  // A star or recent row repeats an entry; only the row you clicked is drawn as selected.
  const [pick, setPick] = useState<{ sec: string; id: string } | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const searching = query.trim() !== ''
  const favs = useMemo(() => new Set(meta.favourites), [meta.favourites])

  // Fold state is a per-browser convenience.
  useEffect(() => {
    try { const v = JSON.parse(localStorage.getItem('deck.folded') ?? '[]'); if (Array.isArray(v)) setFolded(new Set(v.filter(x => typeof x === 'string'))) } catch { /* default */ }
  }, [])
  const toggleFold = (key: string, to?: boolean) => setFolded(prev => {
    const next = new Set(prev)
    const want = to ?? !next.has(key)
    if (want) next.add(key); else next.delete(key)
    try { localStorage.setItem('deck.folded', JSON.stringify([...next])) } catch { /* private mode */ }
    return next
  })

  const rows = () => Array.from(root.current?.querySelectorAll<HTMLElement>('[data-nav]') ?? [])
  const move = (from: HTMLElement | null, delta: number) => {
    const list = rows()
    const i = from ? list.indexOf(from) : -1
    list[Math.max(0, Math.min(list.length - 1, i + delta))]?.focus()
  }

  const onKeyDown = (ev: React.KeyboardEvent) => {
    const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-nav]')
    if (ev.key === 'ArrowDown') { ev.preventDefault(); move(el, 1) }
    else if (ev.key === 'ArrowUp') {
      ev.preventDefault()
      if (!el || rows().indexOf(el) <= 0) searchRef.current?.focus(); else move(el, -1)
    }
    else if (el?.dataset.section && (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft')) { ev.preventDefault(); toggleFold(el.dataset.section, ev.key === 'ArrowLeft') }
    else if (el?.dataset.entry && ev.key.toLowerCase() === 'f' && !ev.ctrlKey && !ev.metaKey) {
      ev.preventDefault()
      const entry = sources.flatMap(s => s.entries).find(x => x.id === el.dataset.entry)
      if (entry) onToggleFavourite(entry)
    }
  }

  const total = sources.reduce((n, s) => n + s.entries.length, 0)

  return (
    <div ref={root} className="flex h-full min-h-0 flex-col" onKeyDown={onKeyDown}>
      <div className="flex flex-shrink-0 items-center gap-2 border-b px-2.5 py-2" style={{ borderColor: 'var(--border)' }}>
        <label className="relative flex min-w-0 flex-1 items-center">
          <span className="sr-only">Search sessions</span>
          <svg className="pointer-events-none absolute left-2.5" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="var(--text-dim)" strokeWidth={1.6} aria-hidden>
            <circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" strokeLinecap="round" />
          </svg>
          <input ref={searchRef} value={query} onChange={e => onQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') { onQuery(''); e.currentTarget.blur() }
              else if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); rows()[0]?.focus() }
              else if (e.key === 'Enter') {
                const first = sections.flatMap(s => s.groups).flatMap(g => g.entries)[0]
                if (first) { e.preventDefault(); onConnect(first) }
              }
            }}
            placeholder="Search sessions" spellCheck={false} autoComplete="off"
            className="w-full rounded border bg-transparent py-1.5 pl-8 pr-2 font-mono text-[12.5px] outline-none transition-colors placeholder:text-[var(--text-dimmer)] focus:border-[var(--accent)]"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} />
        </label>
        {onImport && (
          <button onClick={onImport} title="Import from PuTTY or Solar-PuTTY" aria-label="Import from PuTTY or Solar-PuTTY"
            className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded border transition-colors hover:bg-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--accent)]"
            style={{ borderColor: 'var(--border-strong)', color: ACCENT }}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} aria-hidden><path d="M8 2v8M4.5 6.5L8 10l3.5-3.5M2.5 11v2.5h11V11" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
        )}
        <button onClick={onAddManual} title="Add a host by hand" aria-label="Add a host by hand"
          className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded border transition-colors hover:bg-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--accent)]"
          style={{ borderColor: 'var(--border-strong)', color: ACCENT }}>
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden><path d="M8 3v10M3 8h10" strokeLinecap="round" /></svg>
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto py-1" role="tree" aria-label="Saved sessions">
        {error && (
          <div className="m-2 rounded border px-3 py-2 text-[12.5px]" style={{ borderColor: 'color-mix(in srgb, var(--crit) 40%, transparent)', color: 'var(--text-soft)' }}>
            {error}{onRetry && <button onClick={onRetry} className="ml-2 underline" style={{ color: ACCENT }}>Try again</button>}
          </div>
        )}
        {loading && !total && (
          <div className="space-y-1.5 px-3 py-3" aria-label="Loading sessions" role="status">
            {[70, 55, 80, 48, 62].map((w, i) => <div key={i} className="h-5 animate-pulse rounded" style={{ width: `${w}%`, background: 'var(--surface-hi)' }} />)}
          </div>
        )}
        {!loading && !error && !total && (
          <div className="px-4 py-6 text-center text-[13px]" style={{ color: 'var(--text-dim)' }}>
            No sessions yet. Add a host with the plus above.
          </div>
        )}
        {!!total && searching && !sections.length && (
          <div className="px-4 py-6 text-center text-[13px]" style={{ color: 'var(--text-dim)' }}>
            Nothing matches "{query.trim()}".
            <button onClick={() => { onQuery(''); searchRef.current?.focus() }} className="mt-2 block w-full underline" style={{ color: ACCENT }}>Clear search</button>
          </div>
        )}

        {sections.map((sec: TreeSection) => {
          const closed = !searching && folded.has(sec.key)
          return (
            <div key={sec.key} role="none">
              <button data-nav data-section={sec.key} role="treeitem" aria-expanded={!closed} aria-level={1}
                onClick={() => toggleFold(sec.key)}
                className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none">
                <svg width="8" height="8" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2.4} aria-hidden
                  style={{ transform: closed ? 'rotate(-90deg)' : 'none', color: 'var(--text-dim)', transition: 'transform .12s' }}>
                  <path d="M3 6l5 5 5-5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className="font-display text-[12px] font-semibold uppercase" style={{ letterSpacing: '.14em', color: sec.kind === 'favourites' ? 'var(--warn)' : 'var(--text-muted)' }}>{sec.title}</span>
                <span className="ml-auto font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>{sec.count}</span>
              </button>
              {!closed && sec.groups.map(g => (
                <div key={g.key} role="group">
                  {g.title && (
                    <div className="px-5 pb-0.5 pt-1.5 font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>{g.title}</div>
                  )}
                  {g.entries.map(entry => {
                    const sel = entry.id === selectedId && (pick?.id === entry.id ? pick.sec === sec.key : sec.kind === 'source' || sec.kind === 'folder')
                    const isOpen = openIds.has(entry.id)
                    const fav = favs.has(entry.id)
                    return (
                      <div key={entry.id} className="group relative" role="none">
                        <button data-nav data-entry={entry.id} role="treeitem" aria-level={2} aria-selected={sel}
                          onClick={() => { setPick({ sec: sec.key, id: entry.id }); onSelect(entry) }} onDoubleClick={() => onConnect(entry)}
                          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); onConnect(entry) } }}
                          className="flex w-full items-center gap-2 py-1.5 pl-6 pr-9 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
                          style={sel ? { background: 'color-mix(in srgb, var(--accent) 9%, transparent)', boxShadow: `inset 2px 0 0 ${ACCENT}` } : undefined}>
                          <StatusDot status={entry.status} open={isOpen} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-mono text-[12.5px]" style={{ color: sel ? ACCENT : 'var(--text)' }}>{entry.name}</span>
                            {entry.subtitle && <span className="block truncate font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>{entry.subtitle}</span>}
                          </span>
                          <span className="font-mono text-[9.5px]" style={{ color: 'var(--text-faint)' }}>{KIND[entry.kind]}</span>
                        </button>
                        <button onClick={() => onToggleFavourite(entry)} tabIndex={-1}
                          title={fav ? 'Remove from favourites (F)' : 'Add to favourites (F)'} aria-label={fav ? `Remove ${entry.name} from favourites` : `Add ${entry.name} to favourites`} aria-pressed={fav}
                          className={`absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded transition-opacity hover:bg-hover ${fav ? '' : 'opacity-0 group-hover:opacity-100 [@media(hover:none)]:opacity-100'}`}
                          style={{ color: fav ? 'var(--warn)' : 'var(--text-dim)' }}>
                          <Star on={fav} />
                        </button>
                      </div>
                    )
                  })}
                </div>
              ))}
              {!closed && !sec.groups.length && sec.kind === 'source' && (
                <div className="px-6 py-1.5 text-[12px]" style={{ color: 'var(--text-dimmer)' }}>{sources.find(x => `source:${x.id}` === sec.key)?.emptyHint}</div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
