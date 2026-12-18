// =============================================================================
//  RFB (VNC) for the relayed Proxmox console: both handshakes, and the filter on what the browser sends.
//
//  HyperProx's API sits between noVNC in the browser and Proxmox's console:
//    * Towards Proxmox it is the VNC client. It completes Proxmox's handshake itself, answering VNC authentication
//      with the one-time password vncproxy handed it, so that password never leaves the API.
//    * Towards the browser it is the VNC server, offering only "no authentication": the HyperProx session, its role
//      and the one-time console session id are the gate.
//  After that the bytes are relayed, except that every message from the browser is parsed and only what the
//  session's mode allows is passed on: a viewer cannot type or click, and power commands (xvp) never pass.
// =============================================================================

import { vncAuthResponse } from './des'

export type ConsoleMode = 'view' | 'control'

/** Bytes arriving from one side, read in exact amounts. */
export class ByteQueue {
  private buf: Buffer = Buffer.alloc(0)
  private waiter: { n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void } | null = null
  private failed: Error | null = null

  push(data: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : Buffer.from(data)
    this.wake()
  }

  fail(e: Error): void { this.failed = e; if (this.waiter) { const w = this.waiter; this.waiter = null; w.reject(e) } }

  /** Everything not read yet (handed over once the handshake is done). */
  rest(): Buffer { const b = this.buf; this.buf = Buffer.alloc(0); return b }

  read(n: number): Promise<Buffer> {
    if (this.failed) return Promise.reject(this.failed)
    return new Promise((resolve, reject) => { this.waiter = { n, resolve, reject }; this.wake() })
  }

  private wake(): void {
    const w = this.waiter
    if (!w || this.buf.length < w.n) return
    this.waiter = null
    const out = this.buf.subarray(0, w.n)
    this.buf = this.buf.subarray(w.n)
    w.resolve(Buffer.from(out))
  }
}

export class RfbError extends Error { constructor(message: string) { super(message); this.name = 'RfbError' } }

const VERSION = /^RFB (\d{3})\.(\d{3})\n$/

async function reason(q: ByteQueue): Promise<string> {
  const n = (await q.read(4)).readUInt32BE(0)
  return n > 0 && n < 1024 ? (await q.read(n)).toString('utf8').replace(/[\u0000-\u001f]/g, ' ') : ''
}

/**
 * Proxmox's side: be the VNC client up to (not including) ClientInit. `password` answers VNC authentication.
 * Throws RfbError with a plain reason when Proxmox refuses.
 */
export async function clientHandshake(q: ByteQueue, send: (b: Buffer) => void, password: string): Promise<void> {
  const v = VERSION.exec((await q.read(12)).toString('latin1'))
  if (!v) throw new RfbError('The console did not answer as a VNC server.')
  const minor = Number(v[1]) > 3 ? 8 : Math.min(Number(v[2]), 8)
  const use = minor >= 8 ? 8 : minor >= 7 ? 7 : 3
  send(Buffer.from(`RFB 003.00${use}\n`, 'latin1'))
  let type: number
  if (use === 3) {
    type = (await q.read(4)).readUInt32BE(0)
    if (type === 0) throw new RfbError(`The console refused the connection${await reason(q).then(r => r ? `: ${r}` : '')}.`)
  } else {
    const n = (await q.read(1))[0]
    if (n === 0) throw new RfbError(`The console refused the connection${await reason(q).then(r => r ? `: ${r}` : '')}.`)
    const types = [...await q.read(n)]
    type = types.includes(1) ? 1 : types.includes(2) ? 2 : 0
    if (!type) throw new RfbError('The console asked for a kind of sign-in HyperProx does not speak.')
    send(Buffer.from([type]))
  }
  if (type === 2) send(vncAuthResponse(await q.read(16), password))
  else if (type !== 1) throw new RfbError('The console asked for a kind of sign-in HyperProx does not speak.')
  if (type === 2 || use === 8) {
    const ok = (await q.read(4)).readUInt32BE(0)
    if (ok !== 0) throw new RfbError(`The console refused HyperProx's one-time password${use === 8 ? await reason(q).then(r => r ? ` (${r})` : '') : ''}.`)
  }
}

/**
 * The browser's side: be the VNC server, offer no authentication, and read the client's ClientInit. Returns any
 * bytes the browser already sent after it.
 */
