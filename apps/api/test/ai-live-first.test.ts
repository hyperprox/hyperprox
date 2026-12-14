// A short-prompt local server must still see the page's live readings: they go first and survive trimming, simple live
// facts are answered by code with no model call, and a playbook that only shares one word with the question is not attached.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  askOperator, MemoryOperatorStore, normalizeSettings, defaultSettings, type OperatorDeps, type TierCallArgs, type TierCall,
} from '../src/lib/ai/operator'
import { buildContext } from '../src/lib/ai/operator/context'
import { liveAnswer } from '../src/lib/ai/operator/live-answer'
import { smallPrompt } from '../src/lib/ai/operator/router'
import { MemoryPlaybookStore } from '../src/lib/ai/operator/playbook-store'
import { normalizePlaybook } from '../src/lib/ai/operator/playbook'
import { MANAGED_LOCAL } from '../src/lib/ai/operator/types'
import type { LiveReading } from '../src/lib/ai/operator/live'

const PLEX: LiveReading = {
  id: 'plugin:plex', title: 'Plex',
  lines: [
    '2 streams now: 1 transcoding, 1 direct; 11.4 Mb/s.',
    'maple is watching Example Show 1x04 "The Long Night" on Living Room TV: direct, playing, 40%, 1080p.',
    'river is watching Sample Film on Phone: transcode, playing, 12%, 720p.',
    'Most watching in 30 days: maple 22 h, river 9 h.',
  ],
}
const IDLE: LiveReading = { id: 'plugin:plex', title: 'Plex', lines: ['0 streams now: 0 transcoding, 0 direct; 0 Mb/s.'] }

async function bigHandbook() {
  const store = new MemoryPlaybookStore()
  const filler = 'check the proxy host certificate and the upstream address before restarting anything. '.repeat(40)
  const defs = [
    { title: 'Web page hang behind the proxy', tags: ['proxy', 'hang', 'plex'], symptoms: ['page hangs after login'] },
    { title: 'Deploy checks before a release', tags: ['deploy', 'release', 'plex'], symptoms: ['deploy left the api down'] },
    { title: 'Channel could not tune', tags: ['tune', 'channel', 'plex'], symptoms: ['could not tune a channel'] },
  ]
  for (const d of defs) {
    const n = normalizePlaybook({ ...d, cause: filler, fix: filler, checks: filler, safety: filler, approved: true })
    if (n.ok) await store.create(n.value)
  }
  await store.saveRules({ text: 'Standing rules.', rules: Array.from({ length: 80 }, (_, i) => `Rule ${i}: ${'keep changes small and say what changed. '.repeat(5)}`) }, 't')
  return store
}

test('live readings come first in the context and survive the short-prompt trim', async () => {
  const store = await bigHandbook()
  const q = 'Plex page hangs after login behind the proxy, who is watching plex?'
  const c = await buildContext(q, { store, live: async () => [PLEX] })
  assert.ok(c.playbooks.length > 0 && c.block.length > MANAGED_LOCAL.contextChars * 1.2, `the handbook alone is bigger than the short prompt allows (${c.block.length})`)
  assert.ok(c.block.startsWith('LIVE READINGS'), 'live readings lead the block')
  const sent = smallPrompt(c.block, q)
  assert.match(sent, /maple is watching Example Show/)
  assert.match(sent, /river is watching Sample Film/)
  assert.match(sent, /QUESTION:\nPlex page hangs/)
})

test('a playbook that only shares one word with the question is not attached; a real match is', async () => {
  const store = await bigHandbook()
  const weak = await buildContext('Who is watching plex?', { store, live: async () => [PLEX] })
  assert.deepEqual(weak.playbooks, [])
  const real = await buildContext('Plex could not tune a channel', { store, live: async () => [] })
  assert.deepEqual(real.playbooks.map(p => p.title), ['Channel could not tune'])
})

test('liveAnswer: who, how many, nobody, and the questions it leaves to the model', () => {
  assert.match(liveAnswer('Who is watching plex?', [PLEX])!, /maple is watching Example Show.*river is watching Sample Film/)
  assert.doesNotMatch(liveAnswer('Who is watching plex?', [PLEX])!, /Most watching/)
  assert.equal(liveAnswer('How many streams on plex right now?', [PLEX]), '2 streams now: 1 transcoding, 1 direct; 11.4 Mb/s.')
  assert.equal(liveAnswer("who's watching plex", [IDLE]), 'Nobody is watching Plex right now.')
  assert.equal(liveAnswer('Why is plex buffering for maple?', [PLEX]), null)
  assert.equal(liveAnswer('Who is watching plex?', []), null)
  assert.equal(liveAnswer('Who is on the router?', [PLEX]), null)
  assert.match(liveAnswer('who is watching plex', [{ ...PLEX, note: 'this is its last reading, not a fresh one' }])!, /last reading/)
})

test('the router answers "who is watching plex" from the readings without calling any model, even on a managed local tier', async () => {
  const calls: TierCallArgs[] = []
  const call: TierCall = async a => { calls.push(a); return { value: { answer: 'I do not have live readings.', confidence: 'low', verified: null }, usage: { inputTokens: 1, outputTokens: 1 } } }
  const store = new MemoryOperatorStore()
  store.settings = normalizeSettings({ ...defaultSettings(), localBaseUrl: 'http://10.0.0.5:8080/v1', localManagedElsewhere: true, localOnly: true })
  const book = await bigHandbook()
  const deps: OperatorDeps = {
    store, call, vaultUnlocked: () => true, now: () => new Date('2026-12-14T12:00:00Z'),
    tierReady: async () => ({ ready: true }), audit: async () => undefined,
    context: q => buildContext(q, { store: book, live: async () => [PLEX] }),
  }
  const out = await askOperator({ text: 'Who is watching plex?', source: 'test', userRef: 'u1' }, deps)
  assert.equal(out.status, 'answered')
  if (out.status === 'answered') {
    assert.match(out.answer, /maple is watching Example Show/)
    assert.equal(out.confidence, 'high')
    assert.equal(out.costUsd, 0)
    assert.deepEqual(out.used.live, ['Plex'])
    assert.deepEqual(out.used.playbooks, [])
  }
  assert.equal(calls.length, 0)
})
