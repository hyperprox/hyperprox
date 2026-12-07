// A guest's memory in words, and a node's guests added up, for the Guests list and the node tiles.
import { formatBytes } from '@/lib/utils'
import type { GuestRow } from './types'

/** "apps X, shared Y, cache Z" for a container whose parts are known; null for VMs and stopped guests. */
export function memoryTitle(r: Pick<GuestRow, 'memParts'>): string | undefined {
  const p = r.memParts
  if (!p) return undefined
  return `apps ${formatBytes(p.apps, 1)}, shared ${formatBytes(p.shared, 1)}, cache ${formatBytes(p.cache, 1)}. Used = apps + shared; cache is reclaimable.`
}

/** What the running guests on a node hold, shared memory included, so it can be set beside the node's own figure. */
export function guestMemoryOn(rows: Array<Pick<GuestRow, 'node' | 'status' | 'mem' | 'template'>>, node: string): number {
  return rows.filter(r => r.node === node && r.status === 'running' && !r.template).reduce((a, r) => a + (r.mem || 0), 0)
}
