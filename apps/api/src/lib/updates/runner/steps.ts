

import type { UpdatesStepAction } from '@hyperprox/types'
import type { LineSink } from '../executor'
import { type Policy, guestPolicy, nodePolicy } from '../policy'
import { detailKey, DETAIL } from '../planner'
import { quorumGate, holdsPinGate, freeSpaceGate, unknownPolicyNodes, quorumHaGates, type GateResult } from '../gates'
import { hasIgnoreTag } from '../../guest-guard'
import { LOOK_INSIDE_WORDS, lookInsideList, lookInsideReason } from '../look-inside'
import { packagesOf, DEPENDS_ON } from '../targets'
import { handoffNodeOf } from '../handoff'
import type { StepRecord } from '../store'
import { torontoClock, type Outcome, Held, GUEST_ACTIONS, GATED_LEFT, AFTER_ITEM_FAILURE, BACKUP_RUNNING, WINDOW_CLOSED } from './shared'
import { Items } from './items'
import { RunnerHandoffs } from './handoffs'

const isGuestStep = (s: StepRecord) => GUEST_ACTIONS.includes(s.action)
/** Node steps whose failure, in a run of chosen targets, stops only their own item and the items that wait for it. */
const ISOLATED_NODE_ACTIONS: UpdatesStepAction[] = ['node-upgrade', 'node-packages', 'kernel-cleanup']

/** Working through a plan, one step after the other. */
export abstract class RunnerSteps extends RunnerHandoffs {
  /** The checks a run starts with, asked again before it carries on: quorum, Ceph, HA and noout, and each node it still has to touch. */
  private async preflightAgain(jobId: string, policy: Policy): Promise<GateResult> {
    const status = await this.exec.clusterStatus()
    const left = new Set((await this.store.getSteps(jobId)).filter(s => s.status === 'pending').map(s => s.target))
    const nodes = status.nodes.map(n => n.name).filter(n => left.has(n))
    const perNode: GateResult[] = []
    for (const n of nodes) {
      const facts = await this.nodeFacts(n).catch(() => null)
      perNode.push(freeSpaceGate(n, facts, policy), holdsPinGate(n, facts, nodePolicy(policy, n)))
    }
    return this.combine([this.clusterGates(jobId, policy), ...[unknownPolicyNodes(policy, status.nodes.map(n => n.name)), ...perNode].map(g => Promise.resolve(g))])
  }

  /** `continued`: it carries on by itself after a restart or a lock, so what it began with is checked again first. */
  protected async execute(jobId: string, continued = false): Promise<void> {
    try { await this.executeSteps(jobId, continued) }
    catch (e) {
      if (!(e instanceof Held)) throw e
      if (!e.never) return this.hold(jobId, e.kind, e.about)
      // The idle lock is always too short for this. A scheduled run can do it once HyperProx is locked, with the
      // scheduler's own credential, which no lock takes away: it waits for that instead of using up its window.
      if ((await this.mustGet(jobId)).trigger === 'schedule' && this.deps.runsWhileLocked?.()) return this.hold(jobId, e.kind, e.about, true)
      return this.pause(jobId, e.never)
    }
  }

