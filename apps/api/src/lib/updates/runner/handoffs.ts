

import type { LineSink } from '../executor'
import { SAFETY_SKIP } from '../ceph-checks'
import type { Policy } from '../policy'
import { detailKey, DETAIL } from '../planner'
import { nodePolicyRefusal, rebootQuorumGate } from '../reboots'
import {
  APT_RUNNING_SCRIPT, handoffNodeOf, handoffTag, handoffLeft, handoffUnit, readHandoff, readHandoffFlags, selfGuestScript, selfNodeRebootScript,
  startHandoff,
} from '../handoff'
import { registerLongJob, endLongJob } from '../../long-jobs'
import { CANCELLING_SELF_REASON, type StepRecord } from '../store'
import { auditBy } from '../../http/request-actor'
import { alertReason } from '../alert-words'
import { JobStateError, torontoClock, DEFAULT_TIMING, type Outcome, BACKUP_RUNNING, reportSeverity } from './shared'
import { RunnerReboots } from './node-reboot'

/** The step that touches HyperProx's own machine: it runs on the node, outside the API, and is collected here. */
export abstract class RunnerHandoffs extends RunnerReboots {
  /**
   * The script on HyperProx's own machine that a run stopped waiting for: is it over now? Only its result, or its unit gone
   * with no apt or dpkg left in the container, counts as over; not being able to ask does not. Until then a busy marker
   * keeps deploys out and no run starts. Returns what is still going on, in words, or null.
   */
  async checkUnended(): Promise<string | null> {
    if (this.remote || this.unendedJob === null) return null
    const job = this.unendedJob ? await this.store.getJob(this.unendedJob) : (await this.store.listJobs(20)).find(j => j.plan?.unended) ?? null
    const u = job?.plan?.unended
    if (!job || !u) { this.unendedJob = null; return null }
    this.unendedJob = job.id
    const marker = `own-update-${job.id}`
    const words = `HyperProx's own update from ${torontoClock(Date.parse(u.since))} may still be running on ${u.target}`
    try { registerLongJob({ id: marker, owner: 'updates', label: words, detached: true }) } catch { /* the job itself still says so */ }
    if (this.locked()) return words
    let over = false
    try { over = !!(await readHandoff(this.exec, u.node, job.id, u.stepId)) }
    catch (e: any) { over = /stopped without writing/.test(e?.message ?? '') }
    if (over && /^\d+$/.test(u.target)) over = await this.aptIn(u.target) === false
    if (!over) return words
    await this.store.updateJob(job.id, { plan: { ...job.plan, unended: null } })
    await this.store.audit('updates.handoff.ended', job.id, { target: u.target, ...auditBy('HyperProx') })
    endLongJob(marker)
    this.unendedJob = null
    return null
  }
  protected async refuseWhileUnended(): Promise<void> {
    const w = await this.checkUnended()
    if (w) throw new JobStateError(`${w}, so nothing else is started. HyperProx looks again by itself; the last run's report says what to check.`)
  }
  /** Is apt or dpkg at work in a guest? Null when it could not be asked. */
  private async aptIn(vmid: string): Promise<boolean | null> {
    try {
      const g = (await this.guestMap()).get(Number(vmid))
      if (!g) return null
      const r = await this.exec.guestExec(g, APT_RUNNING_SCRIPT, undefined, 30_000)
      return /HP_APT_RUNNING/.test(r.output) ? true : /HP_APT_IDLE/.test(r.output) ? false : null
    } catch { return null }
  }

  // --- HyperProx itself -----------------------------------------------------------------

