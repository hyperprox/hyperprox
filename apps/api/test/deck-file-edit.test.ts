// Editing a text file on a host (hpx-edit): save is a temp file + rename (never a truncate) that keeps mode and owner,
// a changed file is a conflict, line endings and character sets round-trip byte for byte, binaries and big files are
// refused by the server, and the routes are operator-only, audited, and never save without a Save request.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, readdirSync, lstatSync, symlinkSync, existsSync, chmodSync, chownSync, utimesSync, unlinkSync, renameSync, createReadStream, createWriteStream, realpathSync, readlinkSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadEditable, saveEditable, EditConflict, EDIT_MAX_BYTES, eolOf, decodeEditable, encodeEditable } from '../src/lib/deck-file-edit'
import { SftpRefusal, setSftpOpenerForTest, closeAllSftp } from '../src/lib/sftp-session'
import { parseOffer, HELPER_SCRIPT, HELPER_NAMES, HELPER_VERSION } from '../src/lib/deck-file-view'
import { requiredRole } from '../src/lib/roles'
import { registerGate } from '../src/lib/gate'
import { authRoutes } from '../src/routes/auth'
import { terminalSftpRoutes } from '../src/routes/terminal-sftp'
import { setBroker } from '../src/lib/vault/broker'
import { lock, isUnlocked } from '../src/lib/vault/state'
import { setCredentialTable } from '../src/lib/credentials'
import { setAuditSink } from '../src/lib/audit'
import { FakeBroker } from './fakes/fake-broker'
import { signIn } from './fakes/app'

const root = mkdtempSync(join(tmpdir(), 'hpx-edit-'))
const writes: string[] = []
const cb = (fn: () => any, done: any) => { try { done(null, fn()) } catch (e: any) { done(Object.assign(e, { code: e.code === 'ENOENT' ? 2 : e.code === 'EACCES' ? 3 : 4 })) } }
const attrs = (st: any) => ({ mode: st.mode, size: st.size, uid: st.uid, gid: st.gid, mtime: Math.floor(st.mtimeMs / 1000) })
// An SFTP that is a real folder; it records every path opened for writing, so "never truncate" is checked, not assumed.
const sftp: any = {
  stat: (p: string, d: any) => cb(() => attrs(statSync(p)), d),
  lstat: (p: string, d: any) => cb(() => attrs(lstatSync(p)), d),
  realpath: (p: string, d: any) => cb(() => realpathSync(p), d),
  readlink: (p: string, d: any) => cb(() => readlinkSync(p), d),
  unlink: (p: string, d: any) => cb(() => unlinkSync(p), d),
  rename: (a: string, b: string, d: any) => cb(() => renameSync(a, b), d),
  ext_openssh_rename: (a: string, b: string, d: any) => cb(() => renameSync(a, b), d),
  chmod: (p: string, m: number, d: any) => cb(() => chmodSync(p, m), d),
  chown: (p: string, u: number, g: number, d: any) => cb(() => chownSync(p, u, g), d),
  createReadStream: (p: string, o: any = {}) => createReadStream(p, o),
  createWriteStream: (p: string, o: any = {}) => { writes.push(p); return createWriteStream(p, { flags: o.flags, mode: o.mode }) },
}
let n = 0
const file = (content: string | Buffer, mode = 0o644, name = `f${n++}.txt`) => { const p = join(root, name); writeFileSync(p, content); chmodSync(p, mode); return p }
const base = (l: Awaited<ReturnType<typeof loadEditable>>) => l.base
// The host's "device:inode", as `stat` reports it on a real host.
const inodeOf = async (real: string) => { const st = statSync(real); return `${st.dev}:${st.ino}` }
const save = (p: string, l: Awaited<ReturnType<typeof loadEditable>>, text: string, extra: object = {}) =>
  saveEditable(sftp, p, { text, encoding: l.encoding, eol: l.eol, bom: l.bom, base: base(l), identity: l.identity, ...extra }, { inodeOf: l.identity.inode ? inodeOf : undefined })

test('save writes a temp file in the same folder and renames it: the original is never truncated', async () => {
  const p = file('one\ntwo\n')
  const inode = statSync(p).ino
  const l = await loadEditable(sftp, p)
  writes.length = 0
  await save(p, l, 'one\nTWO\nthree\n')
  assert.equal(readFileSync(p, 'utf8'), 'one\nTWO\nthree\n')
  assert.equal(writes.length, 1); assert.notEqual(writes[0], p, 'the real path is never opened for writing')
  assert.match(writes[0], /\.hpx-edit-[0-9a-f]{12}\.part$/); assert.equal(join(writes[0], '..'), root, 'beside the original')
  assert.notEqual(statSync(p).ino, inode, 'replaced by rename, not rewritten in place')
  assert.deepEqual(readdirSync(root).filter(x => x.endsWith('.part')), [], 'no temp file left behind')
})

