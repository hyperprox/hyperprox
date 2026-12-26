// New SSH keys: both halves are real OpenSSH keys, also when the public half starts with a zero byte. ssh2's own generator
// drops that byte (about 1 key in 256), and such a key never signs in.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { utils } from 'ssh2'
import { newSshKeyPair } from '../src/lib/ssh-keypair'

/** A made-up key, used nowhere, whose public half starts with 00. */
const ZERO = createPrivateKey({ key: Buffer.from('MC4CAQAwBQYDK2VwBCIEIDK/K4noi5TZySLZHNJ+4BSt9/vmAcDLVfg3WuctHeqJ', 'base64'), format: 'der', type: 'pkcs8' })

test('a key whose public half starts with a zero byte keeps it, reads back in ssh2 and signs what its public half checks', () => {
  const k = newSshKeyPair('hyperprox-test', ZERO)
  const blob = Buffer.from(k.publicKey.split(' ')[1], 'base64')
  assert.equal(blob.length, 51, '4+11+4+32 bytes')
  assert.equal(blob[19], 0, 'the zero byte is there')
  const priv = utils.parseKey(k.privateKey), pub = utils.parseKey(k.publicKey)
  if (priv instanceof Error || pub instanceof Error) throw new Error('ssh2 cannot read it')
  const data = Buffer.from('prove it'), sig = priv.sign(data)
  assert.ok(Buffer.isBuffer(sig) && pub.verify(data, sig) === true)
  assert.equal(priv.getPublicSSH().toString('base64'), k.publicKey.split(' ')[1])
})

test('every new key is whole, and nothing in the product uses the generator that shortens them', () => {
  for (let i = 0; i < 300; i++) assert.equal(Buffer.from(newSshKeyPair('x').publicKey.split(' ')[1], 'base64').length, 51)
  const src = join(__dirname, '..', 'src')
  const bad = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts') && /utils\.generateKeyPair/.test(readFileSync(join(src, f), 'utf8')))
  assert.deepEqual(bad, [])
})
