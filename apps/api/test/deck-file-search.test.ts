// Deck file search: the find command is built from single-quoted words (nothing the browser sends is read by a shell
// as code), real searches against a temp folder through the route (name, wildcard, text, type, size, age, caps), a
// host with no shell walked through SFTP instead, stopping, and the role, rate limit and audit row.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readdirSync, statSync, utimesSync, rmSync, opendirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerGate } from '../src/lib/gate'
import { authRoutes } from '../src/routes/auth'
import { terminalSftpRoutes, SEARCHES_PER_MINUTE, resetSearchLimiterForTest, uploadCap, setMaxUploadForTest } from '../src/routes/terminal-sftp'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setBroker } from '../src/lib/vault/broker'
import { lock, isUnlocked } from '../src/lib/vault/state'
import { setCredentialTable } from '../src/lib/credentials'
import { setAuditSink } from '../src/lib/audit'
import { setSftpOpenerForTest, closeAllSftp } from '../src/lib/sftp-session'
import { requiredRole } from '../src/lib/roles'
import { findArgs, findCommand, parseSearch, namePattern, nameRegExp, recordSplitter, searchWithFind, shq, NO_TIMEOUT_MARK, type ExecChannel } from '../src/lib/deck-file-search'
import { SftpRefusal } from '../src/lib/sftp-session'
import { FakeBroker } from './fakes/fake-broker'
import { signIn } from './fakes/app'

const GNU_FIND = /GNU findutils/.test(spawnSync('find', ['--version'], { encoding: 'utf8' }).stdout ?? '')

const broker = new FakeBroker()
broker.addUser('op@example.com', 'operator master password', 'operator')
let app: FastifyInstance
let cookie = ''
const audits: Array<{ action: string; resource: string; details?: any }> = []
let top = ''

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
  top = mkdtempSync(join(tmpdir(), 'hpx-search-'))
  resetSearchLimiterForTest(100_000)
})
after(async () => { resetSearchLimiterForTest(); setSftpOpenerForTest(null); closeAllSftp(); setAuditSink(null); rmSync(top, { recursive: true, force: true }); if (isUnlocked()) await lock('manual'); await app.close() })

/** The command run here by sh, as the host would run it, its output on a channel shaped like ssh2's. */
function localExec(log: string[] = [], env?: NodeJS.ProcessEnv) {
  return async (command: string): Promise<ExecChannel> => {
    log.push(command)
    const p = spawn('/bin/sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'], ...(env ? { env } : {}) })
    const ch = new EventEmitter() as any
    ch.stderr = p.stderr
    p.stdout.on('data', d => ch.emit('data', d))
    p.on('exit', code => ch.emit('exit', code))
    p.on('close', () => ch.emit('close'))
    ch.close = () => p.kill('SIGKILL')
    ch.signal = () => p.kill('SIGKILL')
    return ch
  }
}

/** An SFTP over the real temp folder: enough for stat and a listing. */
function fsSftp() {
  const err = (e: any) => Object.assign(e, { code: e.code === 'ENOENT' ? 2 : 4 })
  const attrs = (p: string) => { const s = statSync(p); return { mode: s.mode, size: s.size, mtime: Math.floor(s.mtimeMs / 1000) } }
  const dirs = new Map<string, any>()
  return {
    stat: (p: string, cb: any) => { try { cb(null, attrs(p)) } catch (e) { cb(err(e)) } },
    opendir: (p: string, cb: any) => { try { opendirSync(p).closeSync(); dirs.set(p, false); cb(null, Buffer.from(p)) } catch (e) { cb(err(e)) } },
    readdir: (h: Buffer, cb: any) => {
      const p = h.toString()
      if (dirs.get(p)) return cb(Object.assign(new Error('EOF'), { code: 1 }))
      dirs.set(p, true)
      cb(null, readdirSync(p).map(n => ({ filename: n, attrs: attrs(join(p, n)) })))
    },
    close: (h: Buffer, cb: any) => { dirs.delete(h.toString()); cb() },
  }
}

function tree() {
  const root = mkdtempSync(join(top, 't-'))
  mkdirSync(join(root, 'Movies/Old'), { recursive: true })
  mkdirSync(join(root, 'docs'))
  writeFileSync(join(root, 'Movies/Big Film (2021).mkv'), Buffer.alloc(5000))
  writeFileSync(join(root, 'Movies/Old/small.MKV'), Buffer.alloc(10))
  writeFileSync(join(root, 'docs/notes.txt'), 'the Secret Word is here\n')
  writeFileSync(join(root, 'docs/blob.bin'), Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from('secret word')]))
  writeFileSync(join(root, "docs/it's $(odd) name.txt"), 'plain')
  const old = new Date(Date.now() - 10 * 86400_000)
  utimesSync(join(root, 'Movies/Old/small.MKV'), old, old)
  return root
}

