

import type { UpdatesHold } from '@hyperprox/types'
import { SAFETY_SKIP } from '../ceph-checks'
import { detailKey, DETAIL } from '../planner'
import { CEPH_NOOUT_UNSET, haMaintenance } from '../commands'
import { handoffNodeOf, readHandoff } from '../handoff'
import { CANCELLING_REASON, CANCELLING_SELF_REASON, isCancelling, TERMINAL, type JobRecord, type StepRecord } from '../store'
import { auditBy } from '../../http/request-actor'
import { deployRunning, isUpdatingItself } from '../../maintenance'
import { taskNamedIn } from '../../pve/tasks'
import { PolicyRequiredError, JobStateError, torontoClock, DEFAULT_TIMING, Held, SAFE_TO_REPEAT, GUEST_ACTIONS, AFTER_GUEST_FAILURE, retryable, sentence, STALE_NOOUT } from './shared'
import { RunnerPlanning } from './planning'

/** Ends the words of a run that waits for a Proxmox task, and tells them from those of one that waits for a sign-in. */
const WHEN_FINISHED = 'This run carries on by itself when it has finished'
const INTERRUPTED = 'interrupted by a HyperProx restart'

/** Something a person should look at before the run is let go: a step that failed or was cut off, a guest or Ceph only partly done, a rollback. */
function leftHalfDone(job: JobRecord, steps: StepRecord[]): boolean {
  if (steps.some(s => s.status === 'running' || (s.status === 'failed' && s.action !== 'kernel-cleanup') || s.reason?.startsWith('rolled back to'))) return true
  if (Object.values(job.plan.osdsDone ?? {}).some(ids => ids.length)) return true
  // A guest's steps belong together, and so do Ceph's on all nodes.
  const unit = (s: StepRecord) => (s.action === 'ceph' ? 'ceph' : GUEST_ACTIONS.includes(s.action) ? s.target : null)
  const begun = new Set(steps.filter(s => s.status === 'ok').map(unit))
  return steps.some(s => s.status === 'pending' && unit(s) !== null && begun.has(unit(s)))
}

/** Carrying on or cleaning up: after a restart of HyperProx, after a lock, after a pause, on Cancel, and rolling a guest back. */
export abstract class RunnerRecovery extends RunnerPlanning {
  async resume(id: string, actor?: string): Promise<JobRecord> {
    this.refuseDuringDeploy('continue')
    await this.refuseWhileUnended()
    const asked = await this.mustGet(id)
    this.deps.checkJob?.(asked)
    const load = this.deps.loadPolicy()
    if (!load.loaded) throw new PolicyRequiredError(load.error)
    // Claim the job first: of two Resumes racing, exactly one gets past this line.
    const next = await this.transition(id, ['paused'], { status: 'running', pauseReason: null, plan: { ...asked.plan, hold: null, ...this.startedBy(actor) } })
    if (!next) throw new JobStateError(`Job ${id} is ${(await this.mustGet(id)).status}, not paused`)
    this.cancelRequested.delete(id)
    // Resume retries what failed. Every step is written to be safe to run twice.
    for (const s of await this.store.getSteps(id)) {
      const retry = s.status === 'failed' || (s.status === 'skipped' && retryable(s.reason))
      if (retry) await this.setStep(s, { status: 'pending', reason: null })
    }
    await this.store.audit('updates.job.resume', id, { ...auditBy(actor) })
    if ((await this.nooutGate(id)).reason === STALE_NOOUT) await this.announceStaleNoout(id, 'when the run was resumed')
    this.drive(id, () => this.execute(id))
    return next
  }

