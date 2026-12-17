// Per-host Deck settings and snippets: only well-formed values survive, and a host cannot name itself as its own jump.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normaliseHostSettings } from '../src/lib/terminal-host-settings'
import { normaliseSnippets } from '../src/lib/terminal-session-meta'
import { requiredRole } from '../src/lib/roles'

test('host settings keep only valid values', () => {
  const s = normaliseHostSettings({ username: 'deploy', port: '2222', keyFrom: 'lxc-100', jump: 'ssh-bastion', startup: '  cd /srv\nrm -rf /  ' }, 'lxc-200')
  assert.deepEqual(s, { username: 'deploy', port: 2222, keyFrom: 'lxc-100', jump: 'ssh-bastion', startup: 'cd /srv' })
})

test('bad values are dropped, and a host is never its own jump or key source', () => {
  assert.deepEqual(normaliseHostSettings({ username: 'a b;', port: 70000, keyFrom: 'lxc-200', jump: 'node-a', startup: '  ' }, 'lxc-200'), {})
  assert.deepEqual(normaliseHostSettings(null, 'lxc-1'), {})
})

test('snippets are trimmed, bounded and given ids', () => {
  const l = normaliseSnippets([{ name: ' Disk ', command: 'df -h\r\nfree -m' }, { name: '', command: 'x' }, { name: 'n', command: '   ' }, { id: 'a', name: 'A', command: 'a' }, { id: 'a', name: 'B', command: 'b', folder: ' Ops ' }])
  assert.equal(l.length, 3)
  assert.equal(l[0].name, 'Disk'); assert.equal(l[0].command, 'df -h\nfree -m'); assert.ok(l[0].id)
  assert.notEqual(l[1].id, l[2].id); assert.equal(l[2].folder, 'Ops')
})

test('who may do what', () => {
  assert.equal(requiredRole('GET', '/api/terminal/host-settings/lxc-1'), 'operator')
  assert.equal(requiredRole('PUT', '/api/terminal/host-settings/lxc-1'), 'admin')
  assert.equal(requiredRole('PUT', '/api/terminal/snippets'), 'operator')
})
