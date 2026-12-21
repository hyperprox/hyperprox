// =============================================================================
//  MeshCentral — a small WebSocket client for the server side of a desktop session.
//
//  Server to server only: HyperProx's API opens MeshCentral's control channel and its relay with this; the browser
//  never talks to MeshCentral. Frames are written masked (we are the client) and read with the same parser the fleet
//  reader uses. Text and binary messages are delivered whole (fragments joined), pings are answered, and a message
//  over the size cap closes the socket rather than growing without bound.
// =============================================================================

import http from 'node:http'
import https from 'node:https'
import type { Duplex } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { parseFrame } from '../app-updates/net'

/** A frame as a client must send it: FIN set, masked, any length. */
export function encodeFrame(opcode: number, data: Buffer | string): Buffer {
  const body = typeof data === 'string' ? Buffer.from(data) : data
  const n = body.length
  const head = n < 126 ? Buffer.from([0x80 | opcode, 0x80 | n])
    : n < 65536 ? Buffer.from([0x80 | opcode, 0x80 | 126, n >> 8, n & 255])
    : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | opcode; b[1] = 0x80 | 127; b.writeBigUInt64BE(BigInt(n), 2); return b })()
  const mask = randomBytes(4)
  const m = Buffer.from(body)
  for (let i = 0; i < m.length; i++) m[i] ^= mask[i & 3]
  return Buffer.concat([head, mask, m])
}

export interface MeshSocketHandlers {
  onText?:   (text: string) => void
  onBinary?: (data: Buffer) => void
  onClose?:  (why: string) => void
}

export interface MeshSocket {
  sendText(text: string): void
  sendBinary(data: Buffer): void
  close(): void
  readonly closed: boolean
}

export class MeshSocketError extends Error {
  constructor(readonly kind: 'unreachable' | 'auth' | 'protocol', message: string) { super(message); this.name = 'MeshSocketError' }
}

const MAX_MESSAGE = 16 * 1024 * 1024

/**
 * Open a WebSocket to `url` (http/https; the path and query are MeshCentral's). Resolves once upgraded. Extra headers
 * carry the login (x-meshauth); nothing secret is ever put in an error message.
 */
export function openMeshSocket(url: URL, headers: Record<string, string>, h: MeshSocketHandlers, opts: { insecureTLS?: boolean; timeoutMs?: number; agent?: https.Agent } = {}): Promise<MeshSocket> {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:'
    if (!secure && url.protocol !== 'http:') return reject(new MeshSocketError('unreachable', 'The MeshCentral address must start with https:// or http://.'))
    let settled = false
    const timer = setTimeout(() => fail(new MeshSocketError('unreachable', 'MeshCentral did not answer in time.')), opts.timeoutMs ?? 20_000)
    const fail = (e: MeshSocketError) => { if (settled) return; settled = true; clearTimeout(timer); try { req.destroy() } catch { /* gone */ } reject(e) }
    const req = (secure ? https : http).request(url, {
      headers: {
        ...headers,
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'), 'User-Agent': 'HyperProx',
      },
      // A caller's agent (Proxmox: the pinned certificate) decides trust; otherwise the self-signed toggle does.
      ...(opts.agent ? { agent: opts.agent } : secure ? { rejectUnauthorized: !opts.insecureTLS } : {}),
    })
    req.on('response', res => {
      res.resume()
      const s = res.statusCode ?? 0
      fail(s === 401 || s === 403 ? new MeshSocketError('auth', 'The server refused the login.') : new MeshSocketError('protocol', `The server answered HTTP ${s}.`))
    })
    req.on('error', (e: any) => {
      const m = `${e?.code ?? ''} ${e?.message ?? ''}`
      if (e?.code === 'cert_changed') return fail(new MeshSocketError('unreachable', 'MeshCentral\'s certificate changed: it is not the one you trusted, so HyperProx sent it nothing.'))
      fail(new MeshSocketError('unreachable', /CERT|SELF_SIGNED|certificate/i.test(m) ? 'MeshCentral uses a certificate HyperProx does not trust.' : 'MeshCentral could not be reached.'))
    })
    req.on('upgrade', (_res, socket: Duplex, head: Buffer) => {
      if (settled) { socket.destroy(); return }
      settled = true; clearTimeout(timer)
      let buf: Buffer = Buffer.from(head)
      let frag: Buffer[] = [], fragOp = 0, fragLen = 0
      let closed = false
      const end = (why: string) => {
        if (closed) return
        closed = true
        try { socket.write(encodeFrame(0x8, Buffer.from([0x03, 0xe8]))) } catch { /* gone */ }
        try { socket.destroy() } catch { /* gone */ }
        h.onClose?.(why)
      }
      const take = () => {
        for (;;) {
          if (closed) return
          const f = parseFrame(buf)
          if (!f) return
          buf = buf.subarray(f.length)
          if (f.opcode === 0x8) return end('closed by MeshCentral')
          if (f.opcode === 0x9) { socket.write(encodeFrame(0xA, f.payload)); continue }
          if (f.opcode === 0xA) continue
          if (f.opcode === 0x1 || f.opcode === 0x2) { frag = [f.payload]; fragOp = f.opcode; fragLen = f.payload.length }
          else if (f.opcode === 0x0) { frag.push(f.payload); fragLen += f.payload.length }
          else continue
          if (fragLen > MAX_MESSAGE) return end('message too large')
          if (f.fin) {
            const whole = frag.length === 1 ? frag[0] : Buffer.concat(frag)
            frag = []; fragLen = 0
            if (fragOp === 0x1) h.onText?.(whole.toString('utf8')); else h.onBinary?.(whole)
          }
        }
      }
      socket.on('data', (d: Buffer) => { buf = buf.length ? Buffer.concat([buf, d]) : d; take() })
      socket.on('close', () => end('connection closed'))
      socket.on('error', () => end('connection dropped'))
      resolve({
        sendText: t => { if (!closed) socket.write(encodeFrame(0x1, t)) },
        sendBinary: b => { if (!closed) socket.write(encodeFrame(0x2, b)) },
        close: () => end('closed by HyperProx'),
        get closed() { return closed },
      })
      if (buf.length) setImmediate(take)
    })
    req.end()
  })
}
