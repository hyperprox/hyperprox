// =============================================================================
//  HyperProx — Updates: "Install updates automatically"
//
//  One switch on the simple Updates page, off by default. It turns on the home cluster's existing scheduled run
//  (the same one the policy file's `schedule:` section describes) every night, without editing that file: the
//  switch lives in data/updates-auto.json (no secrets), and while it is on it overrides the policy's schedule with
//  the morning time below. Reboots stay with Automatic reboots and their window. Changing it is an admin's act,
//  confirmed on the page and audited with before and after (routes/updates.ts).
// =============================================================================

import fs from 'node:fs'
import path from 'node:path'
import type { PolicyLoad } from './policy'
import type { UnlockOutlook } from '../vault/state'

// 08:00 in the cluster's time zone: after the busiest hours of the day. Choose an Automatic reboots window that opens
// after installs have finished.
export const AUTO_INSTALL_TIME = '08:00'
export const AUTO_INSTALL_CRON = '0 8 * * *'
export const DEFAULT_AUTO_INSTALL_PATH = '/opt/hyperprox/data/updates-auto.json'

export interface AutoInstallState { enabled: boolean; by?: string; at?: string }
export interface AutoInstallStore { load(): AutoInstallState; save(s: AutoInstallState): void }

export class FileAutoInstall implements AutoInstallStore {
  constructor(private file = process.env.UPDATES_AUTO_PATH || DEFAULT_AUTO_INSTALL_PATH) {}
  load(): AutoInstallState {
    try { const j = JSON.parse(fs.readFileSync(this.file, 'utf8')); return { enabled: j?.enabled === true, by: typeof j?.by === 'string' ? j.by : undefined, at: typeof j?.at === 'string' ? j.at : undefined } }
    catch { return { enabled: false } }
  }
  save(s: AutoInstallState): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, this.file)
  }
}

export class MemoryAutoInstall implements AutoInstallStore {
  state: AutoInstallState = { enabled: false }
  load(): AutoInstallState { return { ...this.state } }
  save(s: AutoInstallState): void { this.state = { ...s } }
}

/** The policy as the home scheduler reads it: every morning while the switch is on, the policy file's own schedule otherwise. */
export function withAutoInstall(load: PolicyLoad, st: AutoInstallState): PolicyLoad {
  if (!st.enabled || !load.loaded) return load
  return { ...load, policy: { ...load.policy, schedule: { ...load.policy.schedule, enabled: true, cron: AUTO_INSTALL_CRON } } }
}

// ---------------------------------------------------------------------------
//  What happened to the last automatic install, and whether the next one can run
//
//  The scheduler needs HyperProx unlocked: the node logins and the Proxmox token are in the vault, and automation never
//  resets the idle lock (lib/gate.ts). So an install due while it is locked is skipped. That is recorded here (no secrets:
//  a time and an outcome), shown on the Updates page and on the unlock screen, and sent as an alert through the channels
//  that work while locked. The page also says up front whether the next one can run.
// ---------------------------------------------------------------------------

export type AutoRunOutcome = 'started' | 'skipped-locked' | 'skipped-busy' | 'error'
export interface AutoRunRecord { at: string; outcome: AutoRunOutcome; jobId?: string }
export interface AutoRunState {
  last: AutoRunRecord | null
  /** Installs skipped while locked since an install last started or somebody started an update by hand. */
  skippedLocked: number
  /** Automatic installs that failed one after the other; gone once one finishes. */
  failing?: FailStreak
}
/** Failures in a row: how many, since when, the last reason, and the job it counted last (one job is one failure). */
export interface FailStreak { count: number; since: string; at: string; reason: string; jobId?: string }
export interface AutoRunStore { load(): AutoRunState; save(s: AutoRunState): void }

export const DEFAULT_AUTO_RUN_PATH = '/opt/hyperprox/data/updates-auto-last.json'
const emptyRun = (): AutoRunState => ({ last: null, skippedLocked: 0 })