  async cancel(id: string, actor?: string): Promise<JobRecord> {
    const job = await this.mustGet(id)
    if (TERMINAL.includes(job.status)) throw new JobStateError(`Job ${id} has already finished (${job.status})`)
    // HyperProx's own machine is being updated or restarted by the script outside the API, and nobody here follows it (a
    // restart, or a lock): the run keeps its lock and stays busy until that has really ended, and ends then (settleCancelled).
    if (!this.live.has(id) && ['running', 'paused'].includes(job.status) && await this.handoffOut(id)) {
      await this.store.audit('updates.job.cancel', id, { ...auditBy(actor), finishing: "HyperProx's own update" })
      const said = await this.transition(id, ['running', 'paused'], { status: 'running', pauseReason: CANCELLING_SELF_REASON, plan: { ...job.plan, hold: null } })
      await this.settleCancelled()
      return said ?? (await this.mustGet(id))
    }
    const busyStep = job.status === 'running' ? (await this.store.getSteps(id)).find(s => s.status === 'running') : undefined
    await this.store.audit('updates.job.cancel', id, { ...auditBy(actor), ...(busyStep ? { finishing: `${busyStep.action} on ${busyStep.target}` } : {}) })
    if (job.status !== 'running') {
      const done = await this.finish(id, 'cancelled', 'Cancelled before it ran further', undefined, ['planned', 'awaiting-confirm', 'paused'])
      if (done) return done
      // Lost a race: it was confirmed or resumed meanwhile, so it is running now.
    }
    const now = await this.mustGet(id)
    if (TERMINAL.includes(now.status)) return now
    // Nobody is driving it (HyperProx restarted under it and it was not taken up again yet): there is no step to wait
    // for, so it ends here. Until 0.12.1 such a run said "cancelling" for as long as HyperProx stayed locked.
    if (!this.live.has(id)) return (await this.finish(id, 'cancelled', 'Cancelled', undefined, ['running'])) ?? (await this.mustGet(id))
    // Stops after the step in progress; a half-run apt is worse than a finished one. The page is told at once
    // (pauseReason carries it, so a reload shows it too) and sees the job end as cancelled when the step is over.
    this.cancelRequested.add(id)
    return (await this.transition(id, ['running'], { pauseReason: await this.handoffOut(id) ? CANCELLING_SELF_REASON : CANCELLING_REASON })) ?? (await this.mustGet(id))
  }

  /**
   * End a run that was cancelled while the handoff was out, once that has ended. Its result can be read only while
   * HyperProx is unlocked, so until then the run stays as it is, holding its lock. Only a restart of the own node ends
   * without being read: its script gives up by itself well within the hour.
   */
  private async settleCancelled(): Promise<string | null> {
    const job = await this.store.activeJob()
    if (!job || job.status !== 'running' || !isCancelling(job.pauseReason) || this.live.has(job.id)) return null
    const out = await this.handoffOut(job.id)
    if (out && this.locked()) {
      const since = out.startedAt ? new Date(out.startedAt).getTime() : this.exec.now()
      if (detailKey(out) !== DETAIL.selfReboot || this.exec.now() - since < (this.timing.holdRebootMaxMs ?? DEFAULT_TIMING.holdRebootMaxMs!)) return null
    }
    this.cancelRequested.add(job.id)
    this.drive(job.id, async () => {
      try { await this.cancelNow(job.id) } catch (e) { if (e instanceof Held) return this.hold(job.id, e.kind); throw e }
    })
    return job.id
  }

  /**
   * Carry on an automatic reboot run that is still running but not driven here: HyperProx restarted while its own
   * node rebooted. Called by the reboot timer once HyperProx is unlocked (the node logins are in the vault).
   * Returns the job id it took up, or null.
   */
  async continueRebootRun(): Promise<string | null> {
    if (this.remote) return null
    const job = await this.store.activeJob()
    if (!job || job.status !== 'running' || !job.plan?.reboots || this.live.has(job.id) || isCancelling(job.pauseReason)) return null
    const gone = await this.starterGone(job)
    if (gone && !await this.handoffOut(job.id)) { await this.finish(job.id, 'failed', gone); return null }
    if (gone) for (const s of (await this.store.getSteps(job.id)).filter(x => x.status === 'pending')) await this.setStep(s, { status: 'skipped', reason: gone })
    this.log(`continuing automatic reboot run ${job.id} after a restart`)
    await this.store.audit('updates.reboots.continue', job.id, { ...auditBy('HyperProx, after its restart') })
    this.drive(job.id, () => this.execute(job.id, true))
    return job.id
  }

