// =============================================================================
//  The app shell's logic, free of React and the browser so it can be tested:
//  which menu section a page is in, which sections are folded (and how that is
//  remembered per person), the command palette's fuzzy search, the vault lock
//  button's state, the account menu's contents, the person's initials and the
//  phone drawer's keyboard rules.
// =============================================================================

import type { Role } from '@/lib/api'

// ── menu sections ──

export interface SectionLike<T extends { href: string }> { id: string; label: string; items: T[] }

/** Sections that start open for someone who has never folded anything. The rest start folded. */
export const OPEN_BY_DEFAULT = ['overview', 'cluster']

/** The section whose page `pathname` belongs to: the longest matching href wins (so /settings/x never lands on /). */
export function sectionOf<T extends { href: string }>(sections: Array<SectionLike<T>>, pathname: string): string | null {
  let best: { id: string; len: number } | null = null
  for (const s of sections) {
    for (const it of s.items) {
      const hit = pathname === it.href || (it.href !== '/dashboard' && pathname.startsWith(it.href + '/'))
      if (hit && (!best || it.href.length > best.len)) best = { id: s.id, len: it.href.length }
    }
  }
  return best?.id ?? null
}

export type Folds = Record<string, boolean>

/** What was remembered (JSON of section id -> open); anything unreadable is "nothing remembered". */
export function parseFolds(raw: string | null | undefined): Folds {
  if (!raw) return {}
  try {
    const v = JSON.parse(raw)
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
    return Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === 'boolean')) as Folds
  } catch { return {} }
}

export const isOpen = (folds: Folds, id: string): boolean => folds[id] ?? OPEN_BY_DEFAULT.includes(id)
export const toggleFold = (folds: Folds, id: string): Folds => ({ ...folds, [id]: !isOpen(folds, id) })
/** Opens the section a page sits in (and leaves every other choice alone). The same object when it is open already. */
export function openSection(folds: Folds, id: string | null): Folds {
  if (!id || isOpen(folds, id)) return folds
  return { ...folds, [id]: true }
}

/** Storage keys carry the person, so two people on one browser keep their own menus. */
export const foldKey = (email?: string) => `hyperprox-nav-folds:${email || 'anon'}`
export const railKey = (email?: string) => `hyperprox-rail:${email || 'anon'}`

// ── command palette ──

/** Things the palette does in place rather than by going to a page. */
export type PaletteAction = 'lock-vault' | 'sign-out' | 'open-ai'

export interface PaletteEntry {
  id: string
  label: string
  /** The kind of thing, shown at the left: Action, Page, Node, Guest, Plug-in, Setting. */
  kind: 'Action' | 'Page' | 'Node' | 'Guest' | 'Plug-in' | 'Setting'
  /** Where it sits ("Cluster", the node a guest runs on...). */
  hint: string
  /** Where choosing it goes. An entry has either this or `action`. */
  href?: string
  action?: PaletteAction
  keywords?: string
}

/**
 * The palette's actions for this person. Locking needs an admin or the owner and an unlocked vault; creating a guest
 * needs an admin (the Infrastructure page's own rule); signing out and the AI panel are for anyone signed in.
 */
export function actionEntries(input: { role?: Role; locked?: boolean }): PaletteEntry[] {
  const admin = input.role === 'admin' || input.role === 'owner'
  const out: PaletteEntry[] = []
  if (admin && !input.locked) out.push({ id: 'action:lock-vault', label: 'Lock the vault now', kind: 'Action', hint: 'Signs everyone out', action: 'lock-vault', keywords: 'lock vault secure sign out everyone' })
  if (admin) {
    out.push({ id: 'action:new-lxc', label: 'New container', kind: 'Action', hint: 'Infrastructure', href: '/infrastructure?new=lxc', keywords: 'create add lxc ct guest' })
    out.push({ id: 'action:new-qemu', label: 'New virtual machine', kind: 'Action', hint: 'Infrastructure', href: '/infrastructure?new=qemu', keywords: 'create add vm qemu kvm guest' })
  }
  out.push({ id: 'action:open-ai', label: 'Open the AI panel', kind: 'Action', hint: 'Ask about this page', action: 'open-ai', keywords: 'ai assistant chat ask help' })
  out.push({ id: 'action:alerts', label: 'Show current alerts', kind: 'Action', hint: 'Monitoring', href: '/monitoring', keywords: 'alerts bell firing warnings problems' })
  out.push({ id: 'action:sign-out', label: 'Sign out', kind: 'Action', hint: 'Account', action: 'sign-out', keywords: 'log out logout leave account' })
  return out
}

