import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import jpeg from 'jpeg-js'
import {
  HELPER_SCRIPT, HELPER_ALIASES, HELPER_VERSION, aliasScript, helperVersionOf, type HelperAlias, NONCE, OFFER_DIR, parseOffer, parseRange, viewContentType, VIEW_HEADERS, largestEmbeddedJpeg, exifSummary,
} from '../src/lib/deck-file-view'
import { normaliseHostSettings } from '../src/lib/terminal-host-settings'
import { requiredRole } from '../src/lib/roles'

const helper = () => {
  const home = mkdtempSync(join(tmpdir(), 'hpx-helper-'))
  const bin = join(home, 'hpx')
  writeFileSync(bin, HELPER_SCRIPT, { mode: 0o755 })
  for (const name of Object.keys(HELPER_ALIASES) as HelperAlias[]) writeFileSync(join(home, name), aliasScript(name), { mode: 0o755 })
  return { home, bin }
}
// No controlling terminal in a test: setsid makes /dev/tty unopenable, so the sequence goes to stdout.
const run = (home: string, cmd: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync('setsid', ['-w', join(home, cmd), ...args], { cwd: home, env: { PATH: process.env.PATH ?? '', HOME: home, ...env }, encoding: 'utf8' })
const offerOf = (home: string) => { const [n] = readdirSync(join(home, OFFER_DIR)); return parseOffer(readFileSync(join(home, OFFER_DIR, n), 'utf8')) }

test('hpx open writes a one-time offer with the absolute path and prints only a nonce', () => {
  const { home } = helper()
  writeFileSync(join(home, 'report.pdf'), 'x')
  const r = run(home, 'hpx', ['open', 'report.pdf'])
  assert.equal(r.status, 0, r.stderr)
  const m = /\x1b\]5113;hpx;v=1;n=([0-9a-f]+)\x07/.exec(r.stdout)
  assert.ok(m, JSON.stringify(r.stdout))
  assert.match(m![1], NONCE)
  assert.ok(!r.stdout.includes('report.pdf'), 'the path never goes through the terminal')
  const offers = readdirSync(join(home, OFFER_DIR))
  assert.deepEqual(offers, [m![1]])
  const text = readFileSync(join(home, OFFER_DIR, offers[0]), 'utf8')
  assert.deepEqual(parseOffer(text), { action: 'open', path: join(home, 'report.pdf') })
  assert.equal(statSync(join(home, OFFER_DIR, offers[0])).mode & 0o777, 0o600)
  assert.equal(r.stderr, '', 'a file the panel opens at once prints nothing')
})

test('the helper is quiet: -v says what was sent, and a Save or Ignore card gets one line', () => {
  const { home } = helper()
  for (const f of ['report.pdf', 'Notes.MD', 'Dockerfile', 'a.tar.gz', 'setup.sh', 'noext']) writeFileSync(join(home, f), 'x')
  const v = run(home, 'hpx', ['open', '-v', 'report.pdf'])
  assert.equal(v.status, 0, v.stderr)
  assert.match(v.stderr, /^Sent report\.pdf to the HyperProx Deck: answer the prompt in your browser\.\n$/)
  assert.match(run(home, 'hpx', ['-v', 'open', 'report.pdf']).stderr, /^Sent report\.pdf/, '-v before the command word too')
  for (const f of ['Notes.MD', 'Dockerfile']) assert.equal(run(home, 'hpx', ['open', f]).stderr, '', f)
  for (const f of ['a.tar.gz', 'setup.sh', 'noext']) assert.equal(run(home, 'hpx', ['open', f]).stderr, 'Choose Save or Ignore in HyperProx.\n', f)
  const g = run(home, 'hpx', ['get', 'report.pdf'])
  assert.equal(g.status, 0, g.stderr)
  assert.equal(g.stderr, 'Choose Save or Ignore in HyperProx.\n')
  assert.match(run(home, 'hpx', ['get', '-v', 'report.pdf']).stderr, /^Sent report\.pdf/)
})

test('hpx get asks for a save; inside tmux the sequence is wrapped for passthrough', () => {
  const { home } = helper()
  writeFileSync(join(home, 'a.txt'), 'x')
  const r = run(home, 'hpx', ['get', join(home, 'a.txt')], { TMUX: '/tmp/none,1,0' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^\x1bPtmux;\x1b\x1b\]5113;hpx;v=1;n=[0-9a-f]{32}\x07\x1b\\$/)
  assert.equal(offerOf(home)?.action, 'save')
})

