// =============================================================================
//  HyperProx — Deck login status
//
//  The host picker shows, for each host, whether its saved login still works: it signs in and straight back out
//  (ssh-broker checkLogin: no shell, no command), a few hosts at a time, and remembers each answer for ten minutes.
//
//    works        the saved login signed in
//    refused      the server turned every saved login away (wrong key or username), or its host key changed
//    no-answer    nothing answered, or it timed out
//    not-checked  stopped, no saved login, no address, a key not pinned yet, or reached through a jump host
//
//  A result carries a state, a sentence and, for a plain refusal, the fix the picker can offer. Never a username,
//  a key or a password.
// =============================================================================

import { checkLogin, isAuthRefusal, LoginCheckSkipped, type TerminalCredential } from './ssh-broker'
import { loadHostSettings, loginsFor } from './terminal-host-settings'
import { resolveTerminalTarget, terminalIdKind, terminalIdProblem, terminalTargetDeps, TerminalTargetError, type TargetDeps } from './terminal-targets'

export type LoginState = 'works' | 'refused' | 'no-answer' | 'not-checked'

export interface LoginCheckResult {
  id:        string
  state:     LoginState
  reason:    string
  /** The fix the picker offers: only for a login the server refused (not for a changed host key). */
  fix?:      'add-key'
  checkedAt: number
}

export const LOGIN_CHECK_TTL_MS     = 10 * 60_000
/**
 * A login the server turned away is not tried again for this long, even when the picker asks for a fresh check:
 * repeated wrong logins are exactly what fail2ban (or sshd's own MaxStartups/penalties) bans an address for.
 */
export const LOGIN_REFUSED_HOLD_MS  = 60_000
export const LOGIN_CHECK_CONCURRENCY = 4
export const LOGIN_CHECK_MAX_IDS    = 200

type Probe = (id: string) => Promise<Omit<LoginCheckResult, 'id' | 'checkedAt'>>

const cache = new Map<string, LoginCheckResult>()
const inFlight = new Map<string, Promise<LoginCheckResult>>()

/** Tests: start from nothing. */
export function clearLoginCheckCache(): void { cache.clear(); inFlight.clear() }

/** Forget remembered answers: a login was saved or removed (the shared one can change any guest's answer). */
export function forgetLoginChecks(): void { cache.clear() }

/**
 * Check `ids`, at most `concurrency` at once, calling `onResult` as each answer arrives (cached answers first).
 * `fresh` ignores the cache, except for a login the server refused within LOGIN_REFUSED_HOLD_MS: that answer is
 * kept, so pressing refresh cannot send the same wrong login again and again. A host already being checked is not
 * checked twice.
 */
export async function runLoginChecks(ids: string[], opts: {
  fresh?: boolean
  concurrency?: number
  onResult?: (r: LoginCheckResult & { cached: boolean }) => void
  probe?: Probe
  now?: () => number
} = {}): Promise<Array<LoginCheckResult & { cached: boolean }>> {
  const now = opts.now ?? Date.now
  const probe = opts.probe ?? productionProbe()
  const out: Array<LoginCheckResult & { cached: boolean }> = []
  const emit = (r: LoginCheckResult, cached: boolean) => { const row = { ...r, cached }; out.push(row); opts.onResult?.(row) }

  const queue: string[] = []
  for (const id of [...new Set(ids)]) {
    const hit = cache.get(id)
    const age = hit ? now() - hit.checkedAt : Infinity
    if (hit && age < LOGIN_CHECK_TTL_MS && (!opts.fresh || (isLoginRefusal(hit) && age < LOGIN_REFUSED_HOLD_MS))) emit(hit, true)
    else queue.push(id)
  }

  const one = (id: string): Promise<LoginCheckResult> => {
    const running = inFlight.get(id)
    if (running) return running
    const p = probe(id)
      .catch((): Omit<LoginCheckResult, 'id' | 'checkedAt'> => ({ state: 'not-checked', reason: 'The check could not run. The details are in the log.' }))
      .then(r => { const full = { id, ...r, checkedAt: now() }; cache.set(id, full); return full })
      .finally(() => inFlight.delete(id))
    inFlight.set(id, p)
    return p
  }

  const workers = Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? LOGIN_CHECK_CONCURRENCY, queue.length)) }, async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) emit(await one(id), false)
  })
  await Promise.all(workers)
  return out
}

