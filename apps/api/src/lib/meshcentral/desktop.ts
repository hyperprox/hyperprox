// =============================================================================
//  MeshCentral — one remote-desktop session, relayed through HyperProx's API.
//
//  How a session opens (all server side; the browser only ever sees HyperProx):
//    1. Log in on the control channel (/control.ashx, x-meshauth header) with the vault login.
//    2. Ask for a relay cookie ({action:'authcookie'}). It is fresh for this session, short-lived, never stored and
//       never sent to the browser.
//    3. Open the relay (/meshrelay.ashx?browser=1&p=2&nodeid=…&id=<random>&auth=<cookie>), then tell the agent on the
//       control channel to join the same relay id ({action:'msg',type:'tunnel'}, with the rauth cookie).
//    4. When the relay says the agent joined ('c' or 'cr'), send the protocol number (2 = desktop).
//  From then on desktop frames flow to the browser as they arrive, and what the browser sends goes through
//  `filterInput`, which lets only the commands the session's mode allows reach the machine.
// =============================================================================

import { randomBytes } from 'node:crypto'
import { openMeshSocket, MeshSocketError, type MeshSocket } from './socket'
import { fleetUrl, pinnedAgent, type FleetConn } from './fleet'

export type DesktopMode = 'view' | 'control'

/** Desktop commands (MeshCentral agent-desktop protocol): u16 command, u16 total size, then the body. */
export const CMD = {
  KEY: 1, MOUSE: 2, TILE: 3, COMPRESSION: 5, REFRESH: 6, SCREEN: 7, PAUSE: 8, CTRLALTDEL: 10,
  GETDISPLAYS: 11, SETDISPLAY: 12, INITTOUCH: 14, TOUCH: 15, KEYUNICODE: 85, INPUTLOCK: 87, JUMBO: 27,
} as const

/** What a viewer may always send: picture settings, refresh, pause, display choice, and asking (not setting) the input lock. */
const VIEW_SAFE = new Set<number>([CMD.COMPRESSION, CMD.REFRESH, CMD.PAUSE, CMD.GETDISPLAYS, CMD.SETDISPLAY, CMD.INITTOUCH])
/** What control adds: keys and the mouse. Ctrl-Alt-Del, touch, and locking the person at the machine out are never relayed. */
const CONTROL_ONLY = new Set<number>([CMD.KEY, CMD.MOUSE, CMD.KEYUNICODE])

/**
 * The commands of one browser message that `mode` allows, re-joined; null when none are. A message is a run of
 * commands; one that is malformed (shorter than its header, or claiming more bytes than are left) drops the rest.
 */
export function filterInput(data: Buffer, mode: DesktopMode): Buffer | null {
  const keep: Buffer[] = []
  let off = 0
  while (off + 4 <= data.length) {
    const cmd = data.readUInt16BE(off), size = data.readUInt16BE(off + 2)
    if (size < 4 || off + size > data.length) break
    const one = data.subarray(off, off + size)
    off += size
    if (VIEW_SAFE.has(cmd)) keep.push(one)
    else if (cmd === CMD.INPUTLOCK && size === 5 && one[4] === 2) keep.push(one)
    else if (mode === 'control' && CONTROL_ONLY.has(cmd)) keep.push(one)
  }
  return keep.length ? Buffer.concat(keep) : null
}

/**
 * True when a browser message carries a key press or a mouse click: what keeps control from being released when idle.
 * A mouse move or a wheel turn alone does not count, so a pointer resting on the pane cannot hold control open.
 */
export function hasInput(data: Buffer): boolean {
  let off = 0
  while (off + 4 <= data.length) {
    const cmd = data.readUInt16BE(off), size = data.readUInt16BE(off + 2)
    if (size < 4 || off + size > data.length) return false
    if (cmd === CMD.KEY || cmd === CMD.KEYUNICODE) return true
    // Mouse: [cmd, size, 0, button flags, x, y]; flags are 0 for a move, and size 12 is the wheel.
    if (cmd === CMD.MOUSE && size === 10 && data[off + 5] !== 0) return true
    off += size
  }
  return false
}

/** The browser's Origin is this app's own address (as the proxy saw it asked for); anything else is refused. */
export function sameOrigin(headers: Record<string, string | string[] | undefined>): boolean {
  const first = (v: string | string[] | undefined) => String(Array.isArray(v) ? v[0] : v ?? '').split(',')[0].trim().toLowerCase()
  const origin = first(headers.origin)
  const host = first(headers['x-forwarded-host']) || first(headers.host)
  if (!origin || !host) return false
  try {
    const u = new URL(origin)
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.host.toLowerCase() === host
  } catch { return false }
}

export class DesktopError extends Error {
  constructor(readonly kind: 'unreachable' | 'auth' | 'offline' | 'denied' | 'protocol', message: string) { super(message); this.name = 'DesktopError' }
}

export interface DesktopRelay {
  /** Send one browser message to the machine; it is filtered for `mode` first. Returns false if nothing was allowed. */
  send(data: Buffer, mode: DesktopMode): boolean
  close(): void
}

export interface DesktopHandlers {
  /** Desktop data from the machine, unchanged (the browser joins commands split across messages). */
  onData: (data: Buffer) => void
  onClose: (why: string) => void
  /** A status line from the agent ("Waiting for user to grant access...", "Denied"), cleaned. */
  onNotice?: (text: string) => void
}

