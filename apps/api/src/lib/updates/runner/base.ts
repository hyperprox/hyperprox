

import { readSelf, selfVmidOf, type SelfAnswer } from '../self-guest'
import type { UpdatesClusterRef, UpdatesJobStatus, UpdatesPlan, UpdatesRebootResult, UpdatesRebootRun } from '@hyperprox/types'
import type { UpdatesExecutor, GuestListing, LineSink } from '../executor'
import { parseOsdFlags } from '../ceph-safety'
import type { Policy } from '../policy'
import { readInventory, type InventoryOptions, type InventoryResult } from '../inventory'
import { nodeRebootNeeded } from '../reboots'
import { taskInWords, type RunningTask } from '../../pve/tasks'
import { restoresNow } from '../../pbs/guest-backups/jobstore'
import type { GateResult } from '../gates'
import { NODE_FACTS_COMMAND, CEPH_OSD_DUMP_COMMAND, parseNodeFacts, tail, type NodeFacts } from '../commands'
import { currentScheduler } from '../../scheduler-credential'
import { homeGuards } from '../guards'
import type { GuardContext } from '../targets'
import { handoffNodeOf } from '../handoff'
import { jobView, stepView, type JobRecord, type StepRecord, type UpdatesStore } from '../store'
import { JobStateError, type RunnerTiming, DEFAULT_TIMING, type RunnerDeps, Held, BOOT_ID, wordsOf } from './shared'

/** What the runner remembers, and the small reads and writes every other part is built on. */
export abstract class RunnerBase {
  protected store: UpdatesStore
  protected exec: UpdatesExecutor
  protected timing: RunnerTiming
  protected driving: Promise<void> = Promise.resolve()
  protected cancelRequested = new Set<string>()
  protected pausedTold = new Map<string, string>()
  /** Plan hashes a manual run was confirmed against, and what to do once it runs, by job id (see plan-hash.ts). */
  protected expectedHash = new Map<string, { hash: string; actor?: string }>()
  protected onRunning = new Map<string, (jobId: string) => Promise<void> | void>()
  /** Jobs that restart a guest when its update says it needs one, and the restart each node is doing now (one at a time per node). */
  protected restartGuestsJobs = new Set<string>()
  protected nodeRestarts = new Map<string, Promise<unknown>>()
  protected runStartedAt = new Map<string, number>()
  /** Whether the cluster has Ceph, asked once per job (see executor.cephPresent). */
  protected cephKnown = new Map<string, boolean>()
  /** Nodes this run put into HA maintenance (so the HA gate can wait for them to leave it, and only them). */
  protected ownMaintenance = new Set<string>()
  /** Nodes whose reboot a run deferred. Seeded from the last finished job at start-up. */
  readonly rebootPending = new Set<string>()
  /** Jobs this process is driving now (an automatic reboot run found after a restart is not, until it is continued). */
  protected live = new Set<string>()
  /** Flags this process set and has not cleared, by node: the only ones it ever clears. */
  protected ownFlags = new Map<string, { maintenance: boolean; noout: boolean }>()
  /** The last run that gave up on a handoff still running, if any; undefined: not looked up yet. */
  protected unendedJob: string | null | undefined = undefined
  /** A guest that must wait because of the lock; the run is held once the guests beside it are done. */
  protected guestHeld = new Map<string, Held>()
  /** Restarts an admin told not to wait for viewers, by step id. */
  protected viewersOverruled = new Set<string>()

  constructor(protected deps: RunnerDeps) {
    this.store = deps.store
    this.exec = deps.exec
    this.timing = { ...DEFAULT_TIMING, ...(deps.timing ?? {}) }
  }

  /** Resolves when the job currently being driven stops (for tests and shutdown). */
  idle(): Promise<void> { return this.driving }