  /**
   * A run waiting for HyperProx to be unlocked must not hold the one-job lock for ever: past `maxMs` since its last
   * step moved, it is stopped (what it set is reported, Make safe offered). Returns the job id it stopped, or null.
   */
  async expireStrandedRebootRun(maxMs: number): Promise<string | null> {
    if (this.remote) return null
    const job = await this.store.activeJob()
    if (!job || job.status !== 'running' || !job.plan?.reboots || this.live.has(job.id) || isCancelling(job.pauseReason)) return null
    const steps = await this.store.getSteps(job.id)
    const last = Math.max(job.startedAt.getTime(), ...steps.flatMap(x => [x.startedAt, x.endedAt]).filter((d): d is Date => !!d).map(d => new Date(d).getTime()))
    if (this.exec.now() - last < maxMs) return null
    for (const s of steps.filter(x => x.status === 'running')) {
      await this.setStep(s, { status: 'failed', reason: 'HyperProx stayed locked after its restart, so the run could not finish its checks', endedAt: new Date(this.exec.now()) })
    }
    await this.finish(job.id, 'failed', `HyperProx stayed locked for ${Math.round(maxMs / 60_000)} minutes after its restart, so the rolling reboot could not finish its checks. Sign in, check the nodes, and use Make safe if it shows anything left on`)
    return job.id
  }

  /**
   * The one-tap fix after a rolling reboot stopped with something left on: HA maintenance off for the node the run
   * left in it, and Ceph noout off — but noout only when every OSD is up and in, since clearing it with an OSD down
   * lets Ceph start moving data. Never while an Updates job runs. Audited before anything changes.
   */
  async makeSafe(actor?: string): Promise<{ cleared: string[]; left: string[] }> {
    if (this.remote) throw new JobStateError('Make safe is for the home cluster.')
    const active = await this.store.activeJob()
    if (active) throw new JobStateError(`An Updates job is running (${active.id}); wait for it to finish.`)
    await this.refuseWhileUnended()
    const last = (await this.store.listJobs(20)).find(j => j.plan?.reboots)
    const left = last?.plan?.reboots?.leftOn
    if (!last || !left) throw new JobStateError('No rolling reboot left anything on.')
    const status = await this.exec.clusterStatus()
    // Only once the node is back and the cluster quorate: clearing either earlier lets guests or data move toward a sick node.
    if (!status.quorate) throw new JobStateError('The cluster is not quorate. Make safe waits until it is.')
    if (!status.nodes.find(n => n.name === left.node)?.online) throw new JobStateError(`${left.node} is not online. Make safe waits until it is back; until then HA maintenance and noout keep guests and data where they are.`)
    await this.store.audit('updates.reboots.make-safe', last.id, { node: left.node, maintenance: left.maintenance, noout: left.noout, ...auditBy(actor) })
    const peer = status.nodes.filter(n => n.online).map(n => n.name).sort((a, b) => (a === left.node ? 1 : b === left.node ? -1 : a.localeCompare(b)))[0]
    if (!peer) throw new JobStateError('No node is online to run the commands from.')
    const cleared: string[] = [], still: string[] = []
    const ha = await this.exec.haStatus().catch(() => null)
    if (left.maintenance && !ha) still.push(`HA maintenance on ${left.node} (its state could not be read)`)
    // Only what the run set and left on: maintenance or noout somebody else turned on is theirs.
    if (left.maintenance && ha?.maintenanceNodes.includes(left.node)) {
      const r = await this.exec.nodeExec(peer, haMaintenance(left.node, false), undefined, 120_000).catch((e: any) => ({ code: -1, output: String(e?.message ?? e), timedOut: false }))
      if (r.code === 0) cleared.push(`HA maintenance on ${left.node}`); else still.push(`HA maintenance on ${left.node} (the command failed)`)
    }
    const cephKnown = !left.noout ? false : await this.exec.cephPresent().then(v => v as boolean | null, () => null)
    if (cephKnown === null) still.push('Ceph noout (whether Ceph is present could not be read)')
    if (cephKnown) {
      let noout = false
      try { noout = await this.nooutSet() } catch { still.push('Ceph noout (its state could not be read)') }
      if (noout) {
        const h = await this.exec.cephHealth().catch(() => null)
        if (!h || h.numUpOsds < h.numOsds || h.numInOsds < h.numOsds) still.push(`Ceph noout: ${h ? `${h.numOsds - h.numUpOsds} OSD(s) still down` : 'Ceph health could not be read'}, so it stays on until every OSD is back`)
        else {
          const r = await this.exec.nodeExec(peer, CEPH_NOOUT_UNSET, undefined, 120_000).catch(() => ({ code: -1, output: '', timedOut: false }))
          if (r.code === 0) cleared.push('Ceph noout'); else still.push('Ceph noout (the command failed)')
        }
      }
    }
    if (!still.length) {
      const job = await this.store.getJob(last.id)
      if (job?.plan?.reboots) await this.store.updateJob(last.id, { plan: { ...job.plan, reboots: { ...job.plan.reboots, leftOn: null } } })
    }
    await this.store.audit('updates.reboots.made-safe', last.id, { cleared, left: still, ...auditBy(actor) })
    return { cleared, left: still }
  }

