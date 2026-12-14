// The one-click "Use the local AI server" action: when it shows and exactly what it saves. All names and addresses are made up.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/*.test.tsx
import "./css-stub"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { LocalModelView } from '../components/ai/operator/LocalModel'
import { localFix, type FixInput, type LocalStatus } from '../lib/operator-view'

const L = (o: Partial<LocalStatus>): LocalStatus => ({
  state: 'offline', word: 'server offline', detail: 'down', kind: null, canStart: false, canStop: false, why: '', mode: null, loading: null,
  autoUnloadMin: 15, unloadInMin: null, setup: null, pluginHref: '/plugins/ollama', ...o,
})
const stale = 'http://old-box.example:8090/v1'
const gateway = 'http://llm-gateway.internal.example:8195/v1'
const input = (o: { settings?: Partial<FixInput['settings']>; keys?: FixInput['keys']; hint?: FixInput['hint'] } = {}): FixInput => ({
  settings: { localBaseUrl: stale, localManagedElsewhere: false, localUseOpenaiKey: false, localOnly: false, tiers: { local: { model: 'gemma-4-26b-a4b' } }, ...o.settings },
  keys: o.keys ?? { openaiKeyStored: true, locked: false },
  hint: o.hint ?? { baseUrl: gateway, model: 'local' },
})

test('the fix shows only for an unreachable local tier with a stored provider key and address', () => {
  assert.ok(localFix(L({}), input()))
  assert.ok(localFix(L({ state: 'not_running', canStart: true }), input()))
  assert.equal(localFix(L({ state: 'ready' }), input()), null)
  assert.equal(localFix(L({ state: 'loading' }), input()), null)
  assert.equal(localFix(L({}), input({ keys: { openaiKeyStored: false } })), null)
  assert.equal(localFix(L({}), input({ keys: { openaiKeyStored: true, locked: true } })), null)
  assert.equal(localFix(L({}), input({ hint: { baseUrl: '', model: '' } })), null)
  assert.equal(localFix(L({}), null), null)
  const applied = input({ settings: { localBaseUrl: gateway, localManagedElsewhere: true, localUseOpenaiKey: true, tiers: { local: { model: 'local' } } } })
  assert.equal(localFix(L({}), applied), null)
})

test('it saves the address and model from the hint, both switches, and leaves Local only as the box says', () => {
  const fix = localFix(L({}), input())!
  assert.equal(fix.host, 'llm-gateway.internal.example:8195')
  assert.equal(fix.neverCloudDefault, true)
  assert.deepEqual(fix.patch(true), { localBaseUrl: gateway, tiers: { local: { model: 'local' } }, localUseOpenaiKey: true, localManagedElsewhere: true, localOnly: true })
  assert.equal((fix.patch(false) as any).localOnly, false)
})

test('the never-cloud box defaults on for a local provider, and off for a public cloud one unless Local only is already on', () => {
  assert.equal(localFix(L({}), input({ hint: { baseUrl: 'http://192.0.2.7:8195/v1', model: 'local' } }))!.neverCloudDefault, true)
  const pub = { baseUrl: 'https://api.openai.com/v1', model: 'big' }
  assert.equal(localFix(L({}), input({ hint: pub }))!.neverCloudDefault, false)
  assert.equal(localFix(L({}), input({ hint: pub, settings: { localOnly: true } }))!.neverCloudDefault, true)
})

test('the view names the address it tried, draws the button and the checked box, and drops the bare Start', () => {
  const fix = localFix(L({}), input())!
  const html = renderToStaticMarkup(<LocalModelView local={L({})} address={stale} fix={fix} />)
  assert.match(html, /The local AI server at old-box\.example:8090 did not answer\./)
  assert.match(html, />Use the local AI server at llm-gateway\.internal\.example:8195</)
  assert.match(html, /checked=""/); assert.match(html, /Never use cloud AI/)
  assert.doesNotMatch(html, /server offline|>Start<|Open plug-in/)
  const idle = renderToStaticMarkup(<LocalModelView local={L({ state: 'not_running', canStart: true })} address={stale} fix={fix} />)
  assert.doesNotMatch(idle, />Start</); assert.match(idle, />Use the local AI server at /)
  const none = renderToStaticMarkup(<LocalModelView local={L({ state: 'not_running', canStart: true })} fix={null} />)
  assert.match(none, />Start</); assert.doesNotMatch(none, /Use the local AI server/)
})

test('the fix notes a saved older local key, and says nothing when there is none', () => {
  const withOld = localFix(L({}), input({ keys: { openaiKeyStored: true, localKeyStored: true, locked: false } }))
  assert.equal(withOld?.oldKeyNote, 'An older local key is saved; it will no longer be used.')
  assert.match(renderToStaticMarkup(<LocalModelView local={L({})} fix={withOld} />), /An older local key is saved/)
  const without = localFix(L({}), input())
  assert.equal(without?.oldKeyNote, undefined)
  assert.doesNotMatch(renderToStaticMarkup(<LocalModelView local={L({})} fix={without} />), /older local key/)
})
