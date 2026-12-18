// Deck import parsers: PuTTY .reg exports, Solar-PuTTY .dat exports and .ppk keys (v2 and v3) converted to OpenSSH.
// Every key here is a throwaway made with puttygen for these tests; every host is invented.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parsePuttyReg, mapPuttyCharset } from '../src/lib/deck-import/putty-reg'
import { parseSolarPutty } from '../src/lib/deck-import/solar-putty'
import { parseSessionFile, convertPpk, previewPpk, PpkError, ImportError } from '../src/lib/deck-import'

const FIX = join(__dirname, 'fixtures', 'deck-import')
const fixture = (n: string) => readFileSync(join(FIX, n))
const PASS = 'correct horse'

// --- PuTTY .reg ----------------------------------------------------------------------------------------------------

function checkReg(buf: Buffer) {
  const r = parsePuttyReg(buf)
  assert.equal(r.format, 'putty-reg')
  const names = r.sessions.map(s => s.name)
  assert.deepEqual(names, ['web01', 'db-primary', 'old box', 'cp box', 'odd box', 'font box'])
  const web = r.sessions[0]
  assert.deepEqual(web, { key: 'reg:web01', name: 'web01', host: '10.20.0.11', port: 22, user: 'deploy', charset: 'UTF-8', keyFile: 'web01.ppk' })
  const db = r.sessions[1]
  assert.equal(db.host, '10.20.0.21'); assert.equal(db.user, 'postgres'); assert.equal(db.port, 2730)
  assert.equal(db.folder, 'Prod/Databases'); assert.equal(db.charset, 'ISO-8859-1')
  assert.equal(r.sessions[2].folder, 'Legacy'); assert.equal(r.sessions[2].charset, 'Win1251')
  assert.equal(r.sessions[3].charset, 'Win1252')
  assert.equal(r.sessions[4].charset, undefined)
  assert.equal(r.sessions[5].charset, undefined)
  assert.deepEqual(r.skipped.map(s => s.name), ['switch console', 'empty'])
  assert.match(r.skipped[0].reason, /telnet/)
  assert.ok(r.notes.some(n => n.includes('Mystery-42')))
  assert.ok(r.notes.some(n => /font encoding/.test(n)))
}

test('.reg in UTF-8 (no BOM)', () => checkReg(fixture('sample.reg')))
test('.reg in UTF-8 with BOM', () => checkReg(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fixture('sample.reg')])))
test('.reg in UTF-16LE with BOM, CRLF line ends (what reg export writes)', () => {
  const text = fixture('sample.reg').toString('utf8').replace(/\n/g, '\r\n')
  const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
  checkReg(buf)
  assert.equal(parseSessionFile(buf, 'sessions.reg').format, 'putty-reg')
})

test('.reg continuation lines join correctly, and a very long run stays fast', () => {
  const head = 'Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\joined]\r\n'
  const short = parsePuttyReg(Buffer.from(head + '"HostName"="host.\\\r\n  example.\\\r\n  invalid"\r\n"Protocol"="ssh"\r\n'))
  assert.equal(short.sessions[0]?.host, 'host.example.invalid')
  const n = 20000
  const long = head + '"HostName"="a' + '\\\r\n  b'.repeat(n) + '"\r\n"Protocol"="ssh"\r\n'
  const started = Date.now()
  const out = parsePuttyReg(Buffer.from(long))
  assert.ok(Date.now() - started < 1000)
  assert.equal(out.sessions[0]?.host, 'a' + 'b'.repeat(n))
})

test('PuTTY character set names map onto the Deck\'s', () => {
  assert.equal(mapPuttyCharset('ISO-8859-15:1999 (Latin-9, "euro")'), 'ISO-8859-15')
  assert.equal(mapPuttyCharset('KOI8-U'), 'KOI8-U')
  assert.equal(mapPuttyCharset('CP437'), 'CP437')
  assert.equal(mapPuttyCharset('CP866'), 'CP866')
  assert.equal(mapPuttyCharset('Use font encoding'), 'font')
  assert.equal(mapPuttyCharset('Nonsense'), null)
})

// --- Solar-PuTTY ---------------------------------------------------------------------------------------------------