  /**
   * On API start, for a job that was running. Cut off between two steps, or while the handoff updates HyperProx's own
   * machine (the restart that is expected, and always the last step), it is held and carries on by itself: at once, or
   * after the next sign-in when HyperProx is locked (continueHeld). It pauses for a person only when a step was cut off
   * in a state nobody knows (apt in the middle of a package), or Ceph's noout was left on.
   */
  async recoverAfterRestart(): Promise<void> {
    await this.seedRebootPending()
    const job = await this.store.activeJob()
    if (!job || job.status !== 'running') return
    const steps = await this.store.getSteps(job.id)
    const cancelling = isCancelling(job.pauseReason)
    // Cancelled, but the handoff may still be busy with HyperProx's own machine: the run ends when that has.
    const endCancelled = async () => {
      if (await this.handoffOut(job.id)) await this.transition(job.id, ['running'], { pauseReason: CANCELLING_SELF_REASON })
      else await this.finish(job.id, 'cancelled', 'Cancelled')
    }
    const cutOff = (s: StepRecord) => this.setStep(s, { status: 'failed', reason: INTERRUPTED, endedAt: new Date(this.exec.now()) })
    if (job.plan?.reboots) {
      // An automatic reboot run: HyperProx's own node rebooting is the expected restart, and the run carries on by
      // itself (continueRebootRun, once unlocked). Anything else cut off mid-step stops it, safe and said.
      const stray = steps.filter(x => x.status === 'running' && !(x.action === 'self' && handoffNodeOf(x.detail)))
      for (const s of stray) await cutOff(s)
      if (stray.length) {
        await this.finish(job.id, 'failed', `HyperProx restarted in the middle of ${stray[0].action} on ${stray[0].target}`)
        return
      }
      if (cancelling) return endCancelled()
      if (job.pauseReason) await this.transition(job.id, ['running'], { pauseReason: null })
      this.log(`automatic reboot run ${job.id} carries on once HyperProx is unlocked`)
      return
    }
    // The plan is written to the job only once it was confirmed (or needs no confirmation): without one, or with the
    // checks before it unfinished, nothing was changed and nobody said yes to anything.
    const before = steps.filter(x => x.action === 'preflight' || x.action === 'refresh')
    if (!job.plan?.steps?.length || before.length === steps.length || before.some(x => x.status !== 'ok')) {
      await this.finish(job.id, 'failed', 'HyperProx restarted before the plan was ready — nothing was changed; start a new run')
      return
    }
    // Rolling a guest back is not a step: whether it finished is for a person to look at.
    let doubt = /^rolling /.test(job.pauseReason ?? '')
    for (const s of steps.filter(x => x.status === 'running')) {
      const at = handoffNodeOf(s.detail)
      if (s.action === 'self' && at) {
        // The handoff outlives the API: collect its result, never restart it. Not there yet (it is usually this very
        // upgrade that restarted HyperProx), or not readable while locked: the step stays, and the run collects it.
        try {
          const r = await readHandoff(this.exec, at, job.id, s.id)
          if (r) {
            const skipped = !r.ok && r.message.startsWith(SAFETY_SKIP)
            if (skipped) this.rebootPending.add(s.target)
            await this.setStep(s, { status: r.ok ? 'ok' : skipped ? 'skipped' : 'failed', reason: r.ok ? null : r.message, output: r.message, endedAt: new Date(this.exec.now()) })
            if (!r.ok && !skipped) doubt = true
          }
        } catch { /* collected when the run carries on */ }
        continue
      }
      // The handoff's node is written before the script starts, so without one nothing was started.
      if (s.action === 'self' || SAFE_TO_REPEAT.includes(s.action)) { await this.setStep(s, { status: 'pending', startedAt: null }); continue }
      // Anything else died with the API. Marked failed, so Resume retries it and a guest's failure still holds the node phase.
      await cutOff(s)
      doubt = true
    }
    if (cancelling) return endCancelled()
    let reason = 'HyperProx restarted mid-job — check the last step, then press Resume'
    let noout = false
    try { noout = await this.ceph(job.id) && await this.nooutSet() } catch { reason += '. Whether Ceph noout is set could not be read: check `ceph osd dump | grep flags` before resuming' }
    if (noout) reason = `HyperProx restarted mid-job, and ${STALE_NOOUT}; then check the last step and press Resume`
    if (!doubt && !noout) {
      // Safe: every gate (noout too) is asked again before the next step.
      await this.hold(job.id, this.locked() ? 'locked' : 'restart')
      return
    }
    await this.transition(job.id, ['running'], { status: 'paused', pauseReason: reason })
    if (noout) await this.announceStaleNoout(job.id, 'after HyperProx restarted in the middle of a run')
    this.log(`job ${job.id} paused after restart`)
  }

