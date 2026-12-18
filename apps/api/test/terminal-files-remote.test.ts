// Deck files on every kind of host, and hpx end to end:
//   * the helper is installed where the login's shells look (/usr/local/bin for root, ~/.local/bin on PATH otherwise),
//     reported as working only when a login shell finds it, an old copy root's shells never saw is replaced, and
//     "Never for this host" is kept and audited;
//   * the REAL helper script's output goes through the Deck's own OSC parser and the server's offer checks;
//   * a container on a remote server gets Files over an sftp-server started inside it through its node (a real
//     sftp-server behind an in-process SSH server), a remote VM is refused in words, and a node's changed key is refused.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'
import { spawn, spawnSync } from 'node:child_process'
import { symlinkSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, statSync, readdirSync, createReadStream, createWriteStream, chmodSync, unlinkSync, renameSync, lstatSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { registerGate } from '../src/lib/gate'
import { authRoutes } from '../src/routes/auth'
import { terminalSftpRoutes } from '../src/routes/terminal-sftp'
import { setBroker } from '../src/lib/vault/broker'
import { lock, isUnlocked } from '../src/lib/vault/state'
import { setCredentialTable } from '../src/lib/credentials'
import { setAuditSink } from '../src/lib/audit'
import { setSftpOpenerForTest, setRemoteResolverForTest, closeAllSftp } from '../src/lib/sftp-session'
import { helperCheck, helperProbe, parseHelperProbe, HELPER_SCRIPT, HELPER_VERSION, HELPER_NAMES, PATH_TAG, helperDir, withPathLine, helperFound } from '../src/lib/deck-file-view'
import { lxcSftpCommand, lxcRunCommand } from '../src/lib/clusters/deck'
import { fingerprintOf } from '../src/lib/ssh-broker'
import { requiredRole } from '../src/lib/roles'
import { parseHpxOsc } from '../../frontend/lib/deck/viewer'
import { helperNeeded, helperPlan, filesFor } from '../../frontend/lib/deck/helper'
import { FakeBroker } from './fakes/fake-broker'
import { signIn } from './fakes/app'
import { readableKeyPair } from './ssh-test-keys'

const broker = new FakeBroker()
broker.addUser('op@example.com', 'operator master password', 'operator')
let app: FastifyInstance
let cookie = ''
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
})
after(async () => { setSftpOpenerForTest(null); setRemoteResolverForTest(null); closeAllSftp(); setAuditSink(null); if (isUnlocked()) await lock('manual'); await app.close() })

const call = (method: 'GET' | 'POST', id: string, what: string, payload?: any, headers: Record<string, string> = {}) =>
  app.inject({ method, url: `/api/terminal/sftp/${id}/${what}`, headers: { cookie, ...headers }, ...(payload !== undefined ? { payload } : {}) })

// ---------------------------------------------------------------------------------------------------------------------
//  A host made of a temp folder. Its home is a real folder; /usr/local/bin is mapped into the temp folder, so nothing
//  outside it is ever written. `run` answers helperCheck(name) the way a login shell does: the PATH /etc/profile gives the
//  login, then the home's ~/.profile, then the first folder on it holding an executable file of that name.
// ---------------------------------------------------------------------------------------------------------------------
const ROOT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' // Debian /etc/profile, root
const USER_PATH = '/usr/local/bin:/usr/bin:/bin' // Debian /etc/profile, anyone else