  protected get remote(): boolean { return !!this.deps.remote }
  /** This run is on the scheduler's own credential, whose key the nodes hold to fixed maintenance commands. */
  protected get gated(): boolean { return !this.remote && !!this.exec.gated?.() }
  /** Read fresh every time it is asked: a plug-in's job may have started, or a project been added, since the plan. */
  protected async guardContext(): Promise<GuardContext> {
    if (this.remote) return {}
    return (this.deps.guards ?? homeGuards)()
  }
  get cluster(): UpdatesClusterRef { return this.deps.cluster ?? { id: 'home', name: 'Home cluster', kind: 'home' } }

  /** The plan context every buildPlan here uses. */
  planContext(inv: InventoryResult, policy: Policy, extra: { scope?: 'all' | 'guests'; approvals?: string[]; appProviders?: string[]; policyNote?: string }) {
    return { selfVmid: this.selfVmid(inv, policy), remote: this.remote || undefined, ...extra }
  }

  protected startedBy(actor?: string): Pick<UpdatesPlan, 'startedBy'> {
    return actor ? { startedBy: { email: actor, at: new Date(this.exec.now()).toISOString() } } : {}
  }

  /** The step whose work goes on in the handoff, outside the API, if there is one. */
  protected async handoffOut(jobId: string): Promise<StepRecord | null> {
    return (await this.store.getSteps(jobId)).find(s => s.status === 'running' && s.action === 'self' && !!handoffNodeOf(s.detail)) ?? null
  }

  /** The automatic reboot run in a job's plan, if it is one. */
  protected async rebootRunOf(jobId: string): Promise<UpdatesRebootRun | null> {
    return (await this.store.getJob(jobId))?.plan?.reboots ?? null
  }

  /** Record what one machine's reboot did, in the job's plan (it survives a restart with the job). */
  protected async noteReboot(jobId: string, target: string, patch: UpdatesRebootResult): Promise<void> {
    const job = await this.store.getJob(jobId)
    const rr = job?.plan?.reboots
    if (!job || !rr) return
    const results = { ...rr.results, [target]: { ...(rr.results[target] ?? {}), ...patch } }
    await this.store.updateJob(jobId, { plan: { ...job.plan, reboots: { ...rr, results } } })
  }

  /** HyperProx is locked and this work does not run with the scheduler's own credential: it has no logins to use. */
  protected locked(): boolean { return !!this.deps.isUnlocked && !this.deps.isUnlocked() && !currentScheduler() }

  /**
   * What Proxmox is doing that must end first, in words, or null; a list that cannot be read counts as something.
   * `node` null, for a node's restart: anything at all, on any node, because a move towards the node or a restore from
   * a backup server on it runs elsewhere. Otherwise: anything done to guest `vmid`, or a backup on `node`.
   */
  protected async taskBusy(node: string | null, vmid: number | null): Promise<string | null> {
    let own: RunningTask[]
    try { own = await this.restores() } catch (e) { return `HyperProx could not read its own list of restores (${wordsOf(e)})` }
    try {
      const mine = [...await this.exec.runningTasks(), ...own].filter(t => node === null || (vmid !== null && t.vmid === vmid) || (t.type === 'vzdump' && t.node === node))
      // The oldest: the one that is most likely to hang.
      const t = mine.sort((a, b) => a.since - b.since)[0]
      return t ? taskInWords(t, this.exec.now()) : null
    } catch (e: any) { return `Proxmox may be busy: its task list could not be read (${e?.message ?? e})` }
  }

  /** HyperProx's own restores over a guest: one may still wait for its task, or not know whether Proxmox will begin it. */
  private async restores(): Promise<RunningTask[]> {
    return (await restoresNow(this.cluster.id)).map(j => ({ node: j.guest.node, type: 'restore-over', vmid: j.guest.vmid, since: Date.parse(j.startedAt) }))
  }

  /** Whether noout is set right now. Throws when the OSD map cannot be read. */
  protected async nooutSet(): Promise<boolean> {
    const s = await this.exec.clusterStatus()
    const node = s.nodes.filter(n => n.online).map(n => n.name).sort()[0]
    if (!node) throw new Error('no online node to read the Ceph OSD map from')
    const flags = parseOsdFlags((await this.exec.nodeExec(node, CEPH_OSD_DUMP_COMMAND, undefined, 60_000)).output)
    if (!flags) throw new Error('could not read the Ceph OSD map flags')
    return flags.has('noout')
  }

