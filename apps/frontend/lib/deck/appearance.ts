// How a terminal looks and how the mouse behaves in it: font, size, colours, and the PuTTY habits (copy when you
// select, right-click to paste, programs on the host copying with OSC 52). Kept in the browser: it is a preference of this screen, and applies live.

export interface Appearance {
  font: FontId
  size: number
  theme: ThemeId
  /** Selecting text copies it, as in PuTTY. */
  copyOnSelect: boolean
  /** What a right click does: paste the clipboard (PuTTY) or open the Copy / Paste menu. */
  rightClick: 'paste' | 'menu'
  /** A program on the host (vim, tmux) may put text on this computer's clipboard (OSC 52). Write only: it never reads.
      Off unless the person turns it on: a host should not be able to change what they paste next without asking. */
  osc52: boolean
  cursor: 'bar' | 'block' | 'underline'
}

export type FontId = 'plex' | 'consolas' | 'menlo' | 'system'
export type ThemeId = 'hyperprox' | 'putty' | 'solarized' | 'light' | 'contrast'

export const FONTS: Record<FontId, { label: string; stack: string }> = {
  plex:     { label: 'IBM Plex Mono', stack: '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace' },
  consolas: { label: 'Consolas',      stack: 'Consolas, "Courier New", monospace' },
  menlo:    { label: 'Menlo',         stack: 'Menlo, Monaco, "DejaVu Sans Mono", monospace' },
  system:   { label: 'System mono',   stack: 'ui-monospace, monospace' },
}

export interface TermTheme {
  label: string
  background: string; foreground: string; cursor: string; selection: string
  ansi: string[]   // 16 colours: black..white, then the bright row
}

export const THEMES: Record<ThemeId, TermTheme> = {
  hyperprox: {
    label: 'HyperProx', background: '#0a111c', foreground: '#d6e2ee', cursor: '#2fd6e8', selection: 'rgba(47,214,232,0.28)',
    ansi: ['#1a2535', '#ef6a6a', '#5fd6a0', '#f0b64a', '#4fa3ff', '#b48cf0', '#2fd6e8', '#d6e2ee',
           '#5c6f86', '#ff8a8a', '#7fe8b8', '#ffd070', '#7dbbff', '#cfaaff', '#6fe9f5', '#ffffff'],
  },
  putty: {
    label: 'PuTTY classic', background: '#000000', foreground: '#bbbbbb', cursor: '#00ff00', selection: 'rgba(187,187,187,0.30)',
    ansi: ['#000000', '#bb0000', '#00bb00', '#bbbb00', '#0000bb', '#bb00bb', '#00bbbb', '#bbbbbb',
           '#555555', '#ff5555', '#55ff55', '#ffff55', '#5555ff', '#ff55ff', '#55ffff', '#ffffff'],
  },
  solarized: {
    label: 'Solarized dark', background: '#002b36', foreground: '#839496', cursor: '#93a1a1', selection: 'rgba(147,161,161,0.28)',
    ansi: ['#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5',
           '#586e75', '#cb4b16', '#586e75', '#657b83', '#839496', '#6c71c4', '#93a1a1', '#fdf6e3'],
  },
  light: {
    label: 'Light', background: '#fbfcfd', foreground: '#1d2733', cursor: '#0a7f8c', selection: 'rgba(10,127,140,0.22)',
    ansi: ['#1d2733', '#c0392b', '#1e8e5a', '#9a6b00', '#1f5fbf', '#8a3fb8', '#0a7f8c', '#d9e0e8',
           '#5c6b7a', '#e0524a', '#2aa970', '#b8860b', '#3b7be0', '#a35cd1', '#12a0b0', '#ffffff'],
  },
  contrast: {
    label: 'High contrast', background: '#000000', foreground: '#ffffff', cursor: '#ffff00', selection: 'rgba(255,255,255,0.40)',
    ansi: ['#000000', '#ff4040', '#40ff40', '#ffff40', '#6a9cff', '#ff6aff', '#40ffff', '#ffffff',
           '#9a9a9a', '#ff7070', '#70ff70', '#ffff70', '#9ab8ff', '#ff9aff', '#70ffff', '#ffffff'],
  },
}

export const SIZE_MIN = 9
export const SIZE_MAX = 28
export const DEFAULT_APPEARANCE: Appearance = { font: 'plex', size: 13, theme: 'hyperprox', copyOnSelect: true, rightClick: 'menu', osc52: false, cursor: 'bar' }
const KEY = 'deck.appearance'

export function clampSize(n: number): number { return Math.max(SIZE_MIN, Math.min(SIZE_MAX, Math.round(Number.isFinite(n) ? n : DEFAULT_APPEARANCE.size))) }

/** Whatever is stored becomes a valid Appearance; unknown values fall back to the default. */
export function normaliseAppearance(raw: unknown): Appearance {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const d = DEFAULT_APPEARANCE
  return {
    font: typeof r.font === 'string' && r.font in FONTS ? r.font as FontId : d.font,
    size: clampSize(typeof r.size === 'number' ? r.size : d.size),
    theme: typeof r.theme === 'string' && r.theme in THEMES ? r.theme as ThemeId : d.theme,
    copyOnSelect: typeof r.copyOnSelect === 'boolean' ? r.copyOnSelect : d.copyOnSelect,
    rightClick: r.rightClick === 'paste' ? 'paste' : 'menu',
    osc52: r.osc52 === true,
    cursor: r.cursor === 'block' || r.cursor === 'underline' ? r.cursor : 'bar',
  }
}

export function loadAppearance(): Appearance {
  try { return normaliseAppearance(JSON.parse(localStorage.getItem(KEY) ?? 'null')) } catch { return DEFAULT_APPEARANCE }
}
export function saveAppearance(a: Appearance): void {
  try { localStorage.setItem(KEY, JSON.stringify(a)) } catch { /* private mode: the choice lasts until the page closes */ }
}

/** The xterm theme object for a theme id. */
export function xtermTheme(id: ThemeId) {
  const t = THEMES[id]; const a = t.ansi
  return {
    background: t.background, foreground: t.foreground, cursor: t.cursor, cursorAccent: t.background, selectionBackground: t.selection,
    black: a[0], red: a[1], green: a[2], yellow: a[3], blue: a[4], magenta: a[5], cyan: a[6], white: a[7],
    brightBlack: a[8], brightRed: a[9], brightGreen: a[10], brightYellow: a[11], brightBlue: a[12], brightMagenta: a[13], brightCyan: a[14], brightWhite: a[15],
  }
}

/** Backoff before the n-th automatic reconnect (n starts at 1): 1s, 2s, 4s, 8s, then every 15s. */
export function reconnectDelay(n: number): number { return Math.min(15_000, 1000 * 2 ** Math.max(0, n - 1)) }
export const RECONNECT_MAX = 10