function fsHost(user: string) {
  const top = mkdtempSync(join(tmpdir(), 'hpx-host-'))
  const home = join(top, 'home'); mkdirSync(home)
  mkdirSync(join(top, 'usr-local-bin'))
  const map = (p: string) => (p === '/usr/local/bin' || p.startsWith('/usr/local/bin/') ? join(top, 'usr-local-bin', p.slice('/usr/local/bin'.length)) : p)
  const cb = (fn: () => any, done: any) => { try { done(null, fn()) } catch (e: any) { done(Object.assign(e, { code: e.code === 'ENOENT' ? 2 : e.code === 'EACCES' ? 3 : 4 })) } }
  const attrs = (st: any) => ({ mode: st.mode, size: st.size, uid: st.uid, gid: st.gid, mtime: Math.floor(st.mtimeMs / 1000) })
  const sftp: any = {
    stat: (p: string, d: any) => cb(() => attrs(statSync(map(p))), d),
    lstat: (p: string, d: any) => cb(() => attrs(lstatSync(map(p))), d),
    realpath: (p: string, d: any) => cb(() => realpathSync(map(p)), d),
    mkdir: (p: string, d: any) => cb(() => mkdirSync(map(p)), d),
    unlink: (p: string, d: any) => cb(() => unlinkSync(map(p)), d),
    rename: (a: string, b: string, d: any) => cb(() => { if (existsSync(map(b))) throw Object.assign(new Error('exists'), { code: 'EEXIST' }); renameSync(map(a), map(b)) }, d),
    ext_openssh_rename: (a: string, b: string, d: any) => cb(() => renameSync(map(a), map(b)), d),
    chmod: (p: string, m: number, d: any) => cb(() => chmodSync(map(p), m), d),
    writeFile: (p: string, data: any, o: any, d: any) => cb(() => writeFileSync(map(p), data, { mode: o?.mode }), d),
    createReadStream: (p: string, o: any = {}) => createReadStream(map(p), o),
    createWriteStream: (p: string, o: any = {}) => createWriteStream(map(p), { flags: o.flags, mode: o.mode }),
  }
  const run = async (command: string) => {
    if (command === helperProbe()) {
      const lines: string[] = []
      for (const n of HELPER_NAMES) { const at = (await run(helperCheck(n))).output.trim(); if (at.startsWith('/')) lines.push(`${n} ${at}`) }
      return { code: 0, output: `${lines.join('\n')}${lines.length ? '\n' : ''}hpx-probed\n` }
    }
    const name = /command -v (\S+) \|\|/.exec(command)?.[1] ?? ''
    if (!name || command !== helperCheck(name)) throw new Error(`unexpected command ${command}`)
    const base = user === 'root' ? ROOT_PATH : USER_PATH
    const profile = join(home, '.profile')
    const path = existsSync(profile)
      ? spawnSync('sh', ['-c', '. "$1" >/dev/null 2>&1; printf %s "$PATH"', 'sh', profile], { env: { PATH: base, HOME: home }, encoding: 'utf8' }).stdout
      : base
    for (const dir of path.split(':')) {
      const f = map(posix.join(dir, name))
      if (existsSync(f) && (statSync(f).mode & 0o111)) return { code: 0, output: `${dir}/${name}\n` }
    }
    return { code: 0, output: 'hpx-missing\n' }
  }
  return { top, home, map, sftp, run, user }
}

/** Run a helper the way a person does in a shell with no terminal attached (setsid: the OSC goes to stdout). */
const runHelper = (file: string, home: string, args: string[]) =>
  spawnSync('setsid', ['-w', 'sh', file, ...args], { cwd: home, env: { PATH: process.env.PATH ?? '', HOME: home }, encoding: 'utf8' })

test('root: hpx goes in /usr/local/bin, a login shell finds it, and the real helper\'s offer opens through the Deck\'s own checks', async () => {
  const h = fsHost('root')
  // The copy an earlier version put where root's shells never look.
  mkdirSync(join(h.home, '.local/bin'), { recursive: true })
  writeFileSync(join(h.home, '.local/bin/hpx-open'), HELPER_SCRIPT.replace(/v\d+\./, 'v1.'), { mode: 0o755 })
  setSftpOpenerForTest(() => ({ sftp: h.sftp, home: h.home, host: '10.20.0.31:22', user: 'root', run: h.run }))

  let ran = 0
  const counted = async (c: string) => { ran++; return h.run(c) }
  setSftpOpenerForTest(() => ({ sftp: h.sftp, home: h.home, host: '10.20.0.31:22', user: 'root', run: counted }))
  const before = (await call('GET', 'lxc-131', 'helper')).json().data
  assert.equal(ran, 1, 'one fixed login-shell lookup when the pane connects')
  assert.equal(before.installed, false, 'root\'s login shell does not find ~/.local/bin/hpx-open: this was "command not found"')
  assert.equal(before.legacy, true)
  assert.match(helperNeeded(before)!, /command not found/)

  const r = await call('POST', 'lxc-131', 'helper')
  assert.equal(r.statusCode, 200, r.body)
  const d = r.json().data
  assert.equal(d.dir, '/usr/local/bin'); assert.deepEqual(d.files, ['/usr/local/bin/hpx', '/usr/local/bin/hpx-open', '/usr/local/bin/hpx-get', '/usr/local/bin/hpx-edit'])
  assert.equal(d.clash, null); assert.match(d.words, /^hpx is installed in \/usr\/local\/bin\. Try: hpx open report\.pdf$/)
  assert.equal(d.verified, true, 'reported as working only because a login shell found it')
  assert.deepEqual(d.profiles, [], 'root\'s start-up files are not touched: /usr/local/bin is already on its PATH')
  assert.deepEqual(d.removed, [join(h.home, '.local/bin/hpx-open')], 'the old copy is gone')
  assert.equal(statSync(h.map('/usr/local/bin/hpx')).mode & 0o777, 0o755)
  assert.equal(readFileSync(h.map('/usr/local/bin/hpx'), 'utf8'), HELPER_SCRIPT)
  assert.match(readFileSync(h.map('/usr/local/bin/hpx-open'), 'utf8'), /exec "\$d\/hpx" open/, 'the older name is a tiny alias')
  assert.ok(audits.some(a => a.action === 'deck.sftp.helper_install' && a.details?.dir === '/usr/local/bin'))
  const now = (await call('GET', 'lxc-131', 'helper')).json().data
  assert.deepEqual([now.installed, now.current, now.legacy, now.version], [true, true, false, HELPER_VERSION])
  assert.equal(helperNeeded(now), null, 'nothing more to ask')

  // The installed script, run as a person would: an offer file, and only a nonce on the terminal.
  writeFileSync(join(h.home, 'report.pdf'), '%PDF-1.4 test')
  const out = runHelper(h.map('/usr/local/bin/hpx'), h.home, ['open', 'report.pdf'])
  assert.equal(out.status, 0, out.stderr)
  const osc = /\x1b\](\d+);([^\x07]*)\x07/.exec(out.stdout)
  assert.ok(osc, JSON.stringify(out.stdout)); assert.equal(osc![1], '5113')
  const nonce = parseHpxOsc(osc![2])
  assert.ok(nonce, 'the Deck\'s own parser reads the real helper\'s sequence')
  const offer = await call('POST', 'lxc-131', 'offer', { nonce })
  assert.equal(offer.statusCode, 200, offer.body)
  assert.deepEqual(offer.json().data, { action: 'open', path: join(realpathSync(h.home), 'report.pdf'), name: 'report.pdf', size: 13 })
  assert.equal((await call('POST', 'lxc-131', 'offer', { nonce })).statusCode, 404, 'used up')
  // And the viewer opens it.
  const view = await call('GET', 'lxc-131', `view?path=${encodeURIComponent(offer.json().data.path)}`)
  assert.equal(view.statusCode, 200); assert.equal(view.headers['content-type'], 'application/pdf'); assert.equal(view.body, '%PDF-1.4 test')

  // Inside tmux the same nonce is wrapped for passthrough; tmux unwraps it to the plain sequence the Deck reads.
  const tm = spawnSync('setsid', ['-w', 'sh', h.map('/usr/local/bin/hpx-open'), 'report.pdf'], { cwd: h.home, env: { PATH: process.env.PATH ?? '', HOME: h.home, TMUX: '/tmp/none,1,0' }, encoding: 'utf8' })
  assert.match(tm.stdout, /^\x1bPtmux;\x1b\x1b\]5113;hpx;v=1;n=[0-9a-f]{32}\x07\x1b\\$/)
  setSftpOpenerForTest(null)
})

