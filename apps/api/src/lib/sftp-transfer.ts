// =============================================================================
//  HyperProx — fast SFTP transfers for the Deck
//
//  ssh2's own createReadStream and createWriteStream keep one request on the wire at a time: each piece waits a full
//  round trip before the next is asked for, so a download over a 20 ms link tops out at a few MB/s whatever the line
//  can carry. These streams keep many requests outstanding at once (as OpenSSH's own `sftp` does), deliver the bytes in
//  order, and still respect backpressure: nothing new is asked for while the reader (the browser) is behind, so memory
//  stays at about DEPTH x CHUNK per transfer however large the file is.
//
//  An SFTP object without open/read/write/close (an in-memory one in a test) gets its own plain streams instead.
// =============================================================================

import { Readable, Writable } from 'node:stream'

/**
 * Bytes asked for in one request. 32 KiB, so one reply fits one SSH channel packet: bigger replies are put back
 * together across packets in ssh2, and measured 2.5x slower (64 KiB: ~10 MB/s; 32 KiB: ~24 MB/s at 40 ms).
 */
export const XFER_CHUNK = 32 * 1024
/** Requests kept outstanding at once: 64 x 32 KiB = 2 MiB in flight, the SSH channel's whole window. */
export const XFER_DEPTH = 64

type Cb = (err?: Error | null) => void

/** The largest piece the server takes in one request, as ssh2 worked it out (it splits bigger ones one after another). */
function chunkFor(sftp: any, which: '_maxReadLen' | '_maxWriteLen', want: number): number {
  const max = Number(sftp?.[which])
  return Number.isFinite(max) && max > 0 ? Math.min(want, max) : want
}

function closeQuietly(sftp: any, h: Buffer | null): void {
  // Not waited for: a dead connection may never answer.
  if (h) { try { sftp.close(h, () => undefined) } catch { /* the connection is gone */ } }
}

interface Slot { off: number; len: number; buf: Buffer; got: number; done: boolean; eof: boolean }

class PipelinedRead extends Readable {
  private handle: Buffer | null = null
  private next: number
  private readonly last: number // inclusive; Infinity reads to the end of the file
  private readonly slots: Slot[] = []
  private readonly chunk: number
  private wanting = false
  private eofSeen = false
  private ended = false

  constructor(private readonly sftp: any, private readonly path: string, start: number, end: number | undefined, private readonly depth: number, chunk: number) {
    super({ highWaterMark: chunk * 4 })
    this.next = start
    this.last = end ?? Infinity
    this.chunk = chunkFor(sftp, '_maxReadLen', chunk)
  }

  override _construct(cb: Cb): void {
    this.sftp.open(this.path, 'r', (err: Error | null, handle: Buffer) => {
      if (err) return cb(err)
      this.handle = handle
      cb()
    })
  }

  override _read(): void {
    this.wanting = true
    this.pump()
  }

  /** Ask for more while there is room and the reader wants it, then hand over whatever has arrived, in order. */
  private pump(): void {
    if (this.destroyed || this.ended || !this.handle) return
    while (this.wanting && !this.eofSeen && this.slots.length < this.depth && this.next <= this.last) {
      const len = Math.min(this.chunk, this.last - this.next + 1)
      const slot: Slot = { off: this.next, len, buf: Buffer.allocUnsafe(len), got: 0, done: false, eof: false }
      this.next += len
      this.slots.push(slot)
      this.ask(slot)
    }
    while (this.slots.length && this.slots[0].done) {
      const s = this.slots.shift()!
      if (s.got > 0 && !this.push(s.got === s.len ? s.buf : s.buf.subarray(0, s.got))) this.wanting = false
      if (s.eof) { this.slots.length = 0; break } // the file ended here: anything asked for after it is moot
    }
    if (!this.slots.length && (this.eofSeen || this.next > this.last)) {
      this.ended = true
      this.push(null)
      const h = this.handle
      this.handle = null
      closeQuietly(this.sftp, h)
    }
  }

  /** One request for what the slot still lacks. A short answer that is not the end of the file asks again for the rest. */
  private ask(slot: Slot): void {
    this.sftp.read(this.handle, slot.buf, slot.got, slot.len - slot.got, slot.off + slot.got, (err: Error | null, n: number) => {
      if (this.destroyed || this.ended) return
      if (err) { this.destroy(err); return }
      if (!n) { slot.eof = true; slot.done = true; this.eofSeen = true }
      else if ((slot.got += n) >= slot.len) slot.done = true
      else return this.ask(slot)
      this.pump()
    })
  }

