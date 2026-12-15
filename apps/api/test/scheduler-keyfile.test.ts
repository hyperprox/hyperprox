// Editing authorized_keys safely: never from an unreadable file, never to an empty one, exactly one line changed, a backup first.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { keyFileScript } from '../src/lib/scheduler-credential/keyfile'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-kf-'))
const bk = path.join(dir, 'bk')
const KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIschedulerkey'
const OLD = `no-pty,no-port-forwarding ssh-ed25519 ${KEY} hyperprox-scheduler`
const NEW = `restrict,command="/x",from="192.0.2.7",no-user-rc ssh-ed25519 ${KEY} hyperprox-scheduler`
const run = (file: string, line: string | null) => spawnSync('bash', ['-c', keyFileScript({ body: KEY, line, file, backups: bk })], { encoding: 'utf8' })
const mk = (name: string, text: string) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f }
const lines = (f: string) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)

test('unreadable file: nothing is written, nothing is created', () => {
  const f = path.join(dir, 'missing')
  const r = run(f, null); assert.equal(r.status, 3); assert.match(r.stdout, /unreadable/); assert.equal(fs.existsSync(f), false)
  assert.equal(run(f, NEW).status, 3); assert.equal(fs.existsSync(f), false)
})

test('a removal that would empty the file is refused and the file is untouched', () => {
  const f = mk('only', OLD + '\n')
  const r = run(f, null); assert.equal(r.status, 8); assert.match(r.stdout, /would-empty/); assert.equal(fs.readFileSync(f, 'utf8'), OLD + '\n')
})

test('a normal removal takes out exactly the one line and leaves a backup', () => {
  const f = mk('three', `ssh-rsa AAAA one\n${OLD}\nssh-rsa AAAA three\n`)
  const r = run(f, null); assert.equal(r.status, 0); assert.match(r.stdout, /rewritten/)
  assert.deepEqual(lines(f), ['ssh-rsa AAAA one', 'ssh-rsa AAAA three'])
  assert.ok(fs.readdirSync(bk).length >= 1)
  assert.match(run(f, null).stdout, /nothing-to-do/)          // already gone
})

test('install appends one line to a file that lacks the key, even without a final newline, and never rewrites the others', () => {
  const f = mk('append', 'ssh-rsa AAAA one\nssh-rsa AAAA two')
  const r = run(f, NEW); assert.match(r.stdout, /appended/)
  assert.deepEqual(lines(f), ['ssh-rsa AAAA one', 'ssh-rsa AAAA two', NEW])
  assert.match(run(f, NEW).stdout, /nothing-to-do/); assert.equal(lines(f).length, 3)
})

test('an existing key line with an old option string is replaced in place: same line count, others untouched', () => {
  const f = mk('upgrade', `ssh-rsa AAAA one\n${OLD}\nssh-rsa AAAA three\n`)
  const r = run(f, NEW); assert.match(r.stdout, /rewritten/)
  assert.deepEqual(lines(f).sort(), ['ssh-rsa AAAA one', 'ssh-rsa AAAA three', NEW].sort()); assert.equal(lines(f).length, 3)
})

test('a grep failure (anything but exit 0 or 1) refuses', () => {
  const stub = path.join(dir, 'gbin'); fs.mkdirSync(stub); fs.writeFileSync(path.join(stub, 'grep'), '#!/bin/sh\nexit 2\n'); fs.chmodSync(path.join(stub, 'grep'), 0o755)
  const f = mk('g', OLD + '\nssh-rsa AAAA x\n')
  const r = spawnSync('bash', ['-c', keyFileScript({ body: KEY, line: null, file: f, backups: bk })], { encoding: 'utf8', env: { PATH: `${stub}:/usr/bin:/bin` } })
  assert.equal(r.status, 4); assert.equal(lines(f).length, 2)
})

