// =============================================================================
//  HyperProx — a machine named the way the Deck names it, resolved on the server
//
//  The Deck's ids: lxc-<vmid> / qemu-<vmid> (home cluster), rc-<cluster>-lxc-<vmid> / rc-<cluster>-qemu-<vmid> (a
//  connected remote cluster), ssh-<name> (a host added by hand). The browser only ever sends one of these; the node,
//  address and cluster connection are worked out here from HyperProx's own records, so a browser cannot point an
//  install or a console at a machine of its choosing.
// =============================================================================

import { HOME_ID, validClusterId } from './clusters/registry'
import { parseRemoteTerminalId, remoteGuestId } from './clusters/deck'
import { runInCluster } from './clusters/context'

export type MachineTarget =
  | { cluster: string; kind: 'lxc' | 'qemu'; vmid: number }
  | { cluster: typeof HOME_ID; kind: 'host'; hostId: string }

const HOME_GUEST = /^(lxc|qemu)-(\d{1,9})$/
const MANUAL = /^ssh-[a-z0-9._-]{1,60}$/

/** The target an id names, or null when it is not a container, VM or hand-added host. Nodes are never targets. */
export function parseMachineTarget(raw: unknown): MachineTarget | null {
  const id = typeof raw === 'string' ? raw : ''
  const g = HOME_GUEST.exec(id)
  if (g) { const vmid = Number(g[2]); return vmid >= 1 ? { cluster: HOME_ID, kind: g[1] as 'lxc' | 'qemu', vmid } : null }
  if (MANUAL.test(id)) return { cluster: HOME_ID, kind: 'host', hostId: id }
  const r = parseRemoteTerminalId(id)
  if (r && r.kind !== 'node' && validClusterId(r.cluster) && r.vmid >= 1) return { cluster: r.cluster, kind: r.kind, vmid: r.vmid }
  return null
}

/** The Deck id of a target (the inverse of parseMachineTarget). */
export function targetId(t: MachineTarget): string {
  if (t.kind === 'host') return t.hostId
  return t.cluster === HOME_ID ? `${t.kind}-${t.vmid}` : remoteGuestId(t.cluster, t.kind, t.vmid)
}

/** Run `fn` in the target's cluster: the home cluster as is, a remote one through its own pinned connection. */
export function inTargetCluster<T>(t: { cluster: string }, fn: () => Promise<T>): Promise<T> {
  return t.cluster === HOME_ID ? fn() : runInCluster(t.cluster, fn)
}