const search = async (id: string, q: Record<string, string>) => {
  const r = await app.inject({ method: 'GET', url: `/api/terminal/sftp/${id}/search?${new URLSearchParams(q)}`, headers: { cookie } })
  const lines = r.body.split('\n').filter(Boolean).map(l => JSON.parse(l))
  return { r, hits: lines.filter(l => l.hit).map(l => l.hit), end: lines.find(l => l.end)?.end, error: lines.find(l => l.error) }
}

test('every value is one single-quoted word; the start folder is absolute; text and pattern are arguments, not options', () => {
  assert.equal(shq(`it's`), `'it'\\''s'`)
  const q = parseSearch({ name: '-delete', text: '-rf /', type: 'f', larger: '100', within: '60', onefs: '1' }, '/srv')
  const a = findArgs(q)
  assert.deepEqual(a.slice(0, 5), ['find', '/srv', '-mindepth', '1', '-xdev'])
  assert.equal(a[a.indexOf('-iname') + 1], '*-delete*', 'the name is -iname\'s argument')
  assert.deepEqual(a.slice(a.indexOf('-exec'), a.indexOf(';') + 1), ['-exec', 'grep', '-qIisF', '-e', '-rf /', '--', '{}', ';'])
  assert.equal(a[a.indexOf('-size') + 1], '+100c'); assert.equal(a[a.indexOf('-mmin') + 1], '-60')
  assert.ok(!a.includes('/proc'), 'a search under /srv has no system folders to skip')
  assert.deepEqual(findArgs(parseSearch({ name: 'x' }, '/')).slice(4, 13), ['(', '-path', '/proc', '-o', '-path', '/sys', '-o', '-path', '/dev'])
  assert.ok(!findArgs(parseSearch({ name: 'x', system: '1' }, '/')).includes('/proc'))
  assert.match(findCommand(q), /^sh -c '/)
})

test('a query is refused in words when it cannot be a search', () => {
  for (const bad of [{ name: 'a/b' }, { name: 'a\nb' }, { name: 'x'.repeat(256) }, {}, { name: 'x', larger: '1e9' }, { name: 'x', larger: '-1' }, { name: 'x', within: '5; rm -rf /' }, { text: 'a\nb' }, { text: 'x', type: 'd' }]) {
    assert.throws(() => parseSearch(bad as any, '/'), (e: any) => e.name === 'SftpRefusal', JSON.stringify(bad))
  }
})

test('a name is a fragment, or a wildcard when it has one; the SFTP walk matches the same way', () => {
  assert.equal(namePattern('film'), '*film*'); assert.equal(namePattern('*.mkv'), '*.mkv'); assert.equal(namePattern(''), '*')
  assert.ok(nameRegExp('*.mkv').test('A.MKV')); assert.ok(!nameRegExp('*.mkv').test('a.mkv.part'))
  assert.ok(nameRegExp('fi(l)m').test('my FI(L)M.txt')); assert.ok(nameRegExp('[ab]?.txt').test('b1.txt'))
})

test('find records split across chunks, with tabs and newlines in names', () => {
  const got: any[] = []
  const split = recordSplitter(h => got.push(h))
  const all = Buffer.from('f\t12\t1700000000.5\ta\tb\nc.txt\0d\t4096\t1700000001.0\tdir\0')
  split(all.subarray(0, 7)); split(all.subarray(7, 30)); split(all.subarray(30))
  assert.deepEqual(got, [{ kind: 'file', size: 12, mtime: 1700000000500, path: 'a\tb\nc.txt' }, { kind: 'dir', size: 4096, mtime: 1700000001000, path: 'dir' }])
})

test('injection attempts in the name and the text run nothing', { skip: !GNU_FIND && 'needs GNU find' }, async () => {
  const root = tree()
  const pwn = join(top, 'PWNED')
  const log: string[] = []
  setSftpOpenerForTest(() => ({ sftp: fsSftp() as any, home: root, host: '192.0.2.9:22', exec: localExec(log) }))
  const tries = [
    `'; touch ${pwn}; '`, `$(touch ${pwn})`, `\`touch ${pwn}\``, `"; touch ${pwn}; "`, `x' -o -exec touch ${pwn} ; -o -name 'y`,
    `*$(touch ${pwn})*`, `-exec touch ${pwn} ;`, `\\'; touch ${pwn} #`,
  ]
  for (const t of tries) {
    const byName = await search('ssh-box', { path: root, name: t.replace(/\//g, '_') })
    assert.equal(byName.r.statusCode, 200, byName.r.body)
    const byText = await search('ssh-box', { path: root, name: '', text: t })
    assert.equal(byText.r.statusCode, 200, byText.r.body)
    assert.equal(byText.hits.length, 0, t)
  }
  assert.equal(existsSync(pwn), false, 'nothing the browser sent was run')
  assert.ok(existsSync(join(root, 'docs/notes.txt')))
  assert.ok(log.length >= tries.length * 2)
  // A name with shell characters in it is found as a name.
  const odd = await search('ssh-box', { path: root, name: "it's $(odd)" })
  assert.deepEqual(odd.hits.map((h: any) => h.path), ["docs/it's $(odd) name.txt"])
})

test('real searches: fragment, wildcard, any case, text inside (binaries skipped), type, size and age, relative paths', { skip: !GNU_FIND && 'needs GNU find' }, async () => {
  const root = tree()
  setSftpOpenerForTest(() => ({ sftp: fsSftp() as any, home: root, host: '192.0.2.9:22', exec: localExec() }))
  audits.length = 0
  const mkv = await search('ssh-box', { path: root, name: '*.mkv' })
  assert.deepEqual(mkv.hits.map((h: any) => h.path).sort(), ['Movies/Big Film (2021).mkv', 'Movies/Old/small.MKV'])
  assert.deepEqual([mkv.end.via, mkv.end.count, mkv.end.truncated, mkv.end.root], ['find', 2, false, root])
  const big = mkv.hits.find((h: any) => h.path.startsWith('Movies/Big'))
  assert.equal(big.size, 5000); assert.equal(big.kind, 'file'); assert.ok(big.mtime > Date.now() - 60_000)
  assert.deepEqual((await search('ssh-box', { path: root, name: 'film' })).hits.map((h: any) => h.path), ['Movies/Big Film (2021).mkv'])
  assert.deepEqual((await search('ssh-box', { path: root, name: 'old', type: 'd' })).hits.map((h: any) => h.path), ['Movies/Old'])
  assert.deepEqual((await search('ssh-box', { path: root, name: '*.mkv', larger: '100' })).hits.map((h: any) => h.path), ['Movies/Big Film (2021).mkv'])
  assert.deepEqual((await search('ssh-box', { path: root, name: '*.mkv', within: String(24 * 60) })).hits.map((h: any) => h.path), ['Movies/Big Film (2021).mkv'])
  assert.deepEqual((await search('ssh-box', { path: root, name: '', text: 'secret WORD' })).hits.map((h: any) => h.path), ['docs/notes.txt'], 'the binary file is skipped')
  const row = audits.find(a => a.action === 'deck.sftp.search' && a.details?.textLength)
  assert.ok(row, 'each search is audited')
  assert.equal(JSON.stringify(row).includes('secret'), false, 'the text looked for is not written down, only its length')
  assert.equal(row!.details.textLength, 'secret WORD'.length)
})

test('results stop at the cap and say so', { skip: !GNU_FIND && 'needs GNU find' }, async () => {
  const root = mkdtempSync(join(top, 'many-'))
  for (let i = 0; i < 30; i++) writeFileSync(join(root, `f${i}.log`), '')
  const got: any[] = []
  const end = await searchWithFind(localExec(), parseSearch({ name: '*.log' }, root), { max: 10, onHit: h => got.push(h) })
  assert.equal(got.length, 10); assert.equal(end.truncated, true)
})

test('Stop stops it on the host: the channel is closed and the end says stopped', async () => {
  const ch = new EventEmitter() as any
  let closed = 0
  ch.close = () => { closed++; setImmediate(() => ch.emit('close')) }
  ch.signal = () => undefined
  const ac = new AbortController()
  const p = searchWithFind(async () => ch, parseSearch({ name: 'x' }, '/'), { signal: ac.signal, onHit: () => undefined })
  await new Promise(r => setImmediate(r))
  ac.abort()
  const end = await p
  assert.equal(end.stopped, true); assert.ok(closed >= 1)
})

test('a host without a shell is walked through SFTP by name; text search there is refused in words', async () => {
  const root = tree()
  const noShell = async () => { throw new Error('Unable to exec') }
  setSftpOpenerForTest(() => ({ sftp: fsSftp() as any, home: root, host: '192.0.2.9:22', exec: noShell }))
  const s = await search('ssh-box', { path: root, name: '*.MKV' })
  assert.deepEqual(s.hits.map((h: any) => h.path).sort(), ['Movies/Big Film (2021).mkv', 'Movies/Old/small.MKV'])
  assert.equal(s.end.via, 'sftp')
  setSftpOpenerForTest(() => ({ sftp: fsSftp() as any, home: root, host: '192.0.2.9:22' }))
  const t = await search('ssh-box', { path: root, name: '', text: 'secret' })
  assert.match(t.error.error, /no shell/)
})

test('search is for operators, refuses a file as the start, and is rate-limited per person', async () => {
  assert.equal(requiredRole('GET', '/api/terminal/sftp/lxc-100/search'), 'operator')
  const root = tree()
  setSftpOpenerForTest(() => ({ sftp: fsSftp() as any, home: root, host: '192.0.2.9:22', exec: localExec() }))
  const f = await search('ssh-box', { path: join(root, 'docs/notes.txt'), name: 'x' })
  assert.equal(f.r.statusCode, 400)
  const bad = await search('ssh-box', { path: root, name: 'a/b' })
  assert.equal(bad.r.statusCode, 400)
  resetSearchLimiterForTest(SEARCHES_PER_MINUTE)
  let limited = false
  for (let i = 0; i < SEARCHES_PER_MINUTE + 2 && !limited; i++) limited = (await search('ssh-box', { path: root, name: 'zzz' })).r.statusCode === 429
  assert.ok(limited)
})

test('a host without timeout: a text search is refused in words (it could not be stopped there); a name search still runs', { skip: !GNU_FIND && 'needs GNU find' }, async () => {
  assert.match(findCommand(parseSearch({ name: '', text: 'x' }, '/srv')), new RegExp(NO_TIMEOUT_MARK))
  assert.doesNotMatch(findCommand(parseSearch({ name: 'x' }, '/srv')), new RegExp(NO_TIMEOUT_MARK))
  // A PATH with sh, find and grep, but no timeout.
  const bin = mkdtempSync(join(top, 'bin-'))
  const real = (n: string) => spawnSync('/bin/sh', ['-c', `command -v ${n}`], { encoding: 'utf8' }).stdout.trim()
  for (const n of ['sh', 'find', 'grep']) writeFileSync(join(bin, n), `#!/bin/sh\nexec ${real(n)} "$@"\n`, { mode: 0o755 })
  const env = { PATH: bin }
  const root = tree()
  const got: string[] = []
  await assert.rejects(
    searchWithFind(localExec([], env), parseSearch({ name: '', text: 'secret' }, root), { onHit: h => got.push(h.path) }),
    (e: any) => e instanceof SftpRefusal && e.code === 'no_timeout' && /no timeout command/.test(e.message),
  )
  assert.deepEqual(got, [], 'nothing was searched')
  const byName = await searchWithFind(localExec([], env), parseSearch({ name: '*.mkv' }, root), { onHit: h => got.push(h.path) })
  assert.equal(byName.count, 2)
})

test('uploads are counted as they stream and stopped past the cap, whatever the request claimed', async () => {
  const written: Buffer[] = []
  const sink = () => new Writable({ write(c, _e, cb) { written.push(c); cb() } })
  let seen = 0
  await pipeline(Readable.from([Buffer.alloc(4), Buffer.alloc(6)]), uploadCap(10, n => { seen = n }), sink())
  assert.equal(seen, 10)
  written.length = 0
  await assert.rejects(
    pipeline(Readable.from([Buffer.alloc(6), Buffer.alloc(6), Buffer.alloc(6)]), uploadCap(10), sink()),
    (e: any) => e instanceof SftpRefusal && e.status === 413,
  )
  assert.equal(Buffer.concat(written).length, 6, 'nothing past the cap reached the host')
  // A declared size over the cap is refused before any connection is made.
  setMaxUploadForTest(10)
  let opened = 0
  setSftpOpenerForTest(() => { opened++; return { sftp: fsSftp() as any, home: top, host: '192.0.2.9:22' } })
  try {
    const r = await app.inject({ method: 'POST', url: '/api/terminal/sftp/ssh-box/upload?name=big.bin', headers: { cookie, 'content-type': 'application/octet-stream' }, payload: Buffer.alloc(100) })
    assert.equal(r.statusCode, 413, r.body)
    assert.equal(opened, 0)
  } finally { setMaxUploadForTest() }
})
