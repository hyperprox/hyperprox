import { test } from 'node:test'
import assert from 'node:assert/strict'
import { viewKind, isRisky, parseHpxOsc, parseItermFile, rateLimiter, offerDecision, isPrivateAddress, sshLinks, languageOf, fetchWhileBusy, viewExtensions } from '../lib/deck/viewer'
import { PANEL_EXTENSIONS } from '../../api/src/lib/deck-file-view'

test('photos and documents open in the Deck; PowerPoint, archives and MKV download', () => {
  for (const [n, k] of [['a.JPG', 'image'], ['b.svg', 'image'], ['c.HEIC', 'photo'], ['d.cr3', 'photo'], ['e.dng', 'photo'], ['r.pdf', 'pdf'], ['w.docx', 'docx'],
    ['x.xlsx', 'sheet'], ['x.ods', 'sheet'], ['x.csv', 'sheet'], ['m.md', 'markdown'], ['j.json', 'json'], ['y.yml', 'yaml'], ['s.py', 'code'], ['Dockerfile', 'code'],
    ['n.txt', 'text'], ['v.mp4', 'video'], ['a.flac', 'audio'], ['p.pptx', 'download'], ['z.zip', 'download'], ['f.mkv', 'download'], ['noext', 'download']] as const)
    assert.equal(viewKind(n), k, n)
})

test('programs, scripts, macro documents and disk images are risky', () => {
  for (const n of ['setup.exe', 'a.MSI', 'run.bat', 'x.ps1', 'y.js', 'z.vbs', 'q.lnk', 'm.docm', 'm.xlsm', 'd.iso', 'd.img', 'k.reg', 'h.hta', 'install.sh']) assert.ok(isRisky(n), n)
  for (const n of ['a.pdf', 'b.docx', 'c.jpg', 'd.txt', 'e.xlsx']) assert.ok(!isRisky(n), n)
})

test('the hpx-open sequence carries a 32-hex nonce and nothing else', () => {
  assert.equal(parseHpxOsc('hpx;v=1;n=0123456789abcdef0123456789abcdef'), '0123456789abcdef0123456789abcdef')
  for (const bad of ['hpx;v=1;n=xyz', 'hpx;v=2;n=0123456789abcdef0123456789abcdef', 'hpx;v=1;n=0123456789abcdef0123456789abcdef;p=/etc/passwd', '']) assert.equal(parseHpxOsc(bad), null, bad)
})

test('iTerm2 inline files: name and bytes, capped, path parts stripped', () => {
  const b64 = (s: string) => Buffer.from(s).toString('base64')
  const r = parseItermFile(`File=name=${b64('../../etc/report.txt')};size=5;inline=0:${b64('hello')}`, 1024)
  assert.ok(r && r !== 'too-big')
  assert.equal((r as any).name, 'report.txt')
  assert.equal(Buffer.from((r as any).bytes).toString(), 'hello')
  assert.equal(parseItermFile(`File=name=${b64('a')};size=99999:${b64('x'.repeat(2000))}`, 1024), 'too-big')
  assert.equal(parseItermFile(`File=size=1:${b64('x'.repeat(2000))}`, 1024), 'too-big')
  assert.equal(parseItermFile('SetMark', 1024), null)
})

test('a pane cannot flood the screen with prompts', () => {
  let t = 0
  const ok = rateLimiter(3, 10_000, () => t)
  assert.deepEqual([ok(), ok(), ok(), ok()], [true, true, true, false])
  t = 10_001
  assert.equal(ok(), true)
})

