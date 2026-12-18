// =============================================================================
//  HyperProx — PuTTY private key files (.ppk, versions 2 and 3) to OpenSSH
//
//  A .ppk holds the public blob in the clear and the private blob, optionally encrypted with aes256-cbc. Version 2
//  derives the cipher key from the passphrase with SHA-1 and checks an HMAC-SHA-1; version 3 derives cipher key, IV
//  and MAC key with Argon2 and checks an HMAC-SHA-256. The MAC is always checked, encrypted or not, so a damaged or
//  edited file is refused rather than converted. Output is an unencrypted openssh-key-v1 private key: it goes
//  straight into the vault, which encrypts it there. Nothing in this file logs.
// =============================================================================

import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { Worker } from 'node:worker_threads'

export type PpkErrorCode = 'not-ppk' | 'unsupported' | 'passphrase-required' | 'wrong-passphrase' | 'bad-mac' | 'corrupt'

export class PpkError extends Error {
  constructor(public code: PpkErrorCode, message: string) { super(message); this.name = 'PpkError' }
}

export interface PpkPreview {
  version:     2 | 3
  type:        string
  comment:     string
  encrypted:   boolean
  /** "SHA256:..." of the public blob, as ssh-keygen -l prints it. Needs no passphrase. */
  fingerprint: string
}

export interface PpkConverted extends PpkPreview {
  /** openssh-key-v1, unencrypted, PEM-armoured. Secret: store it, never log or return it. */
  openssh: string
}

const SUPPORTED = new Set(['ssh-rsa', 'ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-dss'])

interface Parsed {
  version: 2 | 3
  type: string
  encryption: string
  comment: string
  publicBlob: Buffer
  privateBlob: Buffer
  mac: Buffer
  headers: Record<string, string>
}

function parse(input: Buffer | string): Parsed {
  const text = (Buffer.isBuffer(input) ? input.toString('utf8') : input).replace(/^\uFEFF/, '')
  const lines = text.split(/\r?\n/)
  const first = /^PuTTY-User-Key-File-(\d+):\s*(\S+)\s*$/.exec(lines[0] ?? '')
  if (!first) throw new PpkError('not-ppk', 'This is not a PuTTY key file (.ppk).')
  const version = Number(first[1])
  if (version !== 2 && version !== 3) throw new PpkError('unsupported', `PuTTY key file version ${version} is not supported (2 and 3 are).`)
  const headers: Record<string, string> = {}
  let publicB64 = '', privateB64 = ''
  for (let i = 1; i < lines.length; i++) {
    const m = /^([A-Za-z0-9-]+):\s?(.*)$/.exec(lines[i])
    if (!m) continue
    const [, name, value] = m
    if (name === 'Public-Lines' || name === 'Private-Lines') {
      const n = Number(value)
      if (!Number.isInteger(n) || n < 0 || n > 1000) throw new PpkError('corrupt', 'The key file is damaged.')
      const body = lines.slice(i + 1, i + 1 + n).map(l => l.trim()).join('')
      if (name === 'Public-Lines') publicB64 = body; else privateB64 = body
      i += n
    } else headers[name] = value.trim()
  }
  const encryption = headers['Encryption'] ?? ''
  if (encryption !== 'none' && encryption !== 'aes256-cbc') throw new PpkError('unsupported', `Key encryption "${encryption}" is not supported.`)
  if (!publicB64 || !privateB64 || !headers['Private-MAC']) throw new PpkError('corrupt', 'The key file is damaged.')
  const type = first[2]
  if (!SUPPORTED.has(type)) throw new PpkError('unsupported', `Key type ${type} is not supported.`)
  return {
    version, type, encryption, comment: headers['Comment'] ?? '', headers,
    publicBlob: Buffer.from(publicB64, 'base64'),
    privateBlob: Buffer.from(privateB64, 'base64'),
    mac: Buffer.from(headers['Private-MAC'], 'hex'),
  }
}

export function fingerprintOfBlob(blob: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')
}

/** What a key file is, without its passphrase. Throws PpkError for anything that is not a usable .ppk. */
export function previewPpk(input: Buffer | string): PpkPreview {
  const p = parse(input)
  checkPublic(p)
  return { version: p.version, type: p.type, comment: p.comment, encrypted: p.encryption !== 'none', fingerprint: fingerprintOfBlob(p.publicBlob) }
}

// --- SSH wire helpers -------------------------------------------------------------------------------------------

