// The Deck's Desktop for Proxmox guests: their Proxmox console through noVNC, relayed by HyperProx.
//
// A container or VM (home cluster lxc-/qemu-, a remote cluster's rc-<cluster>-lxc-/qemu-) always has a console. When
// the same guest also has a MeshCentral agent online, the Deck offers both and opens MeshCentral first (a real
// desktop session, with clipboard and the person's own screen layout); the console is one click away.

import type { DesktopMatch } from './desktop'

const GUEST = /^(?:rc-c[0-9a-f]{10}-)?(?:lxc|qemu)-\d{1,9}$/

/** True for a Deck id that is a Proxmox container or VM (home or remote cluster). */
export const isProxmoxGuestId = (id: string | null | undefined): boolean => GUEST.test(id ?? '')

export type DesktopVia = 'mesh' | 'console'

/** What the Desktop panel can show for a host, and which it opens first. */
export function desktopChoices(hostId: string | null, match: DesktopMatch): { options: DesktopVia[]; preferred: DesktopVia | null } {
  const options: DesktopVia[] = []
  if (match.device && match.device.online) options.push('mesh')
  if (isProxmoxGuestId(hostId)) options.push('console')
  return { options, preferred: options[0] ?? null }
}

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
