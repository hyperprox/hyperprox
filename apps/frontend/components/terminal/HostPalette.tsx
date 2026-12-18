'use client'

// =============================================================================
//  HyperProx — the host palette
//
//  Replaces a permanent second column down the left edge. A terminal wants
//  width, and a list of hosts is only needed at the moment you open one — so it
//  is summoned, used, and dismissed, the way a command palette is.
//
//  Running hosts on one side, stopped ones on the other (stacked on a phone,
//  running first), each grouped by node. Every saved login carries a flag: does it
//  still sign in? (useLoginStatus, lib/deck/login-status.ts).
//
//  Keyboard first, because the mouse path already exists: type to narrow,
//  arrows to move, Left/Right or Tab to change column, Enter to open, Escape to leave.
// =============================================================================

import { useEffect, useMemo, useRef, useState } from 'react'
import { styles } from '@/components/visual/kit'
import { columnOf, idsToCheck, LOGIN_LEGEND, legendFor, loginTitle, moveCursor, settleCursor, tabSwitch, type Cursor, type LoginStatus } from '@/lib/deck/login-status'
import { useLoginStatus } from './useLoginStatus'

const ACCENT = 'var(--accent)'

export interface PaletteHost {
  id: string
  name: string
  vmid: number
  node: string
  type: 'lxc' | 'qemu' | 'manual' | 'node'
  status: string
  ip: string | null
  port?: number
  hasCredential: boolean
  source: 'cluster' | 'manual' | 'plugin' | 'remote'
  hint?: string
  /** A host on a connected remote server: its terminal access is per node. */
  remote?: { clusterId: string; clusterName: string; access: boolean }
}

/** A connected remote server as the palette draws its heading: reachable or not, and which nodes have access. */
export interface PaletteRemote {
  id: string; name: string; reachable: boolean; reason?: string
  nodes: Array<{ node: string; status: string; access: boolean }>
}

type Groups = Array<[string, PaletteHost[]]>

const groupKey = (h: PaletteHost) =>
  h.source === 'manual' ? 'Added by hand'
  : h.source === 'plugin' ? 'From plug-ins'
  : h.source === 'remote' ? `${h.remote?.clusterName ?? 'Remote server'} (remote)`
  : h.node
const groupOrder = (k: string) => k === 'Added by hand' ? 4 : k === 'From plug-ins' ? 3 : k.endsWith(' (remote)') ? 2 : 0

function grouped(list: PaletteHost[], emptyHeadings: string[] = []): Groups {
  const byGroup = new Map<string, PaletteHost[]>()
  for (const h of list) { const k = groupKey(h); if (!byGroup.has(k)) byGroup.set(k, []); byGroup.get(k)!.push(h) }
  for (const k of emptyHeadings) if (!byGroup.has(k)) byGroup.set(k, [])
  return [...byGroup.entries()].sort((a, b) => groupOrder(a[0]) - groupOrder(b[0]) || a[0].localeCompare(b[0]))
}

/** A red row offers "Add HyperProx's key" only when the check said the key can be added and the page gave the action. */
export function offersKeyFix(status: LoginStatus | undefined, hasAction: boolean): boolean {
  return status?.state === 'refused' && status.fix === 'add-key' && hasAction
}

