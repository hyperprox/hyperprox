// Full screen and pop-out for the Deck's Desktop panel (MeshCentral desktop or Proxmox console). Pure functions, so the
// behaviour is easy to test: the session itself (socket, control mode) lives in the view and is never touched here,
// which is what lets the screen go full screen, pop out and come back without a reconnect.

export type Scale = 'fit' | 'native'

/**
 * Where the screen is shown. `full`: false in the panel or pop-out window; 'native' through the browser's Fullscreen
 * API; 'css' covering the window where the browser has no element full screen (iPhone Safari).
 */
export interface ViewerUi {
  full: false | 'native' | 'css'
  popout: boolean
  scale: Scale
  /** The auto-hiding toolbar is showing (full screen only). */
  toolbar: boolean
}

export const VIEWER_UI: ViewerUi = { full: false, popout: false, scale: 'fit', toolbar: false }

export type ViewerEvent =
  | { t: 'enterFull'; native: boolean }
  | { t: 'exitFull' }
  /** The browser's fullscreenchange: `isFull` is whether the viewer is now the full-screen element. */
  | { t: 'fullChanged'; isFull: boolean }
  | { t: 'popout' }
  | { t: 'popin' }
  | { t: 'scale'; scale: Scale }
  | { t: 'toolbar'; show: boolean }

export function viewerUi(s: ViewerUi, e: ViewerEvent): ViewerUi {
  switch (e.t) {
    // The toolbar shows on the way in, so the person sees how to get out.
    case 'enterFull': return s.full ? s : { ...s, full: e.native ? 'native' : 'css', toolbar: true }
    case 'exitFull': return s.full ? { ...s, full: false, toolbar: false } : s
    case 'fullChanged':
      if (!e.isFull && s.full === 'native') return { ...s, full: false, toolbar: false }
      if (e.isFull && !s.full) return { ...s, full: 'native', toolbar: true }
      return s
    case 'popout': return s.popout ? s : { ...s, popout: true, full: false, toolbar: false }
    case 'popin': return s.popout ? { ...s, popout: false, full: false, toolbar: false } : s
    case 'scale': return s.scale === e.scale ? s : { ...s, scale: e.scale }
    case 'toolbar': return s.full && s.toolbar !== e.show ? { ...s, toolbar: e.show } : s
  }
}

/** Ctrl+Alt+Enter toggles full screen (the F11 of the Desktop panel). */
export function isFullscreenShortcut(e: { key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean }): boolean {
  return e.key === 'Enter' && e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey
}

/** Keyboard Lock (Chromium): only in real full screen, and only while in control, so Esc, Alt+Tab and Win reach the machine. */
export function canLockKeyboard(nav: unknown): boolean {
  return typeof (nav as { keyboard?: { lock?: unknown } } | null)?.keyboard?.lock === 'function'
}
export function wantKeyboardLock(ui: ViewerUi, live: boolean, supported: boolean): boolean {
  return ui.full === 'native' && live && supported
}

/**
 * What Esc does in the viewer. 'hold': the keyboard is locked, so a tap goes to the machine and holding it exits.
 * 'exit': the window-covering fallback, which the browser cannot exit for us. 'browser': the browser exits full screen
 * itself. 'none': not full screen.
 */
export function escAction(ui: ViewerUi, locked: boolean): 'hold' | 'exit' | 'browser' | 'none' {
  if (!ui.full) return 'none'
  if (ui.full === 'css') return 'exit'
  return locked ? 'hold' : 'browser'
}

export const ESC_HOLD_MS = 2000

/** Holding Esc for ESC_HOLD_MS calls `onExit`; letting go sooner (or a repeat) changes nothing. */
export function escHold(onExit: () => void, timers: { set: (f: () => void, ms: number) => unknown; clear: (t: unknown) => void } = { set: (f, ms) => setTimeout(f, ms), clear: t => clearTimeout(t as ReturnType<typeof setTimeout>) }) {
  let t: unknown = null
  return {
    down(repeat = false) { if (repeat || t !== null) return; t = timers.set(() => { t = null; onExit() }, ESC_HOLD_MS) },
    up() { if (t !== null) { timers.clear(t); t = null } },
    get holding() { return t !== null },
  }
}

/** The pointer is at the top edge of the full-screen viewer: show the toolbar. */
export const REVEAL_PX = 6
export const revealsToolbar = (clientY: number): boolean => clientY <= REVEAL_PX

/** In the pop-out window, not full screen, the toolbar stays put: there is no panel header there. */
export const toolbarPinned = (ui: ViewerUi): boolean => ui.popout && !ui.full

/** Typing the clipboard into the machine: one step per character, Enter and Tab as keys. At most TYPE_MAX characters. */
export const TYPE_MAX = 2000
export type TypeStep = { key: 'Enter' | 'Tab' } | { cp: number }
export function typingSteps(text: string): TypeStep[] {
  const out: TypeStep[] = []
  for (const ch of text.replace(/\r\n?/g, '\n').slice(0, TYPE_MAX)) {
    if (ch === '\n') out.push({ key: 'Enter' })
    else if (ch === '\t') out.push({ key: 'Tab' })
    else { const cp = ch.codePointAt(0)!; if (cp >= 0x20 && cp !== 0x7f) out.push({ cp }) }
  }
  return out
}
/** The X11 keysym VNC uses for a step: Latin-1 is its own code, anything else is 0x01000000 + the code point. */
export function vncKeysym(s: TypeStep): number {
  if ('key' in s) return s.key === 'Enter' ? 0xff0d : 0xff09
  return s.cp < 0x100 ? s.cp : 0x01000000 + s.cp
}

/** The pop-out window's size: most of the screen, never more than it. */
export function popoutSize(screenW: number, screenH: number): { width: number; height: number } {
  const w = Number.isFinite(screenW) && screenW > 0 ? screenW : 1280, h = Number.isFinite(screenH) && screenH > 0 ? screenH : 800
  return { width: Math.round(Math.min(1280, w * 0.9)), height: Math.round(Math.min(860, h * 0.9)) }
}
