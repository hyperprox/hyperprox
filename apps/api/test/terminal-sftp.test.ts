// Deck files (SFTP): path and name cleaning, the listing and recursive delete against an in-memory SFTP, and who may
// use the routes. The network side is the terminal's own connect(), covered by terminal-binding.test.ts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanPath, cleanName, listDir, removeTree, sftpText, SftpRefusal } from '../src/lib/sftp-session'
import { requiredRole } from '../src/lib/roles'

const D = 0o040755, F = 0o100644, L = 0o120777

/** A tiny in-memory SFTP: paths map to a mode; a directory's children are the paths one level below it. */
function fake(tree: Record<string, number>) {
  const kids = (dir: string) => Object.keys(tree).filter(p => p !== dir && p.slice(0, dir.length + 1) === (dir === '/' ? '/' : dir + '/') && !p.slice(dir.length + 1).replace(/^\//, '').includes('/'))
  const removed: string[] = []
  const sftp: any = {
    readdir: (p: string, cb: any) => cb(null, kids(p).map(k => ({ filename: k.split('/').pop(), attrs: { mode: tree[k], size: 5, mtime: 1 } }))),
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
  const names = (await listDir(sftp, '/h')).map(e => `${e.kind}:${e.name}`)
  assert.deepEqual(names, ['dir:a', 'dir:ln', 'file:b.txt'])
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
