// Security review 2026-10-18, findings 1 and 2: the setup API must refuse callers without the setup
// key, and must not answer cross-origin. Starts the real setup server against a throwaway .env.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const { startSetup } = createRequire(import.meta.url)('./start-setup.cjs')
const dir = mkdtempSync(join(tmpdir(), 'hpx-setup-'))
const envFile = join(dir, '.env')
const KEY = 'a'.repeat(64)
let proc, PORT

before(async () => {
  writeFileSync(envFile, `SETUP_SECRET=${KEY}\nENCRYPTION_KEY=${'b'.repeat(64)}\n`)
  ;({ proc, port: PORT } = await startSetup({ ENV_FILE_PATH: envFile }))
})
after(() => proc?.kill())

const call = (headers = {}) =>
  fetch(`http://127.0.0.1:${PORT}/api/setup/create-admin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ username: 'owner', password: 'correct horse battery staple' }),
  })

test('the retired create-admin route without the setup key is still refused and writes nothing', async () => {
  const r = await call()
  assert.equal(r.status, 401)
  assert.doesNotMatch(readFileSync(envFile, 'utf8'), /SETUP_ADMIN_HASH/)
})

test('a wrong setup key is refused', async () => {
  assert.equal((await call({ 'x-setup-key': 'nope' })).status, 401)
})

test('no wildcard CORS on any answer', async () => {
  const r = await call({ origin: 'https://evil.example' })
  assert.equal(r.headers.get('access-control-allow-origin'), null)
})

test('with the key, create-admin no longer exists (404) and writes no admin hash', async () => {
  const r = await call({ 'x-setup-key': KEY })
  assert.equal(r.status, 404)
  assert.doesNotMatch(readFileSync(envFile, 'utf8'), /SETUP_ADMIN/)
})

test('the wizard page no longer offers an admin step and points to /login', async () => {
  const html = await (await fetch(`http://127.0.0.1:${PORT}/`)).text()
  assert.doesNotMatch(html, /create-admin|adm-pass/)
  assert.match(html, /owner vault account/)
})

test('complete does not demand an admin account', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/setup/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-setup-key': KEY }, body: '{}',
  })
  const body = await r.json()
  assert.equal(r.status, 400)
  assert.deepEqual(body.errors, ['Proxmox not configured'])
})

test('the wizard page itself still loads without the key', async () => {
  assert.equal((await fetch(`http://127.0.0.1:${PORT}/`)).status, 200)
})

// R-017: the key is checked before the body is read, and the body is capped.
test('a call without the key is refused before its body is read (bad JSON still gets 401)', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/setup/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' })
  assert.equal(r.status, 401)
})

test('a body over 64 KB is refused with 413, even with the key', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/setup/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-setup-key': KEY }, body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }),
  })
  assert.equal(r.status, 413)
})
