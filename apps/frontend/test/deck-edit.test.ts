import { test } from 'node:test'
import assert from 'node:assert/strict'
import { editLanguage, lineDiff, changedLines, diffWithContext, formatBadge } from '../lib/deck/edit'
import { offerDecision, isEditableKind, viewKind } from '../lib/deck/viewer'
import { offerRoute, pushDock, type DockItem } from '../lib/deck/dock'

test('the editor picks highlighting from the file name', () => {
  for (const [n, l] of [['a.py', 'python'], ['x.json', 'json'], ['docker-compose.yml', 'yaml'], ['Dockerfile', 'dockerfile'], ['nginx.conf', 'nginx'], ['deploy.sh', 'shell'], ['.bashrc', 'shell'],
    ['/etc/ssh/sshd_config', 'properties'], ['App.tsx', 'tsx'], ['style.css', 'css'], ['README.md', 'markdown'], ['notes.txt', null], ['noext', null], ['a.toml', 'toml']] as const)
    assert.equal(editLanguage(n), l, n)
})

test('a line diff marks what is only on the server (-) and only in the editor (+)', () => {
  const d = lineDiff('a\nb\nc\nd', 'a\nB\nc\nd\ne')
  assert.deepEqual(d.map(x => x.t + x.s), [' a', '-b', '+B', ' c', ' d', '+e'])
  assert.equal(changedLines(d), 3)
  assert.deepEqual(lineDiff('same\n', 'same\n').filter(x => x.t !== ' '), [])
  const big = lineDiff('x\n'.repeat(3000), 'y\n'.repeat(3000), 1000)
  assert.equal(big.filter(x => x.t === "-").length, 3000); assert.equal(big.filter(x => x.t === "+").length, 3000)
})

test('the diff view keeps 2 lines of context and elides the rest', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `l${i}`)
  const mine = lines.slice(); mine[15] = 'CHANGED'
  const out = diffWithContext(lineDiff(lines.join('\n'), mine.join('\n')))
  assert.deepEqual(out.map(x => x.t), ['…', ' ', ' ', '-', '+', ' ', ' ', '…'])
})

test('hpx-edit offers open the editor for any text file, scripts included, and go straight to the panel only when just typed', () => {
  const d = offerDecision('deploy.sh', 400, { viewMaxMB: 50 }, 'edit')
  assert.deepEqual([d.canOpen, d.risky], [true, false])
  assert.equal(offerDecision('deploy.sh', 400, {}, 'open').risky, true, 'viewing a script is still a warning')
  assert.equal(offerRoute(d, 'edit', false, 1000), 'dock')
  assert.equal(offerRoute(d, 'edit', false, 60_000), 'card', 'a request the person did not just make asks first')
  assert.equal(offerRoute(d, 'edit', true, 1000), 'card', 'no editor on a phone')
})

test('only text kinds get an Edit button in the viewer', () => {
  for (const n of ['a.txt', 'b.json', 'c.yml', 'd.md', 'e.py', 'Dockerfile']) assert.ok(isEditableKind(viewKind(n)), n)
  for (const n of ['a.jpg', 'b.pdf', 'c.docx', 'd.xlsx', 'e.mp4', 'f.zip']) assert.ok(!isEditableKind(viewKind(n)), n)
})

test('the same file open to view and to edit are two entries in the panel history', () => {
  const v: DockItem = { hostId: 'h', hostName: 'H', path: '/a', name: 'a', size: 1, maxMB: 50 }
  const s = pushDock(pushDock(null, v), { ...v, mode: 'edit' })
  assert.equal(s.items.length, 2); assert.equal(s.items[s.index].mode, 'edit')
  assert.equal(pushDock(s, { ...v, mode: 'edit' }).items.length, 2, 'the same edit again moves to the top')
})

test('the bar shows how the file will be written back', () => {
  assert.equal(formatBadge({ encoding: 'utf-8', eol: 'crlf', bom: false }), 'UTF-8 · CRLF')
  assert.equal(formatBadge({ encoding: 'Win1252', eol: 'lf', bom: false }), 'Win1252 · LF')
  assert.equal(formatBadge({ encoding: 'utf-8', eol: 'lf', bom: true }), 'UTF-8 BOM · LF')
})
