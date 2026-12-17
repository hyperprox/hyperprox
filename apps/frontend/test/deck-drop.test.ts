import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirsToMake, progressText, cwdFromOsc7, ctrlOf, type Picked } from '../lib/deck/files'

const f = (rel: string): Picked => ({ file: {} as File, rel })
test('folders to make: every level, shallowest first, once', () => {
  assert.deepEqual(dirsToMake([f(''), f('a/b'), f('a'), f('c')]), ['a', 'c', 'a/b'])
  assert.deepEqual(dirsToMake([f('')]), [])
})
test('progress reads like 1.1 / 1.8 GB · 48 MB/s', () => {
  const GB = 1024 ** 3, MB = 1024 ** 2
  assert.equal(progressText({ sent: 1.1 * GB, size: 1.8 * GB }, 0), '1.1 / 1.8 GB')
  assert.equal(progressText({ sent: 480 * MB, size: 1.8 * GB }, 1000, 11000), '480 MB / 1.8 GB · 48.0 MB/s')
})
test('OSC 7 gives the shell folder; junk gives null', () => {
  assert.equal(cwdFromOsc7('file://host/home/me/my%20docs'), '/home/me/my docs')
  assert.equal(cwdFromOsc7('nonsense'), null)
})
test('ctrl turns a typed letter into its control code', () => {
  assert.equal(ctrlOf('c'), '\x03'); assert.equal(ctrlOf('['), '\x1b'); assert.equal(ctrlOf('ab'), 'ab'); assert.equal(ctrlOf('1'), '1')
})
