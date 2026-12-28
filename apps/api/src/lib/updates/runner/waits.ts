

import type { UpdatesStepAction, UpdatesHold, UpdatesViewerWait } from '@hyperprox/types'
import { PlaybackNeeds, type Concern } from '../playback'
import type { LineSink } from '../executor'
import type { Policy } from '../policy'
import { detailKey, DETAIL } from '../planner'
import { streamGate, type GateResult } from '../gates'
import { currentScheduler } from '../../scheduler-credential'
import { CANCELLING_SELF_REASON, WAITING_PREFIX, type JobRecord, type StepRecord } from '../store'
import { auditBy } from '../../http/request-actor'
import { JobStateError, torontoClock, DEFAULT_TIMING, Held, GATE_REBOOT_GAP_MS } from './shared'
import { RunnerReporting } from './reporting'

/** Steps on machines that do not depend on each other's order (Ceph's do, and HyperProx's own comes last). */
const MOVABLE_ACTIONS: UpdatesStepAction[] = ['node-upgrade', 'node-packages', 'node-reboot', 'kernel-cleanup', 'guest-reboot']

/** Everything a run waits for: a sign-in when HyperProx is locked, viewers, backups, and the gap between two restarts. */
export abstract class RunnerWaits extends RunnerReporting {
  // Defined further along the chain.
  protected abstract cancelNow(jobId: string): Promise<void>

  protected mustBeOpen(keep = false): void { if (this.locked()) throw new Held('locked', keep) }

  /**
   * A step that leaves something on while it works (HA maintenance, noout) must be able to finish: locked half-way,
   * HyperProx could not clear it. So it does not begin when the idle lock is due before it would be done. The lock itself
   * is left alone: a run never keeps HyperProx unlocked.
   */
  protected mustHaveTime(step: Pick<StepRecord, 'action' | 'detail' | 'target'>): void {
    this.mustBeOpen()
    this.needTime(this.timeNeeded(step), /reboot$/.test(step.action) ? step.target : '')
  }
  /** Throws when the idle lock is due within `ms`. When it is always shorter than that (and a minute to get there after the last use), no sign-in would help: it says so. */
  protected needTime(ms: number, about = ''): void {
    this.mustBeOpen()
    const o = currentScheduler() ? null : this.deps.lockOutlook?.()
    if (!o || o.at === null || !ms || o.at - this.exec.now() >= ms) return
    const atLeast = ms + 60_000
    const never = o.idleMs >= atLeast ? '' : `HyperProx locks itself after ${Math.round(o.idleMs / 60_000)} minutes without use, and ${about ? `restarting ${about}` : 'the next step'} may take ${Math.ceil(atLeast / 60_000)}. Locked half-way it could not turn off again what it turned on, so it does not begin. Set a longer idle lock, or let it run in the quiet window with "Scheduled maintenance runs while HyperProx is locked" on`
    throw new Held('lock-soon', false, about, never)
  }
  /** The longest a step may take that must not be locked half-way, with a little to spare; 0 for one that ends by itself without HyperProx. */
  protected timeNeeded(step: Pick<StepRecord, 'action' | 'detail'>): number {
    const t = this.timing, spare = 2 * 60_000
    switch (step.action) {
      case 'node-reboot': return detailKey(step) === DETAIL.rebootManual ? 0 : (detailKey(step) === DETAIL.rebootStandalone ? 0 : t.haDrainMs) + t.nodeReturnMs + spare
      case 'guest-reboot': return 2 * t.guestBootMs + spare
      // One daemon at a time: each OSD asks for its own time (cephOsdRestart).
      case 'ceph': return t.cephSettleMs + spare
      case 'node-upgrade': case 'node-packages': return 15 * 60_000
      // Started for its update, and shut down again after it.
      case 'apt': return (step.detail ?? '').startsWith(DETAIL.stoppedApt) ? 2 * t.guestBootMs + 10 * 60_000 : 0
      default: return 0
    }
  }

