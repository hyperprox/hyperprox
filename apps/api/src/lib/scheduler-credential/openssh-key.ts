// =============================================================================
//  HyperProx — the scheduler's private key, in the one format ssh2 reads
//
//  ssh2 reads an ed25519 private key only in OpenSSH's own format ("BEGIN OPENSSH PRIVATE KEY"). Node exports PKCS8
//  ("BEGIN PRIVATE KEY"), which ssh2 refuses with "Unsupported key format". So a new key is written in OpenSSH's
//  format, and a key sealed by an earlier version (PKCS8) is rewritten in it when it is read: the same key pair, so
//  what the nodes already authorise stays right.
// =============================================================================

import { createHash, createPrivateKey, type KeyObject } from 'node:crypto'
import { utils } from 'ssh2'

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
const str = (b: Buffer | string) => { const v = Buffer.isBuffer(b) ? b : Buffer.from(b); return Buffer.concat([u32(v.length), v]) }

/** An unencrypted OpenSSH private key file for an ed25519 KeyObject. The same key always gives the same text. */
export function opensshPrivateKey(key: KeyObject, comment = 'hyperprox-scheduler'): string {
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') throw new Error('not an ed25519 private key')
  const jwk = key.export({ format: 'jwk' }) as { x: string; d: string }
  const pub = Buffer.from(jwk.x, 'base64url'), seed = Buffer.from(jwk.d, 'base64url')
  const blob = Buffer.concat([str('ssh-ed25519'), str(pub)])
  // Two equal check words: how a reader of an encrypted file knows the passphrase was right. No secret in them.
  const check = createHash('sha256').update(pub).digest().subarray(0, 4)
  let secret = Buffer.concat([check, check, str('ssh-ed25519'), str(pub), str(Buffer.concat([seed, pub])), str(comment)])
  const pad = (8 - (secret.length % 8)) % 8
  secret = Buffer.concat([secret, Buffer.from(Array.from({ length: pad }, (_, i) => i + 1))])
  const all = Buffer.concat([Buffer.from('openssh-key-v1\0'), str('none'), str('none'), str(''), u32(1), str(blob), str(secret)])
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${all.toString('base64').match(/.{1,70}/g)!.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`
}

/** A PKCS8 ed25519 key in OpenSSH's format; anything else is given back as it is (sshKeyProblem judges it). */
export function toOpensshPrivateKey(text: string): string {
  if (!/^-----BEGIN PRIVATE KEY-----/.test(String(text ?? '').trim())) return text
  try { return opensshPrivateKey(createPrivateKey(text)) } catch { return text }
}

/** Why ssh2 cannot log in with this key, asked of ssh2 itself on the exact text the connection uses; null when it can. */
export function sshKeyProblem(privateKey: string, publicKey: string): string | null {
  let k: ReturnType<typeof utils.parseKey>
  try { k = utils.parseKey(privateKey) } catch { return 'the SSH private key cannot be parsed' }
  if (k instanceof Error) return `the SSH private key cannot be parsed (${k.message})`
  if (!k.isPrivateKey()) return 'the SSH private key cannot be parsed (it is a public key)'
  if (k.getPublicSSH().toString('base64') !== publicKey.split(/\s+/)[1]) return 'the SSH private key does not belong to the public key'
  return null
}