/** A refusal of the login itself (one that sent credentials), not a changed host key (which sends none). */
function isLoginRefusal(r: LoginCheckResult): boolean { return r.state === 'refused' && r.fix === 'add-key' }

/** What a failed sign-in means for the picker. */
export function classifyLoginError(e: any): Omit<LoginCheckResult, 'id' | 'checkedAt'> {
  if (e instanceof LoginCheckSkipped) {
    return e.kind === 'changed' ? { state: 'refused', reason: e.message } : { state: 'not-checked', reason: e.message }
  }
  if (isAuthRefusal(e)) return { state: 'refused', reason: 'The saved login was refused: the key or the username is wrong.', fix: 'add-key' }
  const msg = String(e?.message ?? '')
  if (/timed out|timeout/i.test(msg)) return { state: 'no-answer', reason: 'It did not answer in time.' }
  if (/ECONNREFUSED/.test(msg)) return { state: 'no-answer', reason: 'Nothing is accepting SSH there.' }
  if (/EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ECONNRESET|closed before/i.test(msg)) return { state: 'no-answer', reason: 'It could not be reached.' }
  return { state: 'no-answer', reason: 'It could not be reached.' }
}

/** One cluster listing per check run, not one per host. */
function memoDeps(d: TargetDeps): TargetDeps {
  let res: Promise<any[]> | null = null, addr: Promise<Record<string, string>> | null = null, man: ReturnType<TargetDeps['manualHosts']> | null = null
  return {
    ...d,
    clusterResources: () => (res ??= d.clusterResources()),
    hostAddresses: () => (addr ??= d.hostAddresses()),
    manualHosts: () => (man ??= d.manualHosts()),
  }
}

/** The real check: the same logins, order and address a pane would use, signed in and out. */
export function productionProbe(deps: TargetDeps = memoDeps(terminalTargetDeps()), login: typeof checkLogin = checkLogin): Probe {
  return async (id) => {
    const problem = terminalIdProblem(id)
    if (problem || !terminalIdKind(id)) return { state: 'not-checked', reason: 'That is not a Terminal host.' }

    if (terminalIdKind(id) === 'guest') {
      const [type, vmid] = id.split('-')
      const g = (await deps.clusterResources()).find(r => r?.type === type && String(r?.vmid) === vmid)
      if (g && g.status !== 'running') return { state: 'not-checked', reason: 'It is stopped.' }
    }

    const settings = await loadHostSettings(id)
    const creds: TerminalCredential[] = await loginsFor(id, settings)
    if (!creds.length) return { state: 'not-checked', reason: 'No saved login.' }
    if (settings.jump) return { state: 'not-checked', reason: 'It is reached through a jump host: open it to check.' }

    let target
    try { target = await resolveTerminalTarget(id, settings.port ?? creds[0].port, deps) }
    // Only the target's own refusals are written for people; anything else stays in the log.
    catch (e: any) { return { state: 'not-checked', reason: e instanceof TerminalTargetError ? e.message : 'Its address could not be worked out.' } }

    // Keys first, then a saved password, as a pane does: only a refusal of every login is a refusal.
    let last: any = null
    for (const cred of creds) {
      try { await login({ host: target.host, port: target.port, cred }); return { state: 'works', reason: 'The saved login works.' } }
      catch (e: any) { last = e; if (!isAuthRefusal(e)) break }
    }
    return classifyLoginError(last)
  }
}

/** Ids the check accepts: Terminal hosts only, never a node login, at most LOGIN_CHECK_MAX_IDS. */
export function acceptedIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.filter((x): x is string => typeof x === 'string' && x.length <= 120))]
    .filter(id => !terminalIdProblem(id) && !!terminalIdKind(id))
    .slice(0, LOGIN_CHECK_MAX_IDS)
}