  /** Set the job aside until continueHeld takes it up again. Everything needed for that is in the job, so a restart does not lose it. */
  protected async hold(jobId: string, kind: UpdatesHold['kind'], about = '', forLock = false): Promise<void> {
    const out = await this.handoffOut(jobId)
    if (this.cancelRequested.has(jobId)) {
      if (!out) return this.cancelNow(jobId)
      // Locked while its own update goes on: the cancelled run waits for that, with its lock (settleCancelled).
      this.cancelRequested.delete(jobId)
      await this.transition(jobId, ['running'], { pauseReason: CANCELLING_SELF_REASON })
      return
    }
    const job = await this.mustGet(jobId)
    const now = this.exec.now()
    const steps = await this.store.getSteps(jobId)
    const restarts = steps.some(s => (s.status === 'pending' || s.status === 'running') && (s.action === 'node-reboot' || s.action === 'guest-reboot' || (s.action === 'self' && detailKey(s) === DETAIL.selfReboot)))
    const most = now + (restarts ? this.timing.holdRebootMaxMs ?? DEFAULT_TIMING.holdRebootMaxMs! : this.timing.holdMaxMs ?? DEFAULT_TIMING.holdMaxMs!)
    // A rolling restart waits as long as it may start restarts at all. A handoff still out is given its hour.
    const window = job.plan.reboots ? Date.parse(job.plan.reboots.windowEnd) : this.scheduleEnd(job)
    const until = out ? most : job.plan.reboots ? Math.max(now, window!) : Math.min(most, window === null ? most : Math.max(now, window))
    const hold: UpdatesHold = { kind, since: new Date(now).toISOString(), until: new Date(until).toISOString() }
    const held = await this.transition(jobId, ['running', 'paused'], { status: 'paused', pauseReason: out && kind === 'locked' ? "HyperProx is locked while its own machine is being updated. The result is read when somebody signs in; until then no other run and no deploy starts" : forLock ? `HyperProx locks itself too soon after use to ${about ? `restart ${about}` : 'take the next step'} safely. This scheduled run carries on by itself as soon as HyperProx is locked, by ${torontoClock(until)}` : this.holdWords(hold, about), plan: { ...job.plan, hold } })
    if (!held) return
    await this.store.audit('updates.job.held', jobId, { why: kind, until: hold.until, ...auditBy('HyperProx') })
    this.log(`job ${jobId} waits: ${kind}`)
  }

  /** A scheduled run's window: the policy's hours from when it began. Null for a run a person started. */
  protected scheduleEnd(job: JobRecord): number | null {
    if (job.trigger !== 'schedule' || job.plan.reboots) return null
    const from = job.plan.runStartedAt ? Date.parse(job.plan.runStartedAt) : job.startedAt.getTime()
    return from + this.deps.loadPolicy().policy.schedule.windowHours * 3_600_000
  }

  protected holdWords(h: UpdatesHold, about = ''): string {
    if (h.kind === 'restart') return 'HyperProx restarted during this run. It carries on by itself in a moment'
    const left = Date.parse(h.until) - this.exec.now()
    const limit = left > 12 * 3_600_000 ? 'within a day' : `by ${torontoClock(Date.parse(h.until))}`
    if (h.kind === 'lock-soon') return `HyperProx is about to lock itself, too soon to ${about ? `restart ${about}` : 'take the next step'} and check it is back. This run carries on by itself once HyperProx is used again ${limit}`
    return `HyperProx is locked, so this run is waiting. It carries on by itself when somebody signs in ${limit}`
  }

  /** What the running job waits for, on the job itself so a reload shows it; null when it goes on. */
  protected async waiting(jobId: string, words: string | null): Promise<void> {
    if (this.cancelRequested.has(jobId)) return   // "Cancelling" stays on screen
    const cur = (await this.store.getJob(jobId))?.pauseReason ?? null
    const next = words ? `${WAITING_PREFIX}${words}` : null
    if (cur === next || (!words && !cur?.startsWith(WAITING_PREFIX))) return
    await this.transition(jobId, ['running'], { pauseReason: next })
  }

  /** Sleep, but end early when Cancel is pressed or HyperProx locks. */
  private async nap(jobId: string, ms: number): Promise<void> {
    const end = this.exec.now() + ms
    while (this.exec.now() < end && !this.stopWaiting(jobId)) await this.exec.sleep(Math.min(this.timing.waitSliceMs ?? DEFAULT_TIMING.waitSliceMs!, end - this.exec.now()))
  }
  protected stopWaiting(jobId: string): boolean { return this.cancelRequested.has(jobId) || this.locked() }

  /** How a gate that waits (Ceph warnings that pass by themselves, HA leaving maintenance) does so for a job. */
  protected gateWait(jobId: string, maxMs: number) {
    const until = this.exec.now() + maxMs
    return {
      now: () => this.exec.now(), sleep: (ms: number) => this.nap(jobId, ms), stop: () => this.stopWaiting(jobId), maxMs, everyMs: this.timing.transientPollMs ?? 30_000,
      log: async (l: string, end = until) => { this.log(l); await this.waiting(jobId, `${l.replace(/^waiting for /, '')}; gives up at ${torontoClock(end)}`) },
    }
  }

