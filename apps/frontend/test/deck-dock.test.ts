// The file panel beside the terminal: what hpx-open opens and when a card asks instead, its history, its width, and
// the "Enable hpx-open on this host?" question.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DOCK_DEFAULT, DOCK_HISTORY, DOCK_MIN, clampDock, offerRoute, pushDock, stepDock, type DockItem } from '../lib/deck/dock'
import { filesFor, helperLaterToday, helperNeeded, rememberHelperLater } from '../lib/deck/helper'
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
  assert.equal(route('report.pdf', 1e6, 'save'), 'card', 'hpx-get asks to save')
  assert.equal(route('report.pdf', 1e6, 'open', true), 'card', 'a phone has no panel')
  const d = offerDecision('report.pdf', 1e6, {}, 'open')
  assert.equal(offerRoute(d, 'open', false, 800), 'dock', 'typed hpx-open just now')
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

test('"Enable hpx-open on this host?" is asked for a missing, old or misplaced helper, never after Never, and Not now lasts a day', () => {
  assert.match(helperNeeded({ installed: false })!, /panel beside the terminal/)
  assert.match(helperNeeded({ installed: false, legacy: true })!, /command not found/)
  assert.match(helperNeeded({ installed: true, current: false })!, /newer/)
  assert.equal(helperNeeded({ installed: true, current: true }), null)
  assert.equal(helperNeeded({ choice: 'never' }), null)
  const store = new Map<string, string>()
  ;(globalThis as any).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) }
  const t0 = 1_800_000_000_000
  assert.equal(helperLaterToday('lxc-1', t0), false)
  rememberHelperLater('lxc-1', t0)
  assert.equal(helperLaterToday('lxc-1', t0 + 3600_000), true)
  assert.equal(helperLaterToday('lxc-1', t0 + 25 * 3600_000), false)
  assert.equal(helperLaterToday('lxc-2', t0 + 60_000), false)
})
