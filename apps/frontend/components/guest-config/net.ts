// Network figures on the guest list: wording for a rate, and the order for "busiest first".

import type { GuestRow } from './types'

/** "1.2 MB/s", "80 KB/s", "0 B/s". Decimal units, since that is how a link is rated. */
export function formatRate(bps: number): string {
  if (!(bps > 0)) return '0 B/s'
  const u = ['B/s', 'KB/s', 'MB/s', 'GB/s']
  let i = 0, v = bps
  while (v >= 1000 && i < u.length - 1) { v /= 1000; i++ }
  return `${v >= 100 || i === 0 ? Math.round(v) : v >= 10 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`
}

/** In plus out; a guest with no reading (stopped, not measured yet) sorts as -1 so it lands last. */
export function netTotal(r: Pick<GuestRow, 'net'>): number {
  const n = r.net
  return n && n.in !== null && n.out !== null ? n.in + n.out : -1
}

/** Busiest first; ties and unmeasured guests keep ID order. */
export function byBusiest<T extends Pick<GuestRow, 'net' | 'vmid'>>(rows: T[]): T[] {
  return [...rows].sort((a, b) => netTotal(b) - netTotal(a) || a.vmid - b.vmid)
}
