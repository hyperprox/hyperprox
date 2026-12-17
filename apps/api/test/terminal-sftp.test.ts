// Deck files (SFTP): path and name cleaning, the listing and recursive delete against an in-memory SFTP, and who may
// use the routes. The network side is the terminal's own connect(), covered by terminal-binding.test.ts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanPath, cleanName, listDir, removeTree, contentDisposition, readDirCapped, MAX_ENTRIES, LINK_STAT_CONCURRENCY, sftpText, SftpRefusal, deleteRefusal, deleteLands, replaceFile, holdForTest, heldSftp } from '../src/lib/sftp-session'
import { emitSessionEndForTest } from '../src/lib/auth'
import { requiredRole } from '../src/lib/roles'
import { validateHeaderValue } from 'node:http'

const D = 0o040755, F = 0o100644, L = 0o120777

/** A tiny in-memory SFTP: paths map to a mode; a directory's children are the paths one level below it. */
function fake(tree: Record<string, number>) {
  const kids = (dir: string) => Object.keys(tree).filter(p => p !== dir && p.slice(0, dir.length + 1) === (dir === '/' ? '/' : dir + '/') && !p.slice(dir.length + 1).replace(/^\//, '').includes('/'))
  const removed: string[] = []
  const list = (p: string) => kids(p).map(k => ({ filename: k.split('/').pop(), attrs: { mode: tree[k], size: 5, mtime: 1 } }))
  const open = new Map<string, number>() // handle -> how far it has read
  const sftp: any = {
    // A folder is read through a handle, a batch of 100 at a time, ending with an EOF error (code 1) as ssh2 does.
    opendir: (p: string, cb: any) => (tree[p] === D ? (open.set(p, 0), cb(null, Buffer.from(p))) : cb(Object.assign(new Error('no'), { code: 2 }))),
    readdir: (h: Buffer, cb: any) => {
      const p = h.toString(), at = open.get(p)!, all = list(p)
      if (at >= all.length) return cb(Object.assign(new Error('EOF'), { code: 1 }))
      open.set(p, at + 100); sftp.batches++
      cb(null, [{ filename: '.', attrs: { mode: D } }, ...all.slice(at, at + 100)])
    },
    close: (h: Buffer, cb: any) => { open.delete(h.toString()); cb() },
    batches: 0,
    lstat: (p: string, cb: any) => (p in tree ? cb(null, { mode: tree[p] }) : cb(Object.assign(new Error('no'), { code: 2 }))),
    stat: (p: string, cb: any) => (p in tree ? cb(null, { mode: tree[p] === L ? D : tree[p] }) : cb(Object.assign(new Error('no'), { code: 2 }))),
    unlink: (p: string, cb: any) => { removed.push(p); delete tree[p]; cb() },
    rmdir: (p: string, cb: any) => { removed.push(p); delete tree[p]; cb() },
  }
  return { sftp, removed }
}

test('paths are made absolute from home and cleaned', () => {
  assert.equal(cleanPath('', '/home/u'), '/home/u')
  assert.equal(cleanPath('docs/a', '/home/u'), '/home/u/docs/a')
  assert.equal(cleanPath('/etc//ssh/', '/home/u'), '/etc/ssh')
  assert.equal(cleanPath('../x', '/home/u'), '/home/x')
  assert.throws(() => cleanPath('a\0b', '/h'), SftpRefusal)
})

test('an upload name is one file name, never a path', () => {
  assert.equal(cleanName(' a.txt '), 'a.txt')
  for (const bad of ['', '.', '..', 'a/b', '../x', 'a\0']) assert.throws(() => cleanName(bad), SftpRefusal)
})

test('a listing puts folders first, hides . and .., and treats a link to a folder as a folder', async () => {
  const { sftp } = fake({ '/h': D, '/h/b.txt': F, '/h/a': D, '/h/ln': L })
  const { entries, truncated } = await listDir(sftp, '/h')
  assert.deepEqual(entries.map(e => `${e.kind}:${e.name}`), ['dir:a', 'dir:ln', 'file:b.txt'])
  assert.equal(truncated, false)
})

test('a download name that cannot go in a header is made safe: ASCII fallback, real name in filename*', () => {
  for (const name of ['naïve.txt', '日本語.pdf', 'tab\there', 'bell\x07\r\nx.txt', 'q"uo\\te.txt', 'emoji-😀.png', '\ud800lone', '']) {
    const v = contentDisposition(name)
    assert.doesNotThrow(() => validateHeaderValue('Content-Disposition', v), JSON.stringify(name))
    const ascii = /filename="([^"]*)"/.exec(v)![1]
    assert.match(ascii, /^[\x20-\x7e]+$/)
    assert.equal(/["\\]/.test(ascii), false)
    if (name && !/[\ud800-\udfff]/.test(name.replace(/😀/g, ''))) assert.equal(decodeURIComponent(/filename\*=UTF-8''(.*)$/.exec(v)![1]), name)
  }
  assert.equal(contentDisposition('plain.txt'), `attachment; filename="plain.txt"; filename*=UTF-8''plain.txt`)
})

test('a huge folder is listed up to the cap and says so; the rest is never read', async () => {
  const tree: Record<string, number> = { '/big': D }
  for (let i = 0; i < MAX_ENTRIES + 500; i++) tree[`/big/f${i}`] = F
  const { sftp } = fake(tree)
  const { entries, truncated } = await listDir(sftp, '/big')
  assert.equal(entries.length, MAX_ENTRIES)
  assert.equal(truncated, true)
  assert.ok(sftp.batches <= MAX_ENTRIES / 100 + 1, `read ${sftp.batches} batches`)
  const small = await readDirCapped(sftp, '/big', 150)
  assert.deepEqual([small.items.length, small.truncated], [150, true])
})

test('links are looked up a few at a time', async () => {
  const tree: Record<string, number> = { '/h': D }
  for (let i = 0; i < 100; i++) tree[`/h/l${i}`] = L
  const { sftp } = fake(tree)
  let now = 0, most = 0
  const stat = sftp.stat
  sftp.stat = (p: string, cb: any) => { now++; most = Math.max(most, now); setImmediate(() => { now--; stat(p, cb) }) }
  const { entries } = await listDir(sftp, '/h')
  assert.equal(entries.filter(e => e.kind === 'dir').length, 100)
  assert.ok(most <= LINK_STAT_CONCURRENCY && most > 1, `at most ${most} at once`)
})

test('deleting a folder too big to walk is refused before anything is removed', async () => {
  const tree: Record<string, number> = { '/h/d': D, '/h/d/s': D }
  for (let i = 0; i < MAX_ENTRIES + 10; i++) tree[`/h/d/s/f${i}`] = F
  const { sftp, removed } = fake(tree)
  await assert.rejects(removeTree(sftp, '/h/d'), (e: any) => e instanceof SftpRefusal && /more than 20,000/.test(e.message))
  assert.deepEqual(removed, [])
})

test('deleting a folder removes its contents first, deepest first', async () => {
  const { sftp, removed } = fake({ '/h/d': D, '/h/d/x': F, '/h/d/s': D, '/h/d/s/y': F })
  assert.equal(await removeTree(sftp, '/h/d'), 4)
  assert.deepEqual(removed, ['/h/d/s/y', '/h/d/s', '/h/d/x', '/h/d'].sort((a, b) => removed.indexOf(a) - removed.indexOf(b)))
  assert.equal(removed[removed.length - 1], '/h/d')
  assert.ok(removed.indexOf('/h/d/s/y') < removed.indexOf('/h/d/s'))
})

test('SFTP errors are described, not quoted', () => {
  assert.match(sftpText({ code: 3 }, '/root/x'), /Permission denied/)
  assert.match(sftpText({ code: 2 }, '/x'), /does not exist/)
})

test('only an operator or above may touch files, reads included', () => {
  assert.equal(requiredRole('GET', '/api/terminal/sftp/lxc-100/list'), 'operator')
  assert.equal(requiredRole('GET', '/api/terminal/sftp/lxc-100/download'), 'operator')
  for (const op of ['upload', 'mkdir', 'rename', 'delete']) assert.equal(requiredRole('POST', `/api/terminal/sftp/lxc-100/${op}`), 'operator')
})

test('the delete guard refuses shallow paths, the home folder and anything that holds it, by path and by where it leads', () => {
  const home = '/home/u'
  for (const p of ['/', '/etc', '/home', '/home/u', '/home/u/']) assert.ok(deleteRefusal(p, p, home), p)
  assert.ok(deleteRefusal('/home/u/link', '/', home), 'a path that really leads to the root')
  assert.ok(deleteRefusal('/srv/data', '/home', home), 'a path that really leads to a folder above home')
  assert.equal(deleteRefusal('/home/u/docs', '/home/u/docs', home), null)
  assert.equal(deleteRefusal('/srv/app/cache', '/srv/app/cache', home), null)
  assert.equal(deleteRefusal('/home/other/x', '/home/other/x', home), null)
})

test('a delete lands where it really leads: a link is judged by its own place, not by its target', async () => {
  const sftp: any = {
    lstat: (p: string, cb: any) => cb(null, { mode: p === '/srv/ln' ? L : D }),
    realpath: (p: string, cb: any) => cb(null, p === '/srv' ? '/srv' : p === '/real/dir' ? '/' : p),
  }
  assert.equal(await deleteLands(sftp, '/srv/ln'), '/srv/ln')
  assert.equal(await deleteLands(sftp, '/real/dir'), '/')
})

test('replacing a file is atomic where the host can, and loses nothing where it cannot', async () => {
  const files = new Map<string, string>([['/d/t', 'old'], ['/d/t.part', 'new']])
  const mv = (a: string, b: string, cb: any) => { if (!files.has(a)) return cb(new Error('no such')); files.set(b, files.get(a)!); files.delete(a); cb() }
  // OpenSSH posix-rename: one step.
  await replaceFile({ ext_openssh_rename: mv } as any, '/d/t.part', '/d/t', 'x')
  assert.deepEqual([...files], [['/d/t', 'new']])
  // No such extension: the old file is set aside, the new one moved in, the old one removed.
  files.set('/d/t.part', 'newer')
  const plain: any = { ext_openssh_rename: (_a: any, _b: any, cb: any) => cb(new Error('Server does not support this extended request')), rename: mv, unlink: (p: string, cb: any) => { files.delete(p); cb() } }
  await replaceFile(plain, '/d/t.part', '/d/t', 'x')
  assert.deepEqual([...files], [['/d/t', 'newer']])
  // The move fails: the old file is put back.
  files.set('/d/t.part', 'lost')
  const failing: any = { ...plain, rename: (a: string, b: string, cb: any) => (a === '/d/t.part' ? cb(new Error('disk full')) : mv(a, b, cb)) }
  await assert.rejects(replaceFile(failing, '/d/t.part', '/d/t', 'x'), /disk full/)
  assert.equal(files.get('/d/t'), 'newer', 'the file that was there is still there')
})

test('a session ending closes only the connections that session opened', () => {
  const c: any = { end: () => undefined }
  holdForTest('a\u0000h1', { sftp: {} as any, client: c, home: '/', host: 'x', sid: 'sid-a' })
  holdForTest('b\u0000h1', { sftp: {} as any, client: c, home: '/', host: 'x', sid: 'sid-b' })
  emitSessionEndForTest('sid-a')
  assert.deepEqual(heldSftp(), ['sid-b'])
  emitSessionEndForTest(null)
  assert.deepEqual(heldSftp(), [])
})