  /** The person behind a run must still be allowed to have it done. A scheduled run has nobody behind it. */
  private async starterGone(job: JobRecord): Promise<string | null> {
    const by = job.plan.startedBy
    if (!by || !this.deps.startedByChanged) return null
    const why = await this.deps.startedByChanged(by.email, Date.parse(by.at)).catch(() => 'could not be checked')
    return why ? `The run does not carry on by itself: ${by.email}, who started it, ${why}` : null
  }

  /** What Proxmox is doing with a machine the run still has to touch, in words, or null. */
  private async taskInTheWay(job: JobRecord): Promise<string | null> {
    const guests = await this.guestMap()
    for (const t of new Set((await this.store.getSteps(job.id)).filter(s => s.status === 'pending').map(s => s.target))) {
      const g = guests.get(Number(t))
      const busy = await this.taskBusy(g ? g.node : t, g ? g.vmid : null)
      if (busy) return busy
    }
    return null
  }

  /**
   * Take up a held run again, or stop one that has waited past its limit. Called every few seconds while HyperProx is up
   * (lib/updates/runtime.ts). Returns the job id it carried on with or stopped, or null.
   */
  async continueHeld(): Promise<string | null> {
    if (this.unendedJob !== null) await this.checkUnended()
    const settled = await this.settleCancelled()
    if (settled) return settled
    const job = await this.store.activeJob()
    const hold = job?.plan?.hold
    if (!job || job.status !== 'paused' || !hold || this.live.has(job.id)) return null
    const open = !this.locked()
    const handoff = await this.handoffOut(job.id)
    // Its own update is not over because time is: the run keeps its lock until the result can be read.
    if (handoff && !open) return null
    const late = this.exec.now() > Date.parse(hold.until)
    if (handoff && late) {
      for (const s of (await this.store.getSteps(job.id)).filter(x => x.status === 'pending')) await this.setStep(s, { status: 'skipped', reason: `not run: the run waited until ${torontoClock(Date.parse(hold.until))}, its limit` })
    }
    if (late && !handoff) {
      // What it waited for last, when that was Proxmox (below), not a sign-in.
      const said = job.pauseReason ?? ''
      const task = said.includes(WHEN_FINISHED) ? sentence(taskNamedIn(said.charAt(0).toLowerCase() + said.slice(1)) ?? 'what Proxmox was doing could not be read') : null
      const why = `${task ?? (hold.kind === 'restart' ? 'It could not carry on after HyperProx restarted' : hold.kind === 'lock-soon' ? 'There was never enough time before the idle lock' : 'HyperProx stayed locked')} until ${torontoClock(Date.parse(hold.until))}, so the run stopped. What was left is listed as not done; start a new run for it`
      return (await this.finish(job.id, 'failed', why, undefined, ['paused'])) ? job.id : null
    }
    if (!open) {
      // It has locked since: say that, not that it is about to.
      if (hold.kind !== 'locked') {
        const now: UpdatesHold = { ...hold, kind: 'locked' }
        await this.transition(job.id, ['paused'], { pauseReason: this.holdWords(now), plan: { ...job.plan, hold: now } })
      }
      return null
    }
    if (hold.kind === 'lock-soon') {
      const next = (await this.store.getSteps(job.id)).find(s => s.status === 'pending' && this.timeNeeded(s) > 0)
      try { if (next) this.mustHaveTime(next) } catch { return null }
    }
    if (isUpdatingItself() || deployRunning() === 'building') return null
    try { this.deps.checkJob?.(job) }
    catch (e: any) {
      await this.transition(job.id, ['paused'], { pauseReason: String(e?.message ?? e), plan: { ...job.plan, hold: null } })
      return null
    }
    const gone = await this.starterGone(job)
    if (gone && !handoff) {
      await this.transition(job.id, ['paused'], { pauseReason: `${gone}. An admin can press Resume or Cancel`, plan: { ...job.plan, hold: null } })
      return null
    }
    if (gone) for (const s of (await this.store.getSteps(job.id)).filter(x => x.status === 'pending')) await this.setStep(s, { status: 'skipped', reason: gone })
    if (!handoff) {
      const busy = await this.taskInTheWay(job).catch((e: any) => `the guest list could not be read (${e?.message ?? e})`)
      if (busy) {
        const said = `${sentence(busy)}. ${WHEN_FINISHED}, by ${torontoClock(Date.parse(hold.until))} at the latest`
        if (job.pauseReason !== said) await this.transition(job.id, ['paused'], { pauseReason: said })
        return null
      }
    }
    if (!await this.transition(job.id, ['paused'], { status: 'running', pauseReason: null, plan: { ...job.plan, hold: null } })) return null
    await this.store.audit('updates.job.continue', job.id, { after: hold.kind, ...auditBy('HyperProx, on its own') })
    this.log(`job ${job.id} carries on (${hold.kind})`)
    this.drive(job.id, () => this.execute(job.id, true))
    return job.id
  }

