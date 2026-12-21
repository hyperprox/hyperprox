// The Deck's Desktop for Proxmox guests: their Proxmox console through noVNC, relayed by HyperProx.
//
// A VM (home cluster qemu-, a remote cluster's rc-<cluster>-qemu-) has a console unless its display is off or on a
// serial port; a container has none (its console is a text terminal, which is the Deck's terminal). When the guest
// also has a MeshCentral agent with a screen online, the Deck offers both and opens MeshCentral first (a real desktop
// session, with clipboard and the person's own screen layout); the console is one click away. A machine with no
// screen is never offered a desktop: the Deck offers its terminal instead, with the reason.

import type { DesktopMatch } from './desktop'

const GUEST = /^(?:rc-c[0-9a-f]{10}-)?(?:lxc|qemu)-\d{1,9}$/

/** True for a Deck id that is a Proxmox container or VM (home or remote cluster). */
export const isProxmoxGuestId = (id: string | null | undefined): boolean => GUEST.test(id ?? '')

export type DesktopVia = 'mesh' | 'console'

const CT = /^(?:rc-c[0-9a-f]{10}-)?lxc-\d{1,9}$/
/** True for a Deck id that is a Proxmox container (home or remote cluster). */
export const isContainerId = (id: string | null | undefined): boolean => CT.test(id ?? '')

/** The one line shown wherever a desktop would have been offered. */
export const NO_DESKTOP = 'No desktop on this machine — open its terminal.'

/**
 * What the Desktop panel can show for a host, and which it opens first. `guestDisplay` is the API's answer for a
 * Proxmox guest (false: a container, or a VM with no display); null or undefined while it is not known.
 */
export function desktopChoices(hostId: string | null, match: DesktopMatch, guestDisplay?: boolean | null): { options: DesktopVia[]; preferred: DesktopVia | null } {
  const options: DesktopVia[] = []
  if (match.device && match.device.online && match.device.desktop !== 'no') options.push('mesh')
  if (isProxmoxGuestId(hostId) && !isContainerId(hostId) && guestDisplay !== false) options.push('console')
  return { options, preferred: options[0] ?? null }
}

/**
 * Whether a Deck host has a desktop, as far as the Deck can tell before opening one: 'yes' when its MeshCentral agent
 * has a screen; 'no' for a container or a machine whose agent says it has none (a VM still has its console, so it
 * is only 'no' once the API says its display is off); otherwise 'unknown', and the Desktop panel finds out.
 */
export function hostDesktop(hostId: string, match: DesktopMatch): 'yes' | 'no' | 'unknown' {
  const d = match.device
  if (d && d.desktop === 'yes') return 'yes'
  if (isContainerId(hostId)) return 'no'
  if (d && d.desktop === 'no' && !isProxmoxGuestId(hostId)) return 'no'
  return 'unknown'
}

/** For a machine picked from MeshCentral's own list (no Deck host). */
export const deviceDesktop = (d: { desktop?: 'yes' | 'no' | 'unknown' }): 'yes' | 'no' | 'unknown' => d.desktop ?? 'unknown'

/**
 * A channel noVNC can attach to (it accepts anything shaped like a WebSocket). The real socket also carries
 * HyperProx's status lines as text frames; only the binary VNC frames are handed to noVNC, through `deliver`.
 */
export interface VncChannel {
  channel: {
    binaryType: string; protocol: string; readyState: number
    onopen: ((e?: unknown) => void) | null; onmessage: ((e: { data: ArrayBuffer }) => void) | null
    onerror: ((e?: unknown) => void) | null; onclose: ((e?: unknown) => void) | null
    send: (d: ArrayBuffer | Uint8Array) => void; close: () => void
  }
  deliver: (data: ArrayBuffer) => void
  closed: (e?: { code?: number; reason?: string; wasClean?: boolean }) => void
}

export function vncChannel(send: (d: ArrayBuffer | Uint8Array) => void, close: () => void): VncChannel {
  const channel: VncChannel['channel'] = {
    binaryType: 'arraybuffer', protocol: 'binary', readyState: 1,
    onopen: null, onmessage: null, onerror: null, onclose: null,
    send, close,
  }
  return {
    channel,
    deliver: data => { channel.onmessage?.({ data }) },
    closed: e => { if (channel.readyState === 3) return; channel.readyState = 3; channel.onclose?.({ code: e?.code ?? 1000, reason: e?.reason ?? '', wasClean: e?.wasClean ?? true }) },
  }
}
