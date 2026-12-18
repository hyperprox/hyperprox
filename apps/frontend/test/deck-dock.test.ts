// The file panel beside the terminal: what hpx open opens and when a card asks instead, its history, its width, and
// the "Enable hpx on this host?" question.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DOCK_DEFAULT, DOCK_HISTORY, DOCK_MIN, clampDock, offerRoute, pushDock, stepDock, type DockItem } from '../lib/deck/dock'
import { checkHelperOnce, filesFor, helperLater, helperNeeded, helperPlan, rememberHelperInstalled, rememberHelperLater, resetHelperSessionForTest, type HelperStatus } from '../lib/deck/helper'
import { offerDecision } from '../lib/deck/viewer'

const item = (path: string, hostId = 'lxc-101'): DockItem => ({ hostId, hostName: 'plex', path, name: path.split('/').pop()!, size: 10, maxMB: 50 })

test('a type the panel shows opens in it with no prompt; anything else is a Save / Ignore card', () => {
  const route = (name: string, size: number, action: 'open' | 'save' = 'open', phone = false) => offerRoute(offerDecision(name, size, {}, action), action, phone)
  assert.equal(route('report.pdf', 1e6), 'dock')
  assert.equal(route('photo.jpg', 1e6), 'dock')
  assert.equal(route('notes.md', 1e3), 'dock')
  assert.equal(route('movie.mp4', 4e9), 'dock', 'media streams')
  assert.equal(route('deck.pptx', 1e6), 'card', 'cannot be shown')
  assert.equal(route('big.pdf', 60e6), 'card', 'over the size cap')
  assert.equal(route('setup.exe', 1e3), 'card', 'a program never opens by itself')
  assert.equal(route('run.sh', 1e3), 'card', 'a script never opens by itself')
  assert.equal(route('report.pdf', 1e6, 'save'), 'card', 'hpx get asks to save')
  assert.equal(route('report.pdf', 1e6, 'open', true), 'card', 'a phone has no panel')
  const d = offerDecision('report.pdf', 1e6, {}, 'open')
  assert.equal(offerRoute(d, 'open', false, 800), 'dock', 'typed hpx open just now')
  assert.equal(offerRoute(d, 'open', false, 6000), 'card', 'not something the person just asked for: it asks')
  assert.equal(offerRoute(d, 'open', false, Infinity), 'card', 'nothing typed in that pane')
  assert.equal(offerRoute(d, 'open', false, -5), 'card')
  for (const st of [{ unknownFiles: 'download' }, { fileOffers: 'always' }]) {
    assert.notEqual(offerDecision('deck.pptx', 1e6, st, 'open').auto, 'download', 'nothing downloads without a click')
  }
})

test('a new file replaces the panel\'s content and the earlier ones stay in a short history', () => {
  let d = pushDock(null, item('/a.pdf'))
  d = pushDock(d, item('/b.png'))
  assert.deepEqual([d.items.map(x => x.path), d.index], [['/a.pdf', '/b.png'], 1])
  d = stepDock(d, d.index - 1)
  assert.equal(d.items[d.index].path, '/a.pdf')
  d = pushDock(d, item('/a.pdf'))
  assert.deepEqual([d.items.map(x => x.path), d.index], [['/b.png', '/a.pdf'], 1], 'the same file again moves to the top')
  assert.equal(pushDock(d, item('/a.pdf', 'lxc-102')).items.length, 3, 'same path on another host is another file')
  for (let i = 0; i < 30; i++) d = pushDock(d, item(`/f${i}.txt`))
  assert.equal(d.items.length, DOCK_HISTORY)
  assert.equal(stepDock(d, -5).index, 0); assert.equal(stepDock(d, 99).index, DOCK_HISTORY - 1)
})

test('the panel\'s width stays between its minimum and 60% of the window', () => {
  assert.equal(clampDock(100, 1440), DOCK_MIN)
  assert.equal(clampDock(5000, 1440), 864)
  assert.equal(clampDock(NaN, 1920), DOCK_DEFAULT)
  assert.equal(clampDock(700, 1920), 700)
})

test('Files work on remote nodes and containers; a remote VM (a serial console) has none', () => {
  assert.ok(filesFor({ source: 'remote', type: 'lxc' })); assert.ok(filesFor({ source: 'remote', type: 'node' }))
  assert.ok(!filesFor({ source: 'remote', type: 'qemu' })); assert.ok(filesFor({ source: 'manual', type: 'manual' }))
})

// The Deck on connect: one probe per host per page session, then nothing, a quiet update, or the question.
function deck(statuses: Array<HelperStatus | null>, { canInstall = true, updates = true } = {}) {
  const seen = { probes: 0, updates: 0, asks: [] as string[], toasts: [] as string[] }
  const c = {
    canInstall,
    status: async () => { seen.probes++; return statuses[Math.min(seen.probes - 1, statuses.length - 1)] },
    update: async () => { seen.updates++; return updates },
    ask: (r: string) => { seen.asks.push(r) },
    toast: (t: string) => { seen.toasts.push(t) },
  }
  return { seen, check: (id: string) => checkHelperOnce(id, c) }
}
const session = () => {
  resetHelperSessionForTest()
  const store = new Map<string, string>()
  ;(globalThis as any).sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) }
  return store
}