  /**
   * Wait out viewers. Re-checks every streamRecheckMs until window_hours from the
   * run's start; then the reboot is skipped and left pending — never forced.
   */
  private async waitForQuiet(jobId: string, step: StepRecord, policy: Policy, log: LineSink): Promise<GateResult> {
    // An automatic reboot run waits within its own window, as its settings say ("only when nobody is watching").
    const rr = await this.rebootRunOf(jobId)
    const windowEnd = await this.lastRebootStart(jobId, policy)
    const pol = rr ? { ...policy, plexBlocksReboots: rr.quiet || policy.plexBlocksReboots } : policy
    const every = rr ? (this.timing.rebootStreamRecheckMs ?? DEFAULT_TIMING.rebootStreamRecheckMs!) : this.timing.streamRecheckMs
    const slice = this.timing.waitSliceMs ?? DEFAULT_TIMING.waitSliceMs!
    let shown = false
    try {
      for (;;) {
        // Locked, the media server cannot be asked: that is not "somebody is watching", so it is not waited out as such.
        this.mustBeOpen()
        const g = await streamGate(this.exec, pol)
        if (g.ok) return g
        if (this.viewersOverruled.has(step.id)) { log(`not waiting for viewers (${g.reason}): an admin chose to restart ${step.target} anyway`); return { ok: true, reason: 'restarted anyway' } }
        const c = await this.playbackConcern(step)
        if (c.kind === 'no') { const said = `${g.reason}, but playback does not depend on ${step.target}, so it does not wait for them`; log(said); return { ok: true, reason: said } }
        const about = c.kind === 'yes' ? c.why : `HyperProx cannot tell whether playback depends on it: ${c.why}`
        if (this.exec.now() + every > windowEnd) return { ok: false, reason: rr ? `${g.reason} until the reboot window closed` : `${g.reason} until the ${policy.schedule.windowHours} h window closed` }
        const next = this.exec.now() + every
        log(`${g.reason} — re-checking in ${Math.round(every / 60_000)} min (${about})`)
        // Live, not at the end of the step: the page shows what the step is really doing.
        shown = true
        await this.setStep(step, { output: `Waiting: ${g.reason}, next check ${torontoClock(next)}` }).catch(() => undefined)
        await this.setViewerWait(jobId, { target: step.target, viewers: g.viewers ?? null, why: about, canSkip: this.startedByHand(await this.mustGet(jobId)) })
        await this.waiting(jobId, `${g.reason}, so ${step.target} is not restarted yet (${about}). Next check ${torontoClock(next)}; it gives up at ${torontoClock(windowEnd)}`)
        while (this.exec.now() < next && !this.viewersOverruled.has(step.id)) {
          if (this.cancelRequested.has(jobId)) return { ok: false, reason: 'cancelled while waiting for streams to end' }
          this.mustBeOpen()
          await this.exec.sleep(Math.min(slice, next - this.exec.now()))
        }
        if (this.cancelRequested.has(jobId)) return { ok: false, reason: 'cancelled while waiting for streams to end' }
      }
    } finally {
      if (shown) { await this.setStep(step, { output: null }).catch(() => undefined); await this.setViewerWait(jobId, null).catch(() => undefined); await this.waiting(jobId, null).catch(() => undefined) }
    }
  }

  /** An automatic or rolling restart run whose window is over: nothing more is restarted. */
  protected async rebootWindowOver(jobId: string): Promise<boolean> {
    const rr = await this.rebootRunOf(jobId)
    return !!rr && this.exec.now() >= Date.parse(rr.windowEnd)
  }

  /** When this run may no longer begin a restart: the reboot window's end, or the schedule's hours from its start. */
  private async lastRebootStart(jobId: string, policy: Policy): Promise<number> {
    const rr = await this.rebootRunOf(jobId)
    return rr ? Date.parse(rr.windowEnd) : (this.runStartedAt.get(jobId) ?? this.exec.now()) + policy.schedule.windowHours * 3_600_000
  }