/** The window event the palette fires after it goes somewhere, so a page that is already open re-reads its query. */
export const PALETTE_GO_EVENT = 'hyperprox:palette-go'

/** What the Infrastructure page takes from its address: a search, a node, and which create dialog to open. */
export function infraParams(search: string): { q: string | null; node: string | null; create: 'lxc' | 'qemu' | null } {
  const p = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  const n = p.get('new')
  return { q: p.get('q') || null, node: p.get('node') || null, create: n === 'lxc' || n === 'qemu' ? n : null }
}

/**
 * How well `query` matches `text`, or null for no match. Every space-separated word must match: a word that is a
 * substring scores best (earlier and at a word start is better), otherwise its letters in order ("infr" -> "Infrastructure",
 * "hapx" -> no) with gaps costing points. Higher is better.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const t = text.toLowerCase()
  if (!words.length) return 0
  let total = 0
  for (const w of words) {
    const at = t.indexOf(w)
    if (at >= 0) {
      const boundary = at === 0 || /[^a-z0-9]/.test(t[at - 1])
      total += 100 - Math.min(at, 40) + (boundary ? 30 : 0)
      continue
    }
    let from = 0, gaps = 0, first = -1
    for (const ch of w) {
      const i = t.indexOf(ch, from)
      if (i < 0) return null
      if (first < 0) first = i
      else gaps += i - from
      from = i + 1
    }
    if (w.length < 3) return null // two stray letters match everything
    total += Math.max(5, 50 - gaps - Math.min(first, 20))
  }
  return total
}

/** Entries matching `query`, best first (label beats a keyword); the full list, in its own order, for an empty query. */
export function searchPalette(entries: PaletteEntry[], query: string, limit = 12): PaletteEntry[] {
  const q = query.trim()
  if (!q) return entries.slice(0, limit)
  const scored: Array<{ e: PaletteEntry; score: number; i: number }> = []
  entries.forEach((e, i) => {
    const onLabel = fuzzyScore(q, e.label)
    const onAll = fuzzyScore(q, `${e.label} ${e.hint} ${e.kind} ${e.keywords ?? ''}`)
    if (onLabel === null && onAll === null) return
    scored.push({ e, i, score: (onLabel !== null ? onLabel + 60 : 0) + (onAll ?? 0) })
  })
  scored.sort((a, b) => b.score - a.score || a.i - b.i)
  return scored.slice(0, limit).map(x => x.e)
}

/** Arrow-key movement in a list of `n` hits; it wraps. */
export function moveActive(at: number, n: number, key: 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'): number {
  if (n <= 0) return 0
  if (key === 'Home') return 0
  if (key === 'End') return n - 1
  return key === 'ArrowDown' ? (at + 1) % n : (at - 1 + n) % n
}

/** Ctrl+K or Cmd+K, from anywhere (even a text box: it is the one chord people expect to work there). */
export function isPaletteChord(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }): boolean {
  return e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey) && !e.altKey
}

/** "/" opens it too, but only when nobody is typing. */
export function isSlashChord(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }, target: { tagName?: string; isContentEditable?: boolean } | null): boolean {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return false
  return !(target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName ?? '')))
}

interface Resource { type?: string; node?: string; name?: string; vmid?: number; status?: string; template?: number | boolean }

/** Nodes and guests from /api/proxmox/resources, as palette entries. Templates are left out. */
export function resourceEntries(rows: Resource[] | null | undefined): PaletteEntry[] {
  const out: PaletteEntry[] = []
  for (const r of rows ?? []) {
    if (r.type === 'node' && r.node) out.push({ id: `node:${r.node}`, label: r.node, kind: 'Node', hint: r.status === 'online' ? 'Node, online' : 'Node', href: `/infrastructure?node=${encodeURIComponent(r.node)}`, keywords: 'host server' })
    else if ((r.type === 'qemu' || r.type === 'lxc') && r.vmid != null && !r.template) {
      out.push({ id: `guest:${r.vmid}`, label: r.name || String(r.vmid), kind: 'Guest', hint: `${r.type === 'lxc' ? 'Container' : 'VM'} ${r.vmid}${r.node ? ` on ${r.node}` : ''}`, href: `/infrastructure?q=${encodeURIComponent(String(r.vmid))}`, keywords: `${r.vmid} ${r.type === 'lxc' ? 'container ct lxc' : 'vm qemu'}` })
    }
  }
  return out
}

