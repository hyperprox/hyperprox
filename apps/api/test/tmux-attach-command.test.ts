// The Deck attaches each pane to tmux with its mouse on for that session only (so the wheel, trackpad and touch
// scroll tmux's history) and, for a session it creates, a history of at least ten thousand lines set on that session
// only, never server-wide.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmuxAttachCommand, TMUX_HISTORY } from '../src/lib/ssh-broker'

test('a new session: made detached, history raised on it alone, first window replaced, then attached', () => {
  const c = tmuxAttachCommand('pane-1')
  assert.equal(TMUX_HISTORY >= 10_000, true)
  assert.ok(c.startsWith('tmux new-session -d -s pane-1 \\; '))
  assert.match(c, /if-shell -F -t '=pane-1:' '#\{e\|<:#\{history-limit\},10000\}' 'set-option -q -t =pane-1: history-limit 10000'/)
  const order = ['new-session -d', 'history-limit 10000', 'new-window -d', "kill-window -t '=pane-1:^'", 'move-window -r', 'mouse on', "attach-session -t '=pane-1'"]
  const at = order.map(x => c.indexOf(x))
  assert.ok(at.every(i => i >= 0), `all steps present: ${at}`)
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'in this order')
})

test('history-limit and mouse are never set server-wide (-g)', () => {
  for (const c of [tmuxAttachCommand('pane-1'), tmuxAttachCommand('pane-1', true)]) {
    assert.doesNotMatch(c, /set-option -[a-z]*g/)
    assert.doesNotMatch(c, /set -[a-z]*g/)
    assert.match(c, /set-option -q -t '=pane-1:' mouse on/)
  }
})

test('an existing session is attached as before, with the mouse on for it', () => {
  assert.equal(tmuxAttachCommand('pane-1', true), "tmux new-session -A -s pane-1 \\; set-option -q -t '=pane-1:' mouse on")
})

test('a session name cannot break out of the command', () => {
  const c = tmuxAttachCommand("x'; rm -rf / #")
  assert.match(c, /new-session -d -s xrm-rf /)
  assert.doesNotMatch(c, /rm -rf \//)
  assert.match(tmuxAttachCommand(''), /-s terminal /)
})
