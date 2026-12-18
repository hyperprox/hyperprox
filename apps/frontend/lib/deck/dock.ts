// The file panel on the right of the Deck's terminals: what hpx-open last opened, and a short history to go back to.
// Pure functions, so the panel's behaviour is easy to test.

export interface DockItem {
  hostId: string
  hostName: string
  path: string
  name: string
  size: number
  maxMB: number
  /** 'edit': the editor is shown (hpx-edit, Files > Edit); absent: the viewer. */
  mode?: 'edit'
}

export interface DockState { items: DockItem[]; index: number }

export const DOCK_HISTORY = 12
export const DOCK_MIN = 320
export const DOCK_DEFAULT = 560

/** A new file replaces what the panel shows; the one before stays in the history. The same file again moves to the top. */
export function pushDock(s: DockState | null, item: DockItem, max = DOCK_HISTORY): DockState {
  const rest = (s?.items ?? []).filter(x => !(x.hostId === item.hostId && x.path === item.path && x.mode === item.mode))
  const items = [...rest, item].slice(-max)
  return { items, index: items.length - 1 }
}

/** Show an earlier (or later) file from the history. */
export function stepDock(s: DockState, to: number): DockState {
  return { ...s, index: Math.min(Math.max(0, to), s.items.length - 1) }
}

/** The panel's width, kept inside what the window leaves for the terminal. */
export function clampDock(width: number, windowWidth: number): number {
  const max = Math.max(DOCK_MIN, Math.floor(windowWidth * 0.6))
  return Math.round(Math.min(Math.max(DOCK_MIN, Number.isFinite(width) ? width : DOCK_DEFAULT), max))
}

/** How soon after the person pressed Enter in a pane an hpx-open from it opens with no prompt. */
export const TYPED_WINDOW_MS = 5000

/**
 * What a file a host sent becomes. `dock`: a type the panel shows, asked for by the person (Enter pressed in that pane
 * within TYPED_WINDOW_MS, as `hpx-open file` is), opens in the panel at once, no prompt. `card`: anything else (a type
 * it cannot show, too big to show, a program or script, hpx-get, or a request the person did not just make) is a card
 * that asks first; nothing is ever saved to the computer without that click.
 */
export function offerRoute(d: { canOpen: boolean; risky: boolean }, action: 'open' | 'save' | 'edit', phone: boolean, sinceEnterMs = 0): 'dock' | 'card' {
  return !phone && (action === 'open' || action === 'edit') && d.canOpen && !d.risky && sinceEnterMs >= 0 && sinceEnterMs <= TYPED_WINDOW_MS ? 'dock' : 'card'
}
