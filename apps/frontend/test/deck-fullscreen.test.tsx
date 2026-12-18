// The Deck's Desktop panel: full screen, the pop-out window and the toolbar. The session (socket, control mode) lives
// in the view, so these check that the viewer's own state comes back exactly as it was and never asks for a reconnect.
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  VIEWER_UI, canLockKeyboard, escAction, escHold, isFullscreenShortcut, popoutSize, revealsToolbar, toolbarPinned,
  typingSteps, viewerUi, vncKeysym, wantKeyboardLock, ESC_HOLD_MS, TYPE_MAX, type ViewerEvent,
} from '../lib/deck/fullscreen'
import { ClipboardBox, Toolbar, clipboardFor } from '../components/terminal/RemoteFrame'

const run = (...es: ViewerEvent[]) => es.reduce(viewerUi, VIEWER_UI)

test('full screen and back: the viewer is exactly as it was, scale kept', () => {
  const before = run({ t: 'scale', scale: 'native' })
  const full = viewerUi(before, { t: 'enterFull', native: true })
  assert.deepEqual(full, { ...before, full: 'native', toolbar: true })
  const back = viewerUi(viewerUi(full, { t: 'toolbar', show: false }), { t: 'exitFull' })
  assert.deepEqual(back, before)
  // The browser leaving full screen by itself (Esc, its own button) ends in the same place.
  assert.deepEqual(viewerUi(full, { t: 'fullChanged', isFull: false }), before)
})

test('fullscreenchange: a native full screen the browser started is followed; the window-covering one is not ended by it', () => {
  assert.equal(viewerUi(VIEWER_UI, { t: 'fullChanged', isFull: true }).full, 'native')
  const css = run({ t: 'enterFull', native: false })
  assert.equal(css.full, 'css')
  assert.equal(viewerUi(css, { t: 'fullChanged', isFull: false }), css)
  assert.equal(viewerUi(css, { t: 'enterFull', native: true }), css, 'already full: no change')
})

test('pop-out and back: full screen ends, the scale stays, nothing else changes', () => {
  const s = run({ t: 'scale', scale: 'native' }, { t: 'enterFull', native: true }, { t: 'popout' })
  assert.deepEqual(s, { full: false, popout: true, scale: 'native', toolbar: false })
  assert.equal(toolbarPinned(s), true)
  const full = viewerUi(s, { t: 'enterFull', native: true })
  assert.equal(toolbarPinned(full), false, 'full screen in the pop-out hides the pinned toolbar')
  assert.deepEqual(viewerUi(full, { t: 'popin' }), { full: false, popout: false, scale: 'native', toolbar: false })
  assert.equal(viewerUi(VIEWER_UI, { t: 'popin' }), VIEWER_UI)
})

test('the toolbar only shows and hides in full screen', () => {
  assert.equal(viewerUi(VIEWER_UI, { t: 'toolbar', show: true }), VIEWER_UI)
  const full = run({ t: 'enterFull', native: true }, { t: 'toolbar', show: false })
  assert.equal(full.toolbar, false)
  assert.equal(viewerUi(full, { t: 'toolbar', show: true }).toolbar, true)
  assert.equal(revealsToolbar(0), true); assert.equal(revealsToolbar(6), true); assert.equal(revealsToolbar(40), false)
})

test('Ctrl+Alt+Enter, and nothing like it', () => {
  const k = (key: string, m: Partial<Record<'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey', boolean>>) => ({ key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...m })
  assert.equal(isFullscreenShortcut(k('Enter', { ctrlKey: true, altKey: true })), true)
  assert.equal(isFullscreenShortcut(k('Enter', { ctrlKey: true })), false)
  assert.equal(isFullscreenShortcut(k('Enter', { altKey: true })), false)
  assert.equal(isFullscreenShortcut(k('Enter', { ctrlKey: true, altKey: true, shiftKey: true })), false)
  assert.equal(isFullscreenShortcut(k('Delete', { ctrlKey: true, altKey: true })), false)
})

test('Keyboard Lock: only where the browser has it, in real full screen, while in control', () => {
  assert.equal(canLockKeyboard({ keyboard: { lock: () => Promise.resolve() } }), true)
  assert.equal(canLockKeyboard({}), false); assert.equal(canLockKeyboard(null), false)
  const native = run({ t: 'enterFull', native: true }), css = run({ t: 'enterFull', native: false })
  assert.equal(wantKeyboardLock(native, true, true), true)
  assert.equal(wantKeyboardLock(native, false, true), false, 'view only')
  assert.equal(wantKeyboardLock(native, true, false), false, 'not Chromium')
  assert.equal(wantKeyboardLock(css, true, true), false)
  assert.equal(wantKeyboardLock(VIEWER_UI, true, true), false)
})

test('Esc: held while locked, at once in the fallback, the browser\'s own otherwise', () => {
  const native = run({ t: 'enterFull', native: true })
  assert.equal(escAction(native, true), 'hold')
  assert.equal(escAction(native, false), 'browser')
  assert.equal(escAction(run({ t: 'enterFull', native: false }), false), 'exit')
  assert.equal(escAction(VIEWER_UI, true), 'none')
})

