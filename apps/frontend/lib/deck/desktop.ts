// The Deck's remote desktop: which MeshCentral machine a host is, and the desktop protocol's few messages.
//
// The browser never talks to MeshCentral. It opens /ws/desktop/connect on HyperProx, which relays MeshCentral's
// desktop stream unchanged (binary) and filters what goes back for the session's mode. This file is plain functions
// so it can be tested without a browser.

export interface MeshDevice {
  id: string
  /** The MeshCentral server it belongs to, and its name (absent from an API that has only one server). */
  server?: string
  serverName?: string
  name: string
  os: string | null
  osFamily: 'windows' | 'linux' | 'mac' | 'other'
  online: boolean
  group: string
  lastSeen: number | null
  hostname?: string | null
  macs?: string[]
  /** From the agent's capabilities: 'no' for a headless server or a container. Absent from an older API: 'unknown'. */
  desktop?: 'yes' | 'no' | 'unknown'
  /** The agent can open MeshCentral's terminal / file browser. */
  terminal?: boolean
  files?: boolean
  /** False when the machine's device group is not one HyperProx may open (desktop, terminal, files). */
  openable?: boolean
}

export interface DesktopHost { id: string; name: string; macs?: string[] }

export type DesktopMatch =
  | { device: MeshDevice; by: 'link' | 'mac' | 'name' }
  | { device: null; by: 'none' | 'off' | 'ambiguous' | 'missing'; candidates?: MeshDevice[] }

/** A name reduced for comparison: lower case, domain dropped, only letters and digits. */
export const nameKey = (s: string | null | undefined): string => (s ?? '').toLowerCase().split('.')[0].replace(/[^a-z0-9]/g, '')

/**
 * The MeshCentral machine a Deck host is. A saved link wins ('none' turns matching off); then a shared MAC address;
 * then one device whose name or hostname equals the host's name. Two equally good candidates match nothing: the
 * person picks, rather than the Deck guessing which screen to show.
 */
export function matchDesktop(host: DesktopHost, devices: MeshDevice[], link?: string): DesktopMatch {
  if (link === 'none') return { device: null, by: 'off' }
  if (link) {
    const d = devices.find(x => x.id === link)
    return d ? { device: d, by: 'link' } : { device: null, by: 'missing' }
  }
  const macs = new Set((host.macs ?? []).map(m => m.toUpperCase()))
  if (macs.size) {
    const hit = devices.filter(d => (d.macs ?? []).some(m => macs.has(m.toUpperCase())))
    if (hit.length === 1) return { device: hit[0], by: 'mac' }
    if (hit.length > 1) return { device: null, by: 'ambiguous', candidates: hit }
  }
  const k = nameKey(host.name)
  if (k.length >= 2) {
    const hit = devices.filter(d => nameKey(d.name) === k || nameKey(d.hostname) === k)
    if (hit.length === 1) return { device: hit[0], by: 'name' }
    if (hit.length > 1) return { device: null, by: 'ambiguous', candidates: hit }
  }
  return { device: null, by: 'none' }
}

// -- Protocol (MeshCentral agent-desktop): u16 command, u16 size, body. ------------------------------------------------

export const DCMD = { KEY: 1, MOUSE: 2, TILE: 3, COMPRESSION: 5, REFRESH: 6, SCREEN: 7, PAUSE: 8, JUMBO: 27, KEYUNICODE: 85 } as const

export type DesktopCommand =
  | { cmd: typeof DCMD.SCREEN; width: number; height: number }
  | { cmd: typeof DCMD.TILE; x: number; y: number; image: Uint8Array }
  | { cmd: number; body: Uint8Array }

/**
 * Joins the relay's messages back into whole commands. A large tile arrives as a jumbo header (command 27, carrying
 * the real command and a 24-bit size) and may be split over several messages.
 */
export class DesktopStream {
  private pending: { cmd: number; size: number; parts: Uint8Array[]; have: number } | null = null

