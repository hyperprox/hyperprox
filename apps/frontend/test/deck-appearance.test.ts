import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normaliseAppearance, DEFAULT_APPEARANCE, clampSize, reconnectDelay, xtermTheme, THEMES, SIZE_MAX } from '../lib/deck/appearance'

test('anything stored becomes a valid appearance', () => {
  assert.deepEqual(normaliseAppearance(null), DEFAULT_APPEARANCE)
  const a = normaliseAppearance({ font: 'nope', size: 400, theme: 'putty', copyOnSelect: 'yes', rightClick: 'paste', cursor: 'block' })
  assert.equal(a.font, 'plex'); assert.equal(a.size, SIZE_MAX); assert.equal(a.theme, 'putty')
  assert.equal(a.copyOnSelect, true); assert.equal(a.rightClick, 'paste'); assert.equal(a.osc52, false); assert.equal(a.cursor, 'block')
})

test('size is clamped and rounded', () => { assert.equal(clampSize(2), 9); assert.equal(clampSize(13.6), 14); assert.equal(clampSize(NaN), 13) })

test('reconnect waits longer each time, up to fifteen seconds', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 9].map(reconnectDelay), [1000, 2000, 4000, 8000, 15000, 15000])
})

test('every theme has sixteen real colours', () => {
  for (const t of Object.values(THEMES)) { assert.equal(t.ansi.length, 16); assert.ok(t.ansi.every(c => /^#[0-9a-f]{6}$/i.test(c))) }
  assert.equal(xtermTheme('putty').green, '#00bb00')
})

test('programs on the host may not copy to the clipboard (OSC 52) unless the person turned it on', () => {
  assert.equal(DEFAULT_APPEARANCE.osc52, false)
  assert.equal(normaliseAppearance({}).osc52, false, 'missing key: off')
  assert.equal(normaliseAppearance({ osc52: 'true' }).osc52, false)
  assert.equal(normaliseAppearance({ osc52: 1 }).osc52, false)
  assert.equal(normaliseAppearance({ osc52: true }).osc52, true)
})
