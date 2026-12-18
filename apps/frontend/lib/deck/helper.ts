// hpx open on a host: which hosts have files at all, whether to ask "Enable hpx on this host?", and "Not now".

/**
 * Files, hpx open, drag and drop and the viewers work on every host the Deck reaches over SSH, a remote server's nodes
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
  /** What is installed carries HyperProx's mark: only then is an older copy updated without asking. */
  ours?: boolean
  /** Another program owns hpx on this host; the dashed names are the helper. */
  clash?: boolean
  legacy?: boolean
  found?: string | null
  dir?: string
  version?: number
}

/**
 * Why to ask, in words for the prompt, or null when there is nothing to ask. Only a host with no helper (or one its
 * shells cannot find) is asked: an older copy of ours is updated quietly (helperPlan), never asked about.
 */
export function helperNeeded(s: HelperStatus): string | null {
  if (s.choice === 'never' || s.installed) return null
  return s.legacy
    ? 'hpx is on this host but in a folder your shells do not look in, so it says "command not found". Install puts it where they do.'
    : 'hpx open shows a file from this host in the panel beside the terminal: type hpx open report.pdf.'
}

/**
 * What to do once a host's helper state is known: nothing (current, Never, or a person who may not install), ask
 * (no helper), or update quietly (an older copy HyperProx installed).
 */
export type HelperPlan = 'none' | 'ask' | 'update'
export function helperPlan(s: HelperStatus, canInstall: boolean): HelperPlan {
  if (s.choice === 'never' || !canInstall) return 'none'
  if (!s.installed) return 'ask'
  if (!s.current && s.ours !== false) return 'update'
  return 'none'
}

// "Not now" lasts this browser session only (sessionStorage, or memory when that is refused).
const LATER_KEY = 'hpx.deck.helperLater'
const laterMemory = new Set<string>()

function laterList(): string[] {
  try { const m = JSON.parse(sessionStorage.getItem(LATER_KEY) ?? '[]'); return Array.isArray(m) ? m.filter(x => typeof x === 'string') : [] } catch { return [] }
}

/** True when "Not now" was answered for this host in this browser session. */
export function helperLater(hostId: string): boolean {
  return laterMemory.has(hostId) || laterList().includes(hostId)
}

export function rememberHelperLater(hostId: string): void {
  laterMemory.add(hostId)
  try { sessionStorage.setItem(LATER_KEY, JSON.stringify([...new Set([...laterList(), hostId])])) } catch { /* memory only */ }
}

// Each host's helper state, looked up once per page session: a reconnect neither probes nor asks again.
const probed = new Map<string, HelperStatus>()
const probing = new Set<string>()

/** A finished install or update: the cache says current, so nothing is asked again this session. */
export function rememberHelperInstalled(hostId: string): void {
  probed.set(hostId, { ...probed.get(hostId), installed: true, current: true, ours: true, legacy: false })
}

export function cachedHelper(hostId: string): HelperStatus | undefined { return probed.get(hostId) }

/** Test hook: a fresh page session. */
export function resetHelperSessionForTest(): void { probed.clear(); probing.clear(); laterMemory.clear() }

export interface HelperCheck {
  canInstall: boolean
  /** The host's helper state (GET .../helper), or null when it could not be read. */
  status: () => Promise<HelperStatus | null>
  /** The quiet update (POST .../helper { update: true }); true when it worked. */
  update: () => Promise<boolean>
  ask: (reason: string) => void
  toast: (text: string) => void
}

/**
 * Run when a pane on a host connects. Probes the host once per page session, then: nothing when current, a quiet
 * update and a short "hpx updated" toast for an older copy of ours, the question for a host with none. A failed
 * update says nothing (the next page session tries again).
 */
export async function checkHelperOnce(hostId: string, c: HelperCheck): Promise<HelperPlan | 'cached' | 'later'> {
  if (probed.has(hostId) || probing.has(hostId)) return 'cached'
  if (helperLater(hostId)) return 'later'
  probing.add(hostId)
  try {
    const s = await c.status().catch(() => null)
    if (!s) return 'none'
    probed.set(hostId, s)
    const plan = helperPlan(s, c.canInstall)
    if (plan === 'ask') { const why = helperNeeded(s); if (why) c.ask(why) }
    if (plan === 'update' && await c.update().catch(() => false)) {
      rememberHelperInstalled(hostId)
      c.toast('hpx updated')
    }
    return plan
  } finally { probing.delete(hostId) }
}
