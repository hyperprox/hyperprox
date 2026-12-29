// "Restart everything that needs it": what a restart of the whole cluster would do, worked out before anything happens.
// It uses the same targets, policy checks and order as Automatic reboots and Reboot now (rebootTargets, orderNodes); the
// only thing added is grouping by node. A node reboot takes the guests on it down and up again, so those are not restarted
// separately. The exception is a highly available VM: maintenance moves it live, so it is not restarted by that reboot and
// gets its own restart after the nodes. HyperProx's own node is last.

import type { UpdatesInventory, UpdatesRestartPlan } from '@hyperprox/types'
import type { Policy } from './policy'
import { rebootTargets, type RebootTargets } from './reboots'
import { unsureNoteOf } from './self-guest'

type Order = (nodes: UpdatesInventory['nodes']) => UpdatesInventory['nodes']

/** Minutes, roughly: a node (drain, reboot, come back, Ceph and HA settle) and a guest (stop, start, answer). */
export const NODE_MINUTES = 8
export const SELF_EXTRA_MINUTES = 3
export const GUEST_MINUTES = 2

/** A guest is restarted by its node's reboot unless it is an HA VM (those move live, so they keep running through it). */
export function coveredByNode(g: { type: 'lxc' | 'qemu'; haManaged?: boolean }): boolean {
  return !(g.type === 'qemu' && g.haManaged)
}

/** The targets with the guests a node reboot already restarts taken out of the guest list. */
export function withoutCovered(inv: UpdatesInventory, t: RebootTargets): RebootTargets {
  const nodes = new Set(t.nodes)
  const guests = t.guests.filter(v => {
    const g = inv.guests.find(x => x.vmid === v)
    return !(g && nodes.has(g.node) && coveredByNode(g))
  })
  return { ...t, guests }
}

export function restartPlan(inv: UpdatesInventory, policy: Policy, order: Order, selfVmid: number | null): UpdatesRestartPlan {
  const all = rebootTargets(inv, policy, { nodes: true, guests: true }, order, { selfVmid })
  const t = withoutCovered(inv, all)
  const info = (v: number) => inv.guests.find(g => g.vmid === v)!
  const nodes = t.nodes.map(name => {
    const n = inv.nodes.find(x => x.node === name)!
    const self = !!n.isSelf
    const withGuests = all.guests.filter(v => !t.guests.includes(v) && info(v).node === name).map(v => ({ vmid: v, name: info(v).name, ha: !!info(v).haManaged }))
    return { node: name, self, why: n.rebootPending ? 'a reboot an update run left pending' : 'a new kernel or a package asks for a reboot', withGuests }
  })
  const guests = t.guests.map(v => ({ vmid: v, name: info(v).name, node: info(v).node, ha: !!info(v).haManaged, type: info(v).type }))
  const minutes = nodes.length * NODE_MINUTES + (nodes.some(n => n.self) ? SELF_EXTRA_MINUTES : 0) + guests.length * GUEST_MINUTES
  return {
    nodes, guests, skipped: all.skipped, minutes,
    selfNote: nodes.some(n => n.self) ? 'HyperProx runs on the last node. It is offline for a few minutes and starts again on its own.' : unsureNoteOf(inv, policy),
  }
}