test('holding Esc for 2 s exits; letting go sooner or a key repeat does not', () => {
  const pending: { f: () => void; ms: number }[] = []
  const timers = { set: (f: () => void, ms: number) => { const t = { f, ms }; pending.push(t); return t }, clear: (t: unknown) => { pending.splice(pending.indexOf(t as any), 1) } }
  let exits = 0
  const h = escHold(() => { exits++ }, timers)
  h.down(); assert.equal(h.holding, true); assert.equal(pending[0].ms, ESC_HOLD_MS)
  h.down(true); h.down(); assert.equal(pending.length, 1, 'repeats do not start another timer')
  h.up(); assert.equal(pending.length, 0); assert.equal(exits, 0)
  h.down(); pending[0].f(); assert.equal(exits, 1); assert.equal(h.holding, false)
})

test('typing the clipboard: Enter and Tab as keys, control characters dropped, capped', () => {
  assert.deepEqual(typingSteps('a\r\nb\tc\x07'), [{ cp: 97 }, { key: 'Enter' }, { cp: 98 }, { key: 'Tab' }, { cp: 99 }])
  assert.equal(typingSteps('x'.repeat(TYPE_MAX + 50)).length, TYPE_MAX)
  assert.deepEqual(typingSteps('é€').map(vncKeysym), [0xe9, 0x01000000 + 0x20ac])
  assert.deepEqual([{ key: 'Enter' as const }, { key: 'Tab' as const }].map(vncKeysym), [0xff0d, 0xff09])
})

test('pop-out size: most of the screen, never more', () => {
  assert.deepEqual(popoutSize(1920, 1080), { width: 1280, height: 860 })
  assert.deepEqual(popoutSize(1000, 700), { width: 900, height: 630 })
  assert.deepEqual(popoutSize(NaN, 0), { width: 1152, height: 720 })
})

const bar = (over: Partial<Parameters<typeof Toolbar>[0]> = {}) => renderToStaticMarkup(
  <Toolbar name="desk-01" dot="green" status="View only" control={<button>Take control</button>} live={false} onCtrlAltDel={() => {}}
    scale="fit" onScale={() => {}} clip={false} onClip={() => {}} full popout={false} onFull={() => {}} onPopIn={() => {}} esc="browser" {...over} />)

test('the toolbar: name, control, Ctrl+Alt+Del, Fit / 1:1, Clipboard, Exit full screen, and the Esc hint', () => {
  const html = bar()
  for (const t of ['desk-01', 'Take control', 'Ctrl+Alt+Del', '>Fit<', '>1:1<', 'Clipboard', 'Exit full screen', 'Esc exits']) assert.ok(html.includes(t), t)
  assert.ok(!html.includes('Back to the panel'))
  assert.ok(bar({ esc: 'hold' }).includes('Hold Esc to exit'))
  assert.ok(bar({ full: false, popout: true, esc: 'none' }).includes('Back to the panel'))
  assert.ok(!bar({ esc: 'none' }).includes('Esc'), 'no hint outside full screen')
  // Ctrl+Alt+Del: only in control, and never where the session cannot send it.
  assert.match(bar(), /disabled="" title="Take control first">Ctrl\+Alt\+Del/)
  assert.doesNotMatch(bar({ live: true }), /disabled=""[^>]*>Ctrl\+Alt\+Del/)
  assert.match(bar({ live: true, onCtrlAltDel: null, cadNote: 'Not over MeshCentral' }), /disabled="" title="Not over MeshCentral">Ctrl\+Alt\+Del/)
})

test('the machine\'s clipboard is shown only to someone who may control it', () => {
  const box = (canControl: boolean) => renderToStaticMarkup(
    <ClipboardBox live={false} canControl={canControl} remoteClip="secret on the machine" clipboard={null} top={12} onType={() => {}} onClose={() => {}} />)
  const viewer = box(false)
  assert.ok(!viewer.includes('secret on the machine'))
  assert.ok(!viewer.includes('Copy to this computer'))
  assert.ok(viewer.includes('Text to type on the machine'), 'the rest of the box is still there')
  const controller = box(true)
  assert.ok(controller.includes('secret on the machine'))
  assert.ok(controller.includes('Copy to this computer'))
})

test('Copy to this computer writes through the pop-out window\'s own clipboard while popped out', () => {
  const mainClip = { writeText: async () => {} } as unknown as Clipboard
  const popClip = { writeText: async () => {} } as unknown as Clipboard
  const main = { navigator: { clipboard: mainClip } } as unknown as Window
  const popup = { navigator: { clipboard: popClip } } as unknown as Window
  assert.equal(clipboardFor(popup, main), popClip)
  assert.equal(clipboardFor(null, main), mainClip)
  assert.equal(clipboardFor(null, undefined), null)
  const gone = { get navigator(): Navigator { throw new Error('closed') } } as unknown as Window
  assert.equal(clipboardFor(gone, main), null, 'a closed window never throws into the click')
})
