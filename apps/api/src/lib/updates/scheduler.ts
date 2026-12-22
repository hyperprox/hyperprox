// =============================================================================
//  HyperProx — Updates: scheduler
//
//  Starts the weekly run from `schedule.cron`. Off unless a policy file loaded
//  and says `schedule.enabled: true`. The policy is re-read at every tick, so
//  turning the schedule off in the file takes effect without a restart.
//
//  A tick that falls while HyperProx is locked runs with the scheduler credential (lib/scheduler-credential:
//  its own scoped Proxmox token and SSH key, sealed on the host) when "Scheduled maintenance runs while
//  HyperProx is locked" is on. With it off, or before it is set up, the tick is skipped, logged and alerted.
//  Missed runs are not caught up later — an upgrade at an
//  hour nobody chose is worse than one a week late.
// =============================================================================

import { deployRunning, isUpdatingItself } from '../maintenance'
import { parseCron, cronMatches, cronMatchesIn } from './cron'
import type { PolicyLoad } from './policy'
import type { UpdatesRunner } from './runner'
import { ActiveJobError } from './store'
import { canRunWhileLocked, openBundle, runAsScheduler, type SchedulerBundle } from '../scheduler-credential'

export interface SchedulerDeps {
  runner:     Pick<UpdatesRunner, 'start'>
  loadPolicy: () => PolicyLoad
  isUnlocked: () => boolean
  /** The scheduler credential to run with while locked, or null (setting off, or not set up yet). Default: the sealed one. */
  lockedCredential?: () => SchedulerBundle | null
  /** True while the daily check is reading machines: a scheduled run waits for the next time instead. */
  busy?:      () => boolean
  /** True while HyperProx itself is being updated (deploy.sh runs): the run starts when that is over. */
  deploying?: () => boolean
  log?:       (msg: string, level?: 'warn' | 'error') => void
  now?:       () => Date
  /** A time zone to read the cron in (the cluster's), when one applies; otherwise the server's own clock. */
  tz?:        () => string | undefined
  /** What happened to each due install, written down (see auto-install.ts): `at` is the minute it was due. */
  record?:    (r: { at: Date; outcome: 'started' | 'skipped-locked' | 'skipped-busy' | 'error'; jobId?: string }) => void
  /** An install was due while HyperProx was locked, so it was skipped: tell people (an alert that works while locked). */
  onSkippedLocked?: (at: Date) => void
  /** The install could not begin (not merely late): why, and the job in its way when that is the reason. */
  onNotStarted?: (at: Date, reason: string, blockingJob?: string) => void
}

/** Like dueMinutes, but the expression is read as wall-clock time in `tz` (minute, hour and weekday fields only). */
export function dueMinutesIn(cron: string, after: Date, upTo: Date, tz: string): Date[] {
  const spec = parseCron(cron)
  const out: Date[] = []
  const floor = upTo.getTime() - 3_600_000
  let t = Math.max(after.getTime() - (after.getTime() % 60_000) + 60_000, floor - (floor % 60_000))
  for (; t <= upTo.getTime(); t += 60_000) if (cronMatchesIn(spec, t, tz)) out.push(new Date(t))
  return out
}

/** Minutes in (after, upTo] at which the expression fires. Pure, for the tick and its tests. */
export function dueMinutes(cron: string, after: Date, upTo: Date): Date[] {
  const spec = parseCron(cron)
  const out: Date[] = []
  const d = new Date(after.getTime())
  d.setSeconds(0, 0)
  d.setMinutes(d.getMinutes() + 1)
  // A long stall (laptop sleep, paused container) must not fire a burst; look back an hour at most.
  const floor = upTo.getTime() - 3_600_000
  if (d.getTime() < floor) d.setTime(floor - (floor % 60_000))
  while (d.getTime() <= upTo.getTime()) {
    if (cronMatches(spec, d)) out.push(new Date(d.getTime()))
    d.setMinutes(d.getMinutes() + 1)
  }
  return out
}