// ── the vault lock button ──

export type LockKind = 'unlocked' | 'locked' | 'checking' | 'unreachable'
export interface LockState { kind: LockKind; /** Whether a click can lock it: an admin or the owner, while it is unlocked. */ canLock: boolean; label: string; title: string }

export function lockState(input: { status: { locked: boolean; user?: unknown } | null; role?: Role; stalled?: boolean }): LockState {
  const { status, role, stalled } = input
  if (!status) {
    return stalled
      ? { kind: 'unreachable', canLock: false, label: 'HyperProx is not answering', title: 'HyperProx is not answering' }
      : { kind: 'checking', canLock: false, label: 'Checking the vault', title: 'Checking the vault' }
  }
  if (status.locked) return { kind: 'locked', canLock: false, label: 'Vault locked', title: 'The vault is locked' }
  const canLock = role === 'admin' || role === 'owner'
  return canLock
    ? { kind: 'unlocked', canLock, label: 'Vault unlocked. Lock it now', title: 'Vault unlocked. Click to lock it and sign everyone out' }
    : { kind: 'unlocked', canLock, label: 'Vault unlocked', title: 'Vault unlocked. Only an admin can lock it' }
}

/** The one-line question before locking while something is running, or null when nothing is. */
export function lockConfirmText(jobs: string[] | null | undefined): string | null {
  const n = jobs?.length ?? 0
  if (!n) return null
  return `${n === 1 ? 'A job is' : `${n} jobs are`} still running (${jobs!.slice(0, 3).join(', ')}). Locking now can stop ${n === 1 ? 'it' : 'them'} half way.`
}

// ── the account menu ──

export const initials = (email?: string): string => {
  const name = (email ?? '').split('@')[0].split(/[^a-zA-Z0-9]+/).filter(Boolean)
  if (!name.length) return '?'
  return (name.length > 1 ? name[0][0] + name[1][0] : name[0].slice(0, 2)).toUpperCase()
}

export interface AccountMenuItem { id: 'settings' | 'sign-out'; label: string; href?: string }

/** What the account menu lists below the email and role. */
export const accountItems = (): AccountMenuItem[] => [
  { id: 'settings', label: 'Settings', href: '/settings' },
  { id: 'sign-out', label: 'Sign out' },
]

// ── the phone drawer ──


/** What a key does while the drawer is open: Escape closes it, anything else is the page's. */
export const drawerKey = (key: string, open: boolean): 'close' | null => (open && key === 'Escape' ? 'close' : null)

/**
 * Tab inside an open drawer stays inside it: from the last control Tab goes to the first, from the first Shift+Tab
 * goes to the last. Returns the index to focus, or null to let the browser move focus as usual. `at` is -1 when
 * focus is outside the drawer, which brings it back in.
 */
export function trapTab(at: number, count: number, shift: boolean): number | null {
  if (count <= 0) return null
  if (at < 0) return shift ? count - 1 : 0
  if (shift && at === 0) return count - 1
  if (!shift && at === count - 1) return 0
  return null
}

/** The part of a control the drawer's focus trap looks at. */
export interface FocusCandidate { closest(selector: string): unknown; getClientRects(): { length: number } }

/**
 * The controls Tab can really reach: not inside a folded (hidden) section, and drawn on screen. The fold-to-icons
 * button is display:none on a phone, so without the second test it was first in the list and focus never got in.
 */
export const reachable = <T extends FocusCandidate>(els: T[]): T[] => els.filter(el => !el.closest('[hidden]') && el.getClientRects().length > 0)

/**
 * Whether the open drawer should handle this key. Not when another dialog already took it (the palette, a
 * confirmation), and not when focus sits in another modal dialog that is outside the drawer.
 */
export function drawerOwnsKey(e: { defaultPrevented: boolean }, focusInOtherModal: boolean): boolean {
  return !e.defaultPrevented && !focusInOtherModal
}

/** The window event that asks the side menu to unfold a section (the demo tour points at links inside one). */
export const OPEN_SECTION_EVENT = 'hyperprox:open-section'

/** The Infrastructure address with the one-off ?new= taken out, so a reload or a shared link does not open the dialog again. */
export function withoutCreate(pathname: string, search: string): string {
  const p = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  p.delete('new')
  const rest = p.toString()
  return rest ? `${pathname}?${rest}` : pathname
}
