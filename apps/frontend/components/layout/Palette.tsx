'use client'

// =============================================================================
//  HyperProx — the command palette (Ctrl/Cmd+K, or "/")
//
//  Jump to any page, node, guest, plug-in or setting, or run an action (lock
//  the vault, sign out, a new container or VM, the AI panel), by typing. Fuzzy, ranked,
//  keyboard-driven: arrows move, Enter goes, Esc closes and gives focus back.
//  Pages come from nav.tsx, plug-ins from the menu's own list, nodes and guests
//  from the cluster resources HyperProx already reads (fetched when it opens).
// =============================================================================

import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { NAV, EXTRA_PAGES } from './nav'
import { searchPalette, moveActive, resourceEntries, actionEntries, PALETTE_GO_EVENT, type PaletteEntry, type PaletteAction } from '@/lib/shell-nav'
import { useMenuPlugins } from '@/lib/menu-plugins'
import { useSession } from '@/lib/session'
import { useAiPanel } from '@/components/ai/panel/PanelProvider'
import { lockVault, signOut } from './shell-actions'
import s from './shell.module.css'

const PAGES: PaletteEntry[] = [
  ...NAV.flatMap(g => g.items.map(i => ({ id: `page:${i.href}`, label: i.label, kind: 'Page' as const, hint: g.section, href: i.href, keywords: i.keywords }))),
  ...EXTRA_PAGES.map(p => ({ id: `page:${p.href}`, label: p.label, kind: (p.section === 'Settings' ? 'Setting' : 'Page') as 'Setting' | 'Page', hint: p.section, href: p.href, keywords: p.keywords })),
]

// Nodes and guests are read when the palette first opens, then reused for a minute.
let resources: { at: number; rows: PaletteEntry[] } | null = null
function useResources(): PaletteEntry[] {
  const [rows, setRows] = useState<PaletteEntry[]>(resources?.rows ?? [])
  useEffect(() => {
    if (resources && Date.now() - resources.at < 60_000) return
    let alive = true
    fetch('/api/proxmox/resources').then(r => (r.ok ? r.json() : null)).then(j => {
      if (!j) return
      const list = resourceEntries(Array.isArray(j.data) ? j.data : [])
      resources = { at: Date.now(), rows: list }
      if (alive) setRows(list)
    }).catch(() => { /* pages and plug-ins still work */ })
    return () => { alive = false }
  }, [])
  return rows
}

export function Palette({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('')
  const [on, setOn] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const opener = useRef<Element | null>(null)
  const router = useRouter()
  const plugins = useMenuPlugins()
  const live = useResources()
  const { role, status } = useSession()
  const ai = useAiPanel()
  const [busy, setBusy] = useState(false)

  const entries = useMemo<PaletteEntry[]>(() => [
    ...actionEntries({ role, locked: status?.locked }),
    ...PAGES,
    ...plugins.map(p => ({ id: `plugin:${p.href}`, label: p.label, kind: 'Plug-in' as const, hint: p.local ? 'Local plug-in' : 'Plug-in', href: p.href, keywords: p.keywords })),
    ...live,
  ], [plugins, live, role, status?.locked])
  const hits = useMemo(() => searchPalette(entries, q), [entries, q])

  useEffect(() => {
    opener.current = document.activeElement
    input.current?.focus()
    return () => { (opener.current as HTMLElement | null)?.focus?.() }
  }, [])
  useEffect(() => { setOn(0) }, [q])
  useEffect(() => { document.getElementById(`hp-find-${on}`)?.scrollIntoView?.({ block: 'nearest' }) }, [on])

  // Going somewhere also tells a page that is already open (the address changes but the page stays mounted).
  const went = (href: string) => window.dispatchEvent(new CustomEvent(PALETTE_GO_EVENT, { detail: href }))
  const go = (href: string) => { router.push(href); onClose(); went(href) }
  const run = async (a: PaletteAction) => {
    if (a === 'open-ai') { onClose(); ai.openPanel('ask'); return }
    setBusy(true)
    const ok = await (a === 'lock-vault' ? lockVault() : signOut().then(() => true)).catch(() => false)
    if (!ok) { setBusy(false); onClose() }
  }
  const choose = (h: PaletteEntry) => { if (busy) return; if (h.action) void run(h.action); else if (h.href) go(h.href) }
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose() }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
      if ((e.key === 'Home' || e.key === 'End') && e.currentTarget !== e.target && q) return
      e.preventDefault(); setOn(i => moveActive(i, hits.length, e.key as 'ArrowDown'))
    }
    else if (e.key === 'Enter' && hits[on]) { e.preventDefault(); choose(hits[on]) }
    else if (e.key === 'Tab') { e.preventDefault(); input.current?.focus() }
  }

  return (
    <div className={s.finderVeil} onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className={s.finder} role="dialog" aria-modal="true" aria-label="Command palette" onKeyDown={onKey}>
        <input ref={input} value={q} onChange={e => setQ(e.target.value)} placeholder="Search pages, guests, nodes, plug-ins and actions…" aria-label="Search or jump to"
          role="combobox" aria-expanded="true" aria-controls="hp-finder-list" aria-autocomplete="list" aria-activedescendant={hits[on] ? `hp-find-${on}` : undefined} autoComplete="off" spellCheck={false} />
        {hits.length ? (
          <ul id="hp-finder-list" role="listbox" aria-label="Results">
            {hits.map((h, i) => (
              <li key={h.id} role="option" id={`hp-find-${i}`} aria-selected={i === on}>
                {h.href
                  ? <Link href={h.href} data-on={i === on} onClick={() => { onClose(); went(h.href!) }} onMouseEnter={() => setOn(i)} tabIndex={-1}>
                      <span className={s.finderKind} data-kind={h.kind}>{h.kind}</span><span className={s.finderLabel}>{h.label}</span><small>{h.hint}</small>
                    </Link>
                  : <button type="button" data-on={i === on} onClick={() => choose(h)} onMouseEnter={() => setOn(i)} tabIndex={-1} disabled={busy}>
                      <span className={s.finderKind} data-kind={h.kind}>{h.kind}</span><span className={s.finderLabel}>{h.label}</span><small>{h.hint}</small>
                    </button>}
              </li>
            ))}
          </ul>
        ) : <div className={s.finderEmpty}>Nothing matches “{q}”.</div>}
        <div className={s.finderFoot} aria-hidden><span>↑↓ move</span><span>Enter go</span><span>Esc close</span></div>
      </div>
    </div>
  )
}
