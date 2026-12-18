// hpx-open on a host: which hosts have files at all, whether to ask "Enable hpx-open on this host?", and "Not now".

/**
 * Files, hpx-open, drag and drop and the viewers work on every host the Deck reaches over SSH, a remote server's nodes
 * and containers included. A VM on a remote server is the one exception: its pane is the VM's serial console, which
 * carries no files.
 */
export function filesFor(h: { source: string; type: string }): boolean {
  return !(h.source === 'remote' && h.type === 'qemu')
}

export interface HelperStatus {
  choice?: 'never' | null
  installed?: boolean
  current?: boolean
  legacy?: boolean
  found?: string | null
  dir?: string
}

/** Why to ask, in words for the prompt, or null when there is nothing to ask. */
export function helperNeeded(s: HelperStatus): string | null {
  if (s.choice === 'never') return null
  if (!s.installed) return s.legacy
    ? 'hpx-open is on this host but in a folder your shells do not look in, so it says "command not found". Install puts it where they do.'
    : 'hpx-open shows a file from this host in the panel beside the terminal: type hpx-open report.pdf.'
  if (!s.current) return 'A newer hpx-open is available for this host.'
  return null
}

const LATER_KEY = 'hpx.deck.helperLater'
const DAY = 24 * 3600_000

function laterMap(): Record<string, number> {
  try { const m = JSON.parse(localStorage.getItem(LATER_KEY) ?? '{}'); return m && typeof m === 'object' ? m : {} } catch { return {} }
}

/** "Not now" holds for a day in this browser; then the Deck asks again. */
export function helperLaterToday(hostId: string, now = Date.now()): boolean {
  const at = Number(laterMap()[hostId])
  return Number.isFinite(at) && now - at < DAY
}

export function rememberHelperLater(hostId: string, now = Date.now()): void {
  const m = laterMap()
  for (const [k, v] of Object.entries(m)) if (now - Number(v) >= DAY) delete m[k]
  m[hostId] = now
  try { localStorage.setItem(LATER_KEY, JSON.stringify(m)) } catch { /* private mode: asked again next time */ }
}
