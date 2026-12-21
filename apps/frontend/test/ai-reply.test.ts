// A failed request (dropped connection, proxy error page) must still give the assistant a reply it can show.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { replyOf } from '../lib/ai-reply'

test('a reply the server sent is used as it is', () => {
  const body = { ok: true, plan: { steps: [] } }
  assert.equal(replyOf({ body, error: undefined }), body)
  assert.deepEqual(replyOf({ body: { ok: false, error: 'No model.' }, error: 'x' }), { ok: false, error: 'No model.' })
})

test('no body (network down, an HTML 502 page) becomes a failed reply with words', () => {
  assert.deepEqual(replyOf({ body: null, error: 'HyperProx could not be reached.' }), { ok: false, error: 'HyperProx could not be reached.' })
  assert.equal(replyOf({ body: null, error: undefined }).ok, false)
})
