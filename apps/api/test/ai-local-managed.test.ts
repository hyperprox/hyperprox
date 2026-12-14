// A local server managed elsewhere (a shared gateway), and "Local only": no controls, no cloud, small prompts, a busy reply that stays local.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LocalControl, LocalRefusal, emptyRuntime, type LocalDeps } from '../src/lib/ai/operator/local-control'
import { normalizeSettings, defaultSettings, MANAGED_LOCAL } from '../src/lib/ai/operator/types'
import { askOperator, MemoryOperatorStore, type OperatorDeps, type OperatorSettings, type TierCall, type TierCallArgs } from '../src/lib/ai/operator'
import { LOCAL_BUSY_MESSAGE, smallPrompt, classifyTierError } from '../src/lib/ai/operator/router'
import { probeLocal } from '../src/lib/ai/operator/local-health'
import { loosening } from '../src/routes/ai-operator'
import { callStructured, providerError, setCloudGuard } from '../src/lib/ai/providers'

function control(managed: boolean) {
  const touched: string[] = []
  const settings = normalizeSettings({ localBaseUrl: 'http://gw.example:8195/v1', localManagedElsewhere: managed })
  const trap = (n: string) => async () => { touched.push(n); return null as any }
  const deps: LocalDeps = {
    settings: async () => settings,
    health: async () => ({ state: 'ready', detail: 'd', checkedAt: 0 }),
    findGuest: trap('findGuest'), isOllama: trap('isOllama'), facts: trap('facts'), gpu: trap('gpu'), run: trap('run'),
    ollama: { facts: trap('ollama.facts'), load: trap('ollama.load'), unload: trap('ollama.unload') },
    busy: trap('busy'), runtime: { get: async () => emptyRuntime(), put: async () => undefined },
    audit: trap('audit'), recommend: trap('recommend'), now: () => 1,
  }
  return { ctl: new LocalControl(deps), touched }
}

test('managed elsewhere: status reads health only, offers no start or stop, and never looks for a guest', async () => {
  const { ctl, touched } = control(true)
  const s = await ctl.status(true)
  assert.equal(s.managedElsewhere, true); assert.equal(s.state, 'ready'); assert.equal(s.canStart, false); assert.equal(s.canStop, false)
  assert.equal(s.kind, null)
  assert.deepEqual(touched, [])
})

test('managed elsewhere: start, stop and plan are refused and nothing is run; the idle timer does nothing', async () => {
  const { ctl, touched } = control(true)
  for (const f of [() => ctl.start('auto', 'a'), () => ctl.start('cpu', 'a'), () => ctl.stop('a'), () => ctl.plan('auto')]) {
    await assert.rejects(f(), (e: any) => e instanceof LocalRefusal && e.code === 'managed_elsewhere')
  }
  assert.equal(await ctl.tick(), 'idle-off')
  await ctl.touch()
  assert.deepEqual(touched, [])
})

test('not managed elsewhere: the guest is still looked up (nothing changed for a server HyperProx runs)', async () => {
  const { ctl, touched } = control(false)
  await ctl.status(true)
  assert.ok(touched.includes('findGuest'))
})

test('health: a gateway that serves chat only (no /models) or is busy counts as answering when managed elsewhere', async () => {
  const f = (status: number) => (async () => new Response('{}', { status })) as unknown as typeof fetch
  assert.equal((await probeLocal('http://g/v1', 'm', 'k', f(404), true)).state, 'ready')
  assert.equal((await probeLocal('http://g/v1', 'm', 'k', f(429), true)).state, 'ready')
  assert.equal((await probeLocal('http://g/v1', 'm', 'k', f(404), false)).state, 'offline')
  assert.equal((await probeLocal('http://g/v1', 'm', 'k', f(401), true)).state, 'offline')   // a bad key is still a bad key
  const listed = (async () => new Response(JSON.stringify({ data: [{ id: 'other' }] }), { status: 200 })) as unknown as typeof fetch
  assert.equal((await probeLocal('http://g/v1', 'mine', 'k', listed, true)).state, 'ready')
  assert.equal((await probeLocal('http://g/v1', 'mine', 'k', listed, false)).state, 'not_running')
})