const SOLAR_DOC = {
  Sessions: [
    { Id: 'a1', SessionName: 'web01', Ip: '10.20.0.11', Port: 22, ConnectionType: 1, SessionType: 0, CredentialsID: 'c1' },
    { Id: 'a2', SessionName: 'Prod/db-primary', Ip: '10.20.0.21', Port: 2222, ConnectionType: 1, CredentialsID: 'c2' },
    { Id: 'a3', SessionName: 'desktop', Ip: '10.20.0.61', Port: 3389, ConnectionType: 2 },
    { Id: 'a4', SessionName: 'nohost', Ip: '', Port: 22, ConnectionType: 1 },
  ],
  Credentials: [
    { Id: 'c1', CredentialsName: 'deploy', Username: 'deploy', Password: 'Invented-Solar-Pw-1', PrivateKeyPath: '', Passphrase: '', PrivateKeyContent: null },
    { Id: 'c2', CredentialsName: 'pg', Username: 'postgres', Password: '', PrivateKeyPath: 'C:\\keys\\db.ppk', Passphrase: 'invented-pp', PrivateKeyContent: 'INVENTED-KEY-CONTENT' },
  ],
}

/** Builds a password-protected export the way SolarPuttyDecrypt reads one. */
function solarEncrypt(doc: unknown, password: string, prefix = Buffer.alloc(0)): Buffer {
  const salt = randomBytes(24), iv = randomBytes(24)
  const key = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 1000, 24, 'sha1')
  const c = createCipheriv('des-ede3-cbc', key, iv.subarray(0, 8))
  const body = Buffer.concat([c.update(Buffer.concat([prefix, Buffer.from(JSON.stringify(doc), 'utf8')])), c.final()])
  return Buffer.from(Buffer.concat([salt, iv, body]).toString('base64'), 'ascii')
}

function checkSolar(r: ReturnType<typeof parseSolarPutty>) {
  assert.equal(r.format, 'solar-putty')
  assert.deepEqual(r.sessions, [
    { key: 'solar:a1', name: 'web01', host: '10.20.0.11', port: 22, user: 'deploy' },
    { key: 'solar:a2', name: 'db-primary', host: '10.20.0.21', port: 2222, user: 'postgres', folder: 'Prod', keyFile: 'db.ppk' },
  ])
  assert.deepEqual(r.skipped.map(s => s.name), ['desktop', 'nohost'])
  assert.ok(r.notes.some(n => /1 saved password was not imported/.test(n)))
  const all = JSON.stringify(r)
  for (const secret of ['Invented-Solar-Pw-1', 'invented-pp', 'INVENTED-KEY-CONTENT']) assert.ok(!all.includes(secret))
}

test('Solar-PuTTY: plain JSON', () => checkSolar(parseSolarPutty(Buffer.from(JSON.stringify(SOLAR_DOC)))))

test('Solar-PuTTY: password-protected export, with and without stray bytes before the JSON', () => {
  checkSolar(parseSolarPutty(solarEncrypt(SOLAR_DOC, 'invented export pw'), 'invented export pw'))
  checkSolar(parseSolarPutty(solarEncrypt(SOLAR_DOC, 'invented export pw', Buffer.from([1, 2, 3, 0x7f])), 'invented export pw'))
  assert.equal(parseSessionFile(solarEncrypt(SOLAR_DOC, 'pw'), 'sessions.dat', 'pw').format, 'solar-putty')
})

test('Solar-PuTTY: wrong password, missing password, DPAPI-locked', () => {
  const enc = solarEncrypt(SOLAR_DOC, 'right one')
  assert.throws(() => parseSolarPutty(enc, 'wrong one'), (e: any) => e instanceof ImportError && e.code === 'wrong-password')
  assert.throws(() => parseSolarPutty(enc), (e: any) => e instanceof ImportError && e.code === 'password-required')
  const dpapi = Buffer.from(Buffer.concat([Buffer.from('01000000d08c9ddf0115d1118c7a00c04fc297eb', 'hex'), randomBytes(200)]).toString('base64'))
  assert.throws(() => parseSolarPutty(dpapi, 'x'), (e: any) => e.code === 'dpapi' && /password/.test(e.message))
})

// --- .ppk ----------------------------------------------------------------------------------------------------------

const KEYS: Array<[string, string, boolean]> = [
  ['rsa-v2.ppk', 'ssh-rsa', false],
  ['rsa-v3-enc.ppk', 'ssh-rsa', true],
  ['ed25519-v3.ppk', 'ssh-ed25519', false],
  ['ed25519-v2-enc.ppk', 'ssh-ed25519', true],
  ['ed25519-v3-enc.ppk', 'ssh-ed25519', true],
  ['ecdsa256-v3-enc.ppk', 'ecdsa-sha2-nistp256', true],
  ['ecdsa384-v2.ppk', 'ecdsa-sha2-nistp384', false],
  ['ecdsa521-v2-enc.ppk', 'ecdsa-sha2-nistp521', true],
]

const publicLine = (ppk: string) => {
  const lines = ppk.split(/\r?\n/)
  const i = lines.findIndex(l => l.startsWith('Public-Lines:'))
  return lines.slice(i + 1, i + 1 + Number(lines[i].split(':')[1])).join('')
}

