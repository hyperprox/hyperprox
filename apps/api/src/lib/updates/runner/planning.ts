

import { planHash, PLAN_CHANGED } from '../plan-hash'
import type { UpdatesPlan, UpdatesRebootPreview, UpdatesRebootRun } from '@hyperprox/types'
import type { GuestListing } from '../executor'
import { guestPolicy, nodePolicy, anyProtectionBlock } from '../policy'
import { type InventoryResult } from '../inventory'
import { unsureNodeWords, unsureNote } from '../self-guest'
import { buildPlan, DETAIL, orderNodes } from '../planner'
import { newestKernel } from '../reboots'
import { preflight, holdsPinGate, unknownPolicyNodes, quorumHaGates, type GateResult } from '../gates'
import type { NodeFacts } from '../commands'
import { refreshLists } from '../refresh'
import { buildSelectedPlan, parseTargetId, MAX_SELECTION } from '../targets'
import { APPROVAL_ID } from '../apps'
import type { JobRecord } from '../store'
import { auditBy } from '../../http/request-actor'
import { alertReason } from '../alert-words'
import { deployRunning, DEPLOY_RUNNING_MESSAGE, isUpdatingItself, UPDATING_MESSAGE } from '../../maintenance'
import { PolicyRequiredError, JobStateError, type StartOptions, STALE_NOOUT, PLAN_EXPIRY_MS, PLAN_EXPIRED_REASON } from './shared'
import { RunnerSteps } from './steps'

const PRE_STEPS = 2

/** Starting a run: the plan, the checks before it, and the confirmation. */
export abstract class RunnerPlanning extends RunnerSteps {
  async start(mode: 'run' | 'dry-run', trigger: 'manual' | 'schedule' = 'manual', actor?: string, scope: 'all' | 'guests' = 'all',
              approvals: string[] = [], selection?: string[], opts: StartOptions = {}): Promise<JobRecord> {
    // HyperProx is switching to a new release: a run started now would be cut off by the restart (lib/maintenance.ts).
    if (isUpdatingItself()) throw new JobStateError(UPDATING_MESSAGE)
    // A dry run changes nothing, so a restart may cut it off.
    if (mode === 'run') { this.refuseDuringDeploy('new'); await this.refuseWhileUnended() }
    // A scheduled run has nobody to approve anything: only `auto` apps go in. Nor does it choose targets.
    if (trigger === 'schedule') { approvals = []; selection = undefined }
    if (selection) {
      const bad = selection.filter(id => !parseTargetId(id))
      if (!selection.length || selection.length > MAX_SELECTION || bad.length) {
        throw new JobStateError(selection.length ? `Not a target id: ${bad.slice(0, 3).join(', ') || 'too many'}` : 'Choose at least one target')
      }
    }
    const bad = approvals.filter(a => !APPROVAL_ID.test(a))
    if (bad.length || approvals.length > 200) throw new JobStateError(`Not an app approval id: ${bad.slice(0, 3).join(', ') || 'too many'}`)
    const load = this.deps.loadPolicy()
    if (mode === 'run' && !load.loaded) throw new PolicyRequiredError(load.error)
    if (mode === 'run') {
      const names = (await this.exec.clusterStatus()).nodes.map(n => n.name)
      const known = unknownPolicyNodes(load.policy, names)
      if (!known.ok) throw new PolicyRequiredError(`The policy file is loaded, but ${known.reason}.`)
    }
    const job = await this.store.createJob({
      trigger: mode === 'dry-run' ? 'dry-run' : trigger,
      status: 'running',
      plan: { steps: [], warnings: [], ...(trigger === 'manual' ? this.startedBy(actor) : {}) },
    })
    await this.store.audit(`updates.job.${mode === 'dry-run' ? 'dry-run' : 'start'}`, job.id, {
      trigger, scope, ...auditBy(actor ?? 'scheduler'), ...(approvals.length ? { approvals } : {}), ...(selection ? { selection } : {}),
    })
    if (mode === 'run' && opts.restartGuests) this.restartGuestsJobs.add(job.id)
    if (mode === 'run' && trigger === 'manual') {
      if (opts.planHash) this.expectedHash.set(job.id, { hash: opts.planHash, actor })
      if (opts.onRunning) this.onRunning.set(job.id, opts.onRunning)
    }
    await this.emitJob(job)
    this.drive(job.id, () => this.prepare(job.id, mode, trigger, scope, approvals, selection))
    return job
  }

