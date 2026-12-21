// Scrolling in a Deck terminal.
//
// A plain shell draws in xterm's normal screen, so its scrollback (SCROLLBACK lines) is xterm's own: the wheel, the
// trackpad, touch, the scrollbar and Shift-PageUp/PageDown all scroll it natively.
//
// A tmux session draws in the alternate screen, where xterm keeps no scrollback, and tmux redraws instead of streaming
// every line, so its history lives in tmux. The API turns tmux's mouse on for the Deck's session, and scrolling then
// has to reach tmux as wheel reports: xterm already turns a real wheel into one, and these helpers do the same for a
// finger on a phone and for Shift-PageUp/PageDown. A full-screen program with no mouse (less, man) gets arrow keys,
// which is what xterm does for the wheel in the alternate screen.

import type { KeyLike } from './clipboard'

/** Lines xterm keeps of a plain shell's output. */
export const SCROLLBACK = 10_000

/** Lines tmux scrolls for one wheel report in its copy mode (its default binding). */
export const TMUX_WHEEL_LINES = 5

export interface ScreenMode {
  /** The program switched to the alternate screen (tmux, vim, less). */
  alternate: boolean
  /** The program asked for mouse reports (tmux with mouse on, vim with mouse=a). */
  tracking: boolean
}

/** Whether xterm can scroll this by itself (its own scrollback) or the wheel has to go to the program. */
export const scrollsNatively = (m: ScreenMode): boolean => !m.alternate && !m.tracking

/** Shift-PageUp and Shift-PageDown, and nothing else. */
export function pageKey(ev: KeyLike): 'up' | 'down' | null {
  if (ev.type !== 'keydown' || !ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) return null
  return ev.key === 'PageUp' ? 'up' : ev.key === 'PageDown' ? 'down' : null
}

/**
 * The wheel events that scroll a page for a program that takes the wheel: each is { deltaY } in lines.
 * With mouse reports, every event is one report (tmux scrolls TMUX_WHEEL_LINES for each), so a page is several
 * one-line events. Without them xterm sends one arrow key per line, so one event of a page's lines does it.
 */
export function pageWheel(dir: 'up' | 'down', rows: number, mode: ScreenMode): number[] {
  const page = Math.max(1, rows - 1)
  const sign = dir === 'up' ? -1 : 1
  if (mode.tracking) return Array.from({ length: Math.max(1, Math.ceil(page / TMUX_WHEEL_LINES)) }, () => sign)
  return [sign * page]
}

/**
 * A finger dragging: how many wheel steps it has made so far. `carry` is the distance not yet used, `dy` the new
 * movement in pixels (positive = finger moved up, which scrolls towards newer lines), `step` the pixels per step.
 * Returns signed steps (negative scrolls back) and the new carry.
 */
export function touchSteps(carry: number, dy: number, step: number): { steps: number; carry: number } {
  const total = carry + dy
  const s = step > 0 ? Math.trunc(total / step) : 0
  return { steps: s, carry: total - s * step }
}