test('hpx, hpx help and hpx --help list the commands on one short screen; hpx version; an unknown word or no file fails', () => {
  const { home } = helper()
  const bare = run(home, 'hpx', [])
  for (const h of [bare, run(home, 'hpx', ['help']), run(home, 'hpx', ['--help']), run(home, 'hpx', ['open', '--help'])]) {
    assert.equal(h.status, 0)
    assert.equal(h.stdout, bare.stdout)
  }
  assert.match(bare.stdout, /^Usage: hpx open\|edit\|get \[-v\] FILE$/m)
  for (const w of ['hpx open FILE', 'hpx edit FILE', 'hpx get FILE', 'hpx help', 'hpx version', 'Nothing runs on your computer', 'prints nothing when it works', 'Install hpx on this host'])
    assert.ok(bare.stdout.includes(w), w)
  assert.ok(!/hpx-(open|edit|get)/.test(bare.stdout), 'the older names are not advertised')
  assert.ok(bare.stdout.split('\n').length <= 24, 'one short screen')
  assert.ok(Math.max(...bare.stdout.split('\n').map(l => l.length)) <= 100)
  const ver = run(home, 'hpx', ['version'])
  assert.equal(ver.status, 0); assert.equal(ver.stdout, `hpx ${HELPER_VERSION} (HyperProx Deck file helper)\n`)
  assert.equal(run(home, 'hpx', ['--version']).stdout, ver.stdout)
  const bad = run(home, 'hpx', ['opne', 'x'])
  assert.equal(bad.status, 2); assert.match(bad.stderr, /no command called opne\. Try: hpx help/)
  assert.equal(run(home, 'hpx', ['open']).status, 2)
  const r = run(home, 'hpx', ['open', 'nope.pdf'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /^hpx: nope\.pdf is not a file/)
  assert.ok(!r.stdout.includes('\x1b'))
})

test('the older names silently run hpx with their verb', () => {
  const { home } = helper()
  writeFileSync(join(home, 'report.pdf'), 'x')
  for (const [name, action] of [['hpx-open', 'open'], ['hpx-get', 'save'], ['hpx-edit', 'edit']] as const) {
    const r = run(home, name, ['report.pdf'])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(offerOf(home)?.action, action, name)
    rmSync(join(home, OFFER_DIR), { recursive: true })
  }
  assert.equal(run(home, 'hpx-open', ['--help']).stdout, run(home, 'hpx', ['help']).stdout)
  for (const name of Object.keys(HELPER_ALIASES) as HelperAlias[]) {
    const text = aliasScript(name)
    assert.ok(text.length < 200 && text.split('\n').length <= 4, 'tiny')
    assert.ok(helperVersionOf(text) === HELPER_VERSION, 'carries the mark and version, so only ours is ever replaced')
  }
})

test('with another hpx on the host, the older names are the full helper and their help names them', () => {
  const home = mkdtempSync(join(tmpdir(), 'hpx-helper-'))
  writeFileSync(join(home, 'hpx'), '#!/bin/sh\necho someone else\n', { mode: 0o755 })
  for (const name of Object.keys(HELPER_ALIASES)) writeFileSync(join(home, name), HELPER_SCRIPT, { mode: 0o755 })
  writeFileSync(join(home, 'notes.txt'), 'x')
  for (const [name, action] of [['hpx-open', 'open'], ['hpx-get', 'save'], ['hpx-edit', 'edit']] as const) {
    assert.equal(run(home, name, ['notes.txt']).status, 0)
    assert.equal(offerOf(home)?.action, action, name)
    rmSync(join(home, OFFER_DIR), { recursive: true })
  }
  const h = run(home, 'hpx-open', ['--help']).stdout
  assert.match(h, /^Usage: hpx-open\|hpx-edit\|hpx-get \[-v\] FILE$/m)
  assert.ok(!/hpx (open|edit|get|help|version)/.test(h), 'no word of a command this host does not have')
  assert.equal(run(home, 'hpx-open', ['--version']).stdout, `hpx ${HELPER_VERSION} (HyperProx Deck file helper)\n`)
})

test('the helper is plain POSIX sh', () => {
  execFileSync('sh', ['-n', '-c', HELPER_SCRIPT])
  for (const name of Object.keys(HELPER_ALIASES) as HelperAlias[]) execFileSync('sh', ['-n', '-c', aliasScript(name)])
})

test('an offer file is two lines: open or save, then an absolute path', () => {
  assert.deepEqual(parseOffer('open\n/home/a/b.pdf\n'), { action: 'open', path: '/home/a/b.pdf' })
  assert.deepEqual(parseOffer('save\n/x/../etc/hosts\n'), { action: 'save', path: '/etc/hosts' })
  for (const bad of ['run\n/a\n', 'open\nrelative\n', 'open\n/a\nextra\n', 'open\n/a\0b\n', 'open\n' + '/a'.repeat(3000)]) assert.equal(parseOffer(bad), null, bad)
})

test('viewer responses are never HTML and never run anything', () => {
  assert.equal(viewContentType('a.PDF', false), 'application/pdf')
  assert.equal(viewContentType('a.html', true), 'text/plain; charset=utf-8')
  assert.equal(viewContentType('a.html', false), 'application/octet-stream')
  assert.equal(viewContentType('x.svg', false), 'image/svg+xml')
  assert.match(VIEW_HEADERS['Content-Security-Policy'], /sandbox/)
  assert.match(VIEW_HEADERS['Content-Security-Policy'], /default-src 'none'/)
  assert.equal(VIEW_HEADERS['X-Content-Type-Options'], 'nosniff')
})

test('byte ranges: one range only, clamped, and bad ones refused', () => {
  assert.equal(parseRange(undefined, 100), null)
  assert.deepEqual(parseRange('bytes=0-', 100), { start: 0, end: 99 })
  assert.deepEqual(parseRange('bytes=10-19', 100), { start: 10, end: 19 })
  assert.deepEqual(parseRange('bytes=90-500', 100), { start: 90, end: 99 })
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 })
  for (const bad of ['bytes=100-', 'bytes=5-1', 'bytes=0-1,5-6', 'items=0-1', 'bytes=-']) assert.equal(parseRange(bad, 100), 'bad', bad)
})

