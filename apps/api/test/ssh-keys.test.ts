// The SSH keys HyperProx makes itself (a cluster's node login, the key that sends files): every one can be read and used.
// ssh2's own generator, used before, made one in about 200 that nothing could read.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { generateSshKey } from '../src/lib/templates/keys'
import { publicKeyLine } from '../src/lib/terminal-keyfix'
import { deckTag } from '../src/lib/clusters/deck'
import { readableKeyPair } from './ssh-test-keys'

const { utils } = require('ssh2') as typeof import('ssh2')

/** Reads both halves back, signs with one and checks with the other. */
function works(priv: string, pub: string): boolean {
  const a = utils.parseKey(priv), b = utils.parseKey(pub)
  if (a instanceof Error || b instanceof Error) return false
  const [p, q] = [Array.isArray(a) ? a[0] : a, Array.isArray(b) ? b[0] : b]
  const sig = p.sign('hello') as unknown
  return Buffer.isBuffer(sig) && q.verify('hello', sig) === true && p.getPublicSSH().equals(q.getPublicSSH()) && q.getPublicSSH().length === 51
}

test('2000 new keys: every one reads back, signs, and matches its public line', () => {
  let bad = 0
  for (let i = 0; i < 2000; i++) { const k = generateSshKey('hyperprox-deck:c1:pve'); if (!works(k.privateKey, k.publicKey)) bad++ }
  assert.equal(bad, 0)
})

test('OpenSSH reads them too, and the label stays whole with the longest node name', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hpx-key-'))
  try {
    for (let i = 0; i < 20; i++) {
      const tag = deckTag('c'.repeat(36), 'n'.repeat(63)), k = generateSshKey(tag), f = path.join(dir, `k${i}`)
      assert.ok(k.publicKey.endsWith(` ${tag}`))
      writeFileSync(f, `${k.privateKey}\n`, { mode: 0o600 })
      let out: string
      try { out = execFileSync('ssh-keygen', ['-y', '-f', f], { encoding: 'utf8' }) }
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return t.skip('no ssh-keygen here'); throw e }
      assert.equal(out.trim(), k.publicKey)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a key saved by an earlier version keeps working', () => {
  const old = readableKeyPair(utils, 'ed25519', { comment: 'hyperprox-deck:c1:pve' })
  assert.ok(works(old.private, old.public))
  assert.equal(publicKeyLine({ privateKey: old.private })?.split(' ')[1], old.public.split(' ')[1])
})

test('nothing in the API makes a key with ssh2', () => {
  const src = path.join(__dirname, '../src')
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts'))
  assert.ok(files.length > 100)
  assert.deepEqual(files.filter(f => /utils\.generateKeyPair/.test(readFileSync(path.join(src, f), 'utf8'))), [])
})
