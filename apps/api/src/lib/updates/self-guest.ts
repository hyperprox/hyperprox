// Which guest HyperProx itself runs in, for an Updates run. A run upgrades that one last and never restarts it; a guest that
// HyperProx could not rule out is not restarted either, and its node comes last. Found by the network card, like everywhere else
// (lib/guest-resolve.ts), through the run's own way to Proxmox, so it also works while HyperProx is locked. The Updates policy
// (self: vmid) wins: then a person said it.

import type { UpdatesInventory } from '@hyperprox/types'
import type { GuestListing, UpdatesExecutor } from './executor'
import type { Policy } from './policy'
import { findOwn, OwnGuestUnknown } from '../guest-resolve'
import { localIdentity } from '../remote/self'

/** `unsure`: running guests that may be HyperProx's own. Empty when the answer is certain, also when it is "none of them". */
export interface SelfAnswer { vmid: number | null; node: string | null; unsure: number[]; unsureNodes: string[]; why?: string }

export async function readSelf(exec: Pick<UpdatesExecutor, 'guestConfig'>, policy: Policy, listing: GuestListing[], local = localIdentity()): Promise<SelfAnswer> {
  const at = (vmid: number | null): SelfAnswer => ({ vmid, node: listing.find(g => g.vmid === vmid)?.node ?? null, unsure: [], unsureNodes: [] })
  if (policy.selfVmid) return at(policy.selfVmid)
  try {
    return at(await findOwn({ guests: async () => listing.map(g => ({ ...g, tags: g.tags ?? [], raw: {} })), config: g => exec.guestConfig(g) }, local))
  } catch (e) {
    const unsure = listing.filter(g => g.running && !g.template && (!(e instanceof OwnGuestUnknown) || e.could(g.vmid)))
    return { ...at(null), unsure: unsure.map(g => g.vmid).sort((a, b) => a - b), unsureNodes: [...new Set(unsure.map(g => g.node))].sort(), why: e instanceof OwnGuestUnknown ? e.why : String(e) }
  }
}

/** HyperProx's own guest as the last read found it; the policy wins. */
export const selfVmidOf = (inv: UpdatesInventory, policy: Policy): number | null => policy.selfVmid ?? inv.self?.vmid ?? null
/** The guests the last read could not rule out. */
export const unsureOf = (inv: UpdatesInventory, policy: Policy): number[] => (policy.selfVmid ? [] : inv.self?.unsure ?? [])

export const UNSURE_WORDS = 'HyperProx could not check whether it runs in this one, so it does not restart it. Look again, or name its own guest in the Updates policy (self: vmid)'

/** For the plan: what could not be checked, and what the run does about it. */
export function unsureNote(unsure: number[], nodes: string[], why?: string): string | null {
  if (!unsure.length) return null
  const who = unsure.length > 5 ? `${unsure.slice(0, 5).join(', ')} and ${unsure.length - 5} more` : unsure.join(', ')
  return `HyperProx could not check whether it runs in guest ${who} itself${why ? ` (${why})` : ''}. This run does not update or restart ${unsure.length === 1 ? 'it' : 'them'} on ${unsure.length === 1 ? 'its' : 'their'} own while that is so. ${nodes.join(', ')} ${nodes.length === 1 ? 'comes' : 'come'} last: if HyperProx runs there, it goes offline when that server restarts.`
}
export const unsureNoteOf = (inv: UpdatesInventory, policy: Policy): string | null =>
  unsureNote(unsureOf(inv, policy), inv.nodes.filter(n => n.maybeSelf).map(n => n.node), inv.self?.why)
