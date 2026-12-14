// Which key the local tier sends. All values are made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickLocalKey, probeLocal } from '../src/lib/ai/operator/local-health'
import { classifyTierError } from '../src/lib/ai/operator/router'

test('own key and OpenAI-compatible key, setting on: the OpenAI-compatible key wins', () => {
  assert.equal(pickLocalKey('old-own', 'shared-key', true), 'shared-key')
})
test('own key, setting off: the own key', () => {
  assert.equal(pickLocalKey('old-own', 'shared-key', false), 'old-own')
  assert.equal(pickLocalKey('old-own', '', false), 'old-own')
})
test('no OpenAI-compatible key, setting on: the own key', () => {
  assert.equal(pickLocalKey('old-own', '', true), 'old-own')
})
test('a 401 names the key that was actually sent', () => {
  const e = { status: 401 }
  assert.match(classifyTierError(e, 'local', 'm', true).message, /shared server rejected the stored OpenAI-compatible key/)
  assert.match(classifyTierError(e, 'local', 'm').message, /rejected the local key/)
})
test('the health probe words a 401 the same way', async () => {
  const f = (async () => new Response('', { status: 401 })) as unknown as typeof fetch
  assert.match((await probeLocal('http://g/v1', 'm', 'k', f, false, true)).detail, /OpenAI-compatible key/)
  assert.match((await probeLocal('http://g/v1', 'm', 'k', f, false, false)).detail, /local key/)
})

test('clearing the local key, or saving settings, drops the remembered health verdict', async () => {
  const { OperatorService } = await import('../src/lib/ai/operator/service')
  const { localHealth, resetLocalHealthCache } = await import('../src/lib/ai/operator/local-health')
  resetLocalHealthCache()
  let status = 401
  const real = globalThis.fetch
  globalThis.fetch = (async () => new Response('{"data":[{"id":"m"}]}', { status })) as unknown as typeof fetch
  try {
    assert.equal((await localHealth('http://g/v1', 'm', 'k')).state, 'offline')
    status = 200
    assert.equal((await localHealth('http://g/v1', 'm', 'k')).state, 'offline')   // still remembered
    const svc = new OperatorService({ clearLocalKey: async () => {}, saveLocalKey: async () => {}, store: { saveSettings: async () => {} } } as any)
    await svc.setLocalKey('')
    assert.equal((await localHealth('http://g/v1', 'm', 'k')).state, 'ready')
    status = 401
    assert.equal((await localHealth('http://g/v1', 'm', 'k')).state, 'ready')     // remembered again
    await svc.setLocalKey('new-key')
    assert.equal((await localHealth('http://g/v1', 'm', 'k')).state, 'offline')
  } finally { globalThis.fetch = real; resetLocalHealthCache() }
})