  /**
   * A locked run only: the nodes' gate refuses a restart while any node has been up for less than 30 minutes, so the second
   * node of a rolling restart waits here for that instead of being refused, which would stop the run. Nothing is set yet.
   */
  private async waitForRebootGap(jobId: string, step: StepRecord, policy: Policy, log: LineSink): Promise<GateResult> {
    if (!this.gated || !this.exec.nodeUptimes) return { ok: true, reason: 'no wait needed' }
    const end = await this.lastRebootStart(jobId, policy)
    let fails = 0
    try {
      for (;;) {
        let up: Record<string, number>
        try { up = await this.exec.nodeUptimes(); fails = 0 }
        catch (e: any) {
          if (++fails >= 3) return { ok: false, reason: `how long the nodes have been up could not be read (${e?.message ?? e})` }
          await this.nap(jobId, this.timing.pollMs); continue
        }
        const young = Object.entries(up).filter(([, s]) => s * 1000 < GATE_REBOOT_GAP_MS)
        if (!young.length) return { ok: true, reason: 'every node has been up for 30 minutes' }
        const names = young.map(([n]) => n).sort().join(', ')
        // A little over, so the node's own clock agrees.
        const next = this.exec.now() + Math.max(...young.map(([, s]) => GATE_REBOOT_GAP_MS - s * 1000)) + 60_000
        if (next > end) return { ok: false, reason: `${names} restarted less than 30 minutes ago, and the 30 minutes between two restarts end after the window` }
        log(`${names} restarted less than 30 minutes ago; ${step.target} waits until ${torontoClock(next)}`)
        await this.waiting(jobId, `30 minutes between two restarts (${names} came back a moment ago). ${step.target} is next at ${torontoClock(next)}`)
        await this.nap(jobId, next - this.exec.now())
        if (this.stopWaiting(jobId)) return { ok: false, reason: 'cancelled while waiting between two restarts' }
      }
    } finally { await this.waiting(jobId, null).catch(() => undefined) }
  }

  /** Whether restarting this step's machine would interrupt playback, read now. */
  private async playbackConcern(step: StepRecord, needs?: PlaybackNeeds): Promise<Concern> {
    try { return await (needs ?? await PlaybackNeeds.read(this.exec)).of(step.action === 'guest-reboot' ? { vmid: Number(step.target) } : { node: step.target }) }
    catch (e) { return { kind: 'unknown', why: e instanceof Error ? e.message : String(e) } }
  }

  protected async setViewerWait(jobId: string, v: UpdatesViewerWait | null): Promise<void> {
    const job = await this.store.getJob(jobId)
    if (job && (v || job.plan.viewerWait)) await this.store.updateJob(jobId, { plan: { ...job.plan, viewerWait: v } })
  }

  /**
   * "Restart now anyway": the restart waiting for viewers stops waiting for them. Only that wait: backups, quorum, Ceph, HA
   * and every other check still come first. `target` is what the person saw waiting, so a click never lands on another machine.
   */
  async restartAnyway(id: string, target: string, actor?: string): Promise<JobRecord> {
    const job = await this.mustGet(id)
    if (!this.startedByHand(job)) throw new JobStateError('This run started on its own, so it keeps waiting until nobody is watching.')
    const step = (await this.store.getSteps(id)).find(s => s.status === 'running' && s.target === target)
    if (job.status !== 'running' || !this.live.has(id) || this.cancelRequested.has(id) || !step || job.plan.viewerWait?.target !== target) {
      throw new JobStateError(`${target} is not waiting for viewers any more.`)
    }
    await this.store.audit('updates.job.restart-anyway', id, { target, viewers: job.plan.viewerWait.viewers, ...auditBy(actor) })
    this.viewersOverruled.add(step.id)
    return job
  }