test('another login: ~/.local/bin is put on PATH once, in ~/.profile and ~/.bashrc, and the command for an open shell is given', async () => {
  const h = fsHost('u')
  writeFileSync(join(h.home, '.bashrc'), '# my bashrc\nalias ll="ls -l"')
  setSftpOpenerForTest(() => ({ sftp: h.sftp, home: h.home, host: '10.20.0.32:22', user: 'u', run: h.run }))
  const r = await call('POST', 'ssh-box', 'helper')
  assert.equal(r.statusCode, 200, r.body)
  const d = r.json().data
  const bin = join(h.home, '.local/bin')
  assert.equal(d.dir, bin); assert.equal(d.verified, true)
  assert.deepEqual(d.profiles, [join(h.home, '.profile'), join(h.home, '.bashrc')])
  assert.equal(d.command, `export PATH="${bin}:$PATH"`)
  assert.match(readFileSync(join(h.home, '.bashrc'), 'utf8'), /^# my bashrc\nalias ll="ls -l"\ncase ":\$PATH:" in/m, 'appended, nothing of theirs changed')
  assert.ok(audits.some(a => a.action === 'deck.sftp.helper_path'))
  // Again: no second line.
  await call('POST', 'ssh-box', 'helper')
  for (const f of ['.profile', '.bashrc']) assert.equal(readFileSync(join(h.home, f), 'utf8').split(PATH_TAG).length - 1, 1, f)
  // The line itself only adds the folder when it is missing.
  const twice = spawnSync('sh', ['-c', `. "$1"; . "$1"; printf %s "$PATH"`, 'sh', join(h.home, '.profile')], { env: { PATH: '/usr/bin:/bin', HOME: h.home }, encoding: 'utf8' }).stdout
  assert.equal(twice, `${bin}:/usr/bin:/bin`)
  setSftpOpenerForTest(null)
})

test('a login shell that still does not find it: no success, the exact command instead; someone else\'s hpx-open is never replaced either', async () => {
  const h = fsHost('u')
  // A ~/.profile that HyperProx will not touch (a folder of that name): the PATH line cannot go in.
  mkdirSync(join(h.home, '.profile'))
  setSftpOpenerForTest(() => ({ sftp: h.sftp, home: h.home, host: '10.20.0.33:22', user: 'u', run: h.run }))
  const r = (await call('POST', 'ssh-box', 'helper')).json().data
  assert.equal(r.verified, false)
  assert.match(r.words, /does not find it\. Run this in the shell: export PATH=/)

  const root = fsHost('root')
  writeFileSync(root.map('/usr/local/bin/hpx-open'), '#!/bin/sh\necho mine\n', { mode: 0o755 })
  setSftpOpenerForTest(() => ({ sftp: root.sftp, home: root.home, host: '10.20.0.34:22', user: 'root', run: root.run }))
  const refused = await call('POST', 'lxc-134', 'helper')
  assert.equal(refused.statusCode, 409); assert.equal(refused.json().code, 'not_ours')
  assert.equal(readFileSync(root.map('/usr/local/bin/hpx-open'), 'utf8'), '#!/bin/sh\necho mine\n')
  // A big program (too big to read for the mark) and a link are refused too: the guard fails closed.
  writeFileSync(root.map('/usr/local/bin/hpx-open'), Buffer.alloc(200 * 1024, 7), { mode: 0o755 })
  assert.equal((await call('POST', 'lxc-134', 'helper')).json().code, 'not_ours')
  unlinkSync(root.map('/usr/local/bin/hpx-open')); symlinkSync('/etc/hostname', root.map('/usr/local/bin/hpx-open'))
  assert.equal((await call('POST', 'lxc-134', 'helper')).json().code, 'not_ours')
  assert.equal(readFileSync('/etc/hostname', 'utf8').includes('HyperProx'), false)
  setSftpOpenerForTest(null)
})

test('another program called hpx is never replaced: the older names become the full helper, and the install says so once', async () => {
  const theirs = '#!/bin/sh\necho mine\n'
  // In the folder HyperProx would use.
  const root = fsHost('root')
  writeFileSync(root.map('/usr/local/bin/hpx'), theirs, { mode: 0o755 })
  setSftpOpenerForTest(() => ({ sftp: root.sftp, home: root.home, host: '10.20.0.36:22', user: 'root', run: root.run }))
  const d = (await call('POST', 'lxc-136', 'helper')).json().data
  assert.equal(d.clash, '/usr/local/bin/hpx')
  assert.deepEqual(d.files, ['/usr/local/bin/hpx-open', '/usr/local/bin/hpx-get', '/usr/local/bin/hpx-edit'])
  assert.equal(readFileSync(root.map('/usr/local/bin/hpx'), 'utf8'), theirs, 'left alone')
  for (const f of d.files) assert.equal(readFileSync(root.map(f), 'utf8'), HELPER_SCRIPT, 'the full helper, not an alias to their hpx')
  assert.equal(d.verified, true, 'checked by the name the person will type')
  assert.equal(d.words.split('Another program called hpx').length - 1, 1)
  assert.match(d.words, /^Another program called hpx is already at \/usr\/local\/bin\/hpx, so it was left alone: on this host the commands are hpx-open, hpx-edit and hpx-get\. hpx-open is installed in \/usr\/local\/bin\. Try: hpx-open report\.pdf$/)
  const now = (await call('GET', 'lxc-136', 'helper')).json().data
  assert.deepEqual([now.installed, now.current], [true, true])
  // Found by a login shell somewhere else: someone else's hpx earlier (or later) on PATH is not shadowed either.
  const u = fsHost('u')
  writeFileSync(u.map('/usr/local/bin/hpx'), theirs, { mode: 0o755 })
  setSftpOpenerForTest(() => ({ sftp: u.sftp, home: u.home, host: '10.20.0.37:22', user: 'u', run: u.run }))
  const e = (await call('POST', 'ssh-box', 'helper')).json().data
  assert.equal(e.clash, '/usr/local/bin/hpx')
  assert.equal(existsSync(join(u.home, '.local/bin/hpx')), false)
  assert.ok(existsSync(join(u.home, '.local/bin/hpx-open')))
  assert.equal(e.verified, true)
  setSftpOpenerForTest(null)
})

test('"Never for this host" is kept, audited, and stops the question; "ask" brings it back; operators answer it', async () => {
  const h = fsHost('root')
  let opened = 0
  setSftpOpenerForTest(() => { opened++; return { sftp: h.sftp, home: h.home, host: '10.20.0.35:22', user: 'root', run: h.run } })
  assert.equal((await call('POST', 'lxc-135', 'helper-choice', { choice: 'whenever' })).statusCode, 400)
  assert.equal((await call('POST', 'lxc-135', 'helper-choice', { choice: 'never' })).statusCode, 200)
  const n = opened
  assert.deepEqual((await call('GET', 'lxc-135', 'helper')).json().data, { choice: 'never' })
  assert.equal(opened, n, 'no connection is made to ask a question that will not be asked')
  assert.ok(audits.some(a => a.action === 'deck.sftp.helper_choice' && a.details?.choice === 'never' && a.resource === 'host:lxc-135'))
  await call('POST', 'lxc-135', 'helper-choice', { choice: 'ask' })
  assert.equal((await call('GET', 'lxc-135', 'helper')).json().data.choice, null)
  await call('POST', 'lxc-135', 'helper-choice', { choice: 'later' })
  assert.equal((await call('GET', 'lxc-135', 'helper')).json().data.choice, null, '"Not now" is the browser\'s, for its session')
  assert.equal(requiredRole('POST', '/api/terminal/sftp/lxc-135/helper-choice'), 'operator')
  assert.equal(requiredRole('GET', '/api/terminal/sftp/lxc-135/helper'), 'operator')
  setSftpOpenerForTest(null)
})

// ── hpx on connect: the host's real state, from one login-shell lookup ─────────────────────────────────────────────
const OLD = (v: number) => HELPER_SCRIPT.replace(/helper v\d+\./, `helper v${v}.`)
const state = async (id: string) => (await call('GET', id, 'helper')).json().data

test('hpx on connect: the same version is found by the login shell and nothing is asked', async () => {
  const h = fsHost('root')
  setSftpOpenerForTest(() => ({ sftp: h.sftp, home: h.home, host: '10.20.0.40:22', user: 'root', run: h.run }))
  assert.equal((await call('POST', 'lxc-140', 'helper')).statusCode, 200)
  const st = await state('lxc-140')
  assert.deepEqual([st.installed, st.current, st.ours, st.clash, st.version, st.found], [true, true, true, false, HELPER_VERSION, '/usr/local/bin'])
  assert.equal(helperPlan(st, true), 'none'); assert.equal(helperNeeded(st), null)
  const quiet = await call('POST', 'lxc-140', 'helper', { update: true })
  assert.equal(quiet.statusCode, 409); assert.equal(quiet.json().code, 'not_needed', 'a current copy is not rewritten')
  setSftpOpenerForTest(null)
})

test('hpx on connect: an older hpx HyperProx installed is updated quietly, audited, with every install check', async () => {
  const h = fsHost('root')
  // Version 4: the dashed names were the full helper and there was no hpx.
  for (const n of ['hpx-open', 'hpx-get', 'hpx-edit']) writeFileSync(h.map(`/usr/local/bin/${n}`), OLD(4), { mode: 0o755 })
  setSftpOpenerForTest(() => ({ sftp: h.sftp, home: h.home, host: '10.20.0.41:22', user: 'root', run: h.run }))
  const st = await state('lxc-141')
  assert.deepEqual([st.installed, st.current, st.ours, st.version], [true, false, true, 4])
  assert.equal(helperPlan(st, true), 'update'); assert.equal(helperNeeded(st), null, 'never a question')
  assert.equal(helperPlan(st, false), 'none', 'someone who may not install: nothing happens')
  const r = await call('POST', 'lxc-141', 'helper', { update: true })
  assert.equal(r.statusCode, 200, r.body)
  assert.equal(readFileSync(h.map('/usr/local/bin/hpx'), 'utf8'), HELPER_SCRIPT)
  assert.ok(audits.some(a => a.action === 'deck.sftp.helper_install' && a.resource === 'host:lxc-141' && a.details?.update === true))
  const now = await state('lxc-141')
  assert.deepEqual([now.installed, now.current, now.version], [true, true, HELPER_VERSION])
  // A stale dashed name beside a current hpx is still an update, not a silent pass.
  writeFileSync(h.map('/usr/local/bin/hpx-get'), OLD(4), { mode: 0o755 })
  assert.deepEqual([(await state('lxc-141')).current, (await state('lxc-141')).version], [false, 4])
  setSftpOpenerForTest(null)
})

test('hpx on connect: a host that never had it is asked, and the quiet update never installs', async () => {
  const h = fsHost('root')
  setSftpOpenerForTest(() => ({ sftp: h.sftp, home: h.home, host: '10.20.0.42:22', user: 'root', run: h.run }))
  const st = await state('lxc-142')
  assert.deepEqual([st.installed, st.ours, st.legacy], [false, false, false])
  assert.equal(helperPlan(st, true), 'ask'); assert.match(helperNeeded(st)!, /panel beside the terminal/)
  const r = await call('POST', 'lxc-142', 'helper', { update: true })
  assert.equal(r.statusCode, 409); assert.equal(r.json().code, 'not_needed')
  assert.equal(existsSync(h.map('/usr/local/bin/hpx')), false)
  setSftpOpenerForTest(null)
})

test('hpx on connect: someone else\'s hpx with our dashed names is the helper; their program is never replaced or asked about', async () => {
  const theirs = '#!/bin/sh\necho mine\n'
  const h = fsHost('root')
  writeFileSync(h.map('/usr/local/bin/hpx'), theirs, { mode: 0o755 })
  for (const n of ['hpx-open', 'hpx-get', 'hpx-edit']) writeFileSync(h.map(`/usr/local/bin/${n}`), HELPER_SCRIPT, { mode: 0o755 })
  setSftpOpenerForTest(() => ({ sftp: h.sftp, home: h.home, host: '10.20.0.43:22', user: 'root', run: h.run }))
  const st = await state('lxc-143')
  assert.deepEqual([st.installed, st.current, st.clash, st.version], [true, true, true, HELPER_VERSION])
  assert.equal(helperPlan(st, true), 'none')
  // Older dashed names of ours: updated quietly, still beside their hpx.
  for (const n of ['hpx-open', 'hpx-get', 'hpx-edit']) writeFileSync(h.map(`/usr/local/bin/${n}`), OLD(4), { mode: 0o755 })
  assert.equal(helperPlan(await state('lxc-143'), true), 'update')
  const r = (await call('POST', 'lxc-143', 'helper', { update: true })).json().data
  assert.equal(r.clash, '/usr/local/bin/hpx')
  assert.equal(readFileSync(h.map('/usr/local/bin/hpx'), 'utf8'), theirs, 'left alone')
  assert.equal(readFileSync(h.map('/usr/local/bin/hpx-open'), 'utf8'), HELPER_SCRIPT)
  // Only their hpx and none of ours: asked as a fresh install, which installs the dashed names, never over theirs.
  const t = fsHost('root')
  writeFileSync(t.map('/usr/local/bin/hpx'), theirs, { mode: 0o755 })
  setSftpOpenerForTest(() => ({ sftp: t.sftp, home: t.home, host: '10.20.0.44:22', user: 'root', run: t.run }))
  const fresh = await state('lxc-144')
  assert.deepEqual([fresh.installed, fresh.clash], [false, true])
  assert.equal((await call('POST', 'lxc-144', 'helper', { update: true })).json().code, 'not_needed', 'their hpx is never "updated"')
  assert.equal(readFileSync(t.map('/usr/local/bin/hpx'), 'utf8'), theirs)
  setSftpOpenerForTest(null)
})

test('hpx on connect: "Never" is kept across connections and asks nothing, not even a probe', async () => {
  const h = fsHost('root')
  let ran = 0
  setSftpOpenerForTest(() => ({ sftp: h.sftp, home: h.home, host: '10.20.0.45:22', user: 'root', run: async (c: string) => { ran++; return h.run(c) } }))
  await call('POST', 'lxc-145', 'helper-choice', { choice: 'never' })
  closeAllSftp()
  assert.deepEqual(await state('lxc-145'), { choice: 'never' })
  assert.deepEqual(await state('lxc-145'), { choice: 'never' })
  assert.equal(ran, 0)
  assert.equal((await call('POST', 'lxc-145', 'helper-choice', { choice: 'later' })).statusCode, 200)
  assert.deepEqual(await state('lxc-145'), { choice: 'never' }, '"Not now" is the browser\'s; it never clears Never')
  setSftpOpenerForTest(null)
})

test('hpx on connect (regression): a login whose own ~/.profile already puts ~/.local/bin on PATH is not asked again after installing', async () => {
  // The stock Debian and Ubuntu ~/.profile. The install rightly adds no PATH line (a login shell already finds hpx),
  // and the state used to require that line, so it said "not installed" and asked again on every page load.
  const h = fsHost('u')
  writeFileSync(join(h.home, '.profile'), 'if [ -d "$HOME/.local/bin" ] ; then\n    PATH="$HOME/.local/bin:$PATH"\nfi\n')
  setSftpOpenerForTest(() => ({ sftp: h.sftp, home: h.home, host: '10.20.0.46:22', user: 'u', run: h.run }))
  const r = (await call('POST', 'ssh-box', 'helper')).json().data
  assert.equal(r.verified, true); assert.deepEqual(r.profiles, [], 'no PATH line needed')
  assert.equal(readFileSync(join(h.home, '.profile'), 'utf8').includes(PATH_TAG), false)
  const st = await state('ssh-box')
  assert.deepEqual([st.installed, st.current, st.legacy, st.found], [true, true, false, join(h.home, '.local/bin')])
  assert.equal(helperPlan(st, true), 'none'); assert.equal(helperNeeded(st), null)
  setSftpOpenerForTest(null)
})

test('the connect probe is fixed text and its answer is read strictly', () => {
  assert.equal(helperProbe(), `sh -lc 'for n in hpx hpx-open hpx-get hpx-edit; do p=$(command -v "$n" 2>/dev/null) && echo "$n $p"; done; echo hpx-probed' 2>/dev/null`)
  assert.equal(parseHelperProbe('hpx /usr/local/bin/hpx\n'), null, 'a lookup that did not finish says nothing')
  const p = parseHelperProbe('Welcome!\nhpx /usr/local/bin/hpx\nhpx-open alias hpx-open=x\nhpx-get /a b/hpx-get\nhpx-edit /x/hpx-open\nrm /bin/rm\nhpx-probed\n')!
  assert.deepEqual(p, { hpx: '/usr/local/bin', 'hpx-open': null, 'hpx-get': null, 'hpx-edit': null })
})

test('the PATH line and the lookup are strict about what they accept', () => {
  assert.equal(helperDir('root', '/root'), '/usr/local/bin')
  assert.equal(helperDir('ann', '/home/ann'), '/home/ann/.local/bin')
  assert.throws(() => withPathLine('', '/home/a b/.local/bin'))
  assert.throws(() => withPathLine('', '/home/x";rm -rf /;"'))
  assert.equal(withPathLine(`x\n${PATH_TAG}\n`, '/usr/local/bin'), null)
  assert.equal(helperFound('/usr/local/bin/hpx\n'), '/usr/local/bin')
  assert.equal(helperFound('/usr/local/bin/hpx-open\n'), null, 'hpx is looked for by its own name')
  assert.equal(helperFound('/usr/local/bin/hpx-open\n', 'hpx-open'), '/usr/local/bin')
  assert.equal(helperFound('hpx-missing\n'), null)
  assert.equal(helperFound('alias hpx=evil\n'), null)
  assert.throws(() => helperCheck('rm -rf /'))
})

// ---------------------------------------------------------------------------------------------------------------------
//  A remote server: an in-process SSH server stands in for the node. `pct exec 101 -- sh -c '<find sftp-server>'` gets
//  a real sftp-server with the container's home as its folder; any other `pct exec 101` runs its command there.
// ---------------------------------------------------------------------------------------------------------------------
const SFTP_SERVER = ['/usr/lib/openssh/sftp-server', '/usr/libexec/openssh/sftp-server', '/usr/lib/ssh/sftp-server'].find(p => existsSync(p))
const RC = 'rc-c0123456789'

test('pane ids for remote files: fixed commands with a validated number only', () => {
  assert.match(lxcSftpCommand(101), /^pct exec 101 -- sh -c '.*exec "\$p".*'$/)
  assert.throws(() => lxcSftpCommand(0)); assert.throws(() => lxcSftpCommand(1.5))
  assert.equal(lxcRunCommand(7, `echo 'a'`), `pct exec 7 -- sh -c 'echo '\\''a'\\'''`)
  assert.equal(filesFor({ source: 'remote', type: 'lxc' }), true)
  assert.equal(filesFor({ source: 'remote', type: 'node' }), true)
  assert.equal(filesFor({ source: 'remote', type: 'qemu' }), false)
  assert.equal(filesFor({ source: 'cluster', type: 'qemu' }), true)
})

test('remote: a container\'s files come from its own sftp-server through the node, with upload, download, view, hpx open and delete', { skip: !SFTP_SERVER && 'no sftp-server on this machine' }, async () => {
  const mod: any = await import('ssh2')
  const { Server, utils } = mod.default ?? mod
  const kp = readableKeyPair(utils)
  const hostFp = fingerprintOf(utils.parseKey(kp.public).getPublicSSH())
  const ctHome = realpathSync(mkdtempSync(join(tmpdir(), 'hpx-ct-')))
  const commands: string[] = []
  const server = new Server({ hostKeys: [kp.private] }, (client: any) => {
    client.on('authentication', (ctx: any) => (ctx.method === 'publickey' || (ctx.method === 'password' && ctx.password === 'node-key') ? ctx.accept() : ctx.reject()))
    client.on('ready', () => client.on('session', (accept: any) => {
      const sess = accept()
      sess.on('subsystem', (_a: any, reject: any) => reject())
      sess.on('sftp', (_a: any, reject: any) => reject()) // a container never gets the node's own sftp subsystem
      sess.on('exec', (acc: any, _rej: any, info: any) => {
        commands.push(info.command)
        const ch = acc()
        if (info.command === lxcSftpCommand(101)) {
          const p = spawn(SFTP_SERVER!, [], { cwd: ctHome })
          ch.pipe(p.stdin); p.stdout.pipe(ch)
          p.on('exit', c => { ch.exit(c ?? 0); ch.end() })
          return
        }
        const m = /^pct exec 101 -- sh -c '(.*)'$/s.exec(info.command)
        const inner = m ? m[1].replace(/'\\''/g, `'`) : 'exit 9'
        const r = spawnSync('sh', ['-c', inner.replace(/^sh -lc /, 'sh -c ')], { cwd: ctHome, env: { PATH: '/usr/bin:/bin', HOME: ctHome }, encoding: 'utf8' })
        ch.write(r.stdout ?? ''); ch.exit(r.status ?? 1); ch.end()
      })
    }))
    client.on('error', () => undefined)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  let pinned = hostFp
  setRemoteResolverForTest(async (id: string) => ({
    clusterId: 'c0123456789', clusterName: 'Lab', node: 'pve-a', host: '127.0.0.1', port, label: id.endsWith('node-pve-a') ? 'pve-a' : 'web',
    cred: { username: 'root', password: 'node-key', port },
    ...(id.includes('-lxc-') ? { command: 'pct enter 101' } : {}),
    strictPin: async (fp: string) => { if (fp !== pinned) throw Object.assign(new Error('pve-a\'s host key has changed since it was verified, so HyperProx refused to connect.'), { name: 'HostKeyRefusedError' }) },
  }) as any)
  closeAllSftp()
  const ct = `${RC}-lxc-101`
  try {
    const list = await call('GET', ct, 'list')
    assert.equal(list.statusCode, 200, list.body)
    assert.equal(list.json().data.path, ctHome, 'the container\'s home, as its own sftp-server sees it')
    assert.equal(list.json().data.host, 'Lab / web')
    assert.ok(commands.includes(lxcSftpCommand(101)), 'reached through pct exec on the node')

    const up = await app.inject({ method: 'POST', url: `/api/terminal/sftp/${ct}/upload?dir=${encodeURIComponent(ctHome)}&name=notes.txt`, headers: { cookie, 'content-type': 'application/octet-stream' }, payload: Buffer.from('hello from the browser') })
    assert.equal(up.statusCode, 200, up.body)
    assert.equal(readFileSync(join(ctHome, 'notes.txt'), 'utf8'), 'hello from the browser')
    const down = await call('GET', ct, `download?path=${encodeURIComponent(join(ctHome, 'notes.txt'))}`)
    assert.equal(down.body, 'hello from the browser')
    const part = await call('GET', ct, `view?path=${encodeURIComponent(join(ctHome, 'notes.txt'))}&text=1`, undefined, { range: 'bytes=6-9' })
    assert.equal(part.statusCode, 206); assert.equal(part.body, 'from')

    // hpx open inside the container: the real helper, its sequence, the offer taken over the container's SFTP.
    writeFileSync(join(ctHome, 'hpx'), HELPER_SCRIPT)
    writeFileSync(join(ctHome, 'photo.png'), 'png')
    const out = runHelper(join(ctHome, 'hpx'), ctHome, ['open', 'photo.png'])
    const nonce = parseHpxOsc(/\x1b\]5113;([^\x07]*)\x07/.exec(out.stdout)?.[1] ?? '')
    assert.ok(nonce, out.stdout + out.stderr)
    const offer = await call('POST', ct, 'offer', { nonce })
    assert.equal(offer.statusCode, 200, offer.body)
    assert.equal(offer.json().data.path, join(ctHome, 'photo.png'))
    assert.ok(audits.some(a => a.action === 'deck.sftp.offer' && a.resource === `host:${ct}`))

    // Whether to offer the install: one fixed login-shell lookup inside the container, through the node.
    const before = commands.length
    const st = (await call('GET', ct, 'helper')).json().data
    assert.equal(st.installed, false); assert.equal(st.dir, '/usr/local/bin'); assert.equal(st.probed, true)
    assert.deepEqual(commands.slice(before), [lxcRunCommand(101, helperProbe())])
    assert.ok(audits.some(a => a.action === 'deck.remote.sftp.start' && a.resource === 'cluster:c0123456789' && a.details?.host === 'web'), 'a remote files connection is audited like a remote terminal')

    const del = await call('POST', ct, 'delete', { path: join(ctHome, 'notes.txt') })
    assert.equal(del.statusCode, 403); assert.equal(del.json().code, 'confirm_required')
    const gone = await call('POST', ct, 'delete', { path: join(ctHome, 'notes.txt') }, { 'x-hyperprox-confirm': del.json().confirm.token })
    assert.equal(gone.statusCode, 200, gone.body)
    assert.equal(existsSync(join(ctHome, 'notes.txt')), false)
    assert.ok(audits.some(a => a.action === 'deck.sftp.delete' && a.resource === `host:${ct}`))

    // A VM's pane is its serial console: refused in words, and nothing is connected.
    const n = commands.length
    const vm = await call('GET', `${RC}-qemu-102`, 'list')
    assert.equal(vm.statusCode, 400); assert.match(vm.json().error, /serial console/); assert.equal(commands.length, n)

    // A node whose key changed since it was verified: refused, never sent the key.
    closeAllSftp(); pinned = 'SHA256:somethingelse'
    const node = await call('GET', `${RC}-node-pve-a`, 'list')
    assert.equal(node.statusCode, 409, node.body); assert.match(node.json().error, /host key has changed/)
  } finally {
    setRemoteResolverForTest(null); closeAllSftp(); server.close()
  }
})
