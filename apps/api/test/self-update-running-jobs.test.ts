// GET /api/self-update/running-jobs: the list the top bar's vault lock button reads before locking. Admin only, like
// every other self-update route but /summary, and a failing lister reads as "nothing running" rather than an error.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { buildSelfUpdateRoutes } from '../src/routes/self-update'
import type { SelfUpdateService } from '../src/lib/self-update/service'

async function appWith(runningJobs: () => Promise<string[]>) {
  const app = Fastify()
  app.decorateRequest('session', null)
  app.addHook('onRequest', async req => {
    const role = req.headers['x-test-role']
    ;(req as unknown as { session: unknown }).session = role ? { sid: 's1', role, email: 'a@example.test' } : null
  })
  await app.register(buildSelfUpdateRoutes({ service: {} as unknown as SelfUpdateService, timer: false, runningJobs }), { prefix: '/api/self-update' })
  await app.ready()
  return app
}

test('an admin gets the running jobs', async () => {
  const app = await appWith(async () => ['HyperProx update', 'File copy'])
  const r = await app.inject({ url: '/api/self-update/running-jobs', headers: { 'x-test-role': 'admin' } })
  assert.equal(r.statusCode, 200)
  assert.deepEqual(r.json(), { jobs: ['HyperProx update', 'File copy'] })
  await app.close()
})

test('the owner is an admin too', async () => {
  const app = await appWith(async () => [])
  const r = await app.inject({ url: '/api/self-update/running-jobs', headers: { 'x-test-role': 'owner' } })
  assert.equal(r.statusCode, 200)
  assert.deepEqual(r.json(), { jobs: [] })
  await app.close()
})

test('below admin is refused, and nobody signed in is asked to sign in', async () => {
  const app = await appWith(async () => ['x'])
  assert.equal((await app.inject({ url: '/api/self-update/running-jobs', headers: { 'x-test-role': 'operator' } })).statusCode, 403)
  assert.equal((await app.inject({ url: '/api/self-update/running-jobs' })).statusCode, 401)
  await app.close()
})

test('a lister that fails reads as nothing running', async () => {
  const app = await appWith(async () => { throw new Error('boom') })
  const r = await app.inject({ url: '/api/self-update/running-jobs', headers: { 'x-test-role': 'admin' } })
  assert.equal(r.statusCode, 200)
  assert.deepEqual(r.json(), { jobs: [] })
  await app.close()
})