  /**
   * deploy.sh is running (lib/maintenance.ts): its restart would cut this run off, or this run would make it refuse at
   * the switch after minutes of building. While it only waits to begin, a run that exists may still be finished.
   */
  protected refuseDuringDeploy(what: 'new' | 'continue'): void {
    const phase = deployRunning()
    if (phase === 'building' || (phase && what === 'new')) throw new JobStateError(DEPLOY_RUNNING_MESSAGE)
  }

  async confirm(id: string, actor?: string): Promise<JobRecord> {
    this.refuseDuringDeploy('continue')
    await this.refuseWhileUnended()
    this.deps.checkJob?.(await this.mustGet(id))
    const load = this.deps.loadPolicy()
    if (!load.loaded) throw new PolicyRequiredError(load.error)
    const next = await this.transition(id, ['awaiting-confirm'], { status: 'running', pauseReason: null, plan: { ...(await this.mustGet(id)).plan, ...this.startedBy(actor) } })
    if (!next) throw new JobStateError(`Job ${id} is ${(await this.mustGet(id)).status}, not awaiting confirmation`)
    this.cancelRequested.delete(id)
    await this.store.audit('updates.job.confirm', id, { ...auditBy(actor) })
    await this.startedRunning(id)
    this.drive(id, () => this.execute(id))
    return next
  }

  /**
   * A plan that has waited for a person's confirmation past `maxMs` (default a day) is cancelled: nothing ran, the
   * lock is released, and it is audited first. Returns the job id it cancelled, or null.
   */
  async expireUnconfirmed(maxMs: number = PLAN_EXPIRY_MS): Promise<string | null> {
    const job = await this.store.activeJob()
    if (!job || job.status !== 'awaiting-confirm') return null
    if (this.exec.now() - job.startedAt.getTime() < maxMs) return null
    await this.store.audit('updates.job.expired', job.id, { reason: PLAN_EXPIRED_REASON, ...auditBy('HyperProx') })
    const done = await this.finish(job.id, 'cancelled', PLAN_EXPIRED_REASON, undefined, ['awaiting-confirm'])
    // Confirmed or cancelled at the very moment it expired: the audit row above is then not what happened.
    if (!done) await this.store.audit('updates.job.expire-lost', job.id, { reason: 'It was confirmed or cancelled at the same moment, so it was not expired', ...auditBy('HyperProx') })
    return done ? job.id : null
  }

  /** A one-node reboot job with the same gates as a run. */
  async rebootNode(node: string, actor?: string): Promise<JobRecord> {
    this.refuseDuringDeploy('new')
    await this.refuseWhileUnended()
    const load = this.deps.loadPolicy()
    const status = await this.exec.clusterStatus()
    if (!status.nodes.some(n => n.name === node)) throw new JobStateError(`No node named ${node}`)
    if (this.remote) return this.rebootStandaloneNode(node, status.standalone === true, actor)
    const self = await this.selfNow(load.policy)
    const isSelf = self.node === node
    const unsure = self.unsureNodes.includes(node) ? unsureNote(self.unsure, [node], self.why) : null
    const step = isSelf
      ? { seq: 1, target: node, action: 'self' as const, detail: `${DETAIL.selfReboot} — requested by hand, through a handoff` }
      : { seq: 1, target: node, action: 'node-reboot' as const, detail: `${DETAIL.rebootAuto} — requested by hand` }
    // Asked for by name: it reboots whether or not the node says it needs to (the plan's `forced`, never its words).
    const plan: UpdatesPlan = { steps: [step], warnings: unsure ? [unsure] : [], forced: [1], stepOffset: 1, ...this.startedBy(actor) }
    const job = await this.store.createJob({ trigger: 'manual', status: 'running', plan })
    await this.store.audit('updates.node.reboot', job.id, { node, ...auditBy(actor) })
    await this.store.addSteps(job.id, [
      { seq: 1, target: 'cluster', action: 'preflight', detail: 'quorum, Ceph, HA' },
      { ...step, seq: 2, detail: step.detail + ' (forced)' },
    ])
    await this.emitJob(job)
    this.drive(job.id, async () => {
      const pre = await this.runStep(job.id, (await this.store.getSteps(job.id))[0], async () => {
        const g = await this.clusterGates(job.id, load.policy)
        return g.ok ? { status: 'ok', output: g.reason } : { status: 'failed', reason: g.reason }
      })
      if (this.cancelRequested.has(job.id)) return this.cancelNow(job.id)
      if (pre.status !== 'ok') return void await this.finish(job.id, 'failed', `Preflight stopped the reboot: ${pre.reason}`)
      await this.execute(job.id)
    })
    return job
  }

