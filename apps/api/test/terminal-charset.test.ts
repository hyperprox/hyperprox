import test from 'node:test'
import assert from 'node:assert/strict'
import { CHARSETS, codecFor, isCharset } from '../src/lib/terminal-charset'
import { SINGLE_BYTE } from '../src/lib/terminal-charset-tables'
import { normaliseHostSettings } from '../src/lib/terminal-host-settings'

test('every offered set has a full upper half', () => {
  assert.equal(CHARSETS[0], 'UTF-8')
  for (const c of CHARSETS.slice(1)) assert.equal([...SINGLE_BYTE[c]].length, 128, c)
})

test('UTF-8 split across packets arrives whole', () => {
  const c = codecFor('UTF-8'), b = Buffer.from('héllo €', 'utf8')
  assert.equal(c.decode(b.subarray(0, 2)) + c.decode(b.subarray(2, 9)) + c.decode(b.subarray(9)), 'héllo €')
})

test('single-byte sets decode output and encode keys both ways', () => {
  const cases: Array<[string, number[], string]> = [
    ['ISO-8859-1', [0x63, 0x61, 0x66, 0xe9], 'café'], ['ISO-8859-15', [0xa4], '€'], ['ISO-8859-2', [0xb9], 'š'],
    ['KOI8-R', [0xf0, 0xd2, 0xc9, 0xd7, 0xc5, 0xd4], 'Привет'], ['KOI8-U', [0xa4], 'є'], ['Win1251', [0xcf], 'П'], ['Win1252', [0x80], '€'],
    ['CP437', [0xc9, 0xcd, 0xbb], '╔═╗'], ['CP850', [0x9b], 'ø'], ['CP866', [0x8f], 'П'], ['HP-ROMAN8', [0xa1], 'À'], ['DEC-MCS', [0xd7], 'Œ'],
  ]
  for (const [set, bytes, text] of cases) {
    const c = codecFor(set)
    assert.equal(c.decode(Buffer.from(bytes)), text, set)
    assert.deepEqual([...c.encode(text)], bytes, set)
  }
})

test('a character the set cannot hold is sent as ?', () => {
  assert.deepEqual([...codecFor('ISO-8859-1').encode('a€b')], [0x61, 0x3f, 0x62])
})

test('the per-host setting accepts only offered sets, and UTF-8 is the default', () => {
  assert.equal(normaliseHostSettings({ charset: 'KOI8-R' }, 'ct-1').charset, 'KOI8-R')
  assert.equal(normaliseHostSettings({ charset: 'UTF-8' }, 'ct-1').charset, undefined)
  assert.equal(normaliseHostSettings({ charset: 'EBCDIC' }, 'ct-1').charset, undefined)
  assert.ok(isCharset('CP437') && !isCharset('nope'))
})

test('the details pane offers exactly the server\'s list', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../../frontend/components/terminal/SessionDetails.tsx', `file://${__filename}`), 'utf8')
  const list = JSON.parse(/const CHARSETS = (\[[^\]]+\])/.exec(src)![1].replace(/'/g, '"'))
  assert.deepEqual(list, [...CHARSETS])
})
