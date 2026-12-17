import { test } from 'node:test'
import assert from 'node:assert/strict'
import { humanSize, joinPath, parentOf, crumbs, filterRows, percent, downloadUrl } from '../lib/deck/files'

test('sizes read naturally', () => {
  assert.equal(humanSize(0), '0 B'); assert.equal(humanSize(1536), '1.5 KB'); assert.equal(humanSize(5 * 1024 ** 3), '5.0 GB'); assert.equal(humanSize(-1), '')
})
test('paths join, climb and split into crumbs', () => {
  assert.equal(joinPath('/', 'a'), '/a'); assert.equal(joinPath('/home/u/', 'a'), '/home/u/a')
  assert.equal(parentOf('/home/u'), '/home'); assert.equal(parentOf('/home'), '/'); assert.equal(parentOf('/'), '/')
  assert.deepEqual(crumbs('/home/u').map(c => c.path), ['/', '/home', '/home/u'])
})
test('the filter is a case-insensitive fragment', () => {
  const rows = [{ name: 'Readme.md', kind: 'file', size: 1, mtime: 0, mode: 0 }, { name: 'src', kind: 'dir', size: 0, mtime: 0, mode: 0 }] as const
  assert.equal(filterRows([...rows], 'READ').length, 1); assert.equal(filterRows([...rows], '').length, 2)
})
test('progress stays under 100 until done', () => {
  assert.equal(percent({ sent: 100, size: 100, state: 'sending' }), 99); assert.equal(percent({ sent: 50, size: 200, state: 'sending' }), 25)
  assert.equal(percent({ sent: 0, size: 0, state: 'done' }), 100)
})
test('the download link carries an encoded path', () => { assert.equal(downloadUrl('lxc-1', '/a b/c'), '/api/terminal/sftp/lxc-1/download?path=%2Fa%20b%2Fc') })
