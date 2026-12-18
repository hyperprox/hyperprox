// Deck file transfers: many SFTP requests in flight, bytes still in order, short answers completed, backpressure kept,
// errors passed on, and a plain stream for an SFTP object that cannot do it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { randomBytes } from 'node:crypto'
import { sftpReadStream, sftpWriteStream } from '../src/lib/sftp-transfer'

/** An SFTP over one buffer that answers out of order, sometimes short, and counts what is outstanding. */
function fakeSftp(data: Buffer, opts: { shortEvery?: number; failAt?: number } = {}) {
  let out = 0, peak = 0, reads = 0, closed = 0, written = Buffer.alloc(0)
  const later = (fn: () => void) => setTimeout(fn, Math.floor(Math.random() * 3))
  const sftp: any = {
    open: (_p: string, _f: string, a: any, b?: any) => { const cb = b ?? a; later(() => cb(null, Buffer.from('h'))) },
    close: (_h: Buffer, cb: any) => { closed++; later(() => cb()) },
    read: (_h: Buffer, buf: Buffer, off: number, len: number, pos: number, cb: any) => {
      out++; peak = Math.max(peak, out); reads++
      const short = !!opts.shortEvery && reads % opts.shortEvery === 0
      later(() => {
        out--
        if (opts.failAt !== undefined && pos >= opts.failAt) return cb(Object.assign(new Error('failure'), { code: 4 }))
        let n = Math.max(0, Math.min(len, data.length - pos))
        if (short && n > 1) n = Math.floor(n / 2)
        if (n) data.copy(buf, off, pos, pos + n)
        cb(null, n, buf, pos)
      })
    },
    write: (_h: Buffer, buf: Buffer, off: number, len: number, pos: number, cb: any) => {
      out++; peak = Math.max(peak, out)
      const copy = Buffer.from(buf.subarray(off, off + len))
      later(() => {
        out--
        if (opts.failAt !== undefined && pos >= opts.failAt) return cb(Object.assign(new Error('failure'), { code: 4 }))
        if (written.length < pos + len) { const b = Buffer.alloc(pos + len); written.copy(b); written = b }
        copy.copy(written, pos)
        cb(null)
      })
    },
  }
  return { sftp, peak: () => peak, outstanding: () => out, closed: () => closed, written: () => written }
}

const collect = async (r: Readable) => { const parts: Buffer[] = []; for await (const c of r) parts.push(c as Buffer); return Buffer.concat(parts) }

test('a download keeps many reads in flight and delivers the bytes in order, short answers included', async () => {
  const data = randomBytes(1_000_003)
  const f = fakeSftp(data, { shortEvery: 7 })
  const got = await collect(sftpReadStream(f.sftp, '/f', {}, 16, 4096))
  assert.equal(Buffer.compare(got, data), 0)
  assert.ok(f.peak() > 4, `peak ${f.peak()}`)
  assert.ok(f.peak() <= 16, `peak ${f.peak()}`)
})

test('a byte range reads exactly that range', async () => {
  const data = randomBytes(300_000)
  const f = fakeSftp(data)
  const got = await collect(sftpReadStream(f.sftp, '/f', { start: 12_345, end: 200_000 }, 8, 4096))
  assert.equal(Buffer.compare(got, data.subarray(12_345, 200_001)), 0)
})

test('a file shorter than asked for ends where it ends', async () => {
  const data = randomBytes(10_000)
  const f = fakeSftp(data)
  const got = await collect(sftpReadStream(f.sftp, '/f', { start: 0, end: 99_999 }, 8, 1024))
  assert.equal(Buffer.compare(got, data), 0)
})

test('a slow reader stops new reads: nothing piles up', async () => {
  const data = randomBytes(4_000_000)
  const f = fakeSftp(data)
  const r = sftpReadStream(f.sftp, '/f', {}, 8, 4096)
  r.pause()
  r.read(0)
  await new Promise(res => setTimeout(res, 150))
  assert.equal(f.outstanding(), 0)
  assert.ok(r.readableLength <= 4096 * 4 + 8 * 4096, `buffered ${r.readableLength}`)
  r.destroy()
})

test('a read error ends the download with that error', async () => {
  const f = fakeSftp(randomBytes(200_000), { failAt: 100_000 })
  await assert.rejects(collect(sftpReadStream(f.sftp, '/f', {}, 8, 4096)), /failure/)
})

test('an upload keeps many writes in flight and lands whole', async () => {
  const data = randomBytes(777_777)
  const f = fakeSftp(Buffer.alloc(0))
  const src = Readable.from((function* () { for (let i = 0; i < data.length; i += 1000) yield data.subarray(i, i + 1000) })())
  await pipeline(src, sftpWriteStream(f.sftp, '/up', { flags: 'wx', mode: 0o644 }, 8, 4096))
  assert.equal(Buffer.compare(f.written(), data), 0)
  assert.ok(f.peak() > 2 && f.peak() <= 8, `peak ${f.peak()}`)
  assert.ok(f.closed() >= 1)
})

test('an upload write error fails the upload', async () => {
  const f = fakeSftp(Buffer.alloc(0), { failAt: 50_000 })
  const src = Readable.from((function* () { for (let i = 0; i < 100; i++) yield randomBytes(4096) })())
  await assert.rejects(pipeline(src, sftpWriteStream(f.sftp, '/up', {}, 8, 4096)), /failure/)
})

test('an SFTP without open/read/write gets its own plain streams', () => {
  const r = new Readable({ read() {} }), w = new Writable({ write(_c, _e, cb) { cb() } })
  const sftp = { createReadStream: () => r, createWriteStream: () => w }
  assert.equal(sftpReadStream(sftp, '/f'), r)
  assert.equal(sftpWriteStream(sftp, '/f'), w)
})