  protected async selfStep(jobId: string, step: StepRecord, policy: Policy, log: LineSink): Promise<Outcome> {
    if (detailKey(step) === DETAIL.selfGuest) {
      const guest = (await this.guestMap()).get(Number(step.target))
      if (!guest) return { status: 'failed', reason: `guest ${step.target} not found` }
      // Tag first: a restart between the two finds the handoff instead of starting a second one.
      await this.setStep(step, { detail: `${step.detail} · ${handoffTag(guest.node)}`, startedAt: new Date(this.exec.now()) })
      await startHandoff(this.exec, guest.node, jobId, step.id, selfGuestScript(jobId, step.id, guest))
      log(`handoff started on ${guest.node}`)
      const out = await this.pollHandoff(jobId, step, guest.node)
      if (out.status === 'ok') await this.pruneSnapshots(guest)
      return out
    }
    if (detailKey(step) === DETAIL.selfReboot) {
      const node = step.target
      if (await this.rebootRunOf(jobId)) { const refusal = nodePolicyRefusal(policy, node); if (refusal) return { status: 'skipped', reason: refusal } }
      const forced = await this.forced(jobId, step)
      const gate = await this.rebootGate(node, policy)
      if ('stop' in gate) return gate.stop
      if (!forced && !this.rebootNeeded(gate.facts)) return { status: 'skipped', reason: 'no reboot needed' }
      const quiet = await this.waitUntilClear(jobId, step, policy, log, () => this.backupBusy(null, null))
      if (!quiet.ok) { this.rebootPending.add(node); return { status: 'skipped', reason: `${quiet.reason} — reboot pending` } }
      const again = await this.clusterGates(jobId, policy)
      if (!again.ok) return { status: 'failed', reason: `after waiting for viewers: ${again.reason}` }
      if (this.cancelRequested.has(jobId)) { this.rebootPending.add(node); return { status: 'skipped', reason: 'cancelled before the reboot started — reboot pending' } }
      const first = await this.rebootSafety(jobId, node, log)
      if (first.stop) return first.stop
      const peer = await this.peerOf(node)
      const ceph = await this.ceph(jobId)
      // Read again right before the handoff sets anything: the wait for viewers can be hours.
      const fresh = await this.rebootGate(node, policy)
      if ('stop' in fresh) return fresh.stop
      // Automatic reboots: quorum kept, no maintenance where guests cannot move, and what runs here now is written
      // into the job first, so the check after the reboot can run in a HyperProx that restarted meanwhile.
      const rr = await this.rebootRunOf(jobId)
      let maintenance = true
      if (rr) {
        const q = rebootQuorumGate(await this.exec.clusterStatus(), node)
        if (!q.ok) return { status: 'failed', reason: `${q.reason}; ${node} was not rebooted` }
        log(q.reason)
        const stuck = await this.immovableOn(node)
        if (stuck.length) {
          const sp = await this.inPlaceGate()
          if (!sp.ok) return { status: 'failed', reason: `guests on ${node} cannot move (${stuck.join('; ')}) and ${sp.reason}; nothing was changed` }
          maintenance = false; log(`guests that cannot move: ${stuck.join('; ')} — no HA maintenance; HA restarts them on ${node} when it is back (${sp.reason})`)
        }
        await this.noteReboot(jobId, node, { kernelBefore: fresh.facts.runningKernel, inPlace: !maintenance, before: await this.snapshotRunning(node) })
      }
      if (await this.viewersAgain(jobId, step, policy, log)) return this.selfStep(jobId, step, policy, log)
      const busyNow = await this.backupBusy(null, null)
      if (busyNow) { this.rebootPending.add(node); return { status: 'skipped', reason: `${BACKUP_RUNNING} (${busyNow}) — reboot pending` } }
      // From here the script acts: how long the node is away, and how long the run may wait for it, count from now.
      await this.setStep(step, { detail: `${step.detail} · ${handoffTag(peer)}`, startedAt: new Date(this.exec.now()) })
      await startHandoff(this.exec, peer, jobId, step.id, selfNodeRebootScript(jobId, step.id, node, { ceph, osds: first.osds, waitMinutes: Math.round(this.timing.nodeReturnMs / 60_000), maintenance, quorum: rr ? 'votes' : 'plain' }))
      log(`handoff started on ${peer}; HyperProx may go away while ${node} reboots`)
      const out = await this.pollHandoff(jobId, step, peer)
      if (out.status === 'ok') this.rebootPending.delete(node)
      if (out.status === 'ok' && rr) return this.afterSelfReboot(jobId, step, policy, log, out)
      return out.status === 'failed' ? { ...out, fatal: true } : out
    }
    return { status: 'failed', reason: `unknown self step "${step.detail}"` }
  }