test('mode (including setuid/sticky bits) and owner are kept', async () => {
  const p = file('#!/bin/sh\n', 0o750, 'run.sh'); chmodSync(p, 0o4750)
  const uid = process.getuid!() === 0 ? 4242 : process.getuid!(), gid = process.getuid!() === 0 ? 4343 : process.getgid!()
  chownSync(p, uid, gid); chmodSync(p, 0o4750)
  const l = await loadEditable(sftp, p)
  assert.deepEqual([l.mode, l.uid, l.gid], [0o4750, uid, gid])
  const r = await save(p, l, '#!/bin/sh\necho hi\n')
  const st = statSync(p)
  assert.deepEqual([st.mode & 0o7777, st.uid, st.gid], [0o4750, uid, gid])
  assert.deepEqual([r.mode, r.uid, r.gid], [0o4750, uid, gid])
})

test('a link is kept: the file it points to is replaced', async () => {
  const real = file('target\n', 0o600, 'real.conf'); const link = join(root, 'link.conf'); symlinkSync(real, link)
  const l = await loadEditable(sftp, link)
  await save(link, l, 'target edited\n')
  assert.ok(lstatSync(link).isSymbolicLink()); assert.equal(readFileSync(real, 'utf8'), 'target edited\n'); assert.equal(statSync(real).mode & 0o777, 0o600)
})

test('a link swapped in after the open is refused, even with Overwrite; nothing is written anywhere', async () => {
  const dir = join(root, 'swap'); mkdirSync(dir)
  const mine = join(dir, 'mine.conf'); writeFileSync(mine, 'mine\n')
  const other = file('secret\n', 0o600, 'other.conf')
  const l = await loadEditable(sftp, mine, { inodeOf })
  // Replace the file with a link to somewhere else, same size and text so no other check would notice.
  unlinkSync(mine); writeFileSync(other, 'mine\n'); symlinkSync(other, mine)
  for (const overwrite of [false, true]) {
    await assert.rejects(save(mine, l, 'pwned\n', { overwrite }), (e: any) => e instanceof SftpRefusal && e.code === 'moved' && e.status === 409)
  }
  assert.equal(readFileSync(other, 'utf8'), 'mine\n')
})

test('a folder in the path swapped for a link is refused; a file replaced by another (new inode) is refused', async () => {
  const a = join(root, 'pa'); mkdirSync(a); const f = join(a, 'x.txt'); writeFileSync(f, 'x\n')
  const l = await loadEditable(sftp, f, { inodeOf })
  const b = join(root, 'pb'); mkdirSync(b); writeFileSync(join(b, 'x.txt'), 'x\n')
  renameSync(a, join(root, 'pa-old')); symlinkSync(b, a)
  await assert.rejects(save(f, l, 'y\n', { overwrite: true }), (e: any) => e.code === 'moved')
  assert.equal(readFileSync(join(b, 'x.txt'), 'utf8'), 'x\n')
  const g = file('same\n'); const lg = await loadEditable(sftp, g, { inodeOf })
  const t = g + '.new'; writeFileSync(t, 'same\n'); renameSync(t, g)
  await assert.rejects(save(g, lg, 'z\n', { overwrite: true }), (e: any) => e.code === 'moved')
  assert.equal(readFileSync(g, 'utf8'), 'same\n')
})

test('saving twice from one open works: the identity follows the file just written', async () => {
  const p = file('one\n'); const l = await loadEditable(sftp, p, { inodeOf })
  const s1 = await save(p, l, 'two\n')
  await save(p, { ...l, base: { size: s1.size, mtime: s1.mtime, hash: s1.hash }, identity: s1.identity }, 'three\n')
  assert.equal(readFileSync(p, 'utf8'), 'three\n')
})

test('a file changed on the server since it was opened is a conflict; Overwrite saves it', async () => {
  const p = file('mine\n')
  const l = await loadEditable(sftp, p)
  writeFileSync(p, 'someone else wrote more\n')
  await assert.rejects(save(p, l, 'mine edited\n'), (e: any) => e instanceof EditConflict && e.status === 409 && e.code === 'changed' && /Changed on the server since you opened it/.test(e.message) && e.current.size === 24)
  assert.equal(readFileSync(p, 'utf8'), 'someone else wrote more\n', 'nothing written on a conflict')
  assert.deepEqual(readdirSync(root).filter(x => x.endsWith('.part')), [])
  await save(p, l, 'mine edited\n', { overwrite: true })
  assert.equal(readFileSync(p, 'utf8'), 'mine edited\n')
})