class Reader {
  private o = 0
  constructor(private b: Buffer) {}
  string(): Buffer {
    if (this.o + 4 > this.b.length) throw new PpkError('corrupt', 'The key file is damaged.')
    const n = this.b.readUInt32BE(this.o); this.o += 4
    if (this.o + n > this.b.length) throw new PpkError('corrupt', 'The key file is damaged.')
    const v = this.b.subarray(this.o, this.o + n); this.o += n
    return v
  }
}

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
const str = (v: Buffer | string) => { const b = Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8'); return Buffer.concat([u32(b.length), b]) }

function checkPublic(p: Parsed): void {
  const r = new Reader(p.publicBlob)
  if (r.string().toString() !== p.type) throw new PpkError('corrupt', 'The key file is damaged: its public key does not match its type.')
}

// --- Decryption and MAC -----------------------------------------------------------------------------------------

// Caps on what a key file may ask the key derivation for. PuTTY's defaults are far below them (8 MiB, a few passes).
export const ARGON2_MAX_MEMORY_KIB = 262144
export const ARGON2_MAX_PASSES = 64
export const ARGON2_MAX_PARALLELISM = 64

/** The longest a key derivation may run before the import is refused. */
export const ARGON2_TIMEOUT_MS = 60_000

// Runs in a worker thread, so the derivation never holds up other requests.
const ARGON_WORKER = `
const { parentPort, workerData: w } = require('node:worker_threads')
const a = require(w.lib)
const fn = { Argon2id: a.argon2id, Argon2i: a.argon2i, Argon2d: a.argon2d }[w.kdf]
parentPort.postMessage(fn(Buffer.from(w.pass, 'utf8'), Buffer.from(w.salt), { m: w.m, t: w.t, p: w.p, dkLen: 80 }))
`

function argonInWorker(kdf: string, pass: string, salt: Buffer, m: number, t: number, par: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const w = new Worker(ARGON_WORKER, { eval: true, workerData: { lib: require.resolve('@noble/hashes/argon2'), kdf, pass, salt, m, t, p: par } })
    const timer = setTimeout(() => {
      void w.terminate()
      reject(new PpkError('unsupported', 'Unlocking the key took too long: its key-derivation settings are too heavy.'))
    }, ARGON2_TIMEOUT_MS)
    w.once('message', (out: Uint8Array) => { clearTimeout(timer); void w.terminate(); resolve(Buffer.from(out)) })
    w.once('error', e => { clearTimeout(timer); reject(e) })
  })
}

async function argon(p: Parsed, passphrase: string): Promise<Buffer> {
  const h = p.headers
  const kdf = h['Key-Derivation'] ?? ''
  if (kdf !== 'Argon2id' && kdf !== 'Argon2i' && kdf !== 'Argon2d') throw new PpkError('unsupported', `Key derivation "${kdf}" is not supported.`)
  const m = Number(h['Argon2-Memory']), t = Number(h['Argon2-Passes']), par = Number(h['Argon2-Parallelism'])
  const salt = Buffer.from(h['Argon2-Salt'] ?? '', 'hex')
  // Checked before any work starts, so a hostile file asking for gigabytes of memory or hours of work is refused at once.
  if (!(m >= 8 && m <= ARGON2_MAX_MEMORY_KIB) || !(t >= 1 && t <= ARGON2_MAX_PASSES)
    || !(par >= 1 && par <= ARGON2_MAX_PARALLELISM) || !salt.length) {
    throw new PpkError('unsupported', 'The key file asks for key-derivation settings outside the supported range.')
  }
  return argonInWorker(kdf, passphrase, salt, m, t, par)
}

async function decryptAndCheck(p: Parsed, passphrase: string | undefined): Promise<Buffer> {
  const encrypted = p.encryption !== 'none'
  if (encrypted && !passphrase) throw new PpkError('passphrase-required', 'This key is protected by a passphrase. Enter it to import the key.')
  const pass = encrypted ? passphrase! : ''
  let priv = p.privateBlob, macKey: Buffer
  if (p.version === 3) {
    let cipherKey: Buffer | null = null, iv: Buffer | null = null
    if (encrypted) {
      const out = await argon(p, pass)
      cipherKey = out.subarray(0, 32); iv = out.subarray(32, 48); macKey = out.subarray(48, 80)
    } else macKey = Buffer.alloc(0)
    if (cipherKey && iv) priv = aes(priv, cipherKey, iv)
  } else {
    if (encrypted) {
      const k = Buffer.concat([
        createHash('sha1').update(Buffer.concat([u32(0), Buffer.from(pass, 'utf8')])).digest(),
        createHash('sha1').update(Buffer.concat([u32(1), Buffer.from(pass, 'utf8')])).digest(),
      ]).subarray(0, 32)
      priv = aes(priv, k, Buffer.alloc(16))
    }
    macKey = createHash('sha1').update('putty-private-key-file-mac-key' + pass, 'utf8').digest()
  }
  const data = Buffer.concat([str(p.type), str(p.encryption), str(p.comment), str(p.publicBlob), str(priv)])
  const mac = createHmac(p.version === 3 ? 'sha256' : 'sha1', macKey).update(data).digest()
  if (mac.length !== p.mac.length || !timingSafeEqual(mac, p.mac)) {
    if (encrypted) throw new PpkError('wrong-passphrase', 'The passphrase is wrong (or the key file has been altered).')
    throw new PpkError('bad-mac', 'The key file has been altered or damaged: its check value does not match.')
  }
  return priv
}

