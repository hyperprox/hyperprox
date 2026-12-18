// A person's own preferences (/api/auth/prefs): the favourites list is validated, kept per person, and an API token
// is refused. The gate lets every signed-in role in and refuses tokens under /api/auth.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { buildPrefsRoutes } from '../src/routes/prefs'
import { PrefStore, validateFavourites, validateBellDismissed, MAX_FAVOURITES, MAX_BELL_DISMISSED } from '../src/lib/users/prefs'
import { requiredRole } from '../src/lib/roles'
import { tokenForbidden } from '../src/lib/api-tokens'

function rig(opts: { token?: boolean; email?: string | null } = {}) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-prefs-')), 'prefs.json')
  const store = new PrefStore(file)
  const app = Fastify()
  app.addHook('onRequest', async req => {
    if (opts.email !== null) (req as any).session = { sid: opts.token ? 'token:t1' : 'a'.repeat(32), role: 'viewer', email: opts.email ?? 'Me@Example.com' }
  })
  app.register(buildPrefsRoutes(store), { prefix: '/api/auth/prefs' })
  return { app, store, file }
}
const put = (app: ReturnType<typeof rig>['app'], favourites: unknown) => app.inject({ method: 'PUT', url: '/api/auth/prefs', payload: { favourites } })

test('favourites are saved per person and read back in order', async () => {
  const { app, store } = rig()
  const r = await put(app, ['/plugins/gitlab', '/dashboard'])
  assert.equal(r.statusCode, 200)
  const g = await app.inject({ method: 'GET', url: '/api/auth/prefs' })
  assert.deepEqual(g.json().data.favourites, ['/plugins/gitlab', '/dashboard'])
  assert.deepEqual(store.get('me@example.com').favourites, ['/plugins/gitlab', '/dashboard'])
  assert.deepEqual(store.get('other@example.com').favourites, [])
})

test('validation: not a list, too many, repeats, odd addresses', () => {
  assert.equal(validateFavourites('x').ok, false)
  assert.equal(validateFavourites(Array.from({ length: MAX_FAVOURITES + 1 }, (_, i) => `/p${i}`)).ok, false)
  assert.equal(validateFavourites(Array.from({ length: MAX_FAVOURITES }, (_, i) => `/p${i}`)).ok, true)
  assert.equal(validateFavourites(['/a', '/a']).ok, false)
  for (const bad of ['dashboard', 'https://evil.example', '//evil', '/../x', '/a b', '/<script>', 5, '', '/' + 'a'.repeat(130)]) assert.equal(validateFavourites([bad]).ok, false, String(bad))
  assert.equal(validateFavourites([]).ok, true)
})

test('a bad list is a 400 and changes nothing', async () => {
  const { app, store } = rig()
  await put(app, ['/dashboard'])
  assert.equal((await put(app, ['/ok', 'bad'])).statusCode, 400)
  assert.deepEqual(store.get('me@example.com').favourites, ['/dashboard'])
})

test('an API token is refused, reads and writes', async () => {
  const { app, store } = rig({ token: true })
  assert.equal((await put(app, ['/dashboard'])).statusCode, 403)
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/prefs' })).statusCode, 403)
  assert.deepEqual(store.get('me@example.com').favourites, [])
})

test('no session is a 401', async () => {
  const { app } = rig({ email: null })
  assert.equal((await put(app, [])).statusCode, 401)
})

test('the gate: any signed-in role may keep its own, a token never', () => {
  assert.equal(requiredRole('GET', '/api/auth/prefs'), 'viewer')
  assert.equal(requiredRole('PUT', '/api/auth/prefs'), 'viewer')
  assert.equal(tokenForbidden('PUT', '/api/auth/prefs'), true)
  assert.equal(tokenForbidden('GET', '/api/auth/prefs'), true)
})