export async function serverHandshake(q: ByteQueue, send: (b: Buffer) => void): Promise<Buffer> {
  send(Buffer.from('RFB 003.008\n', 'latin1'))
  const v = VERSION.exec((await q.read(12)).toString('latin1'))
  if (!v) throw new RfbError('The browser did not answer as a VNC client.')
  const minor = Number(v[2])
  if (minor < 7) send(Buffer.from([0, 0, 0, 1]))
  else {
    send(Buffer.from([1, 1]))
    if ((await q.read(1))[0] !== 1) throw new RfbError('The browser chose a sign-in HyperProx did not offer.')
    if (minor >= 8) send(Buffer.from([0, 0, 0, 0]))
  }
  await q.read(1)   // ClientInit: the shared flag. HyperProx always asks Proxmox to share, so no one else is pushed off.
  return q.rest()
}

/** Kinds of browser message. */
const MSG = { SET_PIXEL_FORMAT: 0, SET_ENCODINGS: 2, UPDATE_REQUEST: 3, KEY: 4, POINTER: 5, CUT_TEXT: 6, CONT_UPDATES: 150, FENCE: 248, XVP: 250, SET_DESKTOP_SIZE: 251, QEMU: 255 } as const

/**
 * Splits what the browser sends into whole RFB client messages and keeps the ones `mode` allows. A message type it
 * does not know, or one claiming to be absurdly long, ends the session: the stream cannot be re-synchronised.
 */
export class InputFilter {
  private buf: Buffer = Buffer.alloc(0)

  /** The bytes to forward (null for none), whether any of it was input, or an error that must close the session. */
  push(data: Buffer, mode: ConsoleMode): { forward: Buffer | null; input: boolean; error?: string } {
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : Buffer.from(data)
    const keep: Buffer[] = []
    let input = false
    for (;;) {
      const len = messageLength(this.buf)
      if (len === null) break
      if (len < 0) { this.buf = Buffer.alloc(0); return { forward: keep.length ? Buffer.concat(keep) : null, input, error: 'The browser sent something the console does not take.' } }
      const one = this.buf.subarray(0, len)
      this.buf = this.buf.subarray(len)
      const t = one[0]
      const isInput = t === MSG.KEY || t === MSG.POINTER || t === MSG.CUT_TEXT || t === MSG.SET_DESKTOP_SIZE || (t === MSG.QEMU && one[1] === 0)
      if (t === MSG.XVP) continue                       // power off / reboot / reset of the guest: never through the console
      if (isInput) { if (mode !== 'control') continue; input = true }
      keep.push(Buffer.from(one))
    }
    if (this.buf.length > 1 << 20) return { forward: null, input, error: 'The browser sent a message that is too large.' }
    return { forward: keep.length ? Buffer.concat(keep) : null, input }
  }
}

/** Length of the first message in `b`; null when more bytes are needed; -1 when it is not a message HyperProx knows. */
export function messageLength(b: Buffer): number | null {
  if (b.length < 1) return null
  const need = (n: number) => (b.length >= n ? n : null)
  switch (b[0]) {
    case MSG.SET_PIXEL_FORMAT: return need(20)
    case MSG.SET_ENCODINGS: { if (b.length < 4) return null; return need(4 + 4 * b.readUInt16BE(2)) }
    case MSG.UPDATE_REQUEST: return need(10)
    case MSG.KEY: return need(8)
    case MSG.POINTER: return need(6)
    case MSG.CUT_TEXT: {
      if (b.length < 8) return null
      const n = Math.abs(b.readInt32BE(4))
      return n > 1 << 20 ? -1 : need(8 + n)
    }
    case MSG.CONT_UPDATES: return need(10)
    case MSG.FENCE: { if (b.length < 9) return null; return need(9 + b[8]) }
    case MSG.XVP: return need(4)
    case MSG.SET_DESKTOP_SIZE: { if (b.length < 7) return null; return need(8 + 16 * b[6]) }
    case MSG.QEMU: {
      if (b.length < 2) return null
      if (b[1] === 0) return need(12)                  // extended key event
      if (b[1] === 1) { if (b.length < 4) return null; return need(b.readUInt16BE(2) === 2 ? 10 : 4) }   // audio
      return -1
    }
    default: return -1
  }
}