function aes(data: Buffer, key: Buffer, iv: Buffer): Buffer {
  if (data.length % 16) throw new PpkError('corrupt', 'The key file is damaged.')
  const d = createDecipheriv('aes-256-cbc', key, iv)
  d.setAutoPadding(false)
  return Buffer.concat([d.update(data), d.final()])
}

// --- OpenSSH output ---------------------------------------------------------------------------------------------

/** mpint as OpenSSH writes it: minimal, with a leading zero when the top bit is set. */
function mpint(raw: Buffer): Buffer {
  let i = 0
  while (i < raw.length && raw[i] === 0) i++
  let v = raw.subarray(i)
  if (v.length && v[0] & 0x80) v = Buffer.concat([Buffer.from([0]), v])
  return str(v)
}

function privateSection(p: Parsed, priv: Buffer): Buffer {
  const pub = new Reader(p.publicBlob); pub.string()
  const pr = new Reader(priv)
  switch (p.type) {
    case 'ssh-rsa': {
      const e = pub.string(), n = pub.string()
      const d = pr.string(), pp = pr.string(), q = pr.string(), iqmp = pr.string()
      return Buffer.concat([str(p.type), mpint(n), mpint(e), mpint(d), mpint(iqmp), mpint(pp), mpint(q)])
    }
    case 'ssh-ed25519': {
      const pk = pub.string()
      let seed = pr.string()
      // PuTTY writes the private scalar as a fixed-length little-endian string; tolerate a stray length.
      if (seed.length > 32) seed = seed.subarray(0, 32)
      if (seed.length < 32) seed = Buffer.concat([seed, Buffer.alloc(32 - seed.length)])
      if (pk.length !== 32) throw new PpkError('corrupt', 'The key file is damaged.')
      return Buffer.concat([str(p.type), str(pk), str(Buffer.concat([seed, pk]))])
    }
    case 'ssh-dss': {
      const P = pub.string(), Q = pub.string(), G = pub.string(), Y = pub.string()
      const X = pr.string()
      return Buffer.concat([str(p.type), mpint(P), mpint(Q), mpint(G), mpint(Y), mpint(X)])
    }
    default: {
      const curve = pub.string(), point = pub.string()
      const d = pr.string()
      return Buffer.concat([str(p.type), str(curve), str(point), mpint(d)])
    }
  }
}

function toOpenSsh(p: Parsed, priv: Buffer): string {
  const check = createHash('sha256').update(p.publicBlob).digest().readUInt32BE(0)
  let body = Buffer.concat([u32(check), u32(check), privateSection(p, priv), str(p.comment)])
  const pad: number[] = []
  for (let i = 1; (body.length + pad.length) % 8; i++) pad.push(i)
  body = Buffer.concat([body, Buffer.from(pad)])
  const blob = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'binary'), str('none'), str('none'), str(Buffer.alloc(0)), u32(1), str(p.publicBlob), str(body),
  ])
  const b64 = blob.toString('base64').replace(/.{1,70}/g, '$&\n')
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${b64}-----END OPENSSH PRIVATE KEY-----\n`
}

/** Decrypts (when needed), checks the MAC and converts. Throws PpkError with a code the routes pass on. */
export async function convertPpk(input: Buffer | string, passphrase?: string): Promise<PpkConverted> {
  const p = parse(input)
  checkPublic(p)
  const priv = await decryptAndCheck(p, passphrase)
  return {
    version: p.version, type: p.type, comment: p.comment, encrypted: p.encryption !== 'none',
    fingerprint: fingerprintOfBlob(p.publicBlob), openssh: toOpenSsh(p, priv),
  }
}