test('a rewrite with the same size in the same second is still caught (checksum)', async () => {
  const p = file('aaaa\n')
  const l = await loadEditable(sftp, p)
  const t = statSync(p).mtime
  writeFileSync(p, 'bbbb\n'); utimesSync(p, t, t)
  await assert.rejects(save(p, l, 'cccc\n'), EditConflict)
})

test('CRLF files keep CRLF exactly, and a file with no final newline stays without one', async () => {
  const p = file('a\r\nb\r\nc')
  const l = await loadEditable(sftp, p)
  assert.equal(l.eol, 'crlf'); assert.equal(l.text, 'a\nb\nc', 'the page edits LF text')
  await save(p, l, 'a\nB\nc\nd')
  assert.equal(readFileSync(p).toString('latin1'), 'a\r\nB\r\nc\r\nd')
  const q = file('x\ny\n'); const lq = await loadEditable(sftp, q); assert.equal(lq.eol, 'lf')
  await save(q, lq, 'x\nz\n'); assert.equal(readFileSync(q, 'latin1'), 'x\nz\n')
})

test('mixed line endings and lone carriage returns are refused rather than rewritten; a UTF-8 BOM is kept', async () => {
  assert.equal(eolOf('a\r\nb\nc'), 'mixed'); assert.equal(eolOf('a\rb'), 'mixed')
  await assert.rejects(loadEditable(sftp, file('a\r\nb\nc\n')), (e: any) => e.code === 'mixed_eol')
  const p = file(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('héllo\n')]))
  const l = await loadEditable(sftp, p); assert.equal(l.bom, true); assert.equal(l.text, 'héllo\n')
  await save(p, l, 'héllo wörld\n')
  assert.deepEqual([...readFileSync(p).subarray(0, 3)], [0xef, 0xbb, 0xbf])
})

test('binary files are refused on open and on save; a NUL in the text is refused', async () => {
  await assert.rejects(loadEditable(sftp, file(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]), 0o644, 'a.png')), (e: any) => e.code === 'binary' && e.status === 415 && /not a text file/.test(e.message))
  const p = file('text\n'); const l = await loadEditable(sftp, p)
  await assert.rejects(save(p, l, 'te\0xt\n'), (e: any) => e.code === 'binary')
  assert.equal(readFileSync(p, 'utf8'), 'text\n')
})

test('the 5 MB limit is enforced on open and on save', async () => {
  const big = file(Buffer.alloc(EDIT_MAX_BYTES + 1, 0x61), 0o644, 'big.log')
  await assert.rejects(loadEditable(sftp, big), (e: any) => e.code === 'too_large' && e.status === 413)
  const ok = file(Buffer.alloc(EDIT_MAX_BYTES, 0x61), 0o644, 'edge.log'); const l = await loadEditable(sftp, ok)
  assert.equal(l.base.size, EDIT_MAX_BYTES)
  await assert.rejects(save(ok, l, 'a'.repeat(EDIT_MAX_BYTES + 1)), (e: any) => e.code === 'too_large')
  assert.equal(statSync(ok).size, EDIT_MAX_BYTES)
})

test('a non-UTF-8 file round-trips through the host character set, byte for byte; without a set it is refused', async () => {
  const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x80, 0x0a]) // "café\n€\n" in Windows-1252
  const p = file(bytes)
  await assert.rejects(loadEditable(sftp, p), (e: any) => e.code === 'encoding' && /character set/.test(e.message))
  const l = await loadEditable(sftp, p, { charset: 'Win1252' })
  assert.equal(l.encoding, 'Win1252'); assert.equal(l.text, 'café\n€\n')
  await save(p, l, 'café\n€\nnaïve\n')
  assert.deepEqual([...readFileSync(p)], [...bytes, 0x6e, 0x61, 0xef, 0x76, 0x65, 0x0a])
  await assert.rejects(save(p, await loadEditable(sftp, p, { charset: 'Win1252' }), 'emoji 😀\n'), (e: any) => e.code === 'unencodable')
  assert.equal(statSync(p).size, bytes.length + 6, 'a character the set cannot hold is never saved as "?"')
  assert.deepEqual(decodeEditable(Buffer.from('plain\n'), 'Win1252').encoding, 'utf-8', 'valid UTF-8 stays UTF-8')
  assert.equal(encodeEditable('a\nb', { encoding: 'utf-8', eol: 'crlf', bom: false }).toString(), 'a\r\nb')
})

