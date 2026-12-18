import { test } from 'node:test'
import assert from 'node:assert/strict'
import { baseName, defaultTicks, hostLabel, hostsForKeyFile, importErrorText, isKeyFile, isSessionFile, textToBase64, toBase64, type ImportSession } from '../lib/deck/import'

const sessions: ImportSession[] = [
  { key: 'a', name: 'web01', host: '10.20.0.11', port: 22, keyFile: 'web01.ppk' },
  { key: 'b', name: 'db', host: '10.20.0.21', port: 2730, folder: 'Prod/Databases', keyFile: 'Shared.PPK', existing: { id: 'ssh-db', name: 'db' } },
  { key: 'c', name: 'box', host: '10.20.0.31', port: 22, keyFile: 'shared.ppk' },
]

test('base64 matches Buffer for text and bytes, including a large file', () => {
  assert.equal(textToBase64('héllo'), Buffer.from('héllo').toString('base64'))
  const big = new Uint8Array(200_000).map((_, i) => i % 251)
  assert.equal(toBase64(big), Buffer.from(big).toString('base64'))
  assert.equal(toBase64(new Uint8Array()), '')
})

test('new sessions are ticked, existing ones are not', () => {
  assert.deepEqual([...defaultTicks(sessions)].sort(), ['a', 'c'])
})

test('a key file matches imported sessions by base name, any case and folder', () => {
  const imported = [{ key: 'a', id: 'ssh-web01' }, { key: 'b', id: 'ssh-db' }, { key: 'c', id: 'ssh-box' }].map(x => ({ ...x, name: x.id }))
  assert.deepEqual(hostsForKeyFile('web01.ppk', sessions, imported), ['ssh-web01'])
  assert.deepEqual(hostsForKeyFile('C:\\keys\\shared.ppk', sessions, imported), ['ssh-db', 'ssh-box'])
  assert.deepEqual(hostsForKeyFile('other.ppk', sessions, imported), [])
  assert.deepEqual(hostsForKeyFile('shared.ppk', sessions, imported.slice(0, 1)), [], 'only sessions that were imported')
  assert.equal(baseName('/home/x/Key.PPK'), 'key.ppk')
})

test('labels, file kinds and error words', () => {
  assert.equal(hostLabel({ host: 'h', port: 22 }), 'h'); assert.equal(hostLabel({ host: 'h', port: 2222 }), 'h:2222')
  assert.ok(isSessionFile('a.REG') && isSessionFile('b.dat') && isSessionFile('c.json') && !isSessionFile('d.ppk'))
  assert.ok(isKeyFile('k.ppk') && !isKeyFile('k.pem'))
  assert.match(importErrorText('dpapi', 'x'), /Export again from Solar-PuTTY with a password/)
  assert.equal(importErrorText(undefined, 'fallback'), 'fallback')
})