function rig(settings: Partial<OperatorSettings> = {}, fail?: unknown) {
  const store = new MemoryOperatorStore()
  store.settings = normalizeSettings({ ...defaultSettings(), localBaseUrl: 'http://gw.example:8195/v1', ...settings })
  const calls: TierCallArgs[] = []
  const call: TierCall = async a => {
    calls.push(a)
    if (a.tier === 'local' && fail) throw fail
    return { value: { answer: `${a.tier} answer`, confidence: a.tier === 'local' ? 'low' : 'high', verified: null }, usage: { inputTokens: 10, outputTokens: 5 } }
  }
  const deps: OperatorDeps = { store, call, vaultUnlocked: () => true, tierReady: async () => ({ ready: true }) }
  return { calls, deps }
}
const ask = (r: ReturnType<typeof rig>, text: string, force?: any) => askOperator({ text, source: 'test', userRef: 'u', force }, r.deps)

test('Local only: Automatic never reaches a cloud tier, even when the local answer is low confidence', async () => {
  const r = rig({ localOnly: true })
  const out = await ask(r, 'Why is the backup job failing?')
  assert.equal(out.status, 'answered')
  assert.deepEqual([...new Set(r.calls.map(c => c.tier))], ['local'])
  if (out.status === 'answered') assert.equal(out.localOnly, true)
})

test('Local only: asking for a cloud tier by name is answered locally with a note, and an Opus approval is refused', async () => {
  const r = rig({ localOnly: true })
  const out = await ask(r, 'Why is the backup job failing?', 'sonnet')
  assert.equal(out.status, 'answered'); assert.ok(out.notes.some(n => /Local only is on/.test(n)))
  assert.ok(r.calls.every(c => c.tier === 'local'))
  const ap = await askOperator({ text: 'x', source: 'test', userRef: 'u', approval: 'nope' }, r.deps)
  assert.equal(ap.status, 'refused')
})

test('without Local only the ladder still climbs on a low answer (unchanged)', async () => {
  const r = rig({})
  await ask(r, 'Why is the backup job failing?')
  assert.ok(r.calls.some(c => c.tier !== 'local'))
})

test('a busy local server (429) says so, offers no other tier, and nothing goes to the cloud', async () => {
  const r = rig({ localManagedElsewhere: true }, providerError('local-model', 429, '{"error":{"code":"busy"}}'))
  const out = await ask(r, 'Why is the backup job failing?')
  assert.equal(out.status, 'refused')
  if (out.status === 'refused') { assert.equal(out.code, 'busy'); assert.match(out.message, /The local AI is busy with other work, try again in a moment/); assert.equal(out.retryWith, undefined) }
  assert.ok(r.calls.every(c => c.tier === 'local'))
  assert.equal(LOCAL_BUSY_MESSAGE, 'The local AI is busy with other work, try again in a moment.')
})

test('a pre-empted request is treated as busy too', () => {
  assert.equal(classifyTierError(providerError('m', 503, '{"error":{"code":"preempted"}}'), 'local', 'm').code, 'busy')
  assert.equal(classifyTierError(providerError('m', 401, '{}'), 'local', 'm').code, 'key_rejected')
})

test('managed elsewhere: the local call asks for at most 600 tokens and gets a clipped prompt; no scoring or classifying call is made', async () => {
  const r = rig({ localManagedElsewhere: true, localOnly: true })
  const long = 'q'.repeat(MANAGED_LOCAL.questionChars + 500)
  const out = await ask(r, long)
  assert.equal(out.status, 'answered')
  assert.ok(r.calls.length >= 1)
  for (const c of r.calls) { assert.equal(c.maxTokens, MANAGED_LOCAL.maxTokens); assert.ok(c.user.length <= MANAGED_LOCAL.contextChars + MANAGED_LOCAL.questionChars + 40); assert.match(c.system, /Keep the answer short/) }
  assert.ok(r.calls.every(c => c.name !== 'operator_class'))
})

test('smallPrompt keeps the question and lets the handbook give way', () => {
  const p = smallPrompt('h'.repeat(20_000), 'what now?')
  assert.ok(p.length < MANAGED_LOCAL.contextChars + 100); assert.match(p, /QUESTION:\nwhat now\?$/)
  assert.equal(smallPrompt('', 'hi'), 'hi')
})