test('what happens to a sent file follows the per-host settings; executables never go automatically', () => {
  assert.deepEqual(offerDecision('a.pdf', 1e6, {}, 'open'), { kind: 'pdf', auto: null, canOpen: true, risky: false })
  assert.equal(offerDecision('a.pdf', 1e6, { fileOffers: 'always' }, 'open').auto, 'open')
  assert.equal(offerDecision('a.pdf', 1e6, { fileOffers: 'always' }, 'save').auto, null)
  assert.equal(offerDecision('a.pdf', 60e6, { fileOffers: 'always' }, 'open').canOpen, false, 'over the size cap')
  assert.equal(offerDecision('a.pdf', 60e6, { viewMaxMB: 100 }, 'open').canOpen, true)
  assert.equal(offerDecision('movie.mp4', 4e9, {}, 'open').canOpen, true, 'media streams, no cap')
  assert.equal(offerDecision('deck.pptx', 1e6, { unknownFiles: 'download' }, 'open').auto, null, 'never downloads without a click')
  for (const st of [{ fileOffers: 'always', unknownFiles: 'download' }, {}]) {
    const d = offerDecision('setup.exe', 1e6, st, 'open')
    assert.equal(d.auto, null); assert.equal(d.risky, true); assert.equal(d.canOpen, false)
  }
})

test('private addresses are told apart from public ones', () => {
  for (const a of ['10.20.0.5', '172.16.1.1', '172.31.255.1', ['192', '168', '7', '9'].join('.'), '100.64.0.1', 'fd00::1']) assert.ok(isPrivateAddress(a), a)
  for (const a of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:db8::1']) assert.ok(!isPrivateAddress(a), a)
})

test('SSH-app links carry user, host and port, never a secret', () => {
  const l = sshLinks('deploy', '10.20.0.30', 2222)
  assert.equal(l.plain, 'ssh://deploy@10.20.0.30:2222')
  assert.equal(l.juice, 'intent://deploy@10.20.0.30:2222#Intent;scheme=ssh;package=com.sonelli.juicessh;S.browser_fallback_url=ssh%3A%2F%2Fdeploy%4010.20.0.30%3A2222;end')
  assert.equal(sshLinks(undefined, '10.20.0.30', 22).plain, 'ssh://10.20.0.30')
  assert.ok(!/pass|key/i.test(JSON.stringify(sshLinks('u', 'h', 22))))
})

test('code gets the right highlighter', () => {
  assert.equal(languageOf('x.py'), 'python')
  assert.equal(languageOf('Dockerfile'), 'dockerfile')
  assert.equal(languageOf('a.unknown'), 'plaintext')
})

test('SSH links encode the host and user, so a host cannot add intent fields; IPv6 keeps its brackets', () => {
  const l = sshLinks('a#b', 'x#Intent;package=evil;end', 22)
  assert.ok(l.juice.startsWith('intent://a%23b@x%23Intent%3Bpackage%3Devil%3Bend:22#Intent;scheme=ssh;package=com.sonelli.juicessh;'), l.juice)
  assert.equal((l.juice.match(/#Intent;/g) ?? []).length, 1)
  assert.equal(l.plain, 'ssh://a%23b@x%23Intent%3Bpackage%3Devil%3Bend')
  assert.equal(sshLinks(undefined, '2001:db8::1', 2222).plain, 'ssh://[2001:db8::1]:2222')
})

test('a busy photo conversion (429) is tried again with growing waits, then given up', async () => {
  const waits: number[] = []
  let calls = 0
  const busyThen = (n: number) => (async () => { calls++; return new Response(calls > n ? 'ok' : null, { status: calls > n ? 200 : 429 }) }) as unknown as typeof fetch
  const r = await fetchWhileBusy('/x', { fetchFn: busyThen(2), sleep: async ms => { waits.push(ms) }, baseMs: 100 })
  assert.equal(r.status, 200); assert.deepEqual(waits, [100, 200])
  calls = 0; waits.length = 0
  const gave = await fetchWhileBusy('/x', { fetchFn: busyThen(99), sleep: async ms => { waits.push(ms) }, tries: 3, baseMs: 100 })
  assert.equal(gave.status, 429); assert.equal(calls, 3); assert.deepEqual(waits, [100, 200])
})

test("the host helper's list of types the panel opens at once matches the panel's own (less risky types)", () => {
  const panel = viewExtensions().filter(e => !isRisky(`x.${e}`)).sort()
  assert.deepEqual(PANEL_EXTENSIONS.split(' ').sort(), panel)
})