  private async pollHandoff(jobId: string, step: StepRecord, node: string): Promise<Outcome> {
    // Not heard from for handoffMaxMs: it is given up. One that answers "still running" is followed much longer, and when
    // that ends too the run ends, but nothing says that the script has (handoffHung).
    const began = this.exec.now()
    const hungAt = Math.max((step.startedAt ? new Date(step.startedAt).getTime() : began) + (this.timing.handoffHungMs ?? DEFAULT_TIMING.handoffHungMs!), began + this.timing.handoffMaxMs)
    let heard = began
    while (this.exec.now() - heard < this.timing.handoffMaxMs) {
      // Locked, its result cannot be read. The script goes on without HyperProx; the result is collected after sign-in.
      this.mustBeOpen(true)
      try {
        const r = await readHandoff(this.exec, node, jobId, step.id)
        heard = this.exec.now()
        if (!r && heard >= hungAt) return await this.handoffHung(jobId, step, node)
        if (!r && heard - began > this.timing.handoffMaxMs) await this.waiting(jobId, `HyperProx's own update to finish: its script on ${node} is still running after ${Math.round((heard - began) / 60_000)} minutes`)
        if (r && detailKey(step) === DETAIL.selfReboot) await this.noteFlags(jobId, step.target, handoffLeft(r))
        if (r && !r.ok && r.message.startsWith(SAFETY_SKIP)) {
          // The script's own check right before the reboot said no: nothing rebooted, flags cleared.
          this.rebootPending.add(step.target)
          return { status: 'skipped', reason: r.message }
        }
        if (r) return r.ok ? { status: 'ok', output: r.message } : { status: 'failed', reason: r.message }
      } catch (e: any) {
        if (/stopped without writing/.test(e.message)) {
          if (detailKey(step) === DETAIL.selfReboot) await this.noteFlags(jobId, step.target, await readHandoffFlags(this.exec, node, jobId, step.id).catch(() => ({ maintenance: false, noout: false })))
          return { status: 'failed', reason: e.message }
        }
      }
      await this.exec.sleep(this.timing.handoffPollMs)
    }
    return { status: 'failed', reason: `no handoff result from ${node} within ${Math.round(this.timing.handoffMaxMs / 60_000)} min` }
  }

  /** Its script still runs after hours. What is known is said, what to look at too, and it stays guarded (checkUnended). */
  private async handoffHung(jobId: string, step: StepRecord, node: string): Promise<Outcome> {
    const own = detailKey(step) === DETAIL.selfGuest
    const apt = own ? await this.aptIn(step.target) : null
    if (!own) await this.noteFlags(jobId, step.target, await readHandoffFlags(this.exec, node, jobId, step.id).catch(() => ({ maintenance: false, noout: false })))
    const since = new Date(step.startedAt ?? this.exec.now()).toISOString()
    const { plan } = await this.mustGet(jobId)
    await this.store.updateJob(jobId, { plan: { ...plan, unended: { node, stepId: step.id, target: step.target, since } } })
    this.unendedJob = jobId
    await this.checkUnended()
    const unit = handoffUnit(jobId, step.id)
    const hours = Math.max(1, Math.round((this.exec.now() - Date.parse(since)) / 3_600_000))
    const look = own
      ? `${apt === true ? 'apt or dpkg is still at work in it' : apt === false ? 'No apt or dpkg is at work in it now, so the script itself may hang' : 'Whether apt is still at work in it could not be asked'}. Look in the container with \`ps aux | grep -E "apt|dpkg"\`, and at \`systemctl status ${unit}\` on ${node}. Do not restart the container while dpkg works; when nothing does, stop that unit and run \`dpkg --configure -a\` in the container`
      : `Look at ${step.target} itself (is it up, HA maintenance, Ceph noout) and at \`systemctl status ${unit}\` on ${node}, which could still restart it; stop that unit if it hangs`
    return { status: 'failed', reason: `HyperProx's own ${own ? 'update' : 'node restart'} on ${step.target} was still running after ${hours} hours, so the run stopped waiting. It is NOT known to have finished. ${look}. No other run and no deploy starts until it has ended` }
  }