test('an unreadable file is an empty list, and the file is private', async () => {
  const { app, store, file } = rig()
  fs.writeFileSync(file, '{not json')
  assert.deepEqual(store.get('me@example.com').favourites, [])
  await put(app, ['/dashboard'])
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

// ── Cleared bell items ──────────────────────────────────────────────────────

const cleared = (key: string, extra: Record<string, unknown> = {}) => ({ key, sig: 'a1b2c3d4', nums: [3], tone: 'warn', at: 1_700_000_000_000, ...extra })

test('cleared bell items are kept per person, and saving one list keeps the other', async () => {
  const { app, store } = rig()
  await put(app, ['/dashboard'])
  const r = await app.inject({ method: 'PUT', url: '/api/auth/prefs', payload: { bellDismissed: [cleared('alert-DiskFull-n1'), cleared('plugin-gitlab', { tone: 'crit', nums: [] })] } })
  assert.equal(r.statusCode, 200)
  assert.deepEqual(store.get('me@example.com').favourites, ['/dashboard'], 'favourites untouched')
  assert.deepEqual(store.get('me@example.com').bellDismissed.map(d => d.key), ['alert-DiskFull-n1', 'plugin-gitlab'])
  assert.deepEqual(store.get('other@example.com').bellDismissed, [])
  await put(app, ['/backups'])
  assert.equal(store.get('me@example.com').bellDismissed.length, 2, 'saving favourites keeps the cleared items')
  const g = await app.inject({ method: 'GET', url: '/api/auth/prefs' })
  assert.equal(g.json().data.bellDismissed[1].tone, 'crit')
})

test('cleared bell items: the shape is checked, and a bad list changes nothing', async () => {
  assert.equal(validateBellDismissed([cleared('a')]).ok, true)
  assert.equal(validateBellDismissed('x').ok, false)
  assert.equal(validateBellDismissed(Array.from({ length: MAX_BELL_DISMISSED + 1 }, (_, i) => cleared(`k${i}`))).ok, false)
  for (const bad of [cleared(''), cleared('a', { sig: 'NOT HEX' }), cleared('a', { tone: 'red' }), cleared('a', { nums: ['1'] }), cleared('a', { at: -1 }), cleared('a'.repeat(301)), null])
    assert.equal(validateBellDismissed([bad]).ok, false, JSON.stringify(bad))
  assert.equal(validateBellDismissed([cleared('a'), cleared('a')]).ok, false, 'no repeats')
  const { app, store } = rig()
  await app.inject({ method: 'PUT', url: '/api/auth/prefs', payload: { bellDismissed: [cleared('a')] } })
  const r = await app.inject({ method: 'PUT', url: '/api/auth/prefs', payload: { bellDismissed: [cleared('b', { tone: 'nope' })] } })
  assert.equal(r.statusCode, 400)
  assert.deepEqual(store.get('me@example.com').bellDismissed.map(d => d.key), ['a'])
  assert.equal((await app.inject({ method: 'PUT', url: '/api/auth/prefs', payload: {} })).statusCode, 400, 'nothing to change')
  const extra = await app.inject({ method: 'PUT', url: '/api/auth/prefs', payload: { bellDismissed: [{ ...cleared('c'), title: 'kept out' }] } })
  assert.equal(extra.statusCode, 200)
  assert.equal('title' in store.get('me@example.com').bellDismissed[0], false, 'only the known fields are stored')
})

test('an API token cannot clear bell items', async () => {
  const { app, store } = rig({ token: true })
  assert.equal((await app.inject({ method: 'PUT', url: '/api/auth/prefs', payload: { bellDismissed: [cleared('a')] } })).statusCode, 403)
  assert.deepEqual(store.get('me@example.com').bellDismissed, [])
})

test('a body that is not an object is a 400, never a crash, and changes nothing', async () => {
  const { app, store } = rig()
  await put(app, ['/dashboard'])
  for (const payload of ['"favourites"', '[["/x"]]', '42', 'null', 'true']) {
    const r = await app.inject({ method: 'PUT', url: '/api/auth/prefs', headers: { 'content-type': 'application/json' }, payload })
    assert.equal(r.statusCode, 400, payload)
  }
  assert.deepEqual(store.get('me@example.com').favourites, ['/dashboard'])
})