export class FileAutoRun implements AutoRunStore {
  constructor(private file = process.env.UPDATES_AUTO_LAST_PATH || DEFAULT_AUTO_RUN_PATH) {}
  load(): AutoRunState {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      const l = j?.last
      const ok = l && typeof l.at === 'string' && ['started', 'skipped-locked', 'skipped-busy', 'error'].includes(l.outcome)
      return { last: ok ? { at: l.at, outcome: l.outcome, ...(typeof l.jobId === 'string' ? { jobId: l.jobId } : {}) } : null, skippedLocked: Number.isFinite(j?.skippedLocked) ? Math.max(0, Math.floor(j.skippedLocked)) : 0, ...(parseStreak(j?.failing) ? { failing: parseStreak(j.failing)! } : {}) }
    } catch { return emptyRun() }
  }
  save(s: AutoRunState): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, this.file)
  }
}

export class MemoryAutoRun implements AutoRunStore {
  state: AutoRunState = emptyRun()
  load(): AutoRunState { return { ...this.state, last: this.state.last ? { ...this.state.last } : null } }
  save(s: AutoRunState): void { this.state = { ...s, last: s.last ? { ...s.last } : null } }
}

/** Write one outcome down. A skip while locked counts toward the notice on the unlock screen; a started install clears it. */
export function recordAutoRun(store: AutoRunStore, rec: AutoRunRecord): AutoRunState {
  const cur = store.load()
  const next: AutoRunState = {
    ...cur,
    last: rec,
    skippedLocked: rec.outcome === 'skipped-locked' ? cur.skippedLocked + 1 : rec.outcome === 'started' ? 0 : cur.skippedLocked,
  }
  store.save(next)
  return next
}

export function parseStreak(v: any): FailStreak | null {
  return v && Number.isInteger(v.count) && v.count > 0 && typeof v.since === 'string' && typeof v.at === 'string' && typeof v.reason === 'string'
    ? { count: v.count, since: v.since, at: v.at, reason: v.reason, ...(typeof v.jobId === 'string' ? { jobId: v.jobId } : {}) } : null
}
/** One more failure in a row; null when this job was already counted (it paused, then ended). */
export function addFailure(cur: FailStreak | null | undefined, at: string, reason: string, jobId?: string): FailStreak | null {
  if (cur && jobId && cur.jobId === jobId) return null
  return { count: (cur?.count ?? 0) + 1, since: cur?.since ?? at, at, reason: reason.slice(0, 500), ...(jobId ? { jobId } : {}) }
}

/** A person started an update by hand: the earlier skipped installs no longer need a notice. */
export function clearSkippedNotice(store: AutoRunStore): void {
  const cur = store.load()
  if (cur.skippedLocked) store.save({ ...cur, skippedLocked: 0 })
}

export interface AutoOutlook {
  /** The next install will run as far as anyone can tell: unlocked now, and held open until then. */
  certain: boolean
  /** `ok`; `locked`: locked now; `idle`: the idle lock ends before the install; `restart`: a restart or deploy before it would lock it. */
  why: 'ok' | 'locked' | 'idle' | 'restart'
  keyholder: boolean
  idleMinutes: number
  idleLocksAt: string | null
  /** "Scheduled maintenance runs while HyperProx is locked" is on and set up. */
  runsWhileLocked: boolean
}

/**
 * Whether an install due at `nextRun` can run. Locked now: no. The idle lock ends first: not unless someone uses HyperProx
 * in between. Without the keyholder, a restart or deploy before then locks it. Only unlocked, held by the keyholder and
 * idle-safe is "certain".
 */
export function autoOutlook(o: UnlockOutlook, nextRun: Date | null, runsWhileLocked = false): AutoOutlook {
  const base = { keyholder: o.keyholder, idleMinutes: o.idleMinutes, idleLocksAt: o.idleLocksAt, runsWhileLocked }
  // Scheduled maintenance carries its own sealed credential (lib/scheduler-credential): locked, restarted or idle makes no difference.
  if (runsWhileLocked) return { ...base, certain: true, why: 'ok' }
  if (!o.unlocked) return { ...base, certain: false, why: 'locked' }
  if (nextRun && o.idleLocksAt && Date.parse(o.idleLocksAt) < nextRun.getTime()) return { ...base, certain: false, why: 'idle' }
  if (!o.idleLocksAt && nextRun) return { ...base, certain: false, why: 'idle' }
  if (!o.keyholder) return { ...base, certain: false, why: 'restart' }
  return { ...base, certain: true, why: 'ok' }
}
