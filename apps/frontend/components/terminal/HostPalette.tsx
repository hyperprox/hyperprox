'use client'

// =============================================================================
//  HyperProx — the host palette
//
//  Replaces a permanent second column down the left edge. A terminal wants
//  width, and a list of hosts is only needed at the moment you open one — so it
//  is summoned, used, and dismissed, the way a command palette is.
//
//  Keyboard first, because the mouse path already exists: type to narrow,
//  arrows to move, Enter to open, Escape to leave.
// =============================================================================

import { useEffect, useMemo, useRef, useState } from 'react'
import { styles } from '@/components/visual/kit'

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

export function HostPalette({
  hosts, remotes = [], admin = false, openIds, activeHostId, loading, onOpen, onRemove, onAddManual, onClose, onRemoteAccess,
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
}) {
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef  = useRef<HTMLDivElement>(null)

  useEffect(() => { inputRef.current?.focus() }, [])

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filtered = hosts.filter(h =>
      !q || h.name.toLowerCase().includes(q) || String(h.vmid).includes(q) || (h.ip ?? '').includes(q))

    const byGroup = new Map<string, PaletteHost[]>()
    for (const h of filtered) {
      const k = h.source === 'manual' ? 'Added by hand'
              : h.source === 'plugin' ? 'From plug-ins'
              : h.source === 'remote' ? `${h.remote?.clusterName ?? 'Remote server'} (remote)`
              : h.node
      if (!byGroup.has(k)) byGroup.set(k, [])
      byGroup.get(k)!.push(h)
    }
    // A remote with nothing to list (down, or no match for the filter on a reachable one) still has its heading.
    for (const r of remotes) if (!q || !r.reachable) { const k = `${r.name} (remote)`; if (!byGroup.has(k)) byGroup.set(k, []) }
    const last = (k: string) => k === 'Added by hand' ? 4 : k === 'From plug-ins' ? 3 : k.endsWith(' (remote)') ? 2 : 0
    return [...byGroup.entries()].sort((a, b) => last(a[0]) - last(b[0]) || a[0].localeCompare(b[0]))
  }, [hosts, remotes, query])

  // One flat order for the keyboard, matching what is rendered — a cursor over
  // the grouped structure would skip or repeat rows at every group boundary.
  const flat = useMemo(() => groups.flatMap(([, list]) => list), [groups])

  useEffect(() => { setCursor(0) }, [query])

  // Follow the cursor, but only when it has actually left the viewport —
  // scrolling on every keystroke fights the mouse.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${cursor}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [cursor])

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape')    { e.preventDefault(); onClose(); return }
    if (e.key === 'ArrowDown') { e.preventDefault(); setCursor(c => Math.min(c + 1, flat.length - 1)); return }
    if (e.key === 'ArrowUp')   { e.preventDefault(); setCursor(c => Math.max(c - 1, 0)); return }
    if (e.key === 'Enter')     {
      e.preventDefault()
      const host = flat[cursor]
      if (host) { onOpen(host); onClose() }
    }
  }

  let idx = -1

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[12vh]"
      style={{ background: 'color-mix(in srgb, var(--ground-deep) 75%, transparent)', backdropFilter: 'blur(2px)' }}
      onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}
    >
      <div
        className="flex w-full max-w-lg flex-col overflow-hidden rounded-xl border shadow-2xl"
        style={{ background: 'linear-gradient(135deg, var(--surface), var(--surface-hi))', borderColor: 'var(--border-strong)', maxHeight: '70vh',
                 boxShadow: `var(--shadow), 0 0 40px -18px ${ACCENT}` }}
        onKeyDown={onKeyDown}
      >
        {/* The header and footer never shrink: in a column capped at 70vh a shrinking header squeezed the
            search box to its text height and the overflow clip cut its focus ring off at the top edge.
            The ring is drawn on the field (focus-within), inside the header's padding, so it is always whole. */}
        <div className="flex-shrink-0 border-b p-3" style={{ borderColor: 'var(--border-dim)' }}>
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
              {loading ? 'loading…' : `${flat.length} of ${hosts.length}`}
            </span>
          </label>
        </div>

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {groups.map(([group, list]) => (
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
                {list.map(host => {
                  idx += 1
                  const here    = idx
                  const isOpen  = openIds.has(host.id)
                  const running = host.status === 'running'
                  const stopped = host.status === 'stopped'
                  const onCursor = here === cursor
                  // Secondary text (address, id, key) meets WCAG AA on the panel; on the lit row it steps up a
                  // notch, because the accent wash would pull the ordinary secondary colour below 4.5:1.
                  const meta = onCursor ? 'var(--text-soft)' : 'var(--text-muted)'
                  const state = running ? 'Running' : stopped ? 'Stopped' : 'Status unknown'
                  return (
                    <div
                      key={host.id}
                      data-idx={here}
                      onMouseEnter={() => setCursor(here)}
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
                        {!stopped && <span className="sr-only">{state}</span>}
                        <span title={host.name} className="min-w-0 flex-1 truncate text-[14px]"
                          style={{ color: onCursor || activeHostId === host.id ? ACCENT : running ? 'var(--text)' : 'var(--text-soft)' }}>
                          {host.name}
                        </span>
                        {stopped && (
                          <span title="This guest is stopped" className="flex-shrink-0 rounded px-1 font-mono text-[10px] uppercase tracking-[0.08em]"
                            style={{ color: meta, border: '1px solid var(--border-strong)' }}>
                            stopped
                          </span>
                        )}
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
                        {host.hasCredential && !isOpen && (
                          <span role="img" aria-label="Saved login" title="Saved login" className="flex flex-shrink-0 items-center">
                            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke={meta} strokeWidth={1.6} aria-hidden="true">
                              <circle cx="6" cy="8" r="3" /><path d="M9 8h5M12 8v2.5" strokeLinecap="round" />
                            </svg>
                          </span>
                        )}
                        <span className="min-w-[2.25rem] flex-shrink-0 text-right font-mono text-[11px] tabular-nums" style={{ color: meta }}>
                          {host.type === 'node' && !host.vmid ? 'node'
                            : host.source === 'cluster' || (host.source === 'remote' && host.vmid) ? host.vmid : host.source === 'remote' ? 'node' : 'ssh'}
                        </span>
                      </button>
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
                })}
              </div>
            </div>
          ))}

          {!loading && !flat.length && (
            <p className="px-2 py-8 text-center text-[14px]" style={{ color: 'var(--text-dimmer)' }}>
              {query ? 'Nothing matches that filter.' : 'No hosts found.'}
            </p>
          )}
        </div>

        <div className="flex flex-shrink-0 items-center gap-3 border-t px-4 py-2" style={{ borderColor: 'var(--border-dim)', background: 'var(--ground)' }}>
          <span className="min-w-0 truncate font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>↑↓ move · ↵ open · esc close</span>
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