  /**
   * A scheduled run that paused, and whose own window is over, ends by itself as failed: left alone it would hold the one-job
   * lock, and with it every later scheduled run and restart window. The pause was announced already, so this is not. A run a
   * person started or resumed, and one with a step left half-done, still waits for a person. Returns the job id it ended, or null.
   */
  async expirePausedSchedule(): Promise<string | null> {
    const job = await this.store.activeJob()
    if (!job || job.status !== 'paused' || job.plan.hold || job.plan.startedBy || this.live.has(job.id)) return null
    const end = this.scheduleEnd(job)
    if (end === null || this.exec.now() < end || leftHalfDone(job, await this.store.getSteps(job.id))) return null
    const why = `${(job.pauseReason ?? 'It paused').replace(/\.$/, '')}. Nobody pressed Resume or Cancel before the run's own window ended at ${torontoClock(end)}, so it ended by itself`
    if (!await this.finish(job.id, 'failed', why, undefined, ['paused'], true)) return null
    await this.store.audit('updates.job.expired', job.id, { reason: why, ...auditBy('HyperProx') })
    return job.id
  }

  /**
   * Roll a guest back to the snapshot this job took, after one of its app steps failed. Only on a
   * person's request, only while the job is paused, and never for an HA-managed guest (HA owns its
   * state; the step's reason says how to do it by hand). The failed step is then marked skipped,
   * so Resume carries on with the rest of the run instead of updating the guest again.
   */
  async rollbackGuest(id: string, target: string, actor?: string): Promise<JobRecord> {
    const job = await this.mustGet(id)
    this.deps.checkJob?.(job)
    if (job.status !== 'paused') throw new JobStateError(`Job ${id} is ${job.status}; a rollback is offered only while it is paused`)
    const steps = await this.store.getSteps(id)
    const failed = steps.find(s => s.target === target && (s.action === 'app' || s.action === 'app-config') && s.status === 'failed')
    if (!failed) throw new JobStateError(`No failed app step for ${target} in job ${id}`)
    const snap = await this.snapshotOf(id, target)
    if (!snap) throw new JobStateError(`Job ${id} took no snapshot of ${target}; roll it back by hand as the step describes`)
    const guest = (await this.guestMap()).get(Number(target))
    if (!guest) throw new JobStateError(`No guest ${target}`)
    const sid = `${guest.type === 'lxc' ? 'ct' : 'vm'}:${guest.vmid}`
    if ((await this.exec.haResources()).includes(sid)) {
      throw new JobStateError(`${target} is HA-managed, so HyperProx will not roll it back: run \`ha-manager set ${sid} --state stopped\`, roll back to ${snap} in Proxmox, then \`ha-manager set ${sid} --state started\``)
    }
    this.refuseDuringDeploy('continue')
    const claimed = await this.transition(id, ['paused'], { status: 'running', pauseReason: `rolling ${target} back to ${snap}`, plan: { ...job.plan, hold: null } })
    if (!claimed) throw new JobStateError(`Job ${id} is no longer paused`)
    await this.store.audit('updates.app.rollback', id, { target, snapshot: snap, ...auditBy(actor) })
    this.drive(id, async () => {
      try {
        await this.exec.rollbackSnapshot(guest, snap)
        await this.setStep(failed, { status: 'skipped', reason: `rolled back to ${snap} by ${actor ?? 'an admin'}: everything this run did to ${target} is undone` })
        for (const s of steps.filter(x => x.target === target && x.status === 'skipped' && x.reason === AFTER_GUEST_FAILURE)) {
          await this.setStep(s, { reason: `not run: ${target} was rolled back to ${snap}` })
        }
        await this.transition(id, ['running'], { status: 'paused', pauseReason: `${target} was rolled back to ${snap}. Press Resume to continue the run, or Cancel.` })
      } catch (e: any) {
        await this.transition(id, ['running'], { status: 'paused', pauseReason: `Rolling ${target} back to ${snap} failed: ${e.message}. Check the guest in Proxmox.` })
      }
    })
    return claimed
  }

  private async seedRebootPending(): Promise<void> {
    const last = (await this.store.listJobs(10)).find(j => TERMINAL.includes(j.status) && j.trigger !== 'dry-run' && j.report)
    for (const n of last?.report?.rebootsPending ?? []) this.rebootPending.add(n)
  }
}
