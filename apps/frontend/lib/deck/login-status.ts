// =============================================================================
//  HyperProx — Deck host picker: login status and the two-column split
//
//  Pure pieces the picker (components/terminal/HostPalette.tsx) is built on, so they can be tested without a page:
//  what each login state looks like, how the API's NDJSON stream is read, which column a host belongs in, and how
//  the keyboard moves between the columns.
// =============================================================================

export type LoginState = 'works' | 'refused' | 'no-answer' | 'not-checked'

export interface LoginStatus {
  state:   LoginState
  reason:  string
  /** The fix the picker can offer: 'add-key' for a refused login. */
  fix?:    'add-key'
}

/** The legend, in the order it is shown. Each colour is a theme token, so light and dark both work. */
export const LOGIN_LEGEND: Array<{ state: LoginState; label: string; colour: string; title: string }> = [
  { state: 'works',       label: 'Works',       colour: 'var(--good)',        title: 'The saved login signed in.' },
  { state: 'refused',     label: 'Refused',     colour: 'var(--crit)',        title: 'The saved login was refused: the key or username is wrong.' },
  { state: 'no-answer',   label: 'No answer',   colour: 'var(--warn)',        title: 'The host did not answer, or timed out.' },
  { state: 'not-checked', label: 'Not checked', colour: 'var(--text-muted)',  title: 'Not checked yet, stopped, or no saved login.' },
]

export function legendFor(state: LoginState) { return LOGIN_LEGEND.find(l => l.state === state)! }

/** The tooltip on a host's login flag. */
export function loginTitle(s: LoginStatus | undefined, checking: boolean): string {
  if (!s) return checking ? 'Saved login: checking…' : 'Saved login: not checked yet'
  return `Saved login: ${legendFor(s.state).label.toLowerCase()}. ${s.reason}`
}

/** A host goes in the Stopped column only when it is stopped; hand-added hosts, plug-ins and nodes are Running. */
export function columnOf(status: string): 'running' | 'stopped' {
  return status === 'stopped' ? 'stopped' : 'running'
}

/** The ids worth checking: running, with a saved login, and not a remote server's host (those sign in through their node). */
export function idsToCheck(hosts: Array<{ id: string; status: string; hasCredential: boolean; source: string }>): string[] {
  return hosts.filter(h => h.hasCredential && columnOf(h.status) === 'running' && (h.source === 'cluster' || h.source === 'manual' || h.source === 'plugin')).map(h => h.id)
}

/**
 * Read NDJSON as it arrives: feed each chunk, get back the complete lines' objects. A partial line waits for the
 * next chunk; a line that is not JSON is skipped.
 */
export function ndjsonReader(): (chunk: string, end?: boolean) => any[] {
  let buf = ''
  return (chunk, end = false) => {
    buf += chunk
    const parts = buf.split('\n')
    buf = end ? '' : parts.pop() ?? ''
    const out: any[] = []
    for (const p of parts) { const t = p.trim(); if (!t) continue; try { out.push(JSON.parse(t)) } catch { /* skipped */ } }
    return out
  }
}

/** One result line from POST /api/terminal/login-check as a status, or null for anything else. */
export function statusFromLine(line: any): { id: string; status: LoginStatus } | null {
  if (line?.t !== 'result' || typeof line.id !== 'string') return null
  const state: LoginState = (['works', 'refused', 'no-answer', 'not-checked'] as const).includes(line.state) ? line.state : 'not-checked'
  return { id: line.id, status: { state, reason: String(line.reason ?? ''), ...(line.fix === 'add-key' && state === 'refused' ? { fix: 'add-key' as const } : {}) } }
}

/** Where the keyboard cursor is: which column, and which row in that column's own order. */
export interface Cursor { col: 0 | 1; row: number }

/**
 * Move the cursor. Up/Down stay in the column (clamped); Left/Right and Tab switch columns, keeping the row as near
 * as the other column allows. An empty column is skipped: the cursor stays where there are rows.
 */
export function moveCursor(c: Cursor, key: string, lengths: [number, number]): Cursor {
  const clamp = (col: 0 | 1, row: number): Cursor => ({ col, row: Math.max(0, Math.min(row, lengths[col] - 1)) })
  if (key === 'ArrowDown') return clamp(c.col, c.row + 1)
  if (key === 'ArrowUp')   return clamp(c.col, c.row - 1)
  const other: 0 | 1 = c.col === 0 ? 1 : 0
  // Two columns, so Tab and Shift+Tab both mean "the other one".
  const to: 0 | 1 | null = key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? 0 : key === 'Tab' ? other : null
  if (to === null || to === c.col || !lengths[to]) return c
  return clamp(to, c.row)
}

/** A cursor that still points at a row after the lists change (a filter typed, a host appearing). */
export function settleCursor(c: Cursor, lengths: [number, number]): Cursor {
  const col: 0 | 1 = lengths[c.col] ? c.col : lengths[0] ? 0 : lengths[1] ? 1 : c.col
  return { col, row: Math.max(0, Math.min(c.row, Math.max(lengths[col] - 1, 0))) }
}

/**
 * Tab in the search box walks forward through the columns and then on to the buttons, Shift+Tab the other way:
 * Tab from Running goes to Stopped (when it has rows), Shift+Tab from Stopped back to Running. Anything else is left
 * to the browser (null), so the keyboard can always leave the list.
 */
export function tabSwitch(c: Cursor, shift: boolean, lengths: [number, number]): Cursor | null {
  if (!shift && c.col === 0 && lengths[1]) return moveCursor(c, 'ArrowRight', lengths)
  if (shift && c.col === 1 && lengths[0]) return moveCursor(c, 'ArrowLeft', lengths)
  return null
}
