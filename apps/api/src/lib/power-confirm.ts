// =============================================================================
//  HyperProx — confirming a power action
//
//  Stop, shut down and restart (and telling HA to stop a guest) are confirmed on the page before they run, wherever
//  they are asked for: the guest's own page, the Clusters page, the lists. Starting a guest never asks. It is a plain
//  message, never the master password. Moving a running container asks too: Proxmox stops it for the move. API tokens are not asked: nobody is there to answer, and their role decides.
//  Stopping the guest HyperProx itself runs in says that HyperProx goes offline, and how it comes back; when HyperProx could not
//  check whether it is that guest, it says that.
// =============================================================================

import type { FastifyReply, FastifyRequest } from 'fastify'
import { requireConfirm } from './confirm'
import { OwnGuestUnknown, ownGuestHere } from './guest-resolve'
import type { GuestKind } from './guest-id'
import { pveFromEnv } from './pve-env'
import { listGuests } from './pve/guests'

export type PowerVerb = 'stop' | 'shutdown' | 'reboot' | 'ha-stopped' | 'ha-disabled' | 'ha-other' | 'move'

const ASK: Record<PowerVerb, (who: string) => string> = {
  stop: w => `Stop ${w} now? It is switched off at once, like pulling the plug: unsaved work inside it is lost.`,
  shutdown: w => `Shut down ${w}? Whatever it serves is offline until it is started again.`,
  reboot: w => `Restart ${w}? Whatever it serves is offline until it is back.`,
  'ha-stopped': w => `Stop ${w} through HA? It is shut down and stays off until its HA state is started again.`,
  'ha-disabled': w => `Turn HA off for ${w}? HA stops it, and it stays off until its HA state is started again.`,
  move: w => `Move ${w} to the other node now? A running container cannot be moved while it runs: it is stopped, moved and started again, and whatever it serves is offline for that time.`,
  'ha-other': w => `Change the HA state of ${w}? HA may stop it.`,
}
/** Added when it is the guest HyperProx runs in. */
export const SELF_OFF = 'HyperProx itself runs in this guest: it goes offline, and it can only be started again from Proxmox.'
export const SELF_RESTART = 'HyperProx itself runs in this guest: it goes offline until the guest is back, and you may have to sign in again.'
/** Added when that could not be checked. */
export const SELF_UNKNOWN = 'HyperProx could not check whether it runs in this one. If it does, HyperProx goes offline, and it may have to be started again from Proxmox.'

/** What a power action means for HyperProx itself, or null: `self` is what isOwnGuest answered. */
export function selfWords(verb: PowerVerb, self: boolean | null): string | null {
  if (self === null) return SELF_UNKNOWN
  return self ? (verb === 'reboot' || verb === 'move' ? SELF_RESTART : SELF_OFF) : null
}

export function powerSentence(verb: PowerVerb, who: string, self: boolean | null): string {
  return [ASK[verb](who), selfWords(verb, self)].filter(Boolean).join(' ')
}

/** Is this the guest HyperProx itself runs in? null when that could not be checked. */
export async function isOwnGuest(vmid: number): Promise<boolean | null> {
  try { return await ownGuestHere() === vmid } catch (e) { return e instanceof OwnGuestUnknown && !e.could(vmid) ? false : null }
}

/** True when the action may go ahead; otherwise the reply is sent and the caller stops. Call it in the target cluster's context. */
export async function confirmPower(req: FastifyRequest, reply: FastifyReply, g: { type: GuestKind; vmid: number }, verb: PowerVerb): Promise<boolean> {
  if (req.apiToken) return true
  return requireConfirm(req, reply, async () => {
    const [self, all] = await Promise.all([isOwnGuest(g.vmid), listGuests(pveFromEnv()).catch(() => [])])
    const name = all.find(x => x.vmid === g.vmid && x.type === g.type)?.name
    const kind = g.type === 'lxc' ? 'container' : 'VM'
    return { summary: powerSentence(verb, name ? `${name} (${kind} ${g.vmid})` : `${kind} ${g.vmid}`, self), alwaysShow: self !== false }
  })
}