  /**
   * Automatic reboots, after HyperProx's own node is back: its kernel, roughly how long it was away (from the step's
   * start to the handoff's result), and the guests that were running on it, checked back.
   */
  private async afterSelfReboot(jobId: string, step: StepRecord, policy: Policy, log: LineSink, out: Outcome): Promise<Outcome> {
    const node = step.target
    const rr = await this.rebootRunOf(jobId)
    const after = await this.nodeFacts(node).catch(() => null)
    const t0 = step.startedAt ? new Date(step.startedAt).getTime() : null
    await this.noteReboot(jobId, node, { kernelAfter: after?.runningKernel ?? null, downSeconds: t0 ? Math.round((this.exec.now() - t0) / 1000) : null })
    const g = await this.guestsBack(jobId, node, rr?.results[node]?.before ?? [], policy, log)
    const said = `${out.output ?? ''}\nkernel ${after?.runningKernel ?? 'unknown'}; ${g.reason}`.trim()
    return g.ok ? { status: 'ok', output: said } : { status: 'failed', reason: g.reason, output: out.output }
  }

  protected async collectHandoff(jobId: string, step: StepRecord): Promise<Outcome> {
    const node = handoffNodeOf(step.detail)!
    const polled = await this.pollHandoff(jobId, step, node)
    const load = this.deps.loadPolicy()
    const out = polled.status === 'ok' && detailKey(step) === DETAIL.selfReboot && await this.rebootRunOf(jobId)
      ? await this.afterSelfReboot(jobId, step, load.policy, () => {}, polled)
      : polled
    const fatal = out.status === 'failed' && detailKey(step) === DETAIL.selfReboot
    await this.setStep(step, {
      status: out.status, reason: out.status === 'ok' ? null : (out.reason ?? null), output: out.output ?? out.reason ?? null,
      endedAt: new Date(this.exec.now()),
    })
    if (out.status === 'ok' && detailKey(step) === DETAIL.selfReboot) this.rebootPending.delete(step.target)
    if (out.status === 'ok' && detailKey(step) === DETAIL.selfGuest) {
      const guest = (await this.guestMap()).get(Number(step.target))
      if (guest) await this.pruneSnapshots(guest)
    }
    return out.status === 'failed' ? { ...out, fatal } : out
  }

  protected async pause(jobId: string, reason: string): Promise<void> {
    // Cancel was pressed: whatever stopped the run now, it ends cancelled (its steps keep what happened), never paused.
    if (this.cancelRequested.has(jobId)) return this.cancelNow(jobId)
    // An automatic reboot run never waits half-done for a person: it stops, safe, and says what to do.
    if (await this.rebootRunOf(jobId).catch(() => null)) { await this.finish(jobId, 'failed', reason, undefined, ['running']); return }
    const paused = await this.transition(jobId, ['running'], { status: 'paused', pauseReason: reason })
    if (!paused) return
    await this.store.audit('updates.job.paused', jobId, { reason })
    try { this.deps.onJobPaused?.(paused) } catch (e: any) { this.deps.log?.(`[updates] after-pause hook: ${e?.message ?? e}`, 'warn') }
    const steps = await this.store.getSteps(jobId)
    // One message per pause: the same reason on the same job is not announced again.
    if (this.pausedTold.get(jobId) === reason) return
    this.pausedTold.set(jobId, reason)
    await this.announce({
      type: 'updates.job.paused', severity: reportSeverity('paused', steps), title: 'Updates paused',
      lines: [paused.trigger === 'schedule' ? `The automatic run stopped half-way: ${alertReason(reason)}.` : `${reason.replace(/\.$/, '')}.`, 'Resume or cancel it on the Updates page.'],
    }, jobId)
  }

  protected async cancelNow(jobId: string): Promise<void> {
    // Never let go while HyperProx's own machine is still being updated or restarted. (Throws Held when it locks meanwhile.)
    const out = await this.handoffOut(jobId)
    if (out && !(this.locked() && detailKey(out) === DETAIL.selfReboot && out.startedAt && this.exec.now() - new Date(out.startedAt).getTime() >= (this.timing.holdRebootMaxMs ?? DEFAULT_TIMING.holdRebootMaxMs!))) {
      await this.transition(jobId, ['running'], { pauseReason: CANCELLING_SELF_REASON })
      const got = await this.collectHandoff(jobId, out)
      // How its own update ended is part of how the run ended.
      if (got.status === 'failed') return void await this.finish(jobId, 'cancelled', `Cancelled. ${got.reason}`)
    }
    await this.finish(jobId, 'cancelled', 'Cancelled')
  }
}
