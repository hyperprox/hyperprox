// The Deck attaches each pane to tmux with its mouse on for that session only (so the wheel, trackpad and touch
// scroll tmux's history) and a history of at least ten thousand lines, raised only when lower.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmuxAttachCommand, TMUX_HISTORY } from '../src/lib/ssh-broker'

test('attach-or-create, mouse on for this session only, history raised before the window is made', () => {
  const c = tmuxAttachCommand('pane-1')
  assert.equal(TMUX_HISTORY >= 10_000, true)
  assert.ok(c.startsWith('tmux start-server \\; '))
  assert.ok(c.indexOf('history-limit') < c.indexOf('new-session'), 'set before the first window exists')
  assert.match(c, /if-shell -F '#\{e\|<:#\{history-limit\},10000\}' 'set-option -gq history-limit 10000'/)
  assert.match(c, /new-session -A -s pane-1 \\; set-option -q -t '=pane-1:' mouse on$/)
  assert.doesNotMatch(c, /set-option -g[q]? mouse/, 'never turns the mouse on for the whole server')
})

test('a session name cannot break out of the command', () => {
  const c = tmuxAttachCommand("x'; rm -rf / #")
  assert.match(c, /new-session -A -s xrm-rf /)
  assert.equal((c.match(/'/g) ?? []).length, 6, 'only the command\'s own quotes')
  assert.match(tmuxAttachCommand(''), /-s terminal /)
})