test('a folder, a missing file and a file removed while editing are refused', async () => {
  await assert.rejects(loadEditable(sftp, root), (e: any) => e instanceof SftpRefusal)
  const p = file('x\n'); const l = await loadEditable(sftp, p); unlinkSync(p)
  await assert.rejects(save(p, l, 'y\n'), (e: any) => e.code === 'gone' && e.status === 404)
  assert.equal(existsSync(p), false, 'never re-created behind the person')
})

test('the helper installs hpx-edit and its offer is an edit request; it saves nothing', () => {
  assert.deepEqual([...HELPER_NAMES], ['hpx-open', 'hpx-get', 'hpx-edit']); assert.ok(HELPER_VERSION >= 3)
  assert.deepEqual(parseOffer('edit\n/etc/hosts\n'), { action: 'edit', path: '/etc/hosts' })
  assert.equal(parseOffer('write\n/etc/hosts\n'), null)
  assert.match(HELPER_SCRIPT, /hpx-edit\) act=edit/); assert.match(HELPER_SCRIPT, /Ctrl\/Cmd\+S/)
})

test('the real hpx-edit script writes an edit offer, refuses binaries and big files up front, and --help describes it', () => {
  const home = mkdtempSync(join(tmpdir(), 'hpx-home-')); const bin = join(home, 'hpx-edit'); writeFileSync(bin, HELPER_SCRIPT)
  const run = (args: string[]) => spawnSync('setsid', ['-w', 'sh', bin, ...args], { cwd: home, env: { PATH: process.env.PATH ?? '', HOME: home }, encoding: 'utf8' })
  writeFileSync(join(home, 'a.conf'), 'x=1\n'); writeFileSync(join(home, 'b.bin'), Buffer.from([1, 0, 2, 3])); writeFileSync(join(home, 'big.txt'), Buffer.alloc(EDIT_MAX_BYTES + 1, 0x61))
  const ok = run(['a.conf']); assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /\x1b\]5113;hpx;v=1;n=[0-9a-f]{32}\x07/)
  const offer = readFileSync(join(home, '.cache/hpx-offers', readdirSync(join(home, '.cache/hpx-offers'))[0]), 'utf8')
  assert.deepEqual(parseOffer(offer), { action: 'edit', path: join(realpathSync(home), 'a.conf') })
  assert.equal(readFileSync(join(home, 'a.conf'), 'utf8'), 'x=1\n', 'the helper never writes the file')
  assert.match(run(['b.bin']).stderr, /not a text file/); assert.match(run(['big.txt']).stderr, /over 5 MB/)
  const h = run(['--help']); assert.equal(h.status, 0); assert.match(h.stdout, /hpx-edit FILE/); assert.match(h.stdout, /never saves/)
})

// -- the routes ------------------------------------------------------------------------------------------------------
const broker = new FakeBroker()
broker.addUser('op@example.com', 'operator master password', 'operator')
broker.addUser('view@example.com', 'viewer master password', 'viewer')
let app: FastifyInstance
let cookie = '', viewerCookie = ''
const audits: Array<{ action: string; resource: string; details?: any }> = []
before(async () => {
  setBroker(broker)
  setAuditSink({ async write(row) { audits.push(row as any) } })
  setCredentialTable({ credential: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) } })
  process.env.ENV_FILE_PATH = '/nonexistent/hyperprox-test.env'
  app = Fastify({ logger: false })
  await registerGate(app)
  await app.register(authRoutes, { prefix: '/api/auth' })
  await app.register(terminalSftpRoutes, { prefix: '/api/terminal/sftp' })
  await app.ready()
  cookie = (await signIn(app, 'op@example.com', 'operator master password')).cookie
  viewerCookie = (await signIn(app, 'view@example.com', 'viewer master password')).cookie
  setSftpOpenerForTest(() => ({ sftp, home: root, host: '10.20.0.31:22', user: 'root' }))
})
after(async () => { setSftpOpenerForTest(null); closeAllSftp(); setAuditSink(null); if (isUnlocked()) await lock('manual'); await app.close() })
const edit = (method: 'GET' | 'POST', payload: any, ck = cookie, q = '') => app.inject({ method, url: `/api/terminal/sftp/lxc-131/edit${q}`, headers: { cookie: ck }, ...(payload !== undefined ? { payload } : {}) })

