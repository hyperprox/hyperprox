// The page head's shrink rule (two lines, so it cannot flicker at one) and MeshCentral's "Updates" figure.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/header-compact.test.tsx
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { UpdatesCard, UpdatesCardProgram } from '@hyperprox/types'
import { COMPACT_AT, EXPAND_AT, nextCompact } from '../lib/head-compact'
import { updatesStatWord } from '../lib/app-update'

test('the head shrinks past 64 px and grows back only under 16 px', () => {
  assert.equal(COMPACT_AT, 64); assert.equal(EXPAND_AT, 16)
  assert.equal(nextCompact(false, 64), false)
  assert.equal(nextCompact(false, 65), true)
  assert.equal(nextCompact(true, 40), true, 'between the lines it keeps what it was')
  assert.equal(nextCompact(false, 40), false)
  assert.equal(nextCompact(true, 16), true)
  assert.equal(nextCompact(true, 15), false)
})

test('a slow scroll down and back up toggles the head exactly once each way', () => {
  let s = false, flips = 0
  const ys = [...Array.from({ length: 51 }, (_, i) => i * 4), ...Array.from({ length: 51 }, (_, i) => 200 - i * 4)]
  for (const y of ys) { const n = nextCompact(s, y); if (n !== s) flips++; s = n }
  assert.equal(flips, 2)
})

test('the head keeps its place in the page the same height, and is never the scroll anchor', () => {
  const src = readFileSync(new URL('../components/layout/TopBar.tsx', import.meta.url), 'utf8')
  assert.match(src, /holdFlow/)
  const css = readFileSync(new URL('../components/layout/shell.module.css', import.meta.url), 'utf8')
  assert.match(css, /\.top \{[^}]*overflow-anchor: none/)
})

const prog = (over: Partial<UpdatesCardProgram> = {}): UpdatesCardProgram => ({ kind: 'update', name: 'MeshCentral', installed: '1.1.53', latest: '1.3.2', updateAvailable: true, notes: [], notesUrl: null, blocked: null, ...over })
const card = (programs: UpdatesCardProgram[]) => ({ plugin: 'meshcentral', checkedAt: null, programs, updatable: 0, updateAll: false }) as UpdatesCard

test('MeshCentral "Updates": the version waiting, up to date, or why not', () => {
  assert.deepEqual(updatesStatWord(card([prog()])), { text: '1.3.2 available', tone: 'warn' })
  assert.deepEqual(updatesStatWord(card([prog({ latest: null })])), { text: 'Update available', tone: 'warn' })
  assert.deepEqual(updatesStatWord(card([prog(), prog()])), { text: '2 updates available', tone: 'warn' })
  assert.deepEqual(updatesStatWord(card([prog({ updateAvailable: false, latest: '1.1.53' })])), { text: 'Up to date' })
  assert.deepEqual(updatesStatWord(card([])), { text: 'None found' })
  assert.deepEqual(updatesStatWord(null), { text: 'None found' })
  assert.doesNotMatch(updatesStatWord(card([prog()])).text, /Updates page/)
})