const KEYGEN = ['/usr/bin/ssh-keygen', '/bin/ssh-keygen'].find(p => existsSync(p))

for (const [file, type, encrypted] of KEYS) {
  test(`.ppk ${file}: preview without passphrase, convert, ssh-keygen agrees`, async () => {
    const buf = fixture(file)
    const pv = previewPpk(buf)
    assert.equal(pv.type, type); assert.equal(pv.encrypted, encrypted)
    assert.equal(pv.version, file.includes('-v2') ? 2 : 3)
    assert.match(pv.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/)
    if (encrypted) await assert.rejects(() => convertPpk(buf), (e: any) => e instanceof PpkError && e.code === 'passphrase-required')
    const out = await convertPpk(buf, encrypted ? PASS : undefined)
    assert.equal(out.fingerprint, pv.fingerprint)
    assert.match(out.openssh, /^-----BEGIN OPENSSH PRIVATE KEY-----\n/)
    if (!KEYGEN) return
    const dir = mkdtempSync(join(tmpdir(), 'hpx-ppk-'))
    try {
      const f = join(dir, 'id')
      writeFileSync(f, out.openssh, { mode: 0o600 })
      const pub = execFileSync(KEYGEN, ['-y', '-f', f], { encoding: 'utf8' }).trim().split(/\s+/)
      assert.equal(pub[0], type)
      assert.equal(pub[1], publicLine(buf.toString('utf8')))
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
}

test('.ppk wrong passphrase (v2 and v3) is a typed error', async () => {
  for (const f of ['ed25519-v2-enc.ppk', 'ed25519-v3-enc.ppk']) {
    await assert.rejects(() => convertPpk(fixture(f), 'wrong horse'), (e: any) => e instanceof PpkError && e.code === 'wrong-passphrase')
  }
})

test('.ppk with an altered MAC or comment is refused', async () => {
  const text = fixture('ed25519-v3.ppk').toString('utf8')
  const badMac = text.replace(/Private-MAC: ([0-9a-f])/, (_m, c) => `Private-MAC: ${c === '0' ? '1' : '0'}`)
  await assert.rejects(() => convertPpk(badMac), (e: any) => e.code === 'bad-mac')
  const badComment = fixture('rsa-v2.ppk').toString('utf8').replace('Comment: rsa v2 test', 'Comment: rsa v2 tesT')
  await assert.rejects(() => convertPpk(badComment), (e: any) => e.code === 'bad-mac')
  assert.throws(() => previewPpk('hello'), (e: any) => e.code === 'not-ppk')
})

test('.ppk asking for hostile key-derivation settings is refused at once, before any work', async () => {
  const text = fixture('ed25519-v3-enc.ppk').toString('utf8')
  const hostile = [
    text.replace(/Argon2-Memory: \d+/, 'Argon2-Memory: 4194304'),   // 4 GiB
    text.replace(/Argon2-Memory: \d+/, 'Argon2-Memory: 262145'),    // one KiB over the cap
    text.replace(/Argon2-Passes: \d+/, 'Argon2-Passes: 65'),        // one pass over the cap
    text.replace(/Argon2-Passes: \d+/, 'Argon2-Passes: 100000'),
  ]
  for (const h of hostile) {
    assert.notEqual(h, text)
    const started = Date.now()
    await assert.rejects(() => convertPpk(h, PASS), (e: any) => e instanceof PpkError && e.code === 'unsupported')
    assert.ok(Date.now() - started < 200, 'refused without running the key derivation')
  }
})

test('.ppk key derivation does not block the event loop', async () => {
  let ticks = 0
  const timer = setInterval(() => { ticks++ }, 1)
  // More memory than the fixture asks for, so the derivation takes long enough to yield; the MAC then fails as expected.
  const slow = fixture('ed25519-v3-enc.ppk').toString('utf8').replace(/Argon2-Memory: \d+/, 'Argon2-Memory: 32768').replace(/Argon2-Passes: \d+/, 'Argon2-Passes: 4')
  try { await assert.rejects(() => convertPpk(slow, PASS), (e: any) => e.code === 'wrong-passphrase') } finally { clearInterval(timer) }
  assert.ok(ticks > 0, 'timers kept firing while the key was being unlocked')
})

test('the sample files shipped as fixtures parse (Solar password: "invented export pw")', () => {
  const enc = parseSessionFile(fixture('solar-sample.dat'), 'solar-sample.dat', 'invented export pw')
  const plain = parseSessionFile(fixture('solar-sample-plain.json'), 'solar-sample-plain.json')
  assert.deepEqual(enc.sessions, plain.sessions)
  assert.equal(enc.sessions.length, 2)
})
