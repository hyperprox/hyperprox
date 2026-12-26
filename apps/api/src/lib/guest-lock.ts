// =============================================================================
//  HyperProx — one change per guest at a time
//
//  Growing a disk, changing the DNS server and restoring over a guest all change the same guest. Each takes this lock
//  first, before anything is asked of Proxmox, so two of them never run together. It lives in this process: a restore
//  that goes on after a restart takes it again (pbs/guest-backups/over.ts).
// =============================================================================

import { currentClusterId } from './clusters/context'

export class GuestBusy extends Error { constructor(what: string) { super(`${what[0].toUpperCase()}${what.slice(1)} is running for this guest. Wait until it has finished.`); this.name = 'GuestBusy' } }

const held = new Map<string, string>()

/** Takes the lock, or throws GuestBusy. `what` is said to whoever comes second: "a restore". */
export function lockGuest(vmid: number, what: string, cluster = currentClusterId()): () => void {
  const key = `${cluster}:${vmid}`, other = held.get(key)
  if (other) throw new GuestBusy(other)
  held.set(key, what)
  return () => { held.delete(key) }
}

export async function withGuestLock<T>(vmid: number, what: string, fn: () => Promise<T>): Promise<T> {
  const release = lockGuest(vmid, what)
  try { return await fn() } finally { release() }
}
