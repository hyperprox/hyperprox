// The dashboard's at-a-glance logic, kept free of components so it can be tested on its own: which storages are
// worth a ring, how full counts as a warning, the cluster's one-word health, the short list of what is happening
// now, and what a plug-in tile says. Nothing here invents a number: every figure comes from what the page read.
import { countedStorages } from '../components/dashboard/summaries'
import type { AttnItem } from '../components/dashboard/attention'
import { pluginKind, type PluginReading } from './plugin-status'

export type Level = 'good' | 'warn' | 'bad'

/** Teal below 80%, amber from 80%, red from 90%. One scale for every dial and ring on the page. */
export function levelOf(pct: number): Level {
  return pct >= 90 ? 'bad' : pct >= 80 ? 'warn' : 'good'
}
export const LEVEL_COLOR: Record<Level, string> = { good: 'var(--accent)', warn: 'var(--warn-2)', bad: 'var(--crit-2)' }
export const LEVEL_WORD: Record<Level, string> = { good: 'healthy', warn: 'worth a look', bad: 'needs you' }

// ── storage ──────────────────────────────────────────────────────────────────

export interface StorageRow { key: string; name: string; pct: number; used: number; total: number; nodes: number; note?: string }

/**
 * The storages that are in use, fullest first. Empty ones (nothing used) are left out, a shared storage appears once,
 * network storages that are the same device appear once (countedStorages), and a node-local storage that exists on
 * several nodes (every node's `local`) is one row, showing the fullest node, because five near-identical rows say nothing.
 */
export function storageRows(storage: unknown): StorageRow[] {
  const byName = new Map<string, StorageRow>()
  for (const { s, alsoAs } of countedStorages(storage)) {
    const total = Number(s.total), used = Number(s.used) || 0
    if (!(used > 0)) continue
    const pct = Math.round((used / total) * 100)
    if (pct < 1) continue
    const name = String(s.storage)
    const prev = byName.get(name)
    if (!prev) { byName.set(name, { key: name, name, pct, used, total, nodes: 1, note: alsoAs.length ? `${alsoAs.join(', ')} show the same disk` : undefined }); continue }
    // A second node's copy of a node-local storage: keep the fullest, and say how many there are.
    prev.nodes += 1
    if (pct > prev.pct) Object.assign(prev, { pct, used, total })
  }
  return [...byName.values()]
    .map(r => (r.nodes > 1 ? { ...r, note: `fullest of ${r.nodes} nodes` } : r))
    .sort((a, b) => b.pct - a.pct || a.name.localeCompare(b.name))
}

// ── health ───────────────────────────────────────────────────────────────────

export interface HealthInput {
  nodesOnline: number; nodesTotal: number
  quorate: boolean | null
  cpuPct: number; memPct: number; storagePct: number | null
  /** The events listed under "What's happening" (accepted warnings are not among them). */
  events: Array<{ tone: 'warn' | 'bad' }>
}

/** The cluster's one verdict, with the reasons in words so the ring is never just a colour. */
export function clusterHealth(i: HealthInput): { level: Level; word: string; reasons: string[] } {
  const bad: string[] = [], warn: string[] = []
  if (i.nodesOnline < i.nodesTotal) bad.push(`${i.nodesTotal - i.nodesOnline} node${i.nodesTotal - i.nodesOnline === 1 ? '' : 's'} offline`)
  if (i.quorate === false) bad.push('no quorum')
  if (i.storagePct !== null && i.storagePct >= 90) bad.push('storage almost full')
  else if (i.storagePct !== null && i.storagePct >= 80) warn.push('storage filling up')
  if (i.cpuPct >= 90) warn.push('CPU is busy')
  if (i.memPct >= 90) warn.push('memory is nearly used')
  const badEv = i.events.filter(e => e.tone === 'bad').length, warnEv = i.events.length - badEv
  if (badEv) bad.push(`${badEv} problem${badEv === 1 ? '' : 's'}`)
  if (warnEv) warn.push(`${warnEv} warning${warnEv === 1 ? '' : 's'}`)
  const level: Level = bad.length ? 'bad' : warn.length ? 'warn' : 'good'
  return { level, word: level === 'good' ? 'Healthy' : level === 'warn' ? 'Worth a look' : 'Needs you', reasons: [...bad, ...warn] }
}

// ── what is happening ────────────────────────────────────────────────────────

export interface EventRow { key: string; tone: 'warn' | 'bad'; title: string; at: number | null; href?: string }

/** Live events only: problems and warnings. Accepted warnings (tone "off") and notes are never listed. */
export function liveEvents(items: AttnItem[]): EventRow[] {
  return items.filter(x => (x.tone === 'bad' || x.tone === 'warn') && !x.accepted)
    .sort((a, b) => (a.tone === b.tone ? 0 : a.tone === 'bad' ? -1 : 1))
    .map(x => ({ key: x.key, tone: x.tone as 'warn' | 'bad', title: x.title, at: x.at ? Date.parse(x.at) || null : null, href: x.href }))
}

/** "3 min ago". Null (a reading of now, with no start time) is "now". */
export function ageWords(at: number | null, now: number): string {
  if (at === null) return 'now'
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86_400)} d ago`
}

// ── plug-ins ─────────────────────────────────────────────────────────────────

export interface PluginReadingFull extends PluginReading {
  id: string; name: string; hasDetail?: boolean; loading?: boolean
  rows?: Array<{ tone?: 'good' | 'warn' | 'bad' }>
}
export interface PluginTileModel { id: string; name: string; health: 'good' | 'warn' | 'bad' | 'unknown'; problems: number; href: string; words: string }

/**
 * The tiles for plug-ins that are set up; the ones that are not are only counted, for the single "Add a plug-in" tile.
 * The problem count is the plug-in's own rows marked as a problem, when the plug-in as a whole says it has one (at
 * least 1 then), and 1 for a plug-in that cannot be reached. A plug-in still being read is "unknown", not a fault.
 */
export function pluginTiles(cards: PluginReadingFull[]): { tiles: PluginTileModel[]; notSetUp: number } {
  const tiles: PluginTileModel[] = []
  let notSetUp = 0
  for (const p of cards) {
    const kind = pluginKind(p)
    if (kind === 'not-set-up' || kind === 'off') { notSetUp++; continue }
    const href = p.hasDetail === false ? '/plugins' : `/plugins/${p.id}`
    if (p.loading) { tiles.push({ id: p.id, name: p.name, health: 'unknown', problems: 0, href, words: 'reading' }); continue }
    if (kind === 'unreachable') { tiles.push({ id: p.id, name: p.name, health: 'bad', problems: 1, href, words: 'not reachable' }); continue }
    if (kind === 'attention') {
      const flagged = (p.rows ?? []).filter(r => r.tone === 'bad' || r.tone === 'warn').length
      tiles.push({ id: p.id, name: p.name, health: p.tone === 'bad' ? 'bad' : 'warn', problems: Math.max(1, flagged), href, words: p.headline ?? 'needs a look' })
      continue
    }
    tiles.push({ id: p.id, name: p.name, health: 'good', problems: 0, href, words: 'working' })
  }
  tiles.sort((a, b) => b.problems - a.problems || a.name.localeCompare(b.name))
  return { tiles, notSetUp }
}
