// =============================================================================
//  HyperProx — the scheduler's private key, in the one format ssh2 reads
//
//  ssh2 reads an ed25519 private key only in OpenSSH's own format ("BEGIN OPENSSH PRIVATE KEY"). Node exports PKCS8
//  ("BEGIN PRIVATE KEY"), which ssh2 refuses with "Unsupported key format". So a new key is written in OpenSSH's
//  format, and a key sealed by an earlier version (PKCS8) is rewritten in it when it is read: the same key pair, so
//  what the nodes already authorise stays right.
// =============================================================================

import { createPrivateKey } from 'node:crypto'
import { utils } from 'ssh2'
import { opensshPrivateKey } from '../ssh-keypair'

/** The label on the scheduler's key. */
export const SCHEDULER_KEY = 'hyperprox-scheduler'

/** A PKCS8 ed25519 key in OpenSSH's format; anything else is given back as it is (sshKeyProblem judges it). */
export function toOpensshPrivateKey(text: string): string {
  if (!/^-----BEGIN PRIVATE KEY-----/.test(String(text ?? '').trim())) return text
  try { return opensshPrivateKey(createPrivateKey(text), SCHEDULER_KEY) } catch { return text }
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