  private async executeSteps(jobId: string, continued: boolean): Promise<void> {
    this.mustBeOpen()
    const load = this.deps.loadPolicy()
    if (!load.loaded) return this.pause(jobId, `The policy file no longer loads: ${load.error}`)
    const policy = load.policy
    await this.setViewerWait(jobId, null)   // left by a restart of HyperProx in the middle of that wait
    const jobNow = await this.mustGet(jobId)
    // Kept with the job: a restart must not give the wait for viewers its whole time again.
    if (jobNow.plan.runStartedAt) this.runStartedAt.set(jobId, Date.parse(jobNow.plan.runStartedAt))
    else {
      this.runStartedAt.set(jobId, this.exec.now())
      await this.store.updateJob(jobId, { plan: { ...jobNow.plan, runStartedAt: new Date(this.exec.now()).toISOString() } })
    }
    if (continued && !await this.handoffOut(jobId) && (await this.store.getSteps(jobId)).some(s => s.status === 'pending')) {
      const g = await this.preflightAgain(jobId, policy)
      await this.waiting(jobId, null)
      if (!g.ok) { if (!this.cancelRequested.has(jobId)) this.mustBeOpen(); return this.pause(jobId, `Before carrying on: ${g.reason}`) }
    }
    const guests = await this.guestMap()
    // A run of chosen targets: each item stands on its own (see `items` below).
    const items = new Items((await this.mustGet(jobId)).plan)
    if ((await this.mustGet(jobId)).plan.restartGuests) this.restartGuestsJobs.add(jobId)
    // An automatic reboot run: no reboot starts once its window has closed.
    const rr = (await this.mustGet(jobId)).plan.reboots ?? null
    // A scheduled run that was held does nothing more once its own window is over, however it was held.
    const scheduleEnd = continued ? this.scheduleEnd(await this.mustGet(jobId)) : null
    const closeWindow = async (): Promise<boolean> => {
      if (scheduleEnd === null || this.exec.now() < scheduleEnd) return false
      for (const s of (await this.store.getSteps(jobId)).filter(x => x.status === 'pending')) await this.setStep(s, { status: 'skipped', reason: `not run: the scheduled run's window ended at ${torontoClock(scheduleEnd)}` })
      return true
    }

    const closeReboots = async (): Promise<boolean> => {
      if (!await this.rebootWindowOver(jobId)) return false
      for (const s of (await this.store.getSteps(jobId)).filter(x => x.status === 'pending')) await this.setStep(s, { status: 'skipped', reason: WINDOW_CLOSED })
      return true
    }

    // --- Guest phase, batch_size at a time -----------------------------------------
    const all = await this.store.getSteps(jobId)
    const guestSteps = all.filter(s => isGuestStep(s) && s.status === 'pending')
    const targets = [...new Set(guestSteps.map(s => s.target))]
    for (let i = 0; i < targets.length; i += policy.batchSize) {
      if (!await this.stillRunning(jobId)) return
      if (this.cancelRequested.has(jobId)) return this.cancelNow(jobId)
      this.mustBeOpen()
      if (await closeWindow()) break
      const gate = this.remote
        ? await this.combine([...(await quorumHaGates(this.exec, true, () => this.haGateFor(jobId))).map(g => Promise.resolve(g)), this.cephGateFor(jobId, policy)])
        : await this.combine([quorumGate(this.exec), this.cephGateFor(jobId, policy)])
      await this.waiting(jobId, null)
      if (!gate.ok) { if (!this.cancelRequested.has(jobId)) this.mustBeOpen(); return this.pause(jobId, `Gate failed before the next guests: ${gate.reason}`) }
      await Promise.all(targets.slice(i, i + policy.batchSize).map(async t => {
        const mine = guestSteps.filter(s => s.target === t)
        const guest = guests.get(Number(t))
        // Checked again now, whatever the plan said: a guest excluded or tagged hyperprox-ignore since is not touched.
        const off = guest && (hasIgnoreTag(guest.tags) ? 'tagged hyperprox-ignore' : guestPolicy(policy, guest.vmid).excluded ? 'excluded in the Updates policy' : null)
        if (off) { for (const s of mine) await this.setStep(s, { status: 'skipped', reason: `not run: ${t} is ${off}` }); return }
        // Remote access's "never look inside" list, read now (home); unreadable: no guest is touched.
        const notInside = guest ? lookInsideReason(await lookInsideList(this.exec), guest) : null
        if (notInside) { for (const s of mine) await this.setStep(s, { status: 'skipped', reason: `not run: ${t}: ${LOOK_INSIDE_WORDS[notInside]}` }); return }
        // A plug-in's long job in this guest (a Nextcloud update, a database repair): left alone, and Resume tries again.
        const busyWhy = guest ? (await this.guardContext()).guestBusy?.(guest.vmid) : null
        if (busyWhy) { for (const s of mine) await this.setStep(s, { status: 'skipped', reason: `not run: ${busyWhy}` }); return }
        if ((items.active || continued) && guest) {
          // Backups first: a guest being backed up right now is left alone (and Resume tries it again).
          const busy = await this.backupBusy(guest.node, guest.vmid)
          if (busy) { for (const s of mine) await this.setStep(s, { status: 'skipped', reason: `${BACKUP_RUNNING} (${busy})` }); return }
        }
        return this.runGuest(jobId, t, mine, guest, policy)
      }))
      const held = this.guestHeld.get(jobId)
      this.guestHeld.delete(jobId)
      if (held && !this.cancelRequested.has(jobId)) throw held
    }

    if (this.cancelRequested.has(jobId) && (await this.store.getSteps(jobId)).some(s => isGuestStep(s) && s.status === 'pending')) return this.cancelNow(jobId)
    // Locked while the last guests were done: a guest step still to run waits, it is never passed over.
    if ((await this.store.getSteps(jobId)).some(s => s.status === 'pending' || s.status === 'running')) this.mustBeOpen()

    const failedGuests = [...new Set((await this.store.getSteps(jobId)).filter(s => isGuestStep(s) && s.status === 'failed').map(s => s.target))]
    if (failedGuests.length && !items.active) {
      return this.pause(jobId, `Guest${failedGuests.length > 1 ? 's' : ''} ${failedGuests.join(', ')} failed. The Ceph and node phases do not start while a guest has failed: fix it (its snapshot is named in the step) and press Resume, or Cancel.`)
    }

    // --- Ceph, nodes, self: strictly one step at a time -------------------------------
    const left = (await this.store.getSteps(jobId)).filter(s => !isGuestStep(s) && !['preflight', 'refresh'].includes(s.action))
    let lastTarget: string | null = null
    while (left.length) {
      const listed: StepRecord = await this.nextStep(left, lastTarget, policy, !!rr?.quiet)
      left.splice(left.indexOf(listed), 1)
      lastTarget = listed.target
      if (!await this.stillRunning(jobId)) return
      // Re-read: a failure earlier in this loop may have skipped it since the list was read.
      const step = (await this.store.getSteps(jobId)).find(x => x.id === listed.id) ?? listed
      // A failed step is never stepped over: only Resume (which resets it) gets past one.
      if (step.status === 'failed' && step.action !== 'kernel-cleanup') {
        if (!(items.active && ISOLATED_NODE_ACTIONS.includes(step.action))) {
          return this.pause(jobId, `${step.action} on ${step.target} has failed (${step.reason ?? 'no reason recorded'}); press Resume to retry it`)
        }
      }
      if (step.status !== 'pending' && step.status !== 'running') continue
      if (this.cancelRequested.has(jobId)) return this.cancelNow(jobId)
      this.mustBeOpen()
      if (step.status === 'pending' && await closeWindow()) break
      if (step.status === 'pending' && await closeReboots()) break

      // A self step that was mid-handoff when the API went away: collect, do not restart it.
      if (step.status === 'running' && step.action === 'self' && handoffNodeOf(step.detail)) {
        const out = await this.collectHandoff(jobId, step)
        if (out.status === 'failed') return this.stopOnFailure(jobId, step, out)
        continue
      }

      if (items.active) {
        // An item whose prerequisite failed or was skipped does not run: a node is not rebooted after its guests failed.
        const now = await this.store.getSteps(jobId)
        // An item is one unit: a step whose own earlier step failed (HyperProx's snapshot, say) does not run.
        if (items.brokenBefore(step, now)) { await this.skipItem(jobId, items, step, AFTER_ITEM_FAILURE); continue }
        const waits = await items.unmet(step, now)
        if (waits) { await this.skipItem(jobId, items, step, `${DEPENDS_ON} ${waits}, which did not finish`); continue }
        // HyperProx's own upgrade acts on its guest: a backup of that guest, or on its node, holds it.
        const selfGuest = step.action === 'self' && detailKey(step) === DETAIL.selfGuest ? guests.get(Number(step.target)) : undefined
        const busy = step.action === 'kernel-cleanup' ? null
          : selfGuest ? await this.backupBusy(selfGuest.node, selfGuest.vmid)
          : await this.backupBusy(step.target, null)
        if (busy) {
          // Ceph moves on every node together: half an install waits for a person rather than being skipped.
          if (step.action === 'ceph') return this.pause(jobId, `A backup is running (${busy}); the Ceph item waits. Press Resume when it has finished.`)
          await this.skipItem(jobId, items, step, `${BACKUP_RUNNING} (${busy})`)
          continue
        }
      }

      if (continued && !items.active && step.action !== 'kernel-cleanup') {
        const own = step.action === 'self' && detailKey(step) === DETAIL.selfGuest ? guests.get(Number(step.target)) : undefined
        const busy = step.action === 'guest-reboot' ? await this.backupBusy(guests.get(Number(step.target))?.node ?? '', Number(step.target)) : await this.backupBusy(own?.node ?? step.target, own?.vmid ?? null)
        if (busy) return this.pause(jobId, `A backup is running (${busy}); ${step.action} on ${step.target} waits. Press Resume when it has finished`)
      }

      if (step.action !== 'kernel-cleanup' && !(step.action === 'node-reboot' && detailKey(step) === DETAIL.rebootManual)) {
        // A rolling reboot gives HA and Ceph time to settle after the node before (guests moving back, PGs peering).
        const gate = rr ? await this.settledGates(jobId, policy) : await this.clusterGates(jobId, policy)
        await this.waiting(jobId, null)
        if (this.cancelRequested.has(jobId)) return this.cancelNow(jobId)
        this.mustHaveTime(step)
        if (!gate.ok) return this.pause(jobId, `Gate failed before ${step.action} on ${step.target}: ${gate.reason}`)
        // They can wait for minutes, and the window may have closed in them.
        if (step.status === 'pending' && await closeReboots()) break
      }

      const out = await this.runStep(jobId, step, log => this.dispatch(jobId, step, policy, log, items.active))
      if (out.status === 'failed') {
        if (step.action === 'kernel-cleanup') continue   // old kernels left behind are untidy, not unsafe
        // Chosen targets: a node update that failed changed nothing it could not report; its own item stops, and
        // everything that waits for it with it, while unrelated items carry on (the gates still run before each).
        if (items.active && ISOLATED_NODE_ACTIONS.includes(step.action)) { await this.skipItem(jobId, items, step, AFTER_ITEM_FAILURE, true); continue }
        return this.stopOnFailure(jobId, step, out)
      }
    }

    if (!await this.stillRunning(jobId)) return
    // A run of chosen targets otherwise ends by itself with its failed item in the report. An app that failed after
    // this run snapshotted its guest is the exception: the job waits, paused, so the rollback to that snapshot is
    // offered (rollbackGuest) instead of the run looking finished. Nothing is rolled back unasked.
    if (items.active) {
      const failedApps = new Set<string>()
      for (const s of await this.store.getSteps(jobId)) {
        if ((s.action === 'app' || s.action === 'app-config') && s.status === 'failed' && await this.snapshotOf(jobId, s.target)) failedApps.add(s.target)
      }
      if (failedApps.size) {
        return this.pause(jobId, `The app update failed in ${[...failedApps].join(', ')}. Nothing was rolled back: the snapshot taken before it is kept. Roll the guest back to it from the failed step, or press Cancel to leave it as it is.`)
      }
    }
    // Cancel pressed during the last step: if nothing is left to run, the run is simply done.
    if (this.cancelRequested.has(jobId) && (await this.store.getSteps(jobId)).some(s => s.status === 'pending')) return this.cancelNow(jobId)
    await this.finish(jobId, 'done', undefined, undefined, ['running'])
  }