  // --- Nodes ---------------------------------------------------------------------------

  /** The node's holds, pin and kernels. Throws when they cannot be read whole: unknown is never "none". */
  protected async nodeFacts(node: string): Promise<NodeFacts> {
    const r = await this.exec.nodeExec(node, NODE_FACTS_COMMAND, undefined, 60_000)
    const f = r.code === 0 ? parseNodeFacts(r.output) : null
    if (!f) throw new Error(`${node}'s package holds and kernel pin could not be read (${r.code === 0 ? 'incomplete answer' : `the command exited ${r.code}`})`)
    return f
  }

  protected rebootNeeded(f: NodeFacts): boolean { return nodeRebootNeeded(f) }

  /** Only a run a person started may be told not to wait. */
  protected startedByHand(job: JobRecord): boolean { return job.trigger === 'manual' && job.plan.reboots?.kind !== 'window' }

  protected async bootId(node: string): Promise<string> {
    const r = await this.exec.nodeExec(node, BOOT_ID, undefined, 20_000)
    const id = r.output.trim()
    if (r.code !== 0 || !/^[0-9a-f-]{36}$/.test(id)) throw new Error(`could not read ${node}'s boot id`)
    return id
  }

  protected async setStep(step: StepRecord, patch: Partial<Omit<StepRecord, 'id' | 'jobId'>>): Promise<StepRecord> {
    const s = await this.store.updateStep(step.id, patch)
    Object.assign(step, s)
    this.deps.emit?.({ kind: 'step', jobId: s.jobId, step: stepView(s) })
    return s
  }

  protected async setJob(id: string, patch: Partial<Omit<JobRecord, 'id'>>): Promise<JobRecord> {
    const j = await this.store.updateJob(id, patch)
    await this.emitJob(j)
    return j
  }

  protected async emitJob(j: JobRecord): Promise<void> {
    const { steps: _omit, ...job } = jobView(j)
    this.deps.emit?.({ kind: 'job', job })
  }

  /** Conditional status change, broadcast when it happened. */
  protected async transition(id: string, from: UpdatesJobStatus[], patch: Partial<Omit<JobRecord, 'id'>>): Promise<JobRecord | null> {
    const j = await this.store.transitionJob(id, from, patch)
    if (j) await this.emitJob(j)
    return j
  }

  /** Re-read before every step: a job someone cancelled, or that another path paused, stops here. */
  protected async stillRunning(jobId: string): Promise<boolean> {
    return (await this.store.getJob(jobId))?.status === 'running'
  }

  protected async startedRunning(jobId: string): Promise<void> {
    const f = this.onRunning.get(jobId)
    this.onRunning.delete(jobId)
    if (!f) return
    try { await f(jobId) } catch (e: any) { this.log(`[updates] after-start hook failed: ${e?.message ?? e}`, 'warn') }
  }

  protected async combine(gates: Promise<GateResult>[]): Promise<GateResult> {
    const all = await Promise.all(gates)
    const bad = all.filter(g => !g.ok)
    return bad.length ? { ok: false, reason: bad.map(g => g.reason).join('; ') } : { ok: true, reason: all.map(g => g.reason).join('; ') }
  }

  /** `stop`: end the wait early, as if the time were up (Cancel, where ending it is safe). */
  protected async waitFor(cond: () => Promise<boolean>, maxMs: number, stop?: () => boolean): Promise<boolean> {
    const deadline = this.exec.now() + maxMs
    for (;;) {
      try { if (await cond()) return true } catch { /* keep waiting */ }
      if (this.exec.now() >= deadline || stop?.()) return false
      // The last look is at the deadline itself, never after it.
      const next = Math.min(this.exec.now() + this.timing.pollMs, deadline)
      while (this.exec.now() < next && !stop?.()) await this.exec.sleep(stop ? Math.min(this.timing.waitSliceMs ?? DEFAULT_TIMING.waitSliceMs!, next - this.exec.now()) : next - this.exec.now())
    }
  }