  /**
   * What rebooting a remote one-node server takes down, for the confirmation dialog. Read-only. The reboot itself
   * (rebootNode) is its own job, started only by a person, and checks all of this again when it runs.
   */
  async rebootPreview(node: string): Promise<UpdatesRebootPreview> {
    const status = await this.exec.clusterStatus()
    if (!status.nodes.some(n => n.name === node)) throw new JobStateError(`No node named ${node}`)
    const standalone = status.standalone === true
    const goingDown = await this.runningGuestsOn(node)
    let facts: NodeFacts | null = null
    try { facts = await this.nodeFacts(node) } catch { /* reported below */ }
    const warnings: string[] = []
    if (!facts) warnings.push(`${node}'s kernels could not be read`)
    if (this.remote && !standalone) warnings.push(`${node} is part of a cluster: on a remote cluster HyperProx reboots only one-node servers. Reboot it by hand, after moving its guests.`)
    if (goingDown.length) warnings.push(`${goingDown.length} running guest${goingDown.length === 1 ? '' : 's'} will stop while ${node} restarts${standalone ? ' — there is no other node to move them to' : ''}.`)
    const notBack = goingDown.filter(g => !g.onboot)
    if (notBack.length) warnings.push(`Not set to start at boot, so they stay stopped afterwards: ${notBack.map(g => `${g.vmid} (${g.name})`).join(', ')}.`)
    const boots = facts ? (facts.pinned ?? newestKernel(facts)) : null
    return {
      node, cluster: this.cluster, standalone, goingDown,
      runningKernel: facts?.runningKernel ?? null, bootsKernel: boots,
      rebootNeeded: facts ? this.rebootNeeded(facts) : false, warnings,
    }
  }

  /** A remote reboot: only a one-node server, only by hand, as its own job. */
  private async rebootStandaloneNode(node: string, standalone: boolean, actor?: string): Promise<JobRecord> {
    if (!standalone) throw new JobStateError(`${node} is part of a cluster. On a remote cluster HyperProx reboots only one-node servers; reboot ${node} by hand after moving its guests.`)
    const step = { seq: 1, target: node, action: 'node-reboot' as const, detail: `${DETAIL.rebootStandalone} — requested by hand; its running guests stop until it is back` }
    const job = await this.store.createJob({ trigger: 'manual', status: 'running', plan: { steps: [step], warnings: [], ...this.startedBy(actor) } })
    await this.store.audit('updates.node.reboot', job.id, { node, ...auditBy(actor), cluster: this.cluster.id })
    await this.store.addSteps(job.id, [
      { seq: 1, target: 'cluster', action: 'preflight', detail: 'one-node server: no quorum or HA to check; the node answers' },
      { ...step, seq: 2 },
    ])
    await this.emitJob(job)
    this.drive(job.id, async () => {
      const pre = await this.runStep(job.id, (await this.store.getSteps(job.id))[0], async () => {
        const g = await this.combine((await quorumHaGates(this.exec, true, () => this.haGateFor(job.id))).map(x => Promise.resolve(x)))
        return g.ok ? { status: 'ok', output: g.reason } : { status: 'failed', reason: g.reason }
      })
      if (this.cancelRequested.has(job.id)) return this.cancelNow(job.id)
      if (pre.status !== 'ok') return void await this.finish(job.id, 'failed', `Preflight stopped the reboot: ${pre.reason}`)
      await this.execute(job.id)
    })
    return job
  }