  /**
   * The rest of `step`'s item, and every item that waits for it, marked skipped. `after`: the step itself already
   * failed (it keeps its own status); otherwise it is skipped too.
   */
  private async skipItem(jobId: string, items: Items, step: StepRecord, reason: string, after = false): Promise<void> {
    const steps = await this.store.getSteps(jobId)
    const it = items.of(step)
    const mine = it ? steps.filter(s => items.of(s)?.id === it.id) : [step]
    for (const s of mine) {
      if (s.status !== 'pending') continue
      await this.setStep(s, { status: 'skipped', reason: after ? AFTER_ITEM_FAILURE : reason })
    }
    if (!it) return
    for (const d of items.dependents(it.id)) {
      for (const s of steps.filter(x => items.of(x)?.id === d.id && x.status === 'pending')) {
        await this.setStep(s, { status: 'skipped', reason: `${DEPENDS_ON} ${it.label}, which did not finish` })
      }
    }
  }

  private async stopOnFailure(jobId: string, step: StepRecord, out: Outcome & { status: 'failed' }): Promise<void> {
    if (out.fatal) {
      await this.finish(jobId, 'failed', `${step.action} on ${step.target}: ${out.reason}`)
      return
    }
    await this.pause(jobId, `${step.action} on ${step.target} failed: ${out.reason}`)
  }