  protected async mustExec(node: string, command: string, log: LineSink): Promise<void> {
    log(`${node}$ ${command}`)
    const r = await this.exec.nodeExec(node, command, log, 120_000)
    if (r.code !== 0) throw new Error(`"${command}" on ${node} failed: ${tail(r.output, 300).trim()}`)
  }

  /** Another online node, to run cluster commands from while `node` is down. */
  protected async peerOf(node: string): Promise<string> {
    const s = await this.exec.clusterStatus()
    const peer = s.nodes.filter(n => n.online && n.name !== node).map(n => n.name).sort()[0]
    if (!peer) throw new Error(`no other online node to coordinate ${node}'s reboot from`)
    return peer
  }

  protected async guestMap(): Promise<Map<number, GuestListing>> {
    return new Map((await this.exec.listGuests()).map(g => [g.vmid, g]))
  }

  protected async inventory(policy: Policy, composeFor?: Set<number>, onlyGuests?: Set<number>, more: Partial<InventoryOptions> = {}): Promise<InventoryResult> {
    const opts = this.inventoryOptions()
    if (composeFor) opts.discoverCompose = composeFor
    if (onlyGuests) opts.onlyGuests = onlyGuests
    const r = await readInventory(this.exec, policy, { rebootPending: this.rebootPending, apps: this.deps.apps, ...opts, ...more })
    this.deps.onInventory?.(r)
    return r
  }

  /** How this cluster's inventory is read: home as always; a remote through apt's simulation, with backups. */
  inventoryOptions(): { noSelf?: boolean; self?: InventoryOptions['self']; nodePreview?: 'apt-simulation'; backups?: boolean; noSnapshotAck?: boolean; apps?: undefined; discoverCompose?: 'policy' | 'all' | Set<number>; onlyGuests?: Set<number> } {
    const compose = this.deps.discoverCompose ? { discoverCompose: 'policy' as const } : {}
    return this.remote ? { noSelf: true, nodePreview: 'apt-simulation', backups: true, noSnapshotAck: true, apps: undefined, ...compose } : { self: (l, p) => this.selfNow(p, l), ...compose }
  }

  private selfVmid(inv: InventoryResult, policy: Policy): number | null {
    if (this.remote) return null
    return selfVmidOf(inv.inventory, policy)
  }

  private ownSeen: { at: number; vmid: number | null } | null = null
  /** Which guest HyperProx itself runs in, asked now. A certain answer is kept for 10 minutes; "could not tell" never is, and `again` asks anew. */
  protected async selfNow(policy: Policy, guests?: GuestListing[], again = false): Promise<SelfAnswer> {
    const listing = guests ?? await this.exec.listGuests()
    if (!again && !policy.selfVmid && this.ownSeen && this.exec.now() - this.ownSeen.at < 600_000) {
      const vmid = this.ownSeen.vmid
      return { vmid, node: listing.find(g => g.vmid === vmid)?.node ?? null, unsure: [], unsureNodes: [] }
    }
    const { keep, ...a } = await readSelf(this.exec, policy, listing, this.deps.local, this.remote)
    if (keep) this.ownSeen = { at: this.exec.now(), vmid: a.vmid }
    return a
  }

  /** Whether a guest is HyperProx's own, or could be: then a run does not restart it. */
  protected async ownOrUnsure(vmid: number, policy: Policy, again = false): Promise<'own' | 'unsure' | null> {
    const s = await this.selfNow(policy, undefined, again)
    return s.vmid === vmid ? 'own' : s.unsure.includes(vmid) ? 'unsure' : null
  }

  protected async mustGet(id: string): Promise<JobRecord> {
    const j = await this.store.getJob(id)
    if (!j) throw new JobStateError(`No job ${id}`)
    return j
  }

  protected log(msg: string, level?: 'warn' | 'error') { this.deps.log?.(`[updates] ${msg}`, level) }
}