  /**
   * The machine whose steps come next. One whose restart people watching hold back goes after the ones that need not wait.
   * Ceph steps and HyperProx's own machine keep their place, a machine's own steps keep their order, and when it cannot be
   * told who has to wait nothing moves.
   */
  protected async nextStep(left: StepRecord[], last: string | null, policy: Policy, quiet: boolean): Promise<StepRecord> {
    const head = left[0]
    const movable = (s: StepRecord) => MOVABLE_ACTIONS.includes(s.action)
    if (!movable(head) || head.status !== 'pending' || left.some(s => s.status === 'failed')) return head
    const until = left.findIndex(s => !movable(s))
    const block = (until < 0 ? left : left.slice(0, until)).filter(s => s.status === 'pending')
    const begun = block.find(s => s.target === last)
    if (begun) return begun   // a machine that was begun is finished first
    const restarts = (t: string) => block.find(s => s.target === t && (s.action === 'guest-reboot' || (s.action === 'node-reboot' && detailKey(s) !== DETAIL.rebootManual)))
    const targets = [...new Set(block.map(s => s.target))]
    if (targets.length < 2 || !restarts(head.target)) return head
    // Also with nobody watching yet: somebody may start while an earlier machine is still busy.
    const g = await streamGate(this.exec, quiet ? { ...policy, plexBlocksReboots: true } : policy)
    if (g.ok && g.viewers !== 0) return head   // viewers hold nothing back here
    const needs = await PlaybackNeeds.read(this.exec)
    for (const t of targets) {
      const r = restarts(t)
      if (r && (await this.playbackConcern(r, needs)).kind !== 'no') continue
      if (t !== head.target) this.log(`${t} goes before ${head.target}, which viewers can hold back`)
      return block.find(s => s.target === t)!
    }
    return head
  }

  /** Wait out what Proxmox is doing, looked at every few minutes, until no restart may begin any more. Not being able to tell counts as busy. */
  protected async waitForTasks(jobId: string, step: StepRecord, policy: Policy, log: LineSink, busy: () => Promise<string | null>): Promise<GateResult> {
    const end = await this.lastRebootStart(jobId, policy)
    let shown = false
    try {
      for (;;) {
        this.mustBeOpen()
        const b = await busy()
        if (!b) return { ok: true, reason: 'no Proxmox task is running' }
        const next = this.exec.now() + this.timing.streamRecheckMs
        if (next > end) return { ok: false, reason: `${b} until no restart may begin any more` }
        log(`${b}; ${step.target} waits, next look ${torontoClock(next)}`)
        shown = true
        await this.waiting(jobId, `a Proxmox task to finish: ${b}, so ${step.target} is not restarted yet. Next look ${torontoClock(next)}; it gives up at ${torontoClock(end)}`)
        await this.nap(jobId, next - this.exec.now())
        if (this.cancelRequested.has(jobId)) return { ok: false, reason: 'cancelled while waiting for a Proxmox task to finish' }
      }
    } finally { if (shown) await this.waiting(jobId, null).catch(() => undefined) }
  }

  /** A task turned up at the last look before a restart, so everything is asked again: after a pause, and only while a restart may still begin. Else why not. */
  protected async taskAgain(jobId: string, step: StepRecord, policy: Policy, log: LineSink, busy: string): Promise<string | null> {
    if (this.exec.now() + this.timing.pollMs > await this.lastRebootStart(jobId, policy)) return `${busy} until no restart may begin any more`
    log(`${busy}; ${step.target} waits again`)
    await this.nap(jobId, this.timing.pollMs)
    if (this.cancelRequested.has(jobId)) return 'cancelled while waiting for a Proxmox task to finish'
    this.mustBeOpen()
    return null
  }

  /**
   * Right before a restart begins: would it interrupt somebody now? The gates since the wait can take minutes, and HA may have
   * moved Plex here in them. True: go back and wait again.
   */
  protected async viewersAgain(jobId: string, step: StepRecord, policy: Policy, log: LineSink): Promise<boolean> {
    if (this.viewersOverruled.has(step.id)) return false
    const quiet = !!(await this.rebootRunOf(jobId))?.quiet
    const g = await streamGate(this.exec, { ...policy, plexBlocksReboots: quiet || policy.plexBlocksReboots })
    if (g.ok || (await this.playbackConcern(step)).kind === 'no') return false
    log(`${g.reason}, and a restart of ${step.target} would interrupt them now: waiting again`)
    return true
  }

  /**
   * Before any restart, in every kind of run: no Proxmox task running, nobody watching, and (a locked run, `gap`) 30 minutes since the
   * node before. Each wait can be hours, so it is clear only when no task began during the others.
   */
  protected async waitUntilClear(jobId: string, step: StepRecord, policy: Policy, log: LineSink, busy: () => Promise<string | null>, gap = false): Promise<GateResult> {
    for (;;) {
      if (gap) { const g = await this.waitForRebootGap(jobId, step, policy, log); if (!g.ok) return g }
      const b = await this.waitForTasks(jobId, step, policy, log, busy)
      if (!b.ok) return b
      const q = await this.waitForQuiet(jobId, step, policy, log)
      if (!q.ok || this.cancelRequested.has(jobId) || !await busy()) return q
    }
  }
}