  private async dispatch(jobId: string, step: StepRecord, policy: Policy, log: LineSink, chosen = false): Promise<Outcome> {
    // Never asked of the nodes: their gate refuses it, and a refusal half-way would stop everything after it.
    if (this.gated && (step.action === 'ceph' || step.action === 'kernel-cleanup' || step.action === 'self')) {
      if (step.action === 'self' && detailKey(step) === DETAIL.selfReboot) this.rebootPending.add(step.target)
      const what = step.action === 'ceph' ? 'Ceph was not updated' : step.action === 'kernel-cleanup' ? 'old kernels were not removed' : detailKey(step) === DETAIL.selfReboot ? "HyperProx's own node was not restarted" : "HyperProx's own machine was not updated"
      return { status: 'skipped', reason: `${what}: ${GATED_LEFT}` }
    }
    switch (step.action) {
      case 'ceph':           return this.cephStep(jobId, step, policy, log)
      case 'node-upgrade':   return this.nodeUpgrade(jobId, step.target, policy, log, chosen)
      case 'node-packages':  return this.nodePackages(jobId, step.target, packagesOf(step.detail), policy, log)
      case 'node-reboot':    return this.nodeReboot(jobId, step, policy, log)
      case 'kernel-cleanup': return this.kernelCleanup(step.target, log)
      case 'self':           return this.selfStep(jobId, step, policy, log)
      case 'guest-reboot':   return this.guestRebootStep(jobId, step, policy, log)
      default:               return { status: 'failed', reason: `unexpected action ${step.action}` }
    }
  }

  protected drive(jobId: string, fn: () => Promise<void>): void {
    this.live.add(jobId)
    this.driving = this.driving.then(async () => {
      // Again: a run resumed while its earlier stretch was still winding down would otherwise look like nobody drives it.
      this.live.add(jobId)
      try { await fn() }
      catch (e: any) {
        this.log(`job ${jobId}: ${e?.stack ?? e}`, 'error')
        const job = await this.store.getJob(jobId).catch(() => null)
        if (job && job.status === 'running') await this.pause(jobId, `Internal error: ${e?.message ?? e}`).catch(() => {})
      } finally { this.live.delete(jobId) }
    })
  }
}
