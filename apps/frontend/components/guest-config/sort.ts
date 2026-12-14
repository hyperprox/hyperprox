// Ordering for the guest list: every column can be sorted. Metric columns start with the biggest first, text columns
// A to Z; a second click reverses, a third goes back to ID order. Stopped guests always sink to the bottom of a metric
// column, whichever way it runs, and a guest with no value for the column goes last.

import { netTotal } from './net'
import type { GuestRow } from './types'

export type SortKey = 'guest' | 'node' | 'cpu' | 'ram' | 'disk' | 'net' | 'uptime' | 'ip' | 'tags' | 'ha' | 'backup'
export type SortDir = 'asc' | 'desc'
export interface SortState { key: SortKey; dir: SortDir }

export const SORT_LABEL: Record<SortKey, string> = { guest: 'Guest', node: 'Node', cpu: 'CPU', ram: 'RAM', disk: 'Disk', net: 'Net', uptime: 'Uptime', ip: 'IP', tags: 'Tags', ha: 'HA', backup: 'Backup' }
const METRIC = new Set<SortKey>(['cpu', 'ram', 'disk', 'net', 'uptime'])
export const isMetric = (k: SortKey) => METRIC.has(k)

/** The click order: first click, then reversed, then none (null = back to ID order). */
export function nextSort(cur: SortState | null, key: SortKey): SortState | null {
  const first: SortDir = isMetric(key) ? 'desc' : 'asc'
  if (!cur || cur.key !== key) return { key, dir: first }
  if (cur.dir === first) return { key, dir: first === 'desc' ? 'asc' : 'desc' }
  return null
}

/** Last backup time per guest (ms), or null for never; supplied by the page from the backup status. */
export type BackupAt = (r: GuestRow) => number | null | undefined

/** IP as a number so 10.0.1.9 comes before 10.0.1.10; "dhcp" or none is missing. */
export function ipNumber(ip: string | null): number | null {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip ?? '')
  return m ? ((+m[1] * 256 + +m[2]) * 256 + +m[3]) * 256 + +m[4] : null
}

/** [primary, tiebreak] for a column, or null when the guest has no value. Larger = "more". */
function valueOf(r: GuestRow, key: SortKey, backupAt?: BackupAt): [number | string, number] | null {
  switch (key) {
    case 'guest': return [r.name.toLowerCase(), 0]
    case 'node': return [r.node.toLowerCase(), 0]
    case 'cpu': return r.maxcpu ? [r.cpu, 0] : [r.cpu, 0]
    case 'ram': return [r.mem, r.maxmem ? r.mem / r.maxmem : 0]
    case 'disk': return r.disk > 0 ? [r.disk, r.maxdisk ? r.disk / r.maxdisk : 0] : null
    case 'net': { const t = netTotal(r); return t < 0 ? null : [t, 0] }
    case 'uptime': return r.uptime > 0 ? [r.uptime, 0] : null
    case 'ip': { const n = ipNumber(r.ip); return n === null ? null : [n, 0] }
    case 'tags': return r.tags.length ? [[...r.tags].sort().join(' ').toLowerCase(), 0] : null
    case 'ha': return r.ha.managed ? [String(r.ha.state ?? 'started'), 0] : null
    case 'backup': { const t = backupAt?.(r); return t === undefined ? null : [t ?? 0, 0] }   // never = 0: oldest
  }
}

export function compareGuests(a: GuestRow, b: GuestRow, s: SortState, backupAt?: BackupAt): number {
  if (isMetric(s.key)) {
    const sa = a.status === 'running', sb = b.status === 'running'
    if (sa !== sb) return sa ? -1 : 1   // stopped guests last, in either direction
  }
  const va = valueOf(a, s.key, backupAt), vb = valueOf(b, s.key, backupAt)
  if (!va || !vb) return va ? -1 : vb ? 1 : a.vmid - b.vmid   // a missing value is last in either direction
  let c = typeof va[0] === 'string' ? va[0].localeCompare(vb[0] as string) : (va[0] as number) - (vb[0] as number)
  if (c === 0) c = va[1] - vb[1]
  if (c !== 0) return s.dir === 'asc' ? c : -c
  return a.vmid - b.vmid
}

export function sortGuests(rows: GuestRow[], s: SortState | null, backupAt?: BackupAt): GuestRow[] {
  return s ? [...rows].sort((a, b) => compareGuests(a, b, s, backupAt)) : rows
}

const KEY = 'infra.sort'
export function loadSort(): SortState | null {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    return o && o.key in SORT_LABEL && (o.dir === 'asc' || o.dir === 'desc') ? { key: o.key, dir: o.dir } : null
  } catch { return null }
}
export function saveSort(s: SortState | null): void {
  try { s ? localStorage.setItem(KEY, JSON.stringify(s)) : localStorage.removeItem(KEY) } catch { /* private mode */ }
}
