// A person's own preferences (/api/auth/prefs): the favourites list is validated, kept per person, and an API token
// is refused. The gate lets every signed-in role in and refuses tokens under /api/auth.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { buildPrefsRoutes } from '../src/routes/prefs'
import { PrefStore, validateFavourites, MAX_FAVOURITES } from '../src/lib/users/prefs'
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
