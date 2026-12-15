// The ASUS settings form: a router whose address HyperProx follows by MAC has no address field, only a line saying
// the address is found automatically. A router with no MAC yet (just being added) still asks for one.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/asus-auto-address.test.tsx
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { RouterForm } from '../components/plugins/asus/AsusPage'

const router = (over: Record<string, unknown> = {}) => ({ id: 'a1', name: 'Hall', url: 'http://10.0.10.5', username: 'admin', hasPassword: true, insecureTLS: false, ...over }) as any

test('a router followed by MAC shows "found automatically" and no address field', () => {
  const html = renderToStaticMarkup(<RouterForm n={router({ followsMac: true })} onSaved={() => {}} />)
  assert.match(html, /Address found automatically/)
  assert.match(html, /10\.0\.10\.5/)
  assert.doesNotMatch(html, /placeholder="http:\/\/10\.0\.0\.1"/)
  assert.doesNotMatch(html, /Find my router/)
})

test('an AiMesh node added from the main list is the same', () => {
  const html = renderToStaticMarkup(<RouterForm n={router({ meshNode: true, followsMac: true })} onSaved={() => {}} />)
  assert.match(html, /Address found automatically/)
  assert.doesNotMatch(html, /placeholder="http:\/\/10\.0\.0\.1"/)
})

test('a new router, with no MAC known yet, still asks for its address once', () => {
  const html = renderToStaticMarkup(<RouterForm n={null} onSaved={() => {}} />)
  assert.match(html, /placeholder="http:\/\/10\.0\.0\.1"/)
  assert.doesNotMatch(html, /Address found automatically/)
})