test('turning Local only off is confirmed; turning it on is not', () => {
  const on = normalizeSettings({ localOnly: true }), off = normalizeSettings({ localOnly: false })
  assert.ok(loosening(on, off).some(s => /cloud AI/.test(s)))
  assert.deepEqual(loosening(off, on), [])
})

test('Local only also stops the assistant\'s cloud providers, but not Ollama or an endpoint of your own', async () => {
  const sent: string[] = []
  const send = async (p: string) => { sent.push(p); return '{"a":1}' }
  const req = { name: 'n', system: 's', user: 'u', schema: {}, parse: (x: unknown) => x }
  setCloudGuard(async p => p !== 'ollama')
  try {
    await assert.rejects(callStructured(req, 'anthropic', send as any), /Local only is on/)
    await assert.rejects(callStructured(req, 'openai', send as any), /Local only is on/)
    assert.deepEqual(sent, [])
    await callStructured(req, 'ollama', send as any, { model: 'm', numThread: 1 })
    await callStructured(req, undefined, send as any, { endpoint: { baseUrl: 'http://gw/v1', model: 'm' }, maxTokens: 600 })
    assert.equal(sent.length, 2)
  } finally { setCloudGuard(null) }
})

test('the endpoint body carries max_tokens when asked', async () => {
  let body: any
  await callStructured({ name: 'n', system: 's', user: 'u', schema: {}, parse: x => x }, undefined, (async (_p: string, b: any) => { body = b; return '{}' }) as any, { endpoint: { baseUrl: 'http://gw/v1', model: 'm' }, maxTokens: 600 })
  assert.equal(body.max_tokens, 600)
})

test('Local only with the local model down says so and sends nothing to the cloud', async () => {
  const r = rig({ localOnly: true })
  r.deps.tierReady = async t => (t === 'local' ? { ready: false, missing: 'the local model is server offline' } : { ready: true })
  const out = await ask(r, 'Why is the backup job failing?')
  assert.equal(out.status, 'refused')
  if (out.status === 'refused') assert.match(out.message, /Local only is on and the local model is not ready/)
  assert.deepEqual(r.calls, [])
})

test('the stored-key option is a setting, off by default, and the service reports the provider key and hint without the key', async () => {
  assert.equal(normalizeSettings({}).localUseOpenaiKey, false)
  assert.equal(normalizeSettings({ localUseOpenaiKey: true }).localUseOpenaiKey, true)
  const { OperatorService } = await import('../src/lib/ai/operator')
  const mk = (unlocked: boolean) => new OperatorService({
    store: new MemoryOperatorStore(), call: async () => ({ value: {}, usage: null }), vaultUnlocked: () => unlocked,
    localKeyStored: async () => false, anthropicKeyStored: async () => false, saveLocalKey: async () => undefined, clearLocalKey: async () => undefined,
    openaiKeyStored: async () => true, openaiHint: async () => ({ baseUrl: 'http://gw.example/v1', model: 'shared-model' }),
  })
  const ks = await mk(true).keyStatus()
  assert.equal(ks.openaiKeyStored, true); assert.ok(!JSON.stringify(ks).includes('sk-'))
  assert.deepEqual(await mk(true).openaiHint(), { baseUrl: 'http://gw.example/v1', model: 'shared-model' })
  assert.deepEqual(await mk(false).openaiHint(), { baseUrl: '', model: '' })
  assert.equal((await mk(false).keyStatus()).openaiKeyStored, false)
})

test('the local call sends whichever key the resolver gives (the stored provider key stands in for an empty own key)', async () => {
  const { makeCall } = await import('../src/lib/ai/operator/production')
  const seen: string[] = []
  const real = globalThis.fetch
  globalThis.fetch = (async (_u: any, init: any) => { seen.push(init.headers.Authorization); return new Response(JSON.stringify({ choices: [{ message: { content: '{"a":1}' } }] }), { status: 200 }) }) as any
  try {
    await makeCall(async () => 'http://gw.example/v1', async () => 'stored-key')({ tier: 'local', model: 'm', system: 's', user: 'u', schema: {}, name: 'n' })
  } finally { globalThis.fetch = real }
  assert.deepEqual(seen, ['Bearer stored-key'])
})
