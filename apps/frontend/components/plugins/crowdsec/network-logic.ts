// Pure helpers for "Protect your network": the shapes the API answers with (routes/crowdsec.ts, /network/*), the
// plain words for each allow-list reason and job step, and the checks on what a person types. No fetches here.

export type AllowWhy = 'you' | 'lan' | 'tailscale' | 'hyperprox' | 'ticked' | 'loopback'
export interface AllowEntry { address: string; why: AllowWhy }
export interface Check { name: string; ok: boolean; detail: string }

export interface NetStatus {
  installed: boolean
  central: { node: string; vmid: number; ip: string; address?: string; created: boolean } | null
  websites: Array<{ name: string; node: string; vmid: number; machine: string }>
  proxy: { name: string; node: string; vmid: number; ip: string; logs: 'npm' | 'nginx'; protected: boolean; selfTest: { at: string; ok: boolean; checks: Check[] } | null } | null
  router: { available: boolean; enabled: boolean; confirmed: boolean; confirmBy: string | null; entries: number; lastSync: string | null; lastError: string | null }
  allow: AllowEntry[]
  blocked: { total: number; top: Array<{ ip: string; remainingSec: number }> } | null
  /** An install still running (its job id): the page follows it again after a reload. */
  job?: string | null
  updatedAt: string | null
}

export interface NetPlan {
  central: { node: string; vmid: number; ip: string; reuse: boolean } | null
  proxy: { node: string; vmid: number; ip: string; name: string; hosts: string[] } | null
  allow: AllowEntry[]
  problems: string[]
  steps: string[]
  needsPlacement: boolean
  /** Set when this page is reached through a proxy: the address HyperProx sees is not the person's own. */
  confirm?: { seen: string | null; suggested: string | null; address: string | null; problem: string | null } | null
  installed?: boolean
  job?: string | null
  router?: { available: boolean; enabled: boolean }
}

export type StepState = 'waiting' | 'running' | 'done' | 'failed' | 'skipped'
export interface JobStep { key: string; label: string; state: StepState; detail: string | null }
export interface NetJob { id: string; status: 'running' | 'done' | 'failed'; steps: JobStep[]; message: string | null; rolledBack: boolean; startedAt: string; endedAt: string | null }

/** Why an address is let through, in words a person reads once. */
export const WHY_WORD: Record<AllowWhy, string> = {
  you: 'you, right now',
  lan: 'your own network',
  tailscale: 'Tailscale',
  hyperprox: 'HyperProx itself',
  ticked: 'you added it',
  loopback: 'this machine',
}

export const STEP_WORD: Record<StepState, string> = { waiting: 'waiting', running: 'working', done: 'done', failed: 'failed', skipped: 'skipped' }

const OCTET = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
const IPV4 = new RegExp(`^${OCTET}(\\.${OCTET}){3}$`)

/** A single IPv4 address. */
export function isIpv4(v: string): boolean { return IPV4.test(v.trim()) }

/** An IPv4 address with its prefix (10.20.0.45/24), as the container's address must be given. */
export function isCidr(v: string): boolean {
  const m = /^([^/]+)\/(\d{1,2})$/.exec(v.trim())
  return !!m && isIpv4(m[1]) && Number(m[2]) >= 8 && Number(m[2]) <= 32
}

/** An extra address a person may let through: one address or a range. */
export function isAllowable(v: string): boolean {
  const t = v.trim()
  if (isIpv4(t)) return true
  const m = /^([^/]+)\/(\d{1,2})$/.exec(t)
  return !!m && isIpv4(m[1]) && Number(m[2]) <= 32
}

/** The body sent to /network/preview and /network/install: only what the person chose, nothing empty. */
export function planBody(ticked: string[], place: { ip: string; gateway: string } | null, you?: string | null): Record<string, unknown> {
  const allow = [...new Set(ticked.map(a => a.trim()).filter(isAllowable))]
  return {
    ...(allow.length ? { allow } : {}),
    ...(you && isIpv4(you) ? { you: you.trim() } : {}),
    ...(place && place.ip.trim() ? { ip: place.ip.trim() } : {}),
    ...(place && place.gateway.trim() ? { gateway: place.gateway.trim() } : {}),
  }
}

/** What stops the install button, in words; null when it may go ahead. */
export function blocker(plan: NetPlan | null, place: { ip: string; gateway: string }, dirty: boolean): string | null {
  if (!plan) return 'Reading what is there…'
  if (dirty) return 'Check the plan again first: something changed.'
  if (plan.confirm?.problem) return plan.confirm.problem
  if (plan.needsPlacement) {
    if (!isCidr(place.ip)) return 'Give the new container an address with its size, such as 10.20.0.45/24.'
    if (!isIpv4(place.gateway)) return 'Give the gateway address, such as 10.20.0.1.'
  }
  return null
}

/** How far a job is: done steps of all steps that will run. */
export function jobProgress(job: NetJob | null): { done: number; total: number } {
  if (!job) return { done: 0, total: 0 }
  const counted = job.steps.filter(s => s.state !== 'skipped')
  return { done: counted.filter(s => s.state === 'done').length, total: counted.length }
}

/** Seconds left to keep a router change, never below zero. */
export function keepLeft(confirmBy: string | null, now: number): number {
  if (!confirmBy) return 0
  const t = Date.parse(confirmBy)
  return Number.isFinite(t) ? Math.max(0, Math.ceil((t - now) / 1000)) : 0
}

/** 95 -> "1:35". */
export function mmss(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** The router change is waiting for "Keep it" (it undoes itself when the time runs out). */
export function routerPending(r: NetStatus['router'] | null | undefined, now: number): boolean {
  return !!r && r.enabled && !r.confirmed && keepLeft(r.confirmBy, now) > 0
}

/** The words for a refusal the router routes answer with. */
export function routerRefusal(code: string | undefined, fallback: string | undefined): string {
  if (code === 'too_late') return 'Too late: the 2 minutes ran out, so the router undid the change by itself. Nothing is blocked at the router. You can try again.'
  if (code === 'nothing_to_keep') return 'There is no router change waiting to be kept.'
  if (code === 'no_router') return 'The MikroTik plug-in is not connected, so there is no router to block at.'
  if (code === 'not_installed') return 'Install CrowdSec for your network first.'
  if (code === 'already_on') return fallback || 'Router blocking is already on.'
  if (code === 'busy') return 'Network protection is being set up right now. Try again when it has finished.'
  return fallback || 'The router was not changed.'
}