  /**
   * A rolling reboot: the nodes one at a time (HyperProx's own node last, through the handoff), then the guests that
   * still ask for one. The same gates and steps as the Reboot button, plus: every node online and quorum kept with
   * the node gone; a node whose guests cannot move is rebooted without HA maintenance (HA restarts them in place);
   * the guests that were running are checked back afterwards (non-HA ones started again); viewers are waited for
   * until the window ends; the first problem stops the run (never a pause), with one message saying what to do.
   * The job is persisted like any other, and a restart in the middle of HyperProx's own node's reboot carries on by
   * itself once HyperProx is unlocked (continueRebootRun).
   */
  async startRebootRun(opts: {
    kind: 'window' | 'now'; windowEnd: number; quiet: boolean; nodes: string[]; guests: number[]
    skipped?: { target: string; reason: string }[]; forceNodes?: boolean; actor?: string
  }): Promise<JobRecord> {
    if (this.remote) throw new JobStateError('HyperProx does not reboot the nodes of a remote cluster on its own.')
    this.refuseDuringDeploy('new')
    await this.refuseWhileUnended()
    const load = this.deps.loadPolicy()
    // A policy file that exists but did not load may be the one that requires a kernel pin: nothing reboots then.
    if (!load.loaded && !load.missing) throw new PolicyRequiredError(load.error)
    const unprotected = anyProtectionBlock(load.policy)
    if (unprotected) throw new PolicyRequiredError(unprotected)
    if (!opts.nodes.length && !opts.guests.length) throw new JobStateError('Nothing needs a reboot.')
    const status = await this.exec.clusterStatus()
    const unknown = opts.nodes.filter(n => !status.nodes.some(x => x.name === n))
    if (unknown.length) throw new JobStateError(`No node named ${unknown.join(', ')}`)
    // Asked anew: what was certain when these were chosen may not be now. A node that may be its own is left out.
    const self = await this.selfNow(load.policy, undefined, true)
    const mine = opts.nodes.filter(n => self.unsureNodes.includes(n)).map(n => ({ target: n, reason: unsureNodeWords(n) }))
    if (mine.length === opts.nodes.length && !opts.guests.length) throw new JobStateError(`Nothing can be rebooted: ${mine.map(x => `${x.target} (${x.reason})`).join('; ')}`)
    // Policy order, HyperProx's own node at the very end.
    const ordered = orderNodes(status.nodes.filter(n => opts.nodes.includes(n.name) && !self.unsureNodes.includes(n.name)).map(n => ({ node: n.name, isSelf: self.node === n.name } as any)), load.policy).map(n => n.node as string)
    const planSteps: UpdatesPlan['steps'] = []
    // HyperProx's own node is the very last step, after the guests too: that restart takes HyperProx away, and nothing
    // may be left to do that a locked HyperProx could not.
    const reboot = (n: string) => planSteps.push({ seq: planSteps.length + 1, target: n, action: 'node-reboot', detail: `${DETAIL.rebootAuto} — automatic reboot, one node at a time` })
    ordered.filter(n => self.node !== n).forEach(reboot)
    for (const vmid of [...opts.guests].sort((a, b) => a - b)) {
      planSteps.push({ seq: planSteps.length + 1, target: String(vmid), action: 'guest-reboot', detail: 'the guest asks for a reboot (/run/reboot-required)' })
    }
    for (const n of ordered.filter(n => self.node === n)) {
      planSteps.push({ seq: planSteps.length + 1, target: n, action: 'self', detail: `${DETAIL.selfReboot} — automatic reboot of HyperProx's own node, through a handoff from another node` })
    }
    const reboots: UpdatesRebootRun = {
      kind: opts.kind, windowEnd: new Date(opts.windowEnd).toISOString(), quiet: opts.quiet,
      nodes: ordered, guests: [...opts.guests].sort((a, b) => a - b), skipped: [...(opts.skipped ?? []), ...mine], results: {}, leftOn: null,
    }
    const unsure = unsureNote(self.unsure, self.unsureNodes, self.why)
    const plan: UpdatesPlan = {
      steps: planSteps, warnings: unsure ? [unsure] : [], stepOffset: 1, reboots, ...(opts.kind === 'now' ? this.startedBy(opts.actor) : {}),
      ...(opts.forceNodes ? { forced: planSteps.filter(x => x.action !== 'guest-reboot').map(x => x.seq) } : {}),
    }
    // Written before anything exists: who or what asks, and exactly what it will touch. A failed audit starts nothing.
    await this.store.audit('updates.reboots.start', 'reboots', {
      kind: opts.kind, nodes: ordered, guests: reboots.guests, windowEnd: reboots.windowEnd, quiet: opts.quiet,
      ...(opts.forceNodes ? { everyNode: true } : {}), ...auditBy(opts.actor ?? 'reboot window'),
    })
    // Created as planned and only then claimed as running by this process, so the reboot timer can never take up a
    // run that is just starting (continueRebootRun takes running jobs no one drives).
    const created = await this.store.createJob({ trigger: opts.kind === 'window' ? 'schedule' : 'manual', status: 'planned', plan })
    this.live.add(created.id)
    try {
      await this.store.addSteps(created.id, [
        { seq: 1, target: 'cluster', action: 'preflight', detail: 'every node online, quorum, Ceph health, HA settled, noout not set' },
        ...planSteps.map(x => ({ ...x, seq: x.seq + 1 })),
      ])
    } catch (e) {
      await this.finish(created.id, 'failed', `Could not write the run's steps: ${(e as any)?.message ?? e}`).catch(() => {})
      this.live.delete(created.id)
      throw e
    }
    const job = (await this.transition(created.id, ['planned'], { status: 'running' })) ?? created
    this.drive(job.id, async () => {
      const pre = await this.runStep(job.id, (await this.store.getSteps(job.id))[0], async () => {
        const g = await this.clusterGates(job.id, load.policy)
        return g.ok ? { status: 'ok', output: g.reason } : { status: 'failed', reason: g.reason }
      })
      if (this.cancelRequested.has(job.id)) return this.cancelNow(job.id)
      if (pre.status !== 'ok') return void await this.finish(job.id, 'failed', `Nothing was rebooted: ${pre.reason}`)
      await this.announce({
        type: 'updates.reboots.started', severity: 'info',
        title: opts.kind === 'window' ? 'Automatic reboots started' : 'Rolling reboot started',
        lines: [
          ...(ordered.length ? [`Nodes, one at a time: ${ordered.join(', ')}.`] : []),
          ...(reboots.guests.length ? [`Guests: ${reboots.guests.join(', ')}.`] : []),
          ...(reboots.skipped.length ? [`Left out: ${reboots.skipped.map(x => `${x.target} (${opts.kind === 'window' ? alertReason(x.reason) : x.reason})`).join('; ')}.`] : []),
          `No reboot starts after ${reboots.windowEnd.slice(11, 16)} UTC.`,
        ],
      }, `${job.id}:start`)
      await this.execute(job.id)
    })
    return job
  }