export function HostPalette({
  hosts, remotes = [], admin = false, openIds, activeHostId, loading, onOpen, onRemove, onAddManual, onClose, onRemoteAccess,
  onAddHyperProxKey,
}: {
  hosts: PaletteHost[]
  remotes?: PaletteRemote[]
  admin?: boolean
  onRemoteAccess?: (clusterId: string, node: string, mode: 'setup' | 'remove') => void
  openIds: Set<string>
  activeHostId?: string | null
  loading: boolean
  onOpen: (host: PaletteHost) => void
  onRemove: (host: PaletteHost) => void
  onAddManual: () => void
  onClose: () => void
  /**
   * The fix for a refused login: "Add HyperProx's key" to that host, with the check's reason for the refusal. Offered on
   * a red row only when given; the terminal page opens the same add-key panel a refused pane shows.
   */
  onAddHyperProxKey?: (host: PaletteHost, reason?: string) => void
}) {
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState<Cursor>({ col: 0, row: 0 })
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef  = useRef<HTMLDivElement>(null)

  useEffect(() => { inputRef.current?.focus() }, [])

  const login = useLoginStatus(useMemo(() => idsToCheck(hosts), [hosts]))

  const { cols, flat } = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filtered = hosts.filter(h =>
      !q || h.name.toLowerCase().includes(q) || String(h.vmid).includes(q) || (h.ip ?? '').includes(q))
    // A remote with nothing to list (down, or no match for the filter on a reachable one) still has its heading.
    const remoteHeadings = remotes.filter(r => !q || !r.reachable).map(r => `${r.name} (remote)`)
    const cols: [Groups, Groups] = [
      grouped(filtered.filter(h => columnOf(h.status) === 'running'), remoteHeadings),
      grouped(filtered.filter(h => columnOf(h.status) === 'stopped')),
    ]
    // One flat order per column for the keyboard, matching what is rendered — a cursor over the grouped structure
    // would skip or repeat rows at every group boundary.
    const flat = cols.map(g => g.flatMap(([, list]) => list)) as [PaletteHost[], PaletteHost[]]
    return { cols, flat }
  }, [hosts, remotes, query])
  const lengths: [number, number] = [flat[0].length, flat[1].length]

  useEffect(() => { setCursor(settleCursor({ col: 0, row: 0 }, [flat[0].length, flat[1].length])) }, [query]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setCursor(c => settleCursor(c, [flat[0].length, flat[1].length])) }, [flat])

  // Follow the cursor, but only when it has actually left the viewport — scrolling on every keystroke fights the mouse.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-cur="${cursor.col}-${cursor.row}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [cursor])

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); return }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setCursor(c => moveCursor(c, e.key, lengths)); return }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      // In the search box Left/Right still move the caret while there is text to move through.
      const t = e.target as HTMLInputElement
      if (t.tagName === 'INPUT' && t.value) {
        const atEdge = e.key === 'ArrowLeft' ? t.selectionStart === 0 && t.selectionEnd === 0 : t.selectionStart === t.value.length
        if (!atEdge) return
      }
      e.preventDefault(); setCursor(c => moveCursor(c, e.key, lengths)); return
    }
    if (e.key === 'Tab' && (e.target as HTMLElement).tagName === 'INPUT') {
      const next = tabSwitch(cursor, e.shiftKey, lengths)
      if (next) { e.preventDefault(); setCursor(next) }
      return
    }
    if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') {
      e.preventDefault()
      const host = flat[cursor.col][cursor.row]
      if (host) { onOpen(host); onClose() }
    }
  }

  const column = (col: 0 | 1) => {
    let row = -1
    const title = col === 0 ? 'Running' : 'Stopped'
    return (
      <section aria-label={`${title}: ${flat[col].length}`} className="flex min-h-0 flex-col md:overflow-y-auto"
        style={col === 1 ? { borderColor: 'var(--border-dim)' } : undefined}>
        <h3 className="sticky top-0 z-[1] flex items-baseline gap-2 px-4 pb-1.5 pt-2.5 text-[13px] font-semibold uppercase tracking-[0.14em]"
          style={{ fontFamily: 'var(--font-display, "Barlow Condensed", sans-serif)', color: 'var(--text-soft)', background: 'var(--surface)' }}>
          {title}
          <span className="font-mono text-[11px] font-normal tracking-normal tabular-nums" style={{ color: 'var(--text-muted)' }}>{flat[col].length}</span>
        </h3>
        <div className="px-2 pb-2">
          {cols[col].map(([group, list]) => (
            <div key={group} className="mb-2">
              <div className="px-2 pb-1 pt-1 font-mono text-[10px] uppercase tracking-[0.18em]" style={{ color: 'var(--text-muted)' }}>
                {group}
              </div>
              {(() => {
                const r = remotes.find(x => `${x.name} (remote)` === group)
                if (!r) return null
                if (!r.reachable) return <p role="status" className="px-2 pb-1 text-[12px]" style={{ color: 'var(--warn)' }}>Unreachable: {r.reason ?? 'it did not answer.'}</p>
                return r.nodes.filter(n => n.access).length && admin ? (
                  <div className="flex flex-wrap gap-2 px-2 pb-1">
                    {r.nodes.filter(n => n.access).map(n => (
                      <button key={n.node} onClick={() => { onClose(); onRemoteAccess?.(r.id, n.node, 'remove') }} className="text-[11px] underline" style={{ color: 'var(--text-dim)' }}>
                        Remove terminal access ({n.node})
                      </button>
                    ))}
                  </div>
                ) : null
              })()}
              <div className="flex flex-col gap-px">
                {list.map(host => { row += 1; return renderRow(host, col, row) })}
              </div>
            </div>
          ))}
          {!loading && !flat[col].length && (
            <p className="px-2 py-4 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
              {query ? 'Nothing matches that filter.' : col === 0 ? 'No running hosts.' : 'Nothing is stopped.'}
            </p>
          )}
        </div>
      </section>
    )
  }

  const renderRow = (host: PaletteHost, col: 0 | 1, here: number) => {
    const isOpen   = openIds.has(host.id)
    const running  = host.status === 'running'
    const stopped  = host.status === 'stopped'
    const onCursor = cursor.col === col && cursor.row === here
    // Secondary text (address, id, key) meets WCAG AA on the panel; on the lit row it steps up a notch, because
    // the accent wash would pull the ordinary secondary colour below 4.5:1.
    const meta  = onCursor ? 'var(--text-soft)' : 'var(--text-muted)'
    const state = running ? 'Running' : stopped ? 'Stopped' : 'Status unknown'
    const status: LoginStatus | undefined = stopped ? { state: 'not-checked', reason: 'It is stopped.' } : login.statuses[host.id]
    const flag = status ? legendFor(status.state) : null
    const keyColour = flag && flag.state !== 'not-checked' ? flag.colour : meta
    const fixable = offersKeyFix(status, !!onAddHyperProxKey)
    return (
      <div
        key={host.id}
        data-cur={`${col}-${here}`}
        onMouseEnter={() => setCursor({ col, row: here })}
        className="group flex items-center rounded"
        style={{ background: onCursor ? 'color-mix(in srgb, var(--accent) 10%, transparent)' : 'transparent',
                 boxShadow: onCursor ? `inset 2px 0 0 ${ACCENT}` : 'none' }}
      >
        <button
          onClick={() => { onOpen(host); onClose() }}
          title={host.hint}
          className="flex min-w-0 flex-1 items-center gap-2.5 px-2 py-1.5 text-left"
        >
          <span title={state} className="h-2 w-2 flex-shrink-0 rounded-full"
            style={running ? { background: 'var(--good)', boxShadow: '0 0 5px var(--good)' }
                 : stopped ? { border: '1.5px solid var(--text-muted)' }
                 : { background: 'var(--text-dimmer)' }} />
          <span className="sr-only">{state}</span>
          <span title={host.name} className="min-w-0 flex-1 truncate text-[14px]"
            style={{ color: onCursor || activeHostId === host.id ? ACCENT : running ? 'var(--text)' : 'var(--text-soft)' }}>
            {host.name}
          </span>
          {host.ip && host.source !== 'remote' && (
            <span title={host.ip} className="flex-shrink-0 truncate font-mono text-[11px] tabular-nums" style={{ color: meta, maxWidth: 120 }}>
              {host.ip}
            </span>
          )}
          {isOpen && (
            <span className="flex-shrink-0 rounded px-1 font-mono text-[9px]"
              style={{ background: 'color-mix(in srgb, var(--accent) 8%, transparent)', color: ACCENT }}>open</span>
          )}
          {host.source === 'remote' && !host.hasCredential && (
            <span className="flex-shrink-0 rounded px-1 font-mono text-[9px]" style={{ background: 'color-mix(in srgb, var(--warn) 14%, transparent)', color: 'var(--warn)' }}>
              {admin ? 'Set up terminal access' : 'no access yet'}
            </span>
          )}
          {host.hasCredential && (
            <span role="img" aria-label={loginTitle(status, login.checking)} title={loginTitle(status, login.checking)}
              data-login={status?.state ?? 'pending'} className="flex flex-shrink-0 items-center">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke={keyColour} strokeWidth={1.8} aria-hidden="true">
                <circle cx="6" cy="8" r="3" /><path d="M9 8h5M12 8v2.5" strokeLinecap="round" />
              </svg>
            </span>
          )}
          <span className="min-w-[2.25rem] flex-shrink-0 text-right font-mono text-[11px] tabular-nums" style={{ color: meta }}>
            {host.type === 'node' && !host.vmid ? 'node'
              : host.source === 'cluster' || (host.source === 'remote' && host.vmid) ? host.vmid : host.source === 'remote' ? 'node' : 'ssh'}
          </span>
        </button>
        {fixable && (
          <button
            onClick={() => { onClose(); onAddHyperProxKey!(host, status?.reason) }}
            title={`Add HyperProx's key to ${host.name}`}
            className="mr-1 flex-shrink-0 whitespace-nowrap rounded border px-1.5 py-0.5 text-[11px]"
            style={{ color: 'var(--crit)', borderColor: 'color-mix(in srgb, var(--crit) 45%, transparent)' }}
          >
            Add HyperProx&apos;s key
          </button>
        )}
        {host.source === 'manual' && (
          <button
            onClick={() => onRemove(host)}
            title={`Remove ${host.name}`}
            className="mr-1 hidden h-5 w-5 flex-shrink-0 items-center justify-center rounded group-hover:flex focus-visible:flex [@media(hover:none)]:flex hover:bg-hover"
            style={{ color: 'var(--text-dim)' }}
          >
            <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.8}>
              <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
            </svg>
          </button>
        )}
      </div>
    )
  }

  const shown = flat[0].length + flat[1].length

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[12vh]"
      style={{ background: 'color-mix(in srgb, var(--ground-deep) 75%, transparent)', backdropFilter: 'blur(2px)' }}
      onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}
    >
      <div
        className="flex w-full max-w-lg flex-col overflow-hidden rounded-xl border shadow-2xl md:max-w-4xl"
        style={{ background: 'linear-gradient(135deg, var(--surface), var(--surface-hi))', borderColor: 'var(--border-strong)', maxHeight: '76vh',
                 boxShadow: `var(--shadow), 0 0 40px -18px ${ACCENT}` }}
        onKeyDown={onKeyDown}
      >
        {/* The header and footer never shrink: in a column capped in height a shrinking header squeezed the
            search box to its text height and the overflow clip cut its focus ring off at the top edge.
            The ring is drawn on the field (focus-within), inside the header's padding, so it is always whole. */}
        <div className="flex-shrink-0 border-b px-3 pb-2 pt-3" style={{ borderColor: 'var(--border-dim)' }}>
          <label
            className="flex h-10 min-w-0 items-center gap-2.5 rounded-lg border px-3 focus-within:[outline:2px_solid_var(--accent)] focus-within:[outline-offset:2px]"
            style={{ background: 'var(--ground-deep)', borderColor: 'var(--border)' }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="var(--text-muted)" strokeWidth={1.6} className="flex-shrink-0" aria-hidden="true">
              <circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" strokeLinecap="round" />
            </svg>
            <input
              ref={inputRef}
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Open a terminal — filter by name, id or address"
              aria-label="Open a terminal: filter by name, id or address"
              className="min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-[color:var(--text-muted)] focus-visible:outline-none"
              style={{ color: 'var(--text)' }}
            />
            <span className="flex-shrink-0 font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }} aria-live="polite">
              {loading ? 'loading…' : `${shown} of ${hosts.length}`}
            </span>
          </label>

          {/* The login legend: one compact line under the search box that wraps cleanly on a phone. */}
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            <span className="font-mono uppercase tracking-[0.12em]" style={{ fontSize: 10 }}>Login</span>
            {LOGIN_LEGEND.map(l => (
              <span key={l.state} title={l.title} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <span className="h-2 w-2 rounded-full" style={{ background: l.colour }} aria-hidden="true" />
                {l.label}
              </span>
            ))}
            {login.allowed && (
              <span className="ml-auto inline-flex items-center gap-2 whitespace-nowrap">
                {login.notice && <span role="status" style={{ color: 'var(--warn)' }}>{login.notice}</span>}
                {login.checking
                  ? <span role="status">Checking…</span>
                  : <button type="button" onClick={() => void login.recheck()} className="underline underline-offset-2" style={{ color: 'var(--text-soft)' }}>Check again</button>}
              </span>
            )}
          </div>
        </div>

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto md:grid md:grid-cols-2 md:divide-x md:overflow-hidden" style={{ borderColor: 'var(--border-dim)' }}>
          {column(0)}
          {column(1)}
        </div>

        <div className="flex flex-shrink-0 items-center gap-3 border-t px-4 py-2" style={{ borderColor: 'var(--border-dim)', background: 'var(--ground)' }}>
          <span className="min-w-0 truncate font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>↑↓ move · ←→ column · ↵ open · esc close</span>
          <button
            onClick={() => { onClose(); onAddManual() }}
            className={`ml-auto flex-shrink-0 whitespace-nowrap ${styles.btn}`}
          >
            + Add a host by hand
          </button>
        </div>
      </div>
    </div>
  )
}