test('role: opening and saving are operator-only, same as the rest of Files', () => {
  assert.equal(requiredRole('GET', '/api/terminal/sftp/lxc-131/edit'), 'operator')
  assert.equal(requiredRole('POST', '/api/terminal/sftp/lxc-131/edit'), 'operator')
  assert.equal(requiredRole('POST', '/api/terminal/sftp/lxc-131/offer'), 'operator')
})

test('routes: a viewer is refused; an operator opens, saves, and both are audited with path and host; a conflict is a 409 with nothing written', async () => {
  const p = file('port=1\n', 0o644, 'app.conf')
  assert.equal((await edit('GET', undefined, viewerCookie, `?path=${encodeURIComponent(p)}`)).statusCode, 403)
  assert.equal((await edit('POST', { path: p }, viewerCookie)).statusCode, 403)
  const o = await edit('GET', undefined, cookie, `?path=${encodeURIComponent(p)}`)
  assert.equal(o.statusCode, 200, o.body)
  const d = o.json().data
  assert.deepEqual([d.text, d.eol, d.encoding, d.bom], ['port=1\n', 'lf', 'utf-8', false])
  const body = { path: p, text: 'port=2\n', encoding: d.encoding, eol: d.eol, bom: d.bom, base: d.base, editToken: d.editToken }
  writeFileSync(p, 'port=9\nchanged\n')
  const c = await edit('POST', body)
  assert.equal(c.statusCode, 409); assert.equal(c.json().code, 'changed'); assert.match(c.json().error, /Changed on the server since you opened it/)
  assert.equal(readFileSync(p, 'utf8'), 'port=9\nchanged\n')
  assert.ok(!audits.some(a => a.action === 'deck.sftp.edit_save'), 'a refused save is not logged as a save')
  const s = await edit('POST', { ...body, overwrite: true })
  assert.equal(s.statusCode, 200, s.body); assert.equal(readFileSync(p, 'utf8'), 'port=2\n')
  assert.ok(audits.some(a => a.action === 'deck.sftp.edit_open' && a.details?.path === p && a.details?.host === '10.20.0.31:22'))
  const a = audits.find(x => x.action === 'deck.sftp.edit_save')!
  assert.equal(a.details.path, p); assert.equal(a.details.host, '10.20.0.31:22'); assert.equal(a.details.overwrite, true)
})

test('routes: a save without the token from an open is refused with nothing written', async () => {
  const p = file('keep\n', 0o644, 'tok.conf'); const d = (await edit('GET', undefined, cookie, `?path=${encodeURIComponent(p)}`)).json().data
  assert.equal(typeof d.editToken, 'string'); assert.equal(d.identity, undefined, 'the identity stays on the server')
  const body = { path: p, text: 'x\n', encoding: 'utf-8', eol: 'lf', bom: false, base: d.base }
  for (const editToken of [undefined, 'forged']) {
    const r = await edit('POST', { ...body, editToken, overwrite: true })
    assert.equal(r.statusCode, 409); assert.equal(r.json().code, 'reopen')
  }
  const other = file('other\n', 0o644, 'tok2.conf')
  assert.equal((await edit('POST', { ...body, path: other, editToken: d.editToken })).json().code, 'reopen', 'a token is for one path')
  assert.equal(readFileSync(p, 'utf8'), 'keep\n'); assert.equal(readFileSync(other, 'utf8'), 'other\n')
})

test('routes: the server re-checks binary and size on save, and rejects a character set the host is not set to', async () => {
  const p = file('ok\n', 0o644, 'check.txt'); const d = (await edit('GET', undefined, cookie, `?path=${encodeURIComponent(p)}`)).json().data
  const body = { path: p, encoding: 'utf-8', eol: 'lf', bom: false, base: d.base, editToken: d.editToken }
  assert.equal((await edit('POST', { ...body, text: 'a\0b' })).json().code, 'binary')
  assert.equal((await edit('POST', { ...body, text: 'a'.repeat(EDIT_MAX_BYTES + 1) })).json().code, 'too_large')
  assert.equal((await edit('POST', { ...body, text: 'x', encoding: 'Win1252' })).statusCode, 400)
  assert.equal((await edit('POST', { ...body, text: 'x', eol: 'cr' })).statusCode, 400)
  assert.equal((await edit('POST', { path: p, text: 'x' })).statusCode, 400, 'no base: not a valid save')
  assert.equal(readFileSync(p, 'utf8'), 'ok\n')
  const bin = file(Buffer.from([0, 1, 2, 3]), 0o644, 'b.bin')
  const r = await edit('GET', undefined, cookie, `?path=${encodeURIComponent(bin)}`)
  assert.equal(r.statusCode, 415); assert.match(r.json().error, /not a text file/)
})