  // The scope only shapes the plan: a run executes the steps stored with it, so a guests-only run stays
  // guests-only through a pause, a resume or a restart.
  private async prepare(jobId: string, mode: 'run' | 'dry-run', trigger: 'manual' | 'schedule', scope: 'all' | 'guests' = 'all', approvals: string[] = [],
                        selection?: string[]): Promise<void> {
    const appPlan = { approvals, appProviders: this.deps.apps?.providers.map(r => r.provider.id) }
    const guards = await this.guardContext()
    // A run of chosen targets: only the nodes it names are checked node by node, refreshed and planned.
    const chosen = selection ? selection.map(parseTargetId).filter((t): t is NonNullable<typeof t> => !!t) : null
    const allNodes = chosen?.some(t => t.kind === 'ceph') ?? true
    const chosenNodes = new Set(chosen ? chosen.flatMap(t => ('node' in t ? [t.node] : [])) : [])
    const chosenGuests = new Set(chosen ? chosen.flatMap(t => ('vmid' in t ? [t.vmid] : [])) : [])
    // Guests whose compose projects were chosen are read as projects again, wherever the policy stands on docker.
    const composeFor = new Set(chosen ? chosen.flatMap(t => (t.kind === 'compose' ? [t.vmid] : [])) : [])
    // A run that only updates programs a plug-in installed (apps and their config fixes) looks at those guests and their
    // nodes only: no cluster-wide read, no apt refresh, no Ceph, holds or pin checks. Nothing it does touches them.
    const appOnly = !!chosen && chosen.length > 0 && chosen.every(t => t.kind === 'app' || t.kind === 'app-fix')
    // Guests read in the last 15 minutes (by the daily check, or by the run before this one) are not asked again; the ones
    // this run is about to touch are re-read after their lists refresh. Never for a run of programs only.
    const readInv = (extra: { force?: Set<number>; carryExtras?: boolean } = {}) =>
      this.inventory(policy, composeFor.size ? composeFor : undefined, appOnly ? chosenGuests : undefined,
        appOnly ? undefined : { reuse: { inv: this.deps.cachedInventory?.() ?? null, force: new Set([...(extra.force ?? []), ...composeFor]) }, carryExtras: extra.carryExtras })
    const makePlan = (inv: InventoryResult, extra: { policyNote?: string }) => selection
      ? buildSelectedPlan(inv.inventory, policy, { ...this.planContext(inv, policy, { ...extra, ...appPlan }), ...guards, selection })
      : buildPlan(inv.inventory, policy, this.planContext(inv, policy, { ...extra, scope, ...appPlan }))
    const load = this.deps.loadPolicy()
    const policy = load.policy
    const policyNote = load.loaded ? undefined : `${load.error ?? 'No policy file'} — this plan uses the built-in safe defaults.`
    const names = appOnly ? await this.guestMap().catch(() => new Map<number, GuestListing>()) : null
    const where = appOnly ? [...chosenGuests].map(v => names?.get(v)?.name ?? String(v)).join(', ') : ''
    const [preStep] = await this.store.addSteps(jobId, [{ seq: 1, target: appOnly ? [...chosenGuests].join(',') : 'cluster', action: 'preflight',
      detail: appOnly ? `Checking the ${where} ${chosenGuests.size > 1 ? 'guests' : 'container'}…` : 'quorum, Ceph health, HA, nodes reachable, free space, holds and pin' }])

    const box: { inv: InventoryResult | null } = { inv: null }
    const pre = await this.runStep(jobId, preStep, async () => {
      box.inv = await readInv()
      if (appOnly) return this.appOnlyPreflight(box.inv, chosenGuests, mode === 'run' ? () => this.haGateFor(jobId) : undefined)
      // Chosen targets: the per-node gates cover the nodes it will act on and can (a node it cannot act on is refused
      // in the plan, with the reason, instead of stopping the run for every other target).
      const facts = box.inv.facts
      // A node whose reboot was chosen is always checked: one whose holds or pin are missing or unknown stops the run.
      const rebootOf = new Set(chosen ? chosen.flatMap(t => (t.kind === 'node-reboot' ? [t.node] : [])) : [])
      const only = allNodes ? undefined : new Set([...chosenNodes].filter(n => rebootOf.has(n) || (facts[n] && holdsPinGate(n, facts[n], nodePolicy(policy, n)).ok)))
      const pf0 = await preflight(this.exec, policy, facts, await this.ceph(jobId), this.remote, only, mode === 'run' ? () => this.haGateFor(jobId) : undefined)
      const noout = await this.nooutGate(jobId)
      if (!noout.ok && noout.reason === STALE_NOOUT) await this.announceStaleNoout(jobId, 'at the start of an Updates run')
      const pf1 = noout.ok ? pf0 : { ok: false, reason: [pf0.ok ? '' : pf0.reason, noout.reason].filter(Boolean).join('; ') }
      // A Ceph start fence left by a killed run: reported, and replaced by the next guarded install on that node.
      const fences = Object.entries(box.inv.facts).filter(([, f]) => f?.fence).map(([n, f]) => f!.fence === 'ours'
        ? `${n}: a Ceph start fence (policy-rc.d) left by an interrupted run is still in place; the next package install on ${n} replaces it`
        : `${n}: a saved policy-rc.d from an interrupted run (/usr/sbin/policy-rc.d.hyperprox-saved) is still there; package installs on ${n} refuse until a person restores or removes it`)
      if (fences.length) {
        await this.announce({ type: 'updates.fence_left', severity: 'warning', title: 'Updates found a package-script fence left by an interrupted run', lines: fences }, `${jobId}:fence`)
      }
      const pf = fences.length ? { ...pf1, reason: [pf1.reason, ...fences].join('; ') } : pf1
      // A node whose pending list or shell could not be read is not "reachable", whatever the gates say.
      const unread = box.inv.inventory.nodes.filter(n => n.error && (!only || only.has(n.node))).map(n => `${n.node}: ${n.error}`)
      const g = unread.length ? { ok: false, reason: [pf.ok ? '' : pf.reason, ...unread].filter(Boolean).join('; ') } : pf
      return g.ok ? { status: 'ok', output: g.reason } : { status: 'failed', reason: g.reason }
    })

    if (mode === 'dry-run') {
      // A dry run reads what is already known and executes nothing — not even `apt update`.
      const inv = box.inv ?? await readInv().catch(() => null)
      const plan = inv ? await this.withSafety(jobId, makePlan(inv, { policyNote })) : { steps: [], warnings: ['Inventory could not be read'] }
      await this.setJob(jobId, { plan })
      const verdict = pre.status === 'ok' ? 'preflight passed' : `preflight would stop the run: ${pre.reason}`
      await this.finish(jobId, 'done', undefined, {
        summary: `Dry run — ${plan.steps.length} step${plan.steps.length === 1 ? '' : 's'} would run; ${verdict}. Nothing was executed.`,
        changed: [], skipped: [], rebootsPending: [...this.rebootPending],
      })
      return
    }

    if (this.cancelRequested.has(jobId)) return this.cancelNow(jobId)
    if (pre.status !== 'ok') return void await this.finish(jobId, 'failed', `Preflight stopped the run before anything changed: ${pre.reason}`)

    const [refresh] = await this.store.addSteps(jobId, [{ seq: 2, target: 'cluster', action: 'refresh', detail: appOnly ? 'No package lists to refresh: only a program is updated' : 'apt update on every node and managed guest, then re-read' }])
    const ref = await this.runStep(jobId, refresh, async (log) => {
      // The guests were just read, with their apps, by the check above: nothing is read again.
      if (appOnly) return { status: 'ok', output: 'not needed: only a program is updated, so no apt lists change' }
      const inv0 = box.inv!.inventory
      const listing = await this.guestMap()
      const nodes = scope === 'all' ? inv0.nodes.filter(x => x.online && (allNodes || chosenNodes.has(x.node))).map(x => x.node) : []
      const managed = inv0.guests.filter(g => g.managed && guestPolicy(policy, g.vmid).apt && (!chosen || chosenGuests.has(g.vmid)))
      const refs = managed.map(g => listing.get(g.vmid)).filter((g): g is GuestListing => !!g)
      const t0 = this.exec.now()
      const res = await refreshLists(this.exec, {
        nodes, guests: refs, inv: inv0,
        stop: () => this.cancelRequested.has(jobId),
        onMachine: e => {
          if (e.state === 'doing') log(`${e.name}: apt update…`)
          else if (e.state === 'done') log(`${e.name}: apt update done${e.ms !== undefined ? ` (${Math.max(1, Math.round(e.ms / 1000))} s)` : ''}`)
          else if (e.state === 'failed') log(`${e.name}: apt update failed (${e.reason ?? 'no reason'})`)
          else if (e.reason !== 'not running') log(`${e.name}: lists are ${e.reason}, left as they are`)
        },
      })
      // A node whose lists cannot be refreshed stops the run, as before. A guest's is planned from the old lists, and says so.
      const nodeFail = res.failed.find(f => f.key.startsWith('node:'))
      if (nodeFail) throw new Error(`${nodeFail.key.slice(5)}: ${nodeFail.reason}`)
      const lines = res.failed.map(f => `${f.key.slice(6)}: ${f.reason}`)
      // Only the machines whose lists just changed are read again, and without their apps and compose projects (nothing
      // there changes with apt update); everything else keeps the read it has.
      const again = new Set(res.refreshed.filter(k => k.startsWith('guest:')).map(k => Number(k.slice(6))))
      box.inv = await readInv({ force: again, carryExtras: true })
      log(`lists refreshed on ${res.refreshed.length}, ${res.skipped.length} left as they were, read again in ${Math.round((this.exec.now() - t0) / 1000)} s`)
      return { status: 'ok', output: lines.join('\n') || 'all lists refreshed' }
    })
    if (ref.status !== 'ok') return void await this.finish(jobId, 'failed', `Refreshing package lists failed: ${ref.reason}`)
    if (this.cancelRequested.has(jobId)) return this.cancelNow(jobId)

    const built = await this.withSafety(jobId, makePlan(box.inv!, {}))
    const by = (await this.mustGet(jobId)).plan.startedBy
    const plan: UpdatesPlan = { ...built, ...(by ? { startedBy: by } : {}), ...(selection ? { stepOffset: PRE_STEPS } : {}), ...(this.restartGuestsJobs.has(jobId) ? { restartGuests: true } : {}) }
    await this.store.addSteps(jobId, plan.steps.map(s => ({ ...s, seq: s.seq + PRE_STEPS })))
    if (trigger === 'manual') {
      const want = this.expectedHash.get(jobId)
      this.expectedHash.delete(jobId)
      // The plan the person confirmed is the plan that came out: go ahead on that one confirmation, audited.
      if (want && want.hash === planHash(plan)) {
        await this.setJob(jobId, { plan })
        await this.store.audit('updates.job.confirm', jobId, { ...auditBy(want.actor), via: 'the plan shown in the confirmation, unchanged' })
        await this.startedRunning(jobId)
        await this.execute(jobId)
        return
      }
      await this.transition(jobId, ['running'], { plan, status: 'awaiting-confirm', pauseReason: want ? PLAN_CHANGED : null })
      return
    }
    await this.setJob(jobId, { plan })
    await this.execute(jobId)
  }

  /**
   * The check before a run that only updates programs: each guest was read and answers, is running, and has no read
   * error. The plug-in's own pre-flight (disk space, health, who is using it) is part of the app's read and the plan.
   * Quorum and HA are asked (two quick questions); nothing else of the cluster is.
   */
  private async appOnlyPreflight(r: InventoryResult, guests: Set<number>, haWait?: () => Promise<GateResult>): Promise<{ status: 'ok'; output: string } | { status: 'failed'; reason: string }> {
    const bad: string[] = []
    for (const v of guests) {
      const g = r.inventory.guests.find(x => x.vmid === v)
      if (!g) bad.push(`${v}: not found on this cluster`)
      else if (!g.running) bad.push(`${v} (${g.name}) is not running`)
      else if (g.error) bad.push(`${v} (${g.name}): ${g.error}`)
    }
    const [qa, ...ha] = await quorumHaGates(this.exec, this.remote, haWait)
    for (const x of [qa, ...ha]) if (!x.ok) bad.push(x.reason)
    return bad.length ? { status: 'failed', reason: bad.join('; ') } : { status: 'ok', output: `${[...guests].join(', ')} answered; ${qa.reason}` }
  }
}
