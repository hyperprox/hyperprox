import { test } from 'node:test'
import assert from 'node:assert/strict'
import { librariesTotalText, streamsRunningText } from '../lib/plex-streams'

test('stream counter wording (the big number is drawn once, apart from these words): singular, none, plural, and raw sessions only when they differ', () => {
  assert.equal(streamsRunningText(0, 0), 'No streams running')
  assert.equal(streamsRunningText(1, 1), 'stream running')
  assert.equal(streamsRunningText(3, 3), 'streams running')
  assert.equal(streamsRunningText(2, 3), 'streams running (3 sessions)')
  assert.equal(streamsRunningText(1, 2), 'stream running (2 sessions)')
})

test('libraries total line', () => {
  assert.equal(librariesTotalText([3000, 108]), '3,108 items in 2 libraries')
  assert.equal(librariesTotalText([1]), '1 item in 1 library')
})