/** The agent's console message in a relay control frame, as one short clean line; null for anything else. */
export function agentNotice(text: string): string | null {
  let m: any
  try { m = JSON.parse(text) } catch { return null }
  if (m?.ctrlChannel !== '102938' || m?.type !== 'console' || typeof m.msg !== 'string') return null
  const t = m.msg.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
  return t || null
}

const NODE_ID = /^node\/[A-Za-z0-9._-]{0,64}\/[A-Za-z0-9@$_-]{8,128}$/

const authHeader = (c: FleetConn) => `${Buffer.from(c.user).toString('base64')},${Buffer.from(c.pass).toString('base64')}`

/** The relay address for a session id: MeshCentral's own path under the configured address. */
export function relayUrl(base: string, nodeId: string, tunnelId: string, cookie: string): URL {
  const u = fleetUrl(base)
  u.pathname = u.pathname.replace(/control\.ashx$/, 'meshrelay.ashx')
  u.search = new URLSearchParams({ browser: '1', p: '2', nodeid: nodeId, id: tunnelId, auth: cookie }).toString()
  return u
}

/** Open a desktop session to `nodeId`. Resolves once the agent has joined and the desktop protocol is selected. */
export async function openDesktop(c: FleetConn, nodeId: string, h: DesktopHandlers, opts: { timeoutMs?: number } = {}): Promise<DesktopRelay> {
  if (!NODE_ID.test(nodeId)) throw new DesktopError('protocol', 'That is not a MeshCentral device id.')
  const timeoutMs = opts.timeoutMs ?? 25_000
  let control: MeshSocket | null = null
  let relay: MeshSocket | null = null
  let joined = false
  let ended = false
  const end = (why: string) => {
    if (ended) return
    ended = true
    try { relay?.close() } catch { /* gone */ }
    try { control?.close() } catch { /* gone */ }
    if (joined) h.onClose(why)
  }

  const wrap = (e: unknown): DesktopError => e instanceof DesktopError ? e
    : e instanceof MeshSocketError ? new DesktopError(e.kind === 'auth' ? 'auth' : e.kind === 'unreachable' ? 'unreachable' : 'protocol', e.kind === 'auth' ? 'MeshCentral refused the login HyperProx holds for it.' : e.message)
    : new DesktopError('protocol', 'MeshCentral did not answer as expected.')

  try {
    // 1-2. Control channel: wait for serverinfo, ask for the relay cookies.
    const cookies = await new Promise<{ cookie: string; rcookie: string }>((resolve, reject) => {
      const t = setTimeout(() => reject(new DesktopError('unreachable', 'MeshCentral did not hand out a session in time.')), timeoutMs)
      openMeshSocket(fleetUrl(c.url), { 'x-meshauth': authHeader(c) }, {
        onText: text => {
          let m: any
          try { m = JSON.parse(text) } catch { return }
          if (m?.action === 'close' || m?.action === 'noauth') { clearTimeout(t); reject(new DesktopError('auth', 'MeshCentral refused the login HyperProx holds for it.')) }
          else if (m?.action === 'serverinfo') control!.sendText(JSON.stringify({ action: 'authcookie' }))
          else if (m?.action === 'authcookie' && typeof m.cookie === 'string' && typeof m.rcookie === 'string') { clearTimeout(t); resolve({ cookie: m.cookie, rcookie: m.rcookie }) }
        },
        onClose: why => { clearTimeout(t); reject(new DesktopError('protocol', `MeshCentral closed the control channel (${why}).`)); end(why) },
      }, { insecureTLS: c.insecureTLS, agent: pinnedAgent(c), timeoutMs }).then(s => { control = s }, e => { clearTimeout(t); reject(e) })
    })

    // 3-4. Relay, then the tunnel request; wait for the agent to join.
    const tunnelId = randomBytes(12).toString('hex')
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new DesktopError('offline', 'The machine did not answer. Its agent may be offline or busy.')), timeoutMs)
      openMeshSocket(relayUrl(c.url, nodeId, tunnelId, cookies.cookie), {}, {
        onText: text => {
          if (!joined && (text === 'c' || text === 'cr')) {
            joined = true; clearTimeout(t)
            relay!.sendText('2')
            resolve()
            return
          }
          // Control-channel messages inside the relay: answer pings; pass on only the agent's own status lines (such as
          // waiting for the person at the screen to allow the session), as plain text. Nothing else reaches the browser.
          if (text.includes('"ping"')) { relay?.sendText('{"ctrlChannel":"102938","type":"pong"}'); return }
          if (joined && h.onNotice) { const n = agentNotice(text); if (n) h.onNotice(n) }
        },
        onBinary: data => { if (joined) h.onData(data) },
        onClose: why => { clearTimeout(t); if (!joined) reject(new DesktopError('offline', 'MeshCentral closed the session before the machine joined.')); end(why) },
      }, { insecureTLS: c.insecureTLS, agent: pinnedAgent(c), timeoutMs }).then(s => {
        relay = s
        control!.sendText(JSON.stringify({
          action: 'msg', type: 'tunnel', nodeid: nodeId, usage: 2,
          value: `*/meshrelay.ashx?p=2&nodeid=${encodeURIComponent(nodeId)}&id=${tunnelId}&rauth=${cookies.rcookie}`,
        }))
      }, e => { clearTimeout(t); reject(e) })
    })
  } catch (e) {
    end('failed to open')
    throw wrap(e)
  }

  return {
    send(data, mode) {
      const ok = filterInput(data, mode)
      if (!ok || !relay || relay.closed) return false
      relay.sendBinary(ok)
      return true
    },
    close() { end('closed by HyperProx') },
  }
}
