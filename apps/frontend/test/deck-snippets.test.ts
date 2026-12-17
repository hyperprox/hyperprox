import { test } from 'node:test'
import assert from 'node:assert/strict'
import { filterSnippets, groupSnippets, preview, type Snippet } from '../lib/deck/snippets'

const l: Snippet[] = [{ id: '1', name: 'Disk', command: 'df -h' }, { id: '2', name: 'Logs', command: 'journalctl -f\nless', folder: 'Ops' }, { id: '3', name: 'Alpha', command: 'x', folder: 'Ops' }]
test('search matches name, command and folder', () => {
  assert.equal(filterSnippets(l, 'journal').length, 1); assert.equal(filterSnippets(l, 'ops').length, 2); assert.equal(filterSnippets(l, '').length, 3)
})
test('unfiled first, then folders, names sorted', () => {
  const g = groupSnippets(l)
  assert.deepEqual(g.map(x => x.folder), ['', 'Ops']); assert.deepEqual(g[1].items.map(x => x.name), ['Alpha', 'Logs'])
})
test('a long command previews its first line', () => { assert.equal(preview('a\nb\nc'), 'a  (+2 more)') })
