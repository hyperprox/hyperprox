import { test } from 'node:test'
import assert from 'node:assert/strict'
import { humanSize, joinPath, parentOf, crumbs, filterRows, percent, downloadUrl, splitName, clampFiles, filesWidthKey, FILES_MIN, searchUrl, EMPTY_SEARCH, lineReader, splitRel } from '../lib/deck/files'

test('sizes read naturally', () => {
  assert.equal(humanSize(0), '0 B'); assert.equal(humanSize(1536), '1.5 KB'); assert.equal(humanSize(5 * 1024 ** 3), '5.0 GB'); assert.equal(humanSize(-1), '')
})
test('paths join, climb and split into crumbs', () => {
  assert.equal(joinPath('/', 'a'), '/a'); assert.equal(joinPath('/home/u/', 'a'), '/home/u/a')
  assert.equal(parentOf('/home/u'), '/home'); assert.equal(parentOf('/home'), '/'); assert.equal(parentOf('/'), '/')
  assert.deepEqual(crumbs('/home/u').map(c => c.path), ['/', '/home', '/home/u'])
})
test('the filter is a case-insensitive fragment', () => {
  const rows = [{ name: 'Readme.md', kind: 'file', size: 1, mtime: 0, mode: 0 }, { name: 'src', kind: 'dir', size: 0, mtime: 0, mode: 0 }] as const
  assert.equal(filterRows([...rows], 'READ').length, 1); assert.equal(filterRows([...rows], '').length, 2)
})
test('progress stays under 100 until done', () => {
  assert.equal(percent({ sent: 100, size: 100, state: 'sending' }), 99); assert.equal(percent({ sent: 50, size: 200, state: 'sending' }), 25)
  assert.equal(percent({ sent: 0, size: 0, state: 'done' }), 100)
})
test('the download link carries an encoded path', () => { assert.equal(downloadUrl('lxc-1', '/a b/c'), '/api/terminal/sftp/lxc-1/download?path=%2Fa%20b%2Fc') })

test('a long name keeps its extension: the middle is what an ellipsis cuts', () => {
  assert.deepEqual(splitName('short.mkv'), { head: 'short.mkv', tail: '' })
  const s = splitName('default10x10 (2021).mkv')
  assert.equal(s.head + s.tail, 'default10x10 (2021).mkv')
  assert.match(s.tail, /\.mkv$/)
  assert.ok(s.tail.length <= 8)
  assert.equal(splitName('a-very-long-name-without-an-extension').tail.length, 6)
})

test('the Files width stays within the window and is remembered per person', () => {
  assert.equal(clampFiles(50, 1920), FILES_MIN)
  assert.equal(clampFiles(5000, 1920), 1000)
  assert.equal(clampFiles(900, 1000), 580, 'the terminal keeps room')
  assert.notEqual(filesWidthKey('a@example.com'), filesWidthKey('b@example.com'))
  assert.equal(filesWidthKey('A@Example.com'), filesWidthKey('a@example.com'))
})

test('a search request carries only what was asked, sizes in bytes, and refuses an empty or slashed name', () => {
  const url = searchUrl('lxc-101', '/srv/media', { ...EMPTY_SEARCH, name: '*.mkv', type: 'f', largerMB: '1.5', within: '1440', oneFs: true })
  assert.equal(typeof url, 'string')
  const q = new URL(url as string, 'http://x').searchParams
  assert.deepEqual(Object.fromEntries(q), { path: '/srv/media', name: '*.mkv', type: 'f', larger: String(1.5 * 1024 * 1024), within: '1440', onefs: '1' })
  assert.ok(new URL(searchUrl('h', '/', { ...EMPTY_SEARCH, name: '', withText: true, text: 'needle' }) as string, 'http://x').searchParams.get('text') === 'needle')
  assert.equal(new URL(searchUrl('h', '/', { ...EMPTY_SEARCH, name: 'x', withText: false, text: 'ignored' }) as string, 'http://x').searchParams.has('text'), false)
  assert.ok(typeof searchUrl('h', '/', EMPTY_SEARCH) === 'object')
  assert.ok(typeof searchUrl('h', '/', { ...EMPTY_SEARCH, name: 'a/b' }) === 'object')
  assert.ok(typeof searchUrl('h', '/', { ...EMPTY_SEARCH, name: 'a', largerMB: 'lots' }) === 'object')
})

test('streamed search lines are read whole, however the chunks fall', () => {
  const got: any[] = []
  const feed = lineReader(o => got.push(o))
  feed('{"hit":{"path":"a'); feed('"}}\n{"hit":'); feed('{"path":"b"}}\n{"end":{"count":2}}'); feed('', true)
  assert.deepEqual(got, [{ hit: { path: 'a' } }, { hit: { path: 'b' } }, { end: { count: 2 } }])
  assert.deepEqual(splitRel('Movies/Old/x.mkv'), { dir: 'Movies/Old', name: 'x.mkv' })
  assert.deepEqual(splitRel('x.mkv'), { dir: '', name: 'x.mkv' })
})
