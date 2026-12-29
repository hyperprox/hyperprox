// Which guest HyperProx itself runs in, for an Updates run. A run upgrades that one last and never restarts it; a guest that
// HyperProx could not rule out is not restarted either, and its node comes last. Found by the network card, like everywhere else
// (lib/guest-resolve.ts), through the run's own way to Proxmox, so it also works while HyperProx is locked. The Updates policy
// (self: vmid) wins: then a person said it.

import type { UpdatesInventory } from '@hyperprox/types'
import type { GuestListing, UpdatesExecutor } from './executor'
import type { Policy } from './policy'
import { askOwn, OwnGuestUnknown } from '../guest-resolve'
import { HOME_ID } from '../clusters/registry'
import { localIdentity } from '../remote/self'

/** `unsure`: running guests that may be HyperProx's own. Empty when the answer is certain, also when it is "none of them". */
export interface SelfAnswer { vmid: number | null; node: string | null; unsure: number[]; unsureNodes: string[]; why?: string }

/** `keep`: whether the answer may be used again for a while. `remote`: another cluster than the home one. */
export async function readSelf(exec: Pick<UpdatesExecutor, 'guestConfig' | 'clusterStatus'>, policy: Policy, listing: GuestListing[], local = localIdentity(), remote = false): Promise<SelfAnswer & { keep: boolean }> {
  const at = (vmid: number | null, keep: boolean) => ({ vmid, node: listing.find(g => g.vmid === vmid)?.node ?? null, unsure: [], unsureNodes: [], keep })
  if (policy.selfVmid) return at(policy.selfVmid, false)
  try {
    const own = await askOwn({
      id: remote ? 'remote' : HOME_ID, guests: async () => listing.map(g => ({ ...g, tags: g.tags ?? [], raw: { status: g.status } })), config: g => exec.guestConfig(g),
      offline: async () => (await exec.clusterStatus()).nodes.filter(n => !n.online).map(n => n.name),
    }, local)
    return at(own.vmid, own.keep)
  } catch (e) {
    const unsure = listing.filter(g => !(e instanceof OwnGuestUnknown) || e.could(g.vmid))
    return { ...at(null, false), unsure: unsure.map(g => g.vmid).sort((a, b) => a - b), unsureNodes: [...new Set(unsure.map(g => g.node))].sort(), why: e instanceof OwnGuestUnknown ? e.why : String(e) }
  }
}

/** HyperProx's own guest as the last read found it; the policy wins. */
export const selfVmidOf = (inv: UpdatesInventory, policy: Policy): number | null => policy.selfVmid ?? inv.self?.vmid ?? null
/** Whether a plan told the person that `node` may be HyperProx's own. */
export const warnedAbout = (warnings: string[], node: string): boolean => warnings.some(w => w.startsWith('HyperProx could not check whether it runs in') && w.split(/[\s,.]+/).includes(node))
/** The guests the last read could not rule out. */
export const unsureOf = (inv: UpdatesInventory, policy: Policy): number[] => (policy.selfVmid ? [] : inv.self?.unsure ?? [])

export const UNSURE_WORDS = 'HyperProx could not check whether it runs in this one, so it does not restart it. Look again, or name its own guest in the Updates policy (self: vmid)'

/** Why a run leaves a node alone that may be HyperProx's own. */
export const unsureNodeWords = (node: string) => `HyperProx could not check whether it runs on ${node}, so this run does not restart it. The next one looks again; or restart ${node} by hand`

/** For the plan: what could not be checked, and what the run does about it. */
export function unsureNote(unsure: number[], nodes: string[], why?: string): string | null {
  if (!unsure.length) return null
  const who = unsure.length > 5 ? `${unsure.slice(0, 5).join(', ')} and ${unsure.length - 5} more` : unsure.join(', ')
  return `HyperProx could not check whether it runs in guest ${who} itself${why ? ` (${why})` : ''}. This run does not update or restart ${unsure.length === 1 ? 'it' : 'them'} on ${unsure.length === 1 ? 'its' : 'their'} own while that is so. An automatic run does not restart ${nodes.join(', ')}. By hand ${nodes.length === 1 ? 'it is' : 'they are'} restarted last: if HyperProx runs there, it goes offline in the middle of that, and Ceph's noout and HA maintenance may stay on until you clear them by hand.`
}
export const unsureNoteOf = (inv: UpdatesInventory, policy: Policy): string | null =>
  unsureNote(unsureOf(inv, policy), inv.nodes.filter(n => n.maybeSelf).map(n => n.node), inv.self?.why)