export class UpdatesScheduler {
  private timer: ReturnType<typeof setInterval> | null = null
  private last: Date
  /** The due time of a run that waits for a deploy, so it is said once. */
  private waitingFor = 0

  constructor(private deps: SchedulerDeps) {
    this.last = this.now()
  }

  private now(): Date { return this.deps.now ? this.deps.now() : new Date() }

  start(intervalMs = 30_000): void {
    if (this.timer) return
    this.timer = setInterval(() => { this.tick().catch(e => this.deps.log?.(`[updates] scheduler: ${e.message}`, 'error')) }, intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** One check. Returns what it did, for tests and the log. */
  async tick(): Promise<'off' | 'idle' | 'locked' | 'busy' | 'started' | 'error'> {
    const now = this.now()
    const since = this.last
    this.last = now
    const load = this.deps.loadPolicy()
    if (!load.loaded || !load.policy.schedule.enabled) return 'off'
    let due: Date[]
    try { const tz = this.deps.tz?.(); due = tz ? dueMinutesIn(load.policy.schedule.cron, since, now, tz) : dueMinutes(load.policy.schedule.cron, since, now) }
    catch (e: any) { this.deps.log?.(`[updates] schedule not understood: ${e.message}`, 'warn'); return 'error' }
    if (!due.length) return 'idle'
    const dueAt = due[due.length - 1]
    const note = (outcome: 'started' | 'skipped-locked' | 'skipped-busy' | 'error', jobId?: string) => {
      try { this.deps.record?.({ at: dueAt, outcome, ...(jobId ? { jobId } : {}) }) } catch (e: any) { this.deps.log?.(`[updates] could not record the scheduled run: ${e?.message ?? e}`, 'warn') }
    }
    const notStarted = (reason: string, job?: string) => { try { this.deps.onNotStarted?.(dueAt, reason, job) } catch (e: any) { this.deps.log?.(`[updates] could not raise the failed-install alert: ${e?.message ?? e}`, 'warn') } }
    if ((this.deps.deploying ?? (() => isUpdatingItself() || deployRunning() !== null))()) {
      // Not missed: it is due again at the next look, until the deploy is over (an hour at most, see dueMinutes).
      this.last = since
      if (this.waitingFor !== dueAt.getTime()) { this.waitingFor = dueAt.getTime(); this.deps.log?.('[updates] scheduled run waits: HyperProx itself is being updated'); note('skipped-busy') }
      return 'busy'
    }
    const unlocked = this.deps.isUnlocked()
    const cred = unlocked ? null : (this.deps.lockedCredential ?? (() => canRunWhileLocked() ? openBundle() : null))()
    if (!unlocked && !cred) {
      this.deps.log?.('[updates] scheduled run skipped: HyperProx is locked, so it has no credentials to run with')
      note('skipped-locked')
      try { this.deps.onSkippedLocked?.(dueAt) } catch (e: any) { this.deps.log?.(`[updates] could not raise the skipped-install alert: ${e?.message ?? e}`, 'warn') }
      return 'locked'
    }
    if (this.deps.busy?.()) {
      this.deps.log?.('[updates] scheduled run skipped: the daily check is reading machines')
      note('skipped-busy')
      return 'busy'
    }
    try {
      if (cred) this.deps.log?.('[updates] HyperProx is locked: the scheduled run starts with the scheduler credential')
      const job = await (cred ? runAsScheduler(cred, () => this.deps.runner.start('run', 'schedule')) : this.deps.runner.start('run', 'schedule'))
      note('started', (job as { id?: string } | undefined)?.id)
      return 'started'
    } catch (e: any) {
      if (e instanceof ActiveJobError) {
        this.deps.log?.(`[updates] scheduled run skipped: job ${e.runningJobId} is still active`)
        note('skipped-busy')
        notStarted(`another update run has not ended (${e.runningJobId})`, e.runningJobId)
        return 'busy'
      }
      this.deps.log?.(`[updates] scheduled run did not start: ${e.message}`, 'error')
      note('error')
      notStarted(e.message)
      return 'error'
    }
  }
}
