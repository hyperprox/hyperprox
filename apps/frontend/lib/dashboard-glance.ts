// The dashboard's at-a-glance logic, kept free of components so it can be tested on its own: which storages are
// worth a ring, how full counts as a warning, the cluster's one-word health, the short list of what is happening
// now. Nothing here invents a number: every figure comes from what the page read.
import { countedStorages } from '../components/dashboard/summaries'
import type { AttnItem } from '../components/dashboard/attention'
import { STORAGE_WARN_PCT, storageAccepted, type AcceptedMap } from './storage-accept'

export type Level = 'good' | 'warn' | 'bad'

/** Teal below 80%, amber from 80%, red from 90%. One scale for every dial and ring on the page. */
export function levelOf(pct: number): Level {
  return pct >= 90 ? 'bad' : pct >= 80 ? 'warn' : 'good'
}
export const LEVEL_COLOR: Record<Level, string> = { good: 'var(--accent)', warn: 'var(--warn-2)', bad: 'var(--crit-2)' }
export const LEVEL_WORD: Record<Level, string> = { good: 'healthy', warn: 'worth a look', bad: 'needs you' }

// ── storage ──────────────────────────────────────────────────────────────────

export interface StorageRow { key: string; name: string; pct: number; used: number; total: number; nodes: number; note?: string; accepted?: boolean }

/**
 * Every storage with a size, fullest first: node-local ones (local, local-lvm), Ceph, NFS/SMB and Backup Server alike.
 * An empty one is listed too (0%), so a fresh cluster's storages show; a shared storage appears once,
 * network storages that are the same device appear once (countedStorages), and a node-local storage that exists on
 * several nodes (every node's `local`) is one row, showing the fullest node, because five near-identical rows say nothing.
 */
export function storageRows(storage: unknown, accepted?: AcceptedMap): StorageRow[] {
  const byName = new Map<string, StorageRow>()
  for (const { s, alsoAs } of countedStorages(storage)) {
    const total = Number(s.total), raw = Number(s.used)
    if (!Number.isFinite(total) || total <= 0) continue   // countedStorages skips these already; never a NaN% row
    const used = Number.isFinite(raw) ? Math.max(0, raw) : 0
    const pct = Math.round((used / total) * 100)
    const name = String(s.storage)
    const prev = byName.get(name)
    if (!prev) { byName.set(name, { key: name, name, pct, used, total, nodes: 1, note: alsoAs.length ? `${alsoAs.join(', ')} show the same disk` : undefined }); continue }
    // A second node's copy of a node-local storage: keep the fullest, and say how many there are.
    prev.nodes += 1
    if (pct > prev.pct) Object.assign(prev, { pct, used, total })
  }
  return [...byName.values()]
    .map(r => (r.nodes > 1 ? { ...r, note: `fullest of ${r.nodes} nodes` } : r))
    .map(r => (storageAccepted(r.name, accepted) ? { ...r, accepted: true } : r))
    .sort((a, b) => b.pct - a.pct || a.name.localeCompare(b.name))
}

// ── health ───────────────────────────────────────────────────────────────────

export interface HealthInput {
  nodesOnline: number; nodesTotal: number
  quorate: boolean | null
  cpuPct: number; memPct: number; storagePct: number | null
  /** The fullest storage, so the reason can say which one. */
  fullest?: { name: string; pct: number } | null
  /** Every storage in use. One the owner accepted as full on purpose does not raise the verdict; it is counted as accepted. */
  storages?: Array<{ name: string; pct: number; accepted?: boolean }>
  /** Accepted items other than those storages (Ceph checks), counted into "N accepted". */
  acceptedOther?: number
  /** The events listed under "What's happening" (accepted warnings are not among them). */
  events: Array<{ tone: 'warn' | 'bad' }>
}

/** The cluster's one verdict, with the reasons in words so the ring is never just a colour. */
export function clusterHealth(i: HealthInput): { level: Level; word: string; reasons: string[]; accepted: number } {
  const bad: string[] = [], warn: string[] = []
  if (i.nodesOnline < i.nodesTotal) bad.push(`${i.nodesTotal - i.nodesOnline} node${i.nodesTotal - i.nodesOnline === 1 ? '' : 's'} offline`)
  if (i.quorate === false) bad.push('no quorum')
  let accepted = i.acceptedOther ?? 0
  if (i.storages) {
    for (const st of i.storages) {
      if (st.pct < STORAGE_WARN_PCT) continue
      if (st.accepted) { accepted++; continue }
      (st.pct >= 90 ? bad : warn).push(`${st.name} ${st.pct}% full`)
    }
  } else {
    const which = i.fullest ? `${i.fullest.name} ${i.fullest.pct}% full` : null
    if (i.storagePct !== null && i.storagePct >= 90) bad.push(which ?? 'storage almost full')
    else if (i.storagePct !== null && i.storagePct >= 80) warn.push(which ?? 'storage filling up')
  }
  if (i.cpuPct >= 90) warn.push('CPU is busy')
  if (i.memPct >= 90) warn.push('memory is nearly used')
  const badEv = i.events.filter(e => e.tone === 'bad').length, warnEv = i.events.length - badEv
  if (badEv) bad.push(`${badEv} problem${badEv === 1 ? '' : 's'}`)
  if (warnEv) warn.push(`${warnEv} warning${warnEv === 1 ? '' : 's'}`)
  const level: Level = bad.length ? 'bad' : warn.length ? 'warn' : 'good'
  return { level, word: level === 'good' ? 'Healthy' : level === 'warn' ? 'Worth a look' : 'Needs you', reasons: [...bad, ...warn], accepted }
}

// ── what is happening ────────────────────────────────────────────────────────

export interface EventRow { key: string; tone: 'warn' | 'bad'; title: string; at: number | null; href?: string; /** What accepts this row, when it can be accepted. */ code?: string }

/** Live events only: problems and warnings. Accepted warnings (tone "off") and notes are never listed. */
export function liveEvents(items: AttnItem[]): EventRow[] {
  return items.filter(x => (x.tone === 'bad' || x.tone === 'warn') && !x.accepted)
    .sort((a, b) => (a.tone === b.tone ? 0 : a.tone === 'bad' ? -1 : 1))
    .map(x => ({ key: x.key, tone: x.tone as 'warn' | 'bad', title: x.title, at: x.at ? Date.parse(x.at) || null : null, href: x.href, code: x.code }))
}

/** A notice: listed apart from the events, never counted as a problem or a warning. */
export interface NoticeRow { key: string; node: string; title: string; detail?: string }

/** Notices only (alerts of severity info, such as a node whose live stats HyperProx cannot read). */
export function liveNotices(items: AttnItem[]): NoticeRow[] {
  return items.filter(x => x.tone === 'note' && !x.accepted)
    .map(x => ({ key: x.key, node: x.node ?? '', title: x.title, detail: x.detail }))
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