test('hpx on connect: the same version is not asked about', async () => {
  session()
  const d = deck([{ installed: true, current: true, ours: true, version: 5 }])
  assert.equal(await d.check('lxc-1'), 'none')
  assert.deepEqual([d.seen.asks, d.seen.updates, d.seen.toasts], [[], 0, []])
})

test('hpx on connect: an older copy HyperProx installed is updated quietly, with a short toast and no question', async () => {
  session()
  const d = deck([{ installed: true, current: false, ours: true, version: 4 }])
  assert.equal(await d.check('lxc-1'), 'update')
  assert.deepEqual([d.seen.asks, d.seen.updates, d.seen.toasts], [[], 1, ['hpx updated']])
  // Someone who may not install: nothing is updated and nothing is said.
  session()
  const viewer = deck([{ installed: true, current: false, ours: true, version: 4 }], { canInstall: false })
  assert.equal(await viewer.check('lxc-1'), 'none')
  assert.deepEqual([viewer.seen.asks, viewer.seen.updates, viewer.seen.toasts], [[], 0, []])
  // An update that fails stays quiet.
  session()
  const failed = deck([{ installed: true, current: false, ours: true, version: 4 }], { updates: false })
  await failed.check('lxc-1')
  assert.deepEqual([failed.seen.asks, failed.seen.toasts], [[], []])
})

test('hpx on connect: a host that never had it is asked', async () => {
  session()
  const d = deck([{ installed: false }])
  assert.equal(await d.check('lxc-1'), 'ask')
  assert.equal(d.seen.asks.length, 1); assert.match(d.seen.asks[0], /panel beside the terminal/)
  assert.match(helperNeeded({ installed: false, legacy: true })!, /command not found/)
  assert.equal(d.seen.updates, 0)
})

test('hpx on connect: another program owns hpx and the dashed names are ours, so nothing is asked or replaced', async () => {
  session()
  const d = deck([{ installed: true, current: true, ours: true, clash: true, version: 5, found: '/usr/local/bin' }])
  assert.equal(await d.check('lxc-1'), 'none')
  assert.deepEqual([d.seen.asks, d.seen.updates], [[], 0])
})

test('hpx on connect: Never for this host is never asked or updated', async () => {
  session()
  const d = deck([{ choice: 'never' }])
  assert.equal(await d.check('lxc-1'), 'none')
  assert.deepEqual([d.seen.asks, d.seen.updates], [[], 0])
  assert.equal(helperPlan({ choice: 'never', installed: true, current: false, ours: true }, true), 'none')
  assert.equal(helperNeeded({ choice: 'never' }), null)
})

test('hpx on connect: Not now lasts this browser session only', async () => {
  const store = session()
  rememberHelperLater('lxc-1')
  assert.equal(helperLater('lxc-1'), true); assert.equal(helperLater('lxc-2'), false)
  const d = deck([{ installed: false }])
  assert.equal(await d.check('lxc-1'), 'later'); assert.equal(d.seen.probes, 0)
  assert.ok([...store.keys()].every(k => k.startsWith('hpx.')), 'kept in sessionStorage')
  // A new browser session: a fresh sessionStorage and page, and the question comes back.
  session()
  assert.equal(helperLater('lxc-1'), false)
  const again = deck([{ installed: false }])
  assert.equal(await again.check('lxc-1'), 'ask')
  // With sessionStorage refused it is remembered for the page only.
  resetHelperSessionForTest()
  ;(globalThis as any).sessionStorage = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') } }
  rememberHelperLater('lxc-3')
  assert.equal(helperLater('lxc-3'), true)
})

test('hpx on connect: the probe is cached per host, so a reconnect neither probes nor asks again; an install refreshes it', async () => {
  session()
  const d = deck([{ installed: false }, { installed: false }])
  await Promise.all([d.check('lxc-1'), d.check('lxc-1')])
  assert.equal(await d.check('lxc-1'), 'cached')
  assert.deepEqual([d.seen.probes, d.seen.asks.length], [1, 1])
  // After an update, the cached state is current: a reconnect is quiet.
  session()
  const u = deck([{ installed: true, current: false, ours: true, version: 4 }])
  await u.check('lxc-2'); await u.check('lxc-2')
  assert.deepEqual([u.seen.probes, u.seen.updates], [1, 1])
  session()
  rememberHelperInstalled('lxc-4')
  const i = deck([{ installed: false }])
  assert.equal(await i.check('lxc-4'), 'cached'); assert.equal(i.seen.probes, 0)
})

test('hpx on connect (regression): an installed hpx that is current, however the shell finds it, is never asked about', () => {
  // What the API now reports after a good install, found by the login shell's own lookup.
  for (const s of [{ installed: true, current: true, ours: true, version: 5 }, { installed: true, current: true, ours: true, clash: true, version: 5 }]) {
    assert.equal(helperPlan(s, true), 'none'); assert.equal(helperNeeded(s), null)
  }
  // An older copy of ours is no longer a question: it is an update.
  assert.equal(helperNeeded({ installed: true, current: false, ours: true }), null)
  assert.equal(helperPlan({ installed: true, current: false, ours: true }, true), 'update')
})