test('an empty key body is refused (it would match every line) and nothing changes', () => {
  const f = mk('emptybody', 'ssh-rsa AAAA one\nssh-rsa AAAA two\n')
  const r = spawnSync('bash', ['-c', keyFileScript({ body: '', line: null, file: f, backups: bk })], { encoding: 'utf8' })
  assert.equal(r.status, 9); assert.match(r.stdout, /empty-body/); assert.equal(lines(f).length, 2)
  const r2 = spawnSync('bash', ['-c', keyFileScript({ body: '', line: NEW, file: f, backups: bk })], { encoding: 'utf8' })
  assert.equal(r2.status, 9); assert.equal(lines(f).length, 2)
})

test('the line count is re-checked right before the write: a file changed underneath is refused and left alone', () => {
  const f = mk('race', `ssh-rsa AAAA one\n${OLD}\nssh-rsa AAAA three\n`)
  // A grep stub: on the second whole-file count of the key file (the one right before the write) another writer appends a line first.
  const stub = path.join(dir, 'rbin'); fs.mkdirSync(stub, { recursive: true }); const mark = path.join(dir, 'race-mark'); try { fs.unlinkSync(mark) } catch { /* none */ }
  fs.writeFileSync(path.join(stub, 'grep'), `#!/bin/sh\nif [ "$1" = "-c" ] && [ "$3" = '${f}' ]; then if [ -e '${mark}' ]; then echo 'ssh-rsa AAAA intruder' >> '${f}'; else : > '${mark}'; fi; fi\nexec /usr/bin/grep "$@"\n`); fs.chmodSync(path.join(stub, 'grep'), 0o755)
  const r = spawnSync('bash', ['-c', keyFileScript({ body: KEY, line: null, file: f, backups: bk })], { encoding: 'utf8', env: { PATH: `${stub}:/usr/bin:/bin` } })
  assert.equal(r.status, 10); assert.match(r.stdout, /changed-underneath/)
  assert.equal(lines(f).length, 4); assert.ok(fs.readFileSync(f, 'utf8').includes('intruder'))
})

test('a failed write is restored from the backup', () => {
  const f = mk('failwrite', `ssh-rsa AAAA one\n${OLD}\nssh-rsa AAAA three\n`)
  const original = fs.readFileSync(f, 'utf8')
  // A cat that writes part of the new content, then fails, but only for the script's temp file (the restore uses the backup path).
  const stub = path.join(dir, 'cbin'); fs.mkdirSync(stub, { recursive: true })
  fs.writeFileSync(path.join(stub, 'cat'), `#!/bin/sh\ncase "$1" in "${bk}"/*) exec /usr/bin/cat "$@";; esac\nhead -c 5 "$1"; exit 1\n`); fs.chmodSync(path.join(stub, 'cat'), 0o755)
  const r = spawnSync('bash', ['-c', keyFileScript({ body: KEY, line: null, file: f, backups: bk })], { encoding: 'utf8', env: { PATH: `${stub}:/usr/bin:/bin` } })
  assert.equal(r.status, 11); assert.match(r.stdout, /write-failed-restored/)
  assert.equal(fs.readFileSync(f, 'utf8'), original)
})

test('installing a blank line, or one that lacks the key, is refused and nothing is written', () => {
  const f = mk('blank', 'ssh-rsa AAAA one\n')
  for (const bad of ['', '   ', 'ssh-ed25519 AAAAsomeotherkey x']) {
    const r = run(f, bad); assert.equal(r.status, 12); assert.match(r.stdout, /empty-key-line/)
  }
  assert.equal(fs.readFileSync(f, 'utf8'), 'ssh-rsa AAAA one\n')
})

test('a rewrite that reads back wrong is put back from the backup', () => {
  const f = mk('verify', `ssh-rsa AAAA one\n${OLD}\n`)
  // A cat that writes nothing makes the read-back fail, standing in for a short or lost write.
  const script = keyFileScript({ body: KEY, line: NEW, file: f, backups: bk })
  const r = spawnSync('bash', ['-c', `cat() { if [ "$#" -eq 1 ] && [[ "$1" == /tmp/tmp.* || "$1" == */tmp.* ]]; then return 0; fi; command cat "$@"; }; ${script}`], { encoding: 'utf8' })
  assert.equal(r.status, 13); assert.match(r.stdout, /verify-failed-restored/)
  assert.equal(fs.readFileSync(f, 'utf8'), `ssh-rsa AAAA one\n${OLD}\n`)
})
