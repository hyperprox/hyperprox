// =============================================================================
//  HyperProx — when the page head (components/layout/TopBar.tsx) shrinks
//
//  Two lines, not one: it shrinks once the page has scrolled past COMPACT_AT and grows back only under EXPAND_AT.
//  Between them it keeps what it was, so slow scrolling or a trackpad resting near a line cannot make it flicker.
// =============================================================================

export const COMPACT_AT = 64
export const EXPAND_AT = 16

/** The head's next state for a scroll position. */
export function nextCompact(was: boolean, y: number): boolean {
  return was ? y >= EXPAND_AT : y > COMPACT_AT
}
