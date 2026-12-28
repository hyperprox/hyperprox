// =============================================================================
//  HyperProx — new SSH keys
//
//  Every ed25519 key HyperProx makes comes from here: Node's own crypto makes it, and this writes both halves in
//  OpenSSH's format, the only one ssh2 reads for ed25519. ssh2's own generator is not used: it takes the zero bytes
//  off the front of a key, so about 1 in 256 of its ed25519 keys is one byte short and never signs in.
// =============================================================================

import { createHash, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto'

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
const str = (b: Buffer | string) => { const v = Buffer.isBuffer(b) ? b : Buffer.from(b); return Buffer.concat([u32(v.length), v]) }
const publicBlob = (key: KeyObject) => Buffer.concat([str('ssh-ed25519'), str(Buffer.from((key.export({ format: 'jwk' }) as { x: string }).x, 'base64url'))])

/** The authorized_keys line of an ed25519 public key. */
export function opensshPublicKey(pub: KeyObject, comment = ''): string {
  return `ssh-ed25519 ${publicBlob(pub).toString('base64')}${comment ? ` ${comment}` : ''}`
}

/** An unencrypted OpenSSH private key file for an ed25519 key. The same key always gives the same text. */
export function opensshPrivateKey(key: KeyObject, comment = ''): string {
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') throw new Error('not an ed25519 private key')
  const jwk = key.export({ format: 'jwk' }) as { x: string; d: string }
  const pub = Buffer.from(jwk.x, 'base64url'), seed = Buffer.from(jwk.d, 'base64url')
  // Two equal check words: how a reader of an encrypted file knows the passphrase was right. No secret in them.
  const check = createHash('sha256').update(pub).digest().subarray(0, 4)
  let secret = Buffer.concat([check, check, str('ssh-ed25519'), str(pub), str(Buffer.concat([seed, pub])), str(comment)])
  const pad = (8 - (secret.length % 8)) % 8
  secret = Buffer.concat([secret, Buffer.from(Array.from({ length: pad }, (_, i) => i + 1))])
  const all = Buffer.concat([Buffer.from('openssh-key-v1\0'), str('none'), str('none'), str(''), u32(1), str(publicBlob(key)), str(secret)])
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${all.toString('base64').match(/.{1,70}/g)!.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`
}

/** A new key pair: the private half as an OpenSSH key file, the public half as one authorized_keys line. */
export function newSshKeyPair(comment: string, key: KeyObject = generateKeyPairSync('ed25519').privateKey): { privateKey: string; publicKey: string } {
  const label = comment.replace(/[^\x20-\x7e]/g, '').slice(0, 200)
  return { privateKey: opensshPrivateKey(key, label), publicKey: opensshPublicKey(createPublicKey(key), label) }
}