  push(data: ArrayBuffer | Uint8Array): DesktopCommand[] {
    let view = data instanceof Uint8Array ? data : new Uint8Array(data)
    const out: DesktopCommand[] = []
    if (this.pending) {
      this.pending.parts.push(view); this.pending.have += view.byteLength
      if (this.pending.have < this.pending.size) return out
      const whole = new Uint8Array(this.pending.have)
      let at = 0
      for (const p of this.pending.parts) { whole.set(p, at); at += p.byteLength }
      const { cmd, size } = this.pending
      this.pending = null
      out.push(decode(cmd, whole.subarray(0, size)))
      return out
    }
    if (view.byteLength < 4) return out
    let cmd = (view[0] << 8) | view[1], size = (view[2] << 8) | view[3]
    if (cmd === DCMD.JUMBO && size === 8 && view.byteLength >= 10) {
      cmd = (view[8] << 8) | view[9]
      size = (view[5] << 16) | (view[6] << 8) | view[7]
      view = view.subarray(8)
    }
    if (size > view.byteLength) { this.pending = { cmd, size, parts: [view], have: view.byteLength }; return out }
    out.push(decode(cmd, view.subarray(0, size)))
    return out
  }
}

function decode(cmd: number, v: Uint8Array): DesktopCommand {
  if (cmd === DCMD.SCREEN && v.byteLength >= 8) return { cmd, width: (v[4] << 8) | v[5], height: (v[6] << 8) | v[7] }
  if (cmd === DCMD.TILE && v.byteLength > 8) return { cmd, x: (v[4] << 8) | v[5], y: (v[6] << 8) | v[7], image: v.subarray(8) }
  return { cmd, body: v.subarray(4) }
}

const u16 = (n: number) => [(n >> 8) & 255, n & 255]

/** JPEG at `quality` (1-100), full size, at most one frame per `frameMs`. */
export const compressionMsg = (quality = 50, frameMs = 100) => new Uint8Array([0, DCMD.COMPRESSION, 0, 10, 1, quality, ...u16(1024), ...u16(frameMs)])
export const unpauseMsg = () => new Uint8Array([0, DCMD.PAUSE, 0, 5, 0])
export const refreshMsg = () => new Uint8Array([0, DCMD.REFRESH, 0, 4])

/** Mouse buttons as the agent numbers them: the down flag; up is twice the down flag. */
export const BUTTON = { left: 0x02, right: 0x08, middle: 0x20 } as const
export type MouseAction = 'move' | 'down' | 'up' | 'wheel'

export function mouseMsg(action: MouseAction, x: number, y: number, button: keyof typeof BUTTON = 'left', delta = 0): Uint8Array {
  const X = Math.max(0, Math.min(65535, Math.round(x))), Y = Math.max(0, Math.min(65535, Math.round(y)))
  if (action === 'wheel') {
    const d = Math.max(-32768, Math.min(32767, Math.round(delta))) & 0xffff
    return new Uint8Array([0, DCMD.MOUSE, 0, 12, 0, 0, ...u16(X), ...u16(Y), ...u16(d)])
  }
  const flag = action === 'move' ? 0 : action === 'down' ? BUTTON[button] : (BUTTON[button] * 2) & 255
  return new Uint8Array([0, DCMD.MOUSE, 0, 10, 0, flag, ...u16(X), ...u16(Y)])
}

/** A key by Windows virtual-key code (what KeyboardEvent.keyCode carries); up = released. */
export const keyMsg = (up: boolean, keyCode: number) => new Uint8Array([0, DCMD.KEY, 0, 6, up ? 1 : 0, keyCode & 255])

/** A typed character the layout produced, sent as Unicode so the remote layout does not matter. */
export const unicodeMsg = (up: boolean, ch: number) => new Uint8Array([0, DCMD.KEYUNICODE, 0, 7, up ? 1 : 0, ...u16(ch)])

/** Where a pointer at (clientX, clientY) lands on the remote screen, for a canvas drawn into `rect` (object-fit: contain). */
export function screenPoint(clientX: number, clientY: number, rect: { left: number; top: number; width: number; height: number }, w: number, h: number): { x: number; y: number } | null {
  if (!w || !h || !rect.width || !rect.height) return null
  const scale = Math.min(rect.width / w, rect.height / h)
  const ox = rect.left + (rect.width - w * scale) / 2, oy = rect.top + (rect.height - h * scale) / 2
  const x = (clientX - ox) / scale, y = (clientY - oy) / scale
  if (x < 0 || y < 0 || x > w || y > h) return null
  return { x, y }
}
