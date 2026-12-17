import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirsToMake, progressText, cwdFromOsc7, ctrlOf, broadcastable, forgetsCwd, normalisePath, MAX_CWD, type Picked } from '../lib/deck/files'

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
test('OSC 7 is untrusted: the path is normalised, stripped of control and bidi characters, and capped', () => {
  assert.equal(cwdFromOsc7('file://h/home/me/../you/./docs//x/'), '/home/you/docs/x')
  assert.equal(cwdFromOsc7('file://h/../../etc'), '/etc')
  assert.equal(cwdFromOsc7('file://h/home/%1b%5b31mred%07'), '/home/[31mred')
  assert.equal(cwdFromOsc7('file://h/srv/%E2%80%AEtxt.exe'), '/srv/txt.exe')
  assert.equal(cwdFromOsc7('file://h/a\u2066b\u2069c\u200fd'), '/abcd')
  assert.equal(cwdFromOsc7('file://h/' + 'a'.repeat(MAX_CWD + 1)), null)
  assert.equal(cwdFromOsc7('file://h/' + 'a/'.repeat(5000)), null)
  assert.equal(normalisePath('/'), '/')
})
test('broadcast copies keys, not xterm\'s own replies or mouse and focus reports', () => {
  for (const d of ['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[12;40R', '\x1b[0n', '\x1b[<0;10;5M', '\x1b[<0;10;5m', '\x1b[M !!', '\x1b[I', '\x1b[O', '\x1b[?2004;1$y']) assert.equal(broadcastable(d), false, JSON.stringify(d))
  for (const d of ['ls\r', 'a', '\x03', '\x1b[A', '\x1b[1;5C', '\x1bOA', '\x1b[200~paste\x1b[201~', 'n', 'R']) assert.equal(broadcastable(d), true, JSON.stringify(d))
})
test('a pane that reconnects forgets the folder its old shell reported', () => {
  assert.equal(forgetsCwd('connecting'), true); assert.equal(forgetsCwd('dropped'), true)
  assert.equal(forgetsCwd('ready'), false); assert.equal(forgetsCwd('idle'), false)
})