test('a RAW preview is the largest JPEG inside the file', () => {
  const pic = (w: number, h: number) => Buffer.from(jpeg.encode({ data: Buffer.alloc(w * h * 4, 0x80), width: w, height: h }, 80).data)
  const thumb = pic(16, 12), big = pic(320, 240)
  const raw = Buffer.concat([Buffer.from('II*\0'), Buffer.alloc(500, 7), thumb, Buffer.alloc(300, 0xff), big, Buffer.alloc(200, 1)])
  const got = largestEmbeddedJpeg(raw)
  assert.ok(got)
  assert.equal(Buffer.compare(got!, big), 0)
  assert.equal(largestEmbeddedJpeg(Buffer.alloc(5000, 3)), null)
})

test('a crafted RAW full of start-of-image markers is scanned quickly, not quadratically', () => {
  const unit = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0xff, 0xd8])
  const evil = Buffer.alloc(2 * 1024 ** 2)
  for (let i = 0; i + unit.length <= evil.length; i += unit.length) unit.copy(evil, i)
  const t = process.hrtime.bigint()
  assert.equal(largestEmbeddedJpeg(evil), null)
  const ms = Number(process.hrtime.bigint() - t) / 1e6
  assert.ok(ms < 200, `took ${ms} ms`)
  // Entropy data that is all stuffed bytes is bounded too.
  const sos = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]), Buffer.alloc(2 * 1024 ** 2, 0)])
  for (let i = 6; i + 1 < sos.length; i += 2) sos[i] = 0xff
  const t2 = process.hrtime.bigint()
  assert.equal(largestEmbeddedJpeg(Buffer.concat(Array(8).fill(sos))), null)
  assert.ok(Number(process.hrtime.bigint() - t2) / 1e6 < 1000)
})

test('EXIF summary: GPS only when present, rounded', () => {
  assert.deepEqual(exifSummary(null, 5), { size: 5 })
  const s = exifSummary({ Make: 'Acme', Model: 'C1', DateTimeOriginal: new Date('2026-01-02T03:04:05Z'), ISO: 200, latitude: 45.1234567, longitude: -75.7654321 }, 9) as any
  assert.equal(s.camera, 'Acme C1')
  assert.equal(s.taken, '2026-01-02T03:04:05.000Z')
  assert.deepEqual(s.gps, { lat: 45.12346, lon: -75.76543 })
  assert.equal((exifSummary({ Make: 'Acme' }, 1) as any).gps, undefined)
})

test('per-host file settings keep only known values', () => {
  assert.deepEqual(normaliseHostSettings({ fileOffers: 'always', unknownFiles: 'download', viewMaxMB: 200 }, 'ct-1'), { fileOffers: 'always', unknownFiles: 'download', viewMaxMB: 200 })
  assert.deepEqual(normaliseHostSettings({ fileOffers: 'yes', unknownFiles: 'run', viewMaxMB: 5000 }, 'ct-1'), {})
})

test('file offers, viewers and the helper install are operator actions; changing the per-host file settings is admin', () => {
  for (const p of ['/api/terminal/sftp/ct-1/view', '/api/terminal/sftp/ct-1/preview', '/api/terminal/sftp/ct-1/exif']) assert.equal(requiredRole('GET', p), 'operator')
  for (const p of ['/api/terminal/sftp/ct-1/offer', '/api/terminal/sftp/ct-1/helper']) assert.equal(requiredRole('POST', p), 'operator')
  assert.equal(requiredRole('PUT', '/api/terminal/host-settings/ct-1'), 'admin')
})