  override _destroy(err: Error | null, cb: Cb): void {
    const h = this.handle
    this.handle = null
    closeQuietly(this.sftp, h)
    cb(err)
  }
}

class PipelinedWrite extends Writable {
  private handle: Buffer | null = null
  private pos = 0
  private inflight = 0
  private pending: Buffer[] = []
  private pendingLen = 0
  private failed: Error | null = null
  /** A write waiting for room (fewer than DEPTH requests out). */
  private roomWaiter: Cb | null = null
  /** The end waiting for every request to be answered. */
  private drainWaiter: Cb | null = null
  private readonly chunk: number

  constructor(private readonly sftp: any, private readonly path: string, private readonly opts: { flags?: string; mode?: number }, private readonly depth: number, chunk: number) {
    super({ highWaterMark: chunk })
    this.chunk = chunkFor(sftp, '_maxWriteLen', chunk)
  }

  override _construct(cb: Cb): void {
    this.sftp.open(this.path, this.opts.flags ?? 'w', this.opts.mode === undefined ? {} : { mode: this.opts.mode }, (err: Error | null, handle: Buffer) => {
      if (err) return cb(err)
      this.handle = handle
      cb()
    })
  }

  private take(n: number): Buffer {
    const all = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending, this.pendingLen)
    const out = all.subarray(0, n), rest = all.subarray(n)
    this.pending = rest.length ? [rest] : []
    this.pendingLen = rest.length
    return out
  }

  private issue(buf: Buffer): void {
    const at = this.pos
    this.pos += buf.length
    this.inflight++
    this.sftp.write(this.handle, buf, 0, buf.length, at, (err?: Error | null) => {
      this.inflight--
      if (err && !this.failed) this.failed = err
      const room = this.roomWaiter
      if (room && (this.failed || this.inflight < this.depth)) { this.roomWaiter = null; room(this.failed) }
      const drain = this.drainWaiter
      if (drain && (this.failed || !this.inflight)) { this.drainWaiter = null; drain() }
    })
  }

  override _write(data: Buffer, _enc: BufferEncoding, cb: Cb): void {
    if (this.failed) return cb(this.failed)
    this.pending.push(data)
    this.pendingLen += data.length
    while (this.pendingLen >= this.chunk) this.issue(this.take(this.chunk))
    if (this.inflight < this.depth) return cb()
    this.roomWaiter = cb
  }

  override _final(cb: Cb): void {
    if (this.pendingLen && !this.failed) this.issue(this.take(this.pendingLen))
    const finish = () => {
      if (this.failed) return cb(this.failed)
      const h = this.handle
      this.handle = null
      this.sftp.close(h, (err?: Error | null) => cb(err ?? null))
    }
    if (!this.inflight || this.failed) return finish()
    this.drainWaiter = finish
  }

  override _destroy(err: Error | null, cb: Cb): void {
    const h = this.handle
    this.handle = null
    closeQuietly(this.sftp, h)
    cb(err)
  }
}

const canPipeline = (sftp: any, op: 'read' | 'write') => typeof sftp?.open === 'function' && typeof sftp?.[op] === 'function' && typeof sftp?.close === 'function'

/** Bytes `start`..`end` (inclusive; to the end of the file when left out) of a remote file, with many reads in flight. */
export function sftpReadStream(sftp: any, path: string, opts: { start?: number; end?: number } = {}, depth = XFER_DEPTH, chunk = XFER_CHUNK): Readable {
  if (!canPipeline(sftp, 'read')) return sftp.createReadStream(path, opts)
  return new PipelinedRead(sftp, path, opts.start ?? 0, opts.end, depth, chunk)
}

/** A remote file written with many writes in flight. `flags` as fs.open ('wx': fail if it exists). */
export function sftpWriteStream(sftp: any, path: string, opts: { flags?: string; mode?: number } = {}, depth = XFER_DEPTH, chunk = XFER_CHUNK): Writable {
  if (!canPipeline(sftp, 'write')) return sftp.createWriteStream(path, opts)
  return new PipelinedWrite(sftp, path, opts, depth, chunk)
}
