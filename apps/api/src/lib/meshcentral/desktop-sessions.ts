// =============================================================================
//  MeshCentral desktop sessions — who may attach to what, and for how long.
//
//  Opening a desktop is two steps. POST /api/plugins/meshcentral/desktop/open (operator, audited) makes a session
//  here and returns its random id; the Deck then opens /ws/desktop/connect?id=… within CLAIM_MS. The socket is only
//  accepted from the same HyperProx sign-in that made it, only once, and the session starts view-only. Control is a
//  separate, audited step on the same session. Nothing here holds a MeshCentral credential.
// =============================================================================

import { randomBytes } from 'node:crypto'
import type { DesktopMode } from './desktop'

export interface DesktopOwner { sid: string; email: string }

export interface DesktopSession {
  id:        string
  owner:     DesktopOwner
  /** The MeshCentral connection (server id) the device belongs to. */
  server:    string
  deviceId:  string
  device:    string
  mode:      DesktopMode
  created:   number
  /** Set when the socket attached; a session is attached at most once. */
  attached:  number | null
  /** Told when the mode changes, so the socket can tell the Deck. */
  onMode?:   (mode: DesktopMode) => void
  /** Closes the socket and the relay. */
  close?:    (why: string) => void
}

/** How long the Deck has to attach after opening. */
export const CLAIM_MS = 30_000
/** Desktops one sign-in may have open at once. */
export const PER_USER_MAX = 3
/** The longest one session lasts, attached or not. */
export const MAX_SESSION_MS = 4 * 60 * 60_000
/** Control falls back to view after this long with no key press or mouse click (moves do not count). */
export const CONTROL_IDLE_MS = 15 * 60_000

const ID = /^[a-f0-9]{48}$/

export class DesktopSessions {
  private readonly all = new Map<string, DesktopSession>()
  constructor(private readonly now: () => number = Date.now) {}

  private sweep(): void {
    const t = this.now()
    for (const s of this.all.values()) {
      if ((s.attached === null && t - s.created > CLAIM_MS) || t - s.created > MAX_SESSION_MS) this.end(s.id, 'expired')
    }
  }

  /** Open count for one sign-in (unclaimed ones included, so a burst cannot get round the cap). */
  count(sid: string): number { this.sweep(); return [...this.all.values()].filter(s => s.owner.sid === sid).length }

  create(owner: DesktopOwner, deviceId: string, device: string, server = 'default'): DesktopSession | null {
    if (this.count(owner.sid) >= PER_USER_MAX) return null
    const s: DesktopSession = { id: randomBytes(24).toString('hex'), owner, server, deviceId, device, mode: 'view', created: this.now(), attached: null }
    this.all.set(s.id, s)
    return s
  }

  /** The session for a socket: the right id, the same sign-in, not attached before, not expired. Null otherwise. */
  claim(id: string, sid: string): DesktopSession | null {
    this.sweep()
    if (!ID.test(id)) return null
    const s = this.all.get(id)
    if (!s || s.owner.sid !== sid || s.attached !== null) return null
    s.attached = this.now()
    return s
  }

  /** Milliseconds left before the session reaches MAX_SESSION_MS (0 when it already has). */
  timeLeft(s: DesktopSession): number { return Math.max(0, s.created + MAX_SESSION_MS - this.now()) }

  /** The session if this sign-in owns it. */
  get(id: string, sid: string): DesktopSession | null {
    this.sweep()
    const s = ID.test(id) ? this.all.get(id) : undefined
    return s && s.owner.sid === sid ? s : null
  }

  setMode(id: string, sid: string, mode: DesktopMode): DesktopSession | null {
    const s = this.get(id, sid)
    if (!s || s.attached === null) return null
    if (s.mode !== mode) { s.mode = mode; s.onMode?.(mode) }
    return s
  }

  end(id: string, why: string): DesktopSession | null {
    const s = this.all.get(id)
    if (!s) return null
    this.all.delete(id)
    try { s.close?.(why) } catch { /* already closed */ }
    return s
  }

  /** Every session of a sign-in (sign-out). */
  endFor(sid: string, why: string): number {
    let n = 0
    for (const s of [...this.all.values()]) if (s.owner.sid === sid) { this.end(s.id, why); n++ }
    return n
  }
}

export const desktopSessions = new DesktopSessions()
