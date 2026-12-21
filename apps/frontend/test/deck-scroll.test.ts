// Scrolling a Deck terminal: xterm's own scrollback for a plain shell, wheel reports for tmux and other programs
// that take the mouse, arrow keys for full-screen programs that do not.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SCROLLBACK, TMUX_WHEEL_LINES, pageKey, pageWheel, scrollsNatively, touchSteps } from '../lib/deck/scroll'
import { DEFAULT_APPEARANCE } from '../lib/deck/appearance'

const key = (k: string, m: Record<string, boolean> = {}) => ({ type: 'keydown', key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...m })

test('at least ten thousand lines of scrollback', () => { assert.ok(SCROLLBACK >= 10_000); void DEFAULT_APPEARANCE })

test('only Shift-PageUp and Shift-PageDown page the scrollback', () => {
  assert.equal(pageKey(key('PageUp', { shiftKey: true })), 'up')
  assert.equal(pageKey(key('PageDown', { shiftKey: true })), 'down')
  assert.equal(pageKey(key('PageUp')), null, 'a bare PageUp belongs to the program')
  assert.equal(pageKey(key('PageUp', { shiftKey: true, ctrlKey: true })), null)
  assert.equal(pageKey({ ...key('PageUp', { shiftKey: true }), type: 'keyup' }), null)
})

test('a plain shell scrolls in xterm; the alternate screen or mouse reports go to the program', () => {
  assert.equal(scrollsNatively({ alternate: false, tracking: false }), true)
  assert.equal(scrollsNatively({ alternate: true, tracking: false }), false)
  assert.equal(scrollsNatively({ alternate: true, tracking: true }), false)
  assert.equal(scrollsNatively({ alternate: false, tracking: true }), false)
})

test('a page for tmux is enough wheel reports to move a screen; for less it is one page of arrow keys', () => {
  const tmux = pageWheel('up', 31, { alternate: true, tracking: true })
  assert.equal(tmux.length, Math.ceil(30 / TMUX_WHEEL_LINES))
  assert.ok(tmux.every(d => d === -1))
  assert.deepEqual(pageWheel('down', 31, { alternate: true, tracking: true }).slice(0, 1), [1])
  assert.deepEqual(pageWheel('up', 31, { alternate: true, tracking: false }), [-30])
  assert.deepEqual(pageWheel('down', 1, { alternate: true, tracking: false }), [1])
})

test('a finger drag becomes whole wheel steps, carrying the rest', () => {
  assert.deepEqual(touchSteps(0, 50, 20), { steps: 2, carry: 10 })
  assert.deepEqual(touchSteps(10, 15, 20), { steps: 1, carry: 5 })
  assert.deepEqual(touchSteps(0, -45, 20), { steps: -2, carry: -5 })
  assert.deepEqual(touchSteps(0, 5, 0), { steps: 0, carry: 5 })
})
