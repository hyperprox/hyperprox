// =============================================================================
//  HyperProx — Updates: runner
//
//  Executes a plan one step at a time, checks gates between steps, and writes
//  every state change to the store before acting on it, so a restart finds the
//  job where it stopped.
//
//  How it stops:
//    - preflight fails             → the job fails before anything changed
//    - a gate fails between steps  → the job PAUSES; a person presses Resume
//    - a guest fails               → other guests carry on; the Ceph and node
//                                    phases wait (pause) until it is resolved
//    - a node does not come back   → the job FAILS and leaves `noout` and HA
//                                    maintenance on; clearing them is a person's call
//    - HyperProx restarts mid-job  → between two steps, or while the handoff updates HyperProx's own machine (always the
//                                    last step), the job carries on by itself; a step that was cut off in a state
//                                    nobody knows pauses it for a person
//    - HyperProx locks mid-job     → the job is held, with the reason and a limit, and carries on after the next sign-in.
//                                    It never keeps HyperProx unlocked
//    - it waits (viewers, Ceph, HA)→ the job says what for and when it gives up, and Cancel ends the wait within seconds
//
//  Commands come from commands.ts; side effects go through the injected
//  executor, so every path here runs in tests against a fake.
// =============================================================================

import os from 'node:os'
import { planHash, PLAN_CHANGED } from './plan-hash'
import type { UpdatesClusterRef, UpdatesInventory, UpdatesItemOutcome, UpdatesPlan, UpdatesPlanItem, UpdatesRebootPreview, UpdatesRebootResult, UpdatesRebootRun, UpdatesReport, UpdatesStepAction, UpdatesTargetOutcome, UpdatesHold, UpdatesViewerWait, UpdatesWsPayload } from './types'
import { PlaybackNeeds, type Concern } from './playback'
import type { UpdatesExecutor, GuestListing, LineSink } from './executor'
import { parseOsdOkToStop, parseCephState, parseOsdFlags, judgeRestoredState, type CephState } from './ceph-safety'
import { prepareAptCache, type AptCacheHook } from './apt-cache'
import { SAFETY_SKIP, osdVerdict, osdNames, monVerdict, annotatePlanSafety, withoutSafetyNote } from './ceph-checks'
import { type PolicyLoad, type Policy, guestPolicy, nodePolicy, effectiveUpgrade, anyProtectionBlock } from './policy'
import { shortReason } from '../redact-addresses'
import { readInventory, findSelfGuest, selfVmidOf, type InventoryOptions, type InventoryResult } from './inventory'
import { buildPlan, detailKey, DETAIL, orderNodes } from './planner'
import { guestPolicyRefusal, nodePolicyRefusal, immovableReason, inPlaceAllowed, newestKernel, nodeRebootNeeded, parseQuorumTool, QUORUM_VOTES_COMMAND, rebootQuorumGate, SELF_GUEST_WORDS, type HaRule, type QuorumVotes } from './reboots'
import {
  preflight, quorumGate, cephGate, cephGateRetrying, haGate, haGateRetrying, holdsPinGate, freeSpaceGate, streamGate, judgeCeph, judgeCephSettled,
  unknownPolicyNodes, quorumHaGates, type GateResult,
} from './gates'
import {
  GUEST_REFRESH_SCRIPT, GUEST_UPGRADE_SCRIPT, NODE_FACTS_COMMAND, NODE_SERVICES_COMMAND, NODE_REBOOT_COMMAND,
  CEPH_NOOUT_SET, CEPH_NOOUT_UNSET, cephInstallCommand, cephRestartCommand, cephOsdRestartCommand,
  CEPH_STATE_COMMAND, CEPH_OSD_DUMP_COMMAND, cephOsdOkToStopCommand, guestCheckScript, guestDockerScript,
  gateHaRestartCommand, guestRebootCommand, guestStartCommand, haMaintenance, haSetState, isCephPackage, kernelPurgeCommand, kernelsToRemove, nodeUpgradeCommand,
  nodeSimulateCommand, parseAptSimulation, REMOTE_NODE_SERVICES_COMMAND, GUEST_PENDING_SCRIPT, parseGuestPending,
  installedVersionsCommand, parseInstalledVersions, readBackProblems,
  parseNodeFacts, tail, type NodeFacts,
  nodePackagesCommand, nodePackagesSimulateCommand, guestPackagesScript, isGuardedKernelPackage, PKG_NAME,
  COMPOSE_LS_SCRIPT, parseComposeLs, composeProjectScript, GUEST_REBOOT_REQUIRED_SCRIPT,
} from './commands'
import { REBOOT_LOCK_CHECK_COMMAND } from '../scheduler-credential/gate'
import { currentScheduler } from '../scheduler-credential'
import { hasIgnoreTag } from '../guest-guard'
import { homeGuards } from './guards'
import { LOOK_INSIDE_WORDS, lookInsideList, lookInsideReason } from './look-inside'
import { refreshLists } from './refresh'
import { FRESH_MS, isFresh } from './pool'
import {
  buildSelectedPlan, parseTargetId, packagesOf, composeKeyOf, DEPENDS_ON, MAX_SELECTION, nodeGuarded, type GuardContext,
} from './targets'
import { APT_RUNNING_SCRIPT, handoffNodeOf, handoffTag, handoffLeft, handoffUnit, readHandoff, readHandoffFlags, selfGuestScript, selfNodeRebootScript, startHandoff } from './handoff'
import { type AppEnv, APPROVAL_ID, runAppStep, restoreApp } from './apps'
import { selfMayUpdate } from './self-apps'
import { registerLongJob, endLongJob } from '../long-jobs'
import { ActiveJobError, CANCELLING_REASON, CANCELLING_SELF_REASON, isCancelling, TERMINAL, WAITING_PREFIX, jobView, runKind, stepView, type JobRecord, type StepRecord, type UpdatesStore } from './store'
import type { UpdatesJobStatus } from './types'
import type { NotifyEventInput, Severity } from '../notify/types'
import { leftLine, parseLeft, leftSentence, isBehind, splitHeld, type LeftBehind } from './behind'
import { auditBy } from '../http/request-actor'
import { itemLines } from './item-lines'
import { alertReason } from './alert-words'
import { deployRunning, DEPLOY_RUNNING_MESSAGE, isUpdatingItself, UPDATING_MESSAGE } from '../maintenance'

export class PolicyRequiredError extends Error {
  constructor(detail?: string) {
    super(`A real run needs a valid policy file (config/updates.yaml). ${detail ?? 'See config/updates.example.yaml.'} Dry runs work without one.`)
    this.name = 'PolicyRequiredError'
  }
}
export class JobStateError extends Error {
  constructor(message: string) { super(message); this.name = 'JobStateError' }
}
export { ActiveJobError }

export interface RunnerTiming {
  nodeReturnMs:    number   // a rebooting node must be back within this
  rebootSettleMs:  number   // wait before the first "is it back" poll
  pollMs:          number
  streamRecheckMs: number
  haDrainMs:       number
  cephSettleMs:    number
  /** A Ceph gate that fails only on transient warnings re-checks this often, for this long, before it pauses. */
  transientPollMs?: number
  transientWaitMs?: number
  /** Maintenance this run set on a node is given this long to end before the HA gate pauses the run. */
  haMaintenanceWaitMs?: number
  guestBootMs:     number
  handoffPollMs:   number
  handoffMaxMs:    number
  /** Automatic reboots: how often viewers are asked again while a reboot waits for them. */
  rebootStreamRecheckMs?: number
  /** Every wait sleeps in slices of this length, so Cancel is noticed within one slice. */
  waitSliceMs?: number
  /** How long a held run (HyperProx locked) waits for somebody to sign in before it is stopped. */
  holdMaxMs?: number
  /** The same for a run that still has a node to restart: nobody expects that the next morning. */
  holdRebootMaxMs?: number
  /** A handoff that still answers "running" this long after it began is not waited for any more (it is not called finished either). */
  handoffHungMs?: number
}

/** A time of day in Toronto (the UI's clock), 24 h, e.g. "01:00". */
export function torontoClock(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Toronto', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms))
}

export const DEFAULT_TIMING: RunnerTiming = {
  nodeReturnMs:    15 * 60_000,
  rebootSettleMs:  60_000,
  pollMs:          15_000,
  streamRecheckMs: 5 * 60_000,
  haDrainMs:       10 * 60_000,
  cephSettleMs:    10 * 60_000,
  guestBootMs:     5 * 60_000,
  handoffPollMs:   10_000,
  handoffMaxMs:    40 * 60_000,
  rebootStreamRecheckMs: 10 * 60_000,
  waitSliceMs: 5_000,
  holdMaxMs: 24 * 60 * 60_000,
  holdRebootMaxMs: 60 * 60_000,
  handoffHungMs: 3 * 60 * 60_000,
}

/** What a manual run of chosen targets may carry: the plan hash it was confirmed against, and what to do once it runs. */
export interface StartOptions {
  planHash?: string
  /** Called once, when the run actually starts running (confirmed, or its plan matched): never for a plan that is cancelled or expires. */
  onRunning?: (jobId: string) => Promise<void> | void
  /** Restart a guest right after its update when it says it needs one (never HyperProx's own guest, never one the policy says not to). */
  restartGuests?: boolean
}

export interface RunnerDeps {
  store:      UpdatesStore
  exec:       UpdatesExecutor
  loadPolicy: () => PolicyLoad
  emit?:      (payload: UpdatesWsPayload) => void
  /** Called with every inventory the runner reads, so the API's cache stays current. */
  onInventory?: (r: InventoryResult) => void
  /** Called once after a job reaches done, failed or cancelled and its lock is released. */
  onJobFinished?: (job: JobRecord) => void
  /** Called when a run stopped half-way and waits for a person (it still holds the one-job lock). */
  onJobPaused?: (job: JobRecord) => void
  /**
   * The last inventory read of this cluster (the API's cache). A preflight takes every guest read less than 15 minutes ago
   * from it instead of asking again, so a run straight after a check, or after a cancel, goes to the machines it touches.
   */
  cachedInventory?: () => UpdatesInventory | null
  /** Some machines were read again on their own (a guest a run just finished, the machines a run touched): merged into the cache and pushed to the page. */
  onMachines?: (inv: UpdatesInventory) => void
  /** The notification bus (lib/notify). Without it, nothing is announced. */
  publish?:   (e: NotifyEventInput) => Promise<void>
  log?:       (msg: string, level?: 'warn' | 'error') => void
  hostname?:  string
  timing?:    Partial<RunnerTiming>
  /** App-update providers. Without it, no app is looked for or planned. */
  apps?:      AppEnv
  /** The cluster this runner works on. Default: the home cluster. */
  cluster?:   UpdatesClusterRef
  /**
   * A remote cluster: previews come from apt's simulation, no HyperProx self-detection, no Ceph phase, every
   * upgrade is read back, nodes are never rebooted automatically, and a one-node server skips quorum and HA
   * (saying so). Home leaves this unset and behaves exactly as before.
   */
  remote?:    boolean
  /**
   * Throws when a stored job may not be acted on any more: it was planned for another connection to this
   * cluster (the address, certificate or token changed since). lib/updates/cluster-store.ts provides it.
   */
  checkJob?:  (job: JobRecord) => void
  /**
   * Read compose projects as projects (name and files) where the policy turns docker on, so each can be chosen on its
   * own (production, home and remote). Every other guest is looked at only when a person asks for it (inventory `discover`).
   */
  discoverCompose?: boolean
  /**
   * What the plug-ins say about guests (lib/updates/guards.ts): compose projects a plug-in's page manages, guests a
   * plug-in's long job is busy in. Home only. Default: read live (homeGuards).
   */
  guards?: () => Promise<GuardContext>
  /**
   * The package cache (lib/updates/apt-cache.ts): asked just before apt runs on a guest, or on a node when the
   * cluster's setting turns nodes on. Never fails a step. Without it, apt runs exactly as before.
   */
  aptCache?: AptCacheHook
  /** Whether HyperProx is unlocked now. Without it (tests), it always is. */
  isUnlocked?: () => boolean
  /** When the idle lock is due (ms), or null when that is not known, and how long HyperProx may be idle. */
  lockOutlook?: () => { at: number | null; idleMs: number }
  /** Whether scheduled maintenance can run while HyperProx is locked (the sealed scheduler credential is there and on). */
  runsWhileLocked?: () => boolean
  /** Why the person who started a run may not have it carried on for them any more (removed, no longer admin), or null. */
  startedByChanged?: (email: string, sinceMs: number) => Promise<string | null>
}

type Outcome =
  | { status: 'ok' | 'skipped'; reason?: string; output?: string }
  | { status: 'failed'; reason: string; output?: string; fatal?: boolean }

/** Thrown where a run must stop and wait for HyperProx to be unlocked. `keep`: the step in progress goes on outside the API. */
class Held extends Error {
  /** `never`: the idle lock is shorter than the step may take, so waiting for a sign-in would not help: why, in words. */
  constructor(readonly kind: 'locked' | 'lock-soon', readonly keep = false, readonly about = '', readonly never = '') { super(never || `held: ${kind}`); this.name = 'Held' }
}
/** Steps cut off by a restart or a lock that may simply run again: they change nothing in the machine. */
const SAFE_TO_REPEAT: UpdatesStepAction[] = ['snapshot', 'check']

/** Steps that belong to the guest phase. */
const GUEST_ACTIONS: UpdatesStepAction[] = ['snapshot', 'apt', 'apt-packages', 'docker', 'app-config', 'app', 'check']
const isGuestStep = (s: StepRecord) => GUEST_ACTIONS.includes(s.action)
const PRE_STEPS = 2   // preflight, refresh

/** Why a run that started while HyperProx was locked leaves a step out: the nodes let its key do the fixed maintenance commands only. */
const GATED_LEFT = 'this run started while HyperProx was locked. It waits for an update started while signed in'
/** The nodes' gate restarts one only when every node has been up this long (lib/scheduler-credential/gate.ts). */
export const GATE_REBOOT_GAP_MS = 30 * 60_000

const AFTER_GUEST_FAILURE = 'an earlier step for this guest failed'
/** A chosen item stopped at a failed step: the rest of that item is not run. */
const AFTER_ITEM_FAILURE = 'an earlier step of this item failed'
/** A vzdump was running where the item would act: the item is left alone, and Resume tries it again. */
const BACKUP_RUNNING = 'not run: a backup is running'
/** Node steps whose failure, in a run of chosen targets, stops only their own item and the items that wait for it. */
const ISOLATED_NODE_ACTIONS: UpdatesStepAction[] = ['node-upgrade', 'node-packages', 'kernel-cleanup']
/** A plug-in's long job was running in the guest (lib/updates/guards.ts words it): Resume tries the guest again. */
const PLUGIN_BUSY = /^not run: .*nothing in it is updated until that finishes$/
const retryable = (r: string | null | undefined) => !!r && (r === AFTER_GUEST_FAILURE || r === AFTER_ITEM_FAILURE || r.startsWith(DEPENDS_ON) || r.startsWith(BACKUP_RUNNING) || PLUGIN_BUSY.test(r))
const STALE_NOOUT = 'Ceph noout is set — left by an earlier run that stopped (a failed OSD restart, a node that did not return, a HyperProx restart mid-step) or set by hand. Nothing restarts or reboots while it is set: bring every OSD back up, then clear it with `ceph osd unset noout`'
/** Steps on machines that do not depend on each other's order (Ceph's do, and HyperProx's own comes last). */
const MOVABLE_ACTIONS: UpdatesStepAction[] = ['node-upgrade', 'node-packages', 'node-reboot', 'kernel-cleanup', 'guest-reboot']
const INTERRUPTED = 'interrupted by a HyperProx restart'
/** An automatic reboot run reached the end of its window: what is left waits for the next one. */
const WINDOW_CLOSED = 'the reboot window closed; it waits for the next window'
/** A plan nobody confirmed within this long is cancelled; nothing was changed. */
export const PLAN_EXPIRY_MS = 24 * 60 * 60_000
export const PLAN_EXPIRED_REASON = 'Not confirmed within a day; nothing was changed'
const NOT_FINISHED: UpdatesJobStatus[] = ['planned', 'awaiting-confirm', 'running', 'paused']
const SNAPSHOT_PREFIX = 'hp-upd-'
export const BOOT_ID = 'cat /proc/sys/kernel/random/boot_id'
export { SAFETY_SKIP }

// Reasons a step is skipped in an ordinary, healthy run: not worth more than an "info" message.
const ROUTINE_SKIP = /^(no reboot needed|no Ceph packages pending|cancelled|the run stopped before|reboot: manual|no snapshot possible|rolled back to)/

/** info if all went well, warning if anything failed or was held back by a gate, critical if a node update failed. */
export function reportSeverity(status: string, steps: StepRecord[]): Severity {
  if (steps.some(s => s.status === 'failed' && (s.action === 'node-upgrade' || s.action === 'node-reboot'))) return 'critical'
  if (status === 'failed' || status === 'paused' || steps.some(s => s.status === 'failed')) return 'warning'
  if (steps.some(s => s.status === 'skipped' && s.reason && !ROUTINE_SKIP.test(s.reason))) return 'warning'
  return 'info'
}

/** Steps a safety check turned into a dry run. Never a success, whatever the job status. */
export function safetySkips(steps: StepRecord[]): StepRecord[] {
  return steps.filter(s => s.status === 'skipped' && (s.reason ?? '').startsWith(SAFETY_SKIP))
}

export class UpdatesRunner {
  private store: UpdatesStore
  private exec: UpdatesExecutor
  private timing: RunnerTiming
  private driving: Promise<void> = Promise.resolve()
  private cancelRequested = new Set<string>()
  private pausedTold = new Map<string, string>()
  /** Plan hashes a manual run was confirmed against, and what to do once it runs, by job id (see plan-hash.ts). */
  private expectedHash = new Map<string, { hash: string; actor?: string }>()
  private onRunning = new Map<string, (jobId: string) => Promise<void> | void>()
  /** Jobs that restart a guest when its update says it needs one, and the restart each node is doing now (one at a time per node). */
  private restartGuestsJobs = new Set<string>()
  private nodeRestarts = new Map<string, Promise<unknown>>()
  private runStartedAt = new Map<string, number>()
  /** Whether the cluster has Ceph, asked once per job (see executor.cephPresent). */
  private cephKnown = new Map<string, boolean>()
  /** Nodes this run put into HA maintenance (so the HA gate can wait for them to leave it, and only them). */
  private ownMaintenance = new Set<string>()
  /** Nodes whose reboot a run deferred. Seeded from the last finished job at start-up. */
  readonly rebootPending = new Set<string>()
  /** Jobs this process is driving now (an automatic reboot run found after a restart is not, until it is continued). */
  private live = new Set<string>()
  /** Flags this process set and has not cleared, by node: the only ones it ever clears. */
  private ownFlags = new Map<string, { maintenance: boolean; noout: boolean }>()
  /** The last run that gave up on a handoff still running, if any; undefined: not looked up yet. */
  private unendedJob: string | null | undefined = undefined
  /** A guest that must wait because of the lock; the run is held once the guests beside it are done. */
  private guestHeld = new Map<string, Held>()
  /** Restarts an admin told not to wait for viewers, by step id. */
  private viewersOverruled = new Set<string>()

  constructor(private deps: RunnerDeps) {
    this.store = deps.store
    this.exec = deps.exec
    this.timing = { ...DEFAULT_TIMING, ...(deps.timing ?? {}) }
  }

  /** Resolves when the job currently being driven stops (for tests and shutdown). */
  idle(): Promise<void> { return this.driving }

  private get remote(): boolean { return !!this.deps.remote }
  /** This run is on the scheduler's own credential, whose key the nodes hold to fixed maintenance commands. */
  private get gated(): boolean { return !this.remote && !!this.exec.gated?.() }
  /** Read fresh every time it is asked: a plug-in's job may have started, or a project been added, since the plan. */
  private async guardContext(): Promise<GuardContext> {
    if (this.remote) return {}
    return (this.deps.guards ?? homeGuards)()
  }
  get cluster(): UpdatesClusterRef { return this.deps.cluster ?? { id: 'home', name: 'Home cluster', kind: 'home' } }

  /** The plan context every buildPlan here uses. */
  planContext(inv: InventoryResult, policy: Policy, extra: { scope?: 'all' | 'guests'; approvals?: string[]; appProviders?: string[]; policyNote?: string }) {
    return { selfVmid: this.selfVmid(inv, policy), remote: this.remote || undefined, ...extra }
  }

  // ===========================================================================
  //  Public operations
  // ===========================================================================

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
  private refuseDuringDeploy(what: 'new' | 'continue'): void {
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
  private async refuseWhileUnended(): Promise<void> {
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

  private startedBy(actor?: string): Pick<UpdatesPlan, 'startedBy'> {
    return actor ? { startedBy: { email: actor, at: new Date(this.exec.now()).toISOString() } } : {}
  }

  /** The step whose work goes on in the handoff, outside the API, if there is one. */
  private async handoffOut(jobId: string): Promise<StepRecord | null> {
    return (await this.store.getSteps(jobId)).find(s => s.status === 'running' && s.action === 'self' && !!handoffNodeOf(s.detail)) ?? null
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
    const isSelf = await this.isSelfNode(node, load.policy)
    const step = isSelf
      ? { seq: 1, target: node, action: 'self' as const, detail: `${DETAIL.selfReboot} — requested by hand, through a handoff` }
      : { seq: 1, target: node, action: 'node-reboot' as const, detail: `${DETAIL.rebootAuto} — requested by hand` }
    // Asked for by name: it reboots whether or not the node says it needs to (the plan's `forced`, never its words).
    const plan: UpdatesPlan = { steps: [step], warnings: [], forced: [1], stepOffset: 1, ...this.startedBy(actor) }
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
      if (pre.status !== 'ok') return void await this.finish(job.id, 'failed', `Preflight stopped the reboot: ${pre.reason}`)
      if (this.cancelRequested.has(job.id)) return this.cancelNow(job.id)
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

  private async runningGuestsOn(node: string): Promise<UpdatesRebootPreview['goingDown']> {
    const out: UpdatesRebootPreview['goingDown'] = []
    for (const g of (await this.exec.listGuests()).filter(x => x.node === node && x.running && !x.template).sort((a, b) => a.vmid - b.vmid)) {
      let onboot = false
      try { onboot = String((await this.exec.guestConfig(g)).onboot ?? '0') === '1' } catch { /* unknown: treated as not starting */ }
      out.push({ vmid: g.vmid, type: g.type, name: g.name, onboot })
    }
    return out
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
        const g = await this.combine((await quorumHaGates(this.exec, true)).map(x => Promise.resolve(x)))
        return g.ok ? { status: 'ok', output: g.reason } : { status: 'failed', reason: g.reason }
      })
      if (pre.status !== 'ok') return void await this.finish(job.id, 'failed', `Preflight stopped the reboot: ${pre.reason}`)
      if (this.cancelRequested.has(job.id)) return this.cancelNow(job.id)
      await this.execute(job.id)
    })
    return job
  }

  // ===========================================================================
  //  Automatic reboots: a rolling reboot as its own job
  // ===========================================================================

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
    const guests = await this.exec.listGuests()
    const self = this.remote ? null : findSelfGuest(guests, load.policy, this.deps.hostname)
    // Policy order, HyperProx's own node at the very end.
    const ordered = orderNodes(status.nodes.filter(n => opts.nodes.includes(n.name)).map(n => ({ node: n.name, isSelf: self?.node === n.name } as any)), load.policy).map(n => n.node as string)
    const planSteps: UpdatesPlan['steps'] = []
    // HyperProx's own node is the very last step, after the guests too: that restart takes HyperProx away, and nothing
    // may be left to do that a locked HyperProx could not.
    for (const n of ordered.filter(n => self?.node !== n)) {
      planSteps.push({ seq: planSteps.length + 1, target: n, action: 'node-reboot', detail: `${DETAIL.rebootAuto} — automatic reboot, one node at a time` })
    }
    for (const vmid of [...opts.guests].sort((a, b) => a - b)) {
      planSteps.push({ seq: planSteps.length + 1, target: String(vmid), action: 'guest-reboot', detail: 'the guest asks for a reboot (/run/reboot-required)' })
    }
    for (const n of ordered.filter(n => self?.node === n)) {
      planSteps.push({ seq: planSteps.length + 1, target: n, action: 'self', detail: `${DETAIL.selfReboot} — automatic reboot of HyperProx's own node, through a handoff from another node` })
    }
    const reboots: UpdatesRebootRun = {
      kind: opts.kind, windowEnd: new Date(opts.windowEnd).toISOString(), quiet: opts.quiet,
      nodes: ordered, guests: [...opts.guests].sort((a, b) => a - b), skipped: opts.skipped ?? [], results: {}, leftOn: null,
    }
    const plan: UpdatesPlan = {
      steps: planSteps, warnings: [], stepOffset: 1, reboots, ...(opts.kind === 'now' ? this.startedBy(opts.actor) : {}),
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
      if (pre.status !== 'ok') return void await this.finish(job.id, 'failed', `Nothing was rebooted: ${pre.reason}`)
      if (this.cancelRequested.has(job.id)) return this.cancelNow(job.id)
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

  /** The automatic reboot run in a job's plan, if it is one. */
  private async rebootRunOf(jobId: string): Promise<UpdatesRebootRun | null> {
    return (await this.store.getJob(jobId))?.plan?.reboots ?? null
  }

  /** Record what one machine's reboot did, in the job's plan (it survives a restart with the job). */
  private async noteReboot(jobId: string, target: string, patch: UpdatesRebootResult): Promise<void> {
    const job = await this.store.getJob(jobId)
    const rr = job?.plan?.reboots
    if (!job || !rr) return
    const results = { ...rr.results, [target]: { ...(rr.results[target] ?? {}), ...patch } }
    await this.store.updateJob(jobId, { plan: { ...job.plan, reboots: { ...rr, results } } })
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

  /** The guests running on a node now, with whether HA manages them, for the check after it is back. */
  private async snapshotRunning(node: string): Promise<{ vmid: number; type: 'lxc' | 'qemu'; name: string; onboot: boolean; ha: boolean }[]> {
    const ha = new Set(await this.exec.haResources().catch(() => [] as string[]))
    return (await this.runningGuestsOn(node)).map(g => ({ ...g, ha: ha.has(`${g.type === 'lxc' ? 'ct' : 'vm'}:${g.vmid}`) }))
  }

  /** Guests on `node` that cannot move to another node, in words; empty when HA maintenance can empty it. */
  private async immovableOn(node: string): Promise<string[]> {
    const ha = new Set(await this.exec.haResources())
    let rules: HaRule[] = []
    try { rules = this.exec.haRules ? await this.exec.haRules() : [] } catch { rules = [] }
    // Disks on storage only this node reaches: judged when the storage list can be read, else left to the drain.
    let storages: Map<string, boolean> | null = null
    try { storages = this.exec.sharedStorages ? await this.exec.sharedStorages() : null } catch { storages = null }
    const out: string[] = []
    for (const g of (await this.exec.listGuests()).filter(x => x.node === node && x.running && !x.template)) {
      if (!ha.has(`${g.type === 'lxc' ? 'ct' : 'vm'}:${g.vmid}`)) continue   // not HA: it stops with the node either way
      const why = immovableReason(g, await this.exec.guestConfig(g), rules, storages)
      if (why) out.push(`${g.vmid} (${g.name || g.type}): ${why}`)
    }
    return out
  }

  /** Corosync's votes, read on a peer; null when they cannot be read (then one vote per node is counted). */
  private async votesNow(peer: string): Promise<QuorumVotes | null> {
    try { const r = await this.exec.nodeExec(peer, QUORUM_VOTES_COMMAND, undefined, 30_000); return parseQuorumTool(r.output) } catch { return null }
  }

  /** Quorum now, and still with `node` gone: every node online. Asked again right before the reboot command. */
  private async quorumNow(node: string, peer: string, rr: boolean): Promise<GateResult> {
    const q = await quorumGate(this.exec)
    if (!q.ok || !rr) return q
    try { return rebootQuorumGate(await this.exec.clusterStatus(), node, await this.votesNow(peer)) }
    catch (e: any) { return { ok: false, reason: `could not read cluster status: ${e?.message ?? e}` } }
  }

  /**
   * Restarting guests in place relies on HA freezing them while the node reboots (shutdown_policy freeze, or
   * conditional, Proxmox's default). With failover or migrate HA would try to start them elsewhere, which they
   * cannot do: refused, with nothing changed. Unreadable is refused too.
   */
  private async inPlaceGate(): Promise<GateResult> {
    if (!this.exec.haShutdownPolicy) return { ok: false, reason: "HA's shutdown policy could not be read" }
    try {
      const p = await this.exec.haShutdownPolicy()
      return inPlaceAllowed(p) ? { ok: true, reason: `HA shutdown policy ${p}` }
        : { ok: false, reason: `HA's shutdown policy is ${p}, so HA would not restart these guests on this node; set it to freeze or conditional (Datacenter, Options, HA settings), or reboot this node by hand` }
    } catch (e: any) { return { ok: false, reason: `HA's shutdown policy could not be read (${e?.message ?? e})` } }
  }

  /**
   * After a node is back: every guest that was running on it is running again somewhere. HA guests come back by
   * themselves (moved back after maintenance, or restarted in place); a non-HA guest set to start at boot is started
   * by Proxmox; any other non-HA guest that was running is started here. Leave-alone guests are never started by
   * HyperProx; they are reported.
   */
  private async guestsBack(jobId: string, node: string, before: { vmid: number; type: 'lxc' | 'qemu'; name: string; onboot: boolean; ha: boolean }[], policy: Policy, log: LineSink): Promise<GateResult> {
    if (!before.length) return { ok: true, reason: 'no guests were running on it' }
    const name = (g: { vmid: number; name: string }) => `${g.vmid} (${g.name})`
    const running = async () => new Set((await this.exec.listGuests()).filter(g => g.running).map(g => g.vmid))
    await this.waitFor(async () => { const r = await running(); return before.filter(g => g.ha || g.onboot).every(g => r.has(g.vmid)) }, this.timing.guestBootMs)
    let now = await running().catch(() => new Set<number>())
    const started: string[] = []
    const leftAlone: string[] = []
    const listing = await this.guestMap().catch(() => new Map<number, GuestListing>())
    const inside = await lookInsideList(this.exec)
    for (const g of before.filter(x => !x.ha && !now.has(x.vmid))) {
      const cur = listing.get(g.vmid)
      if (!cur) continue
      const off = hasIgnoreTag(cur.tags) || guestPolicy(policy, g.vmid).excluded || guestPolicy(policy, g.vmid).neverStart || lookInsideReason(inside, cur) !== null
      if (off) { leftAlone.push(name(g)); continue }
      const cmd = guestStartCommand(g.type, g.vmid)
      log(`${cur.node}$ ${cmd}`)
      const r = await this.exec.nodeExec(cur.node, cmd, log, 120_000).catch((e: any) => ({ code: -1, output: String(e?.message ?? e), timedOut: false }))
      if (r.code === 0) started.push(name(g))
    }
    if (started.length) await this.waitFor(async () => { const r = await running(); return before.filter(g => !g.ha && !leftAlone.includes(name(g))).every(g => r.has(g.vmid)) }, this.timing.guestBootMs)
    now = await running().catch(() => new Set<number>())
    const back = before.filter(g => now.has(g.vmid)).map(name)
    const missing = before.filter(g => !now.has(g.vmid) && !leftAlone.includes(name(g))).map(name)
    await this.noteReboot(jobId, node, { back, started })
    const words = [
      back.length ? `running again: ${back.join(', ')}` : '',
      started.length ? `started by HyperProx (not in HA, were running before): ${started.join(', ')}` : '',
      leftAlone.length ? `left alone, not started by HyperProx: ${leftAlone.join(', ')}` : '',
    ].filter(Boolean).join('; ')
    return missing.length ? { ok: false, reason: `NOT running again after ${node}'s reboot: ${missing.join(', ')}${words ? `; ${words}` : ''}` } : { ok: true, reason: words || 'every guest is back' }
  }

  /** Automatic reboots: one guest that asks for a reboot. HA guests through ha-manager, never pct/qm. */
  private async guestRebootStep(jobId: string, step: StepRecord, policy: Policy, log: LineSink): Promise<Outcome> {
    const guest = (await this.guestMap()).get(Number(step.target))
    if (!guest) return { status: 'skipped', reason: `guest ${step.target} is no longer in the cluster` }
    if (!guest.running) return { status: 'skipped', reason: 'not running' }
    // Leave-alone, read now: tagged, excluded in the policy, or on Remote access's "never look inside" list.
    if (hasIgnoreTag(guest.tags)) return { status: 'skipped', reason: 'tagged hyperprox-ignore: left alone' }
    if (guestPolicy(policy, guest.vmid).excluded) return { status: 'skipped', reason: 'excluded in the Updates policy: left alone' }
    // HyperProx's own guest: rebooting it would stop this run. Its policy, read now, must still opt in.
    if (findSelfGuest(await this.exec.listGuests(), policy, this.deps.hostname)?.vmid === guest.vmid) return { status: 'skipped', reason: SELF_GUEST_WORDS }
    const refusal = guestPolicyRefusal(policy, guest.vmid)
    if (refusal) return { status: 'skipped', reason: refusal }
    const notInside = lookInsideReason(await lookInsideList(this.exec), guest)
    if (notInside) return { status: 'skipped', reason: `${LOOK_INSIDE_WORDS[notInside]}: left alone` }
    // Asked again now: a node reboot earlier in this run may already have restarted it.
    const r = await this.exec.guestExec(guest, GUEST_REBOOT_REQUIRED_SCRIPT, undefined, 30_000)
    if (r.code !== 0) return { status: 'failed', reason: `could not ask ${guest.vmid} whether it still needs a reboot` }
    if (!/HP_REBOOT_REQUIRED/.test(r.output)) return { status: 'skipped', reason: 'no reboot needed any more' }
    const quiet = await this.waitUntilClear(jobId, step, policy, log, () => this.backupBusy(guest.node, guest.vmid))
    if (!quiet.ok) return { status: 'skipped', reason: `${quiet.reason} — it waits for the next window` }
    if (this.cancelRequested.has(jobId)) return { status: 'skipped', reason: 'cancelled before the restart started — it waits for the next window' }
    if (await this.viewersAgain(jobId, step, policy, log)) return this.guestRebootStep(jobId, step, policy, log)
    const t0 = this.exec.now()
    const back = await this.rebootGuest(guest, log)
    if (!back.ok) return { status: 'failed', reason: back.reason }
    await this.noteReboot(jobId, step.target, { downSeconds: Math.round((this.exec.now() - t0) / 1000) })
    return { status: 'ok', output: `rebooted ${back.reason}` }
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

  // ===========================================================================
  //  Locked, or about to be
  // ===========================================================================

  /** HyperProx is locked and this work does not run with the scheduler's own credential: it has no logins to use. */
  private locked(): boolean { return !!this.deps.isUnlocked && !this.deps.isUnlocked() && !currentScheduler() }
  private mustBeOpen(keep = false): void { if (this.locked()) throw new Held('locked', keep) }

  /**
   * A step that leaves something on while it works (HA maintenance, noout) must be able to finish: locked half-way,
   * HyperProx could not clear it. So it does not begin when the idle lock is due before it would be done. The lock itself
   * is left alone: a run never keeps HyperProx unlocked.
   */
  private mustHaveTime(step: Pick<StepRecord, 'action' | 'detail' | 'target'>): void {
    this.mustBeOpen()
    this.needTime(this.timeNeeded(step), /reboot$/.test(step.action) ? step.target : '')
  }
  /** Throws when the idle lock is due within `ms`. When it is always shorter than that, no sign-in would help: it says so. */
  private needTime(ms: number, about = ''): void {
    this.mustBeOpen()
    const o = currentScheduler() ? null : this.deps.lockOutlook?.()
    if (!o || o.at === null || !ms || o.at - this.exec.now() >= ms) return
    const never = o.idleMs >= ms ? '' : `HyperProx locks itself after ${Math.round(o.idleMs / 60_000)} minutes without use, and ${about ? `restarting ${about}` : 'the next step'} may take ${Math.ceil(ms / 60_000)}. Locked half-way it could not turn off again what it turned on, so it does not begin. Set a longer idle lock, or let it run in the quiet window with "Scheduled maintenance runs while HyperProx is locked" on`
    throw new Held('lock-soon', false, about, never)
  }
  /** The longest a step may take that must not be locked half-way, with a little to spare; 0 for one that ends by itself without HyperProx. */
  private timeNeeded(step: Pick<StepRecord, 'action' | 'detail'>): number {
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
  private async hold(jobId: string, kind: UpdatesHold['kind'], about = '', forLock = false): Promise<void> {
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
  private scheduleEnd(job: JobRecord): number | null {
    if (job.trigger !== 'schedule' || job.plan.reboots) return null
    const from = job.plan.runStartedAt ? Date.parse(job.plan.runStartedAt) : job.startedAt.getTime()
    return from + this.deps.loadPolicy().policy.schedule.windowHours * 3_600_000
  }

  /** The person behind a run must still be allowed to have it done. A scheduled run has nobody behind it. */
  private async starterGone(job: JobRecord): Promise<string | null> {
    const by = job.plan.startedBy
    if (!by || !this.deps.startedByChanged) return null
    const why = await this.deps.startedByChanged(by.email, Date.parse(by.at)).catch(() => 'could not be checked')
    return why ? `The run does not carry on by itself: ${by.email}, who started it, ${why}` : null
  }

  /** A backup running on a machine the run still has to touch, in words, or null. */
  private async backupInTheWay(job: JobRecord): Promise<string | null> {
    if (!this.exec.backupTasks) return null
    const guests = await this.guestMap()
    for (const t of new Set((await this.store.getSteps(job.id)).filter(s => s.status === 'pending').map(s => s.target))) {
      const g = guests.get(Number(t))
      const busy = await this.backupBusy(g ? g.node : t, g ? g.vmid : null)
      if (busy) return busy
    }
    return null
  }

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

  private holdWords(h: UpdatesHold, about = ''): string {
    if (h.kind === 'restart') return 'HyperProx restarted during this run. It carries on by itself in a moment'
    const left = Date.parse(h.until) - this.exec.now()
    const limit = left > 12 * 3_600_000 ? 'within a day' : `by ${torontoClock(Date.parse(h.until))}`
    if (h.kind === 'lock-soon') return `HyperProx is about to lock itself, too soon to ${about ? `restart ${about}` : 'take the next step'} and check it is back. This run carries on by itself once HyperProx is used again ${limit}`
    return `HyperProx is locked, so this run is waiting. It carries on by itself when somebody signs in ${limit}`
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
      const why = `${/^A backup/.test(job.pauseReason ?? '') ? 'A backup was running' : hold.kind === 'restart' ? 'It could not carry on after HyperProx restarted' : hold.kind === 'lock-soon' ? 'There was never enough time before the idle lock' : 'HyperProx stayed locked'} until ${torontoClock(Date.parse(hold.until))}, so the run stopped. What was left is listed as not done; start a new run for it`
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
      const busy = await this.backupInTheWay(job).catch((e: any) => `whether one is could not be read: ${e?.message ?? e}`)
      if (busy) {
        const said = `A backup is running (${busy}). This run carries on by itself when it has finished, by ${torontoClock(Date.parse(hold.until))} at the latest`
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

  // ===========================================================================
  //  Waiting, seen and cancellable
  // ===========================================================================

  /** What the running job waits for, on the job itself so a reload shows it; null when it goes on. */
  private async waiting(jobId: string, words: string | null): Promise<void> {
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
  private stopWaiting(jobId: string): boolean { return this.cancelRequested.has(jobId) || this.locked() }

  /** How a gate that waits (Ceph warnings that pass by themselves, HA leaving maintenance) does so for a job. */
  private gateWait(jobId: string, maxMs: number) {
    const until = this.exec.now() + maxMs
    return {
      now: () => this.exec.now(), sleep: (ms: number) => this.nap(jobId, ms), stop: () => this.stopWaiting(jobId), maxMs, everyMs: this.timing.transientPollMs ?? 30_000,
      log: async (l: string) => { this.log(l); await this.waiting(jobId, `${l.replace(/^waiting for /, '')}; gives up at ${torontoClock(until)}`) },
    }
  }

  // ===========================================================================
  //  Preparation: preflight, refresh, plan
  // ===========================================================================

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
      if (appOnly) return this.appOnlyPreflight(box.inv, chosenGuests)
      // Chosen targets: the per-node gates cover the nodes it will act on and can (a node it cannot act on is refused
      // in the plan, with the reason, instead of stopping the run for every other target).
      const facts = box.inv.facts
      // A node whose reboot was chosen is always checked: one whose holds or pin are missing or unknown stops the run.
      const rebootOf = new Set(chosen ? chosen.flatMap(t => (t.kind === 'node-reboot' ? [t.node] : [])) : [])
      const only = allNodes ? undefined : new Set([...chosenNodes].filter(n => rebootOf.has(n) || (facts[n] && holdsPinGate(n, facts[n], nodePolicy(policy, n)).ok)))
      const pf0 = await preflight(this.exec, policy, facts, await this.ceph(jobId), this.remote, only)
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

    if (pre.status !== 'ok') return void await this.finish(jobId, 'failed', `Preflight stopped the run before anything changed: ${pre.reason}`)
    if (this.cancelRequested.has(jobId)) return this.cancelNow(jobId)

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

  // ===========================================================================
  //  Execution
  // ===========================================================================

  /** `continued`: it carries on by itself after a restart or a lock, so what it began with is checked again first. */
  private async execute(jobId: string, continued = false): Promise<void> {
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
        ? await this.combine([...(await quorumHaGates(this.exec, true)).map(g => Promise.resolve(g)), this.cephGateFor(jobId, policy)])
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
      if (rr && step.status === 'pending' && this.exec.now() >= Date.parse(rr.windowEnd)) {
        for (const s of (await this.store.getSteps(jobId)).filter(x => x.status === 'pending')) await this.setStep(s, { status: 'skipped', reason: WINDOW_CLOSED })
        break
      }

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

  /** A vzdump running on `node` (null: on any), or of guest `vmid`: in words, or null. A read that fails counts as running. */
  private async backupBusy(node: string | null, vmid: number | null): Promise<string | null> {
    if (!this.exec.backupTasks) return null
    try {
      const t = (await this.exec.backupTasks({ strict: true })).find(x => x.ok === null && (node === null || x.node === node || (vmid !== null && x.vmid === vmid)))
      return t ? `on ${t.node}${t.vmid !== null ? `, guest ${t.vmid}` : ''}` : null
    } catch (e: any) { return `whether one is could not be read: ${e?.message ?? e}` }
  }

  private async stopOnFailure(jobId: string, step: StepRecord, out: Outcome & { status: 'failed' }): Promise<void> {
    if (out.fatal) {
      await this.finish(jobId, 'failed', `${step.action} on ${step.target}: ${out.reason}`)
      return
    }
    await this.pause(jobId, `${step.action} on ${step.target} failed: ${out.reason}`)
  }

  private async runGuest(jobId: string, target: string, steps: StepRecord[], guest: GuestListing | undefined, policy: Policy): Promise<void> {
    // On a Resume the snapshot step already ran; its name is what a failed app step offers to roll back to.
    let snapshot: string | null = await this.snapshotOf(jobId, target)
    for (const step of steps.sort((a, b) => a.seq - b.seq)) {
      // Cancelled or locked: what is left of this guest stays pending, for the caller to end or to hold.
      if (this.cancelRequested.has(jobId) || this.locked()) return
      try { this.mustHaveTime(step) } catch (e) { if (e instanceof Held) { this.guestHeld.set(jobId, e); return } throw e }
      if (!guest) { await this.setStep(step, { status: 'failed', reason: `guest ${target} is no longer in the cluster` }); return this.skipRest(steps, step) }
      const out = await this.runStep(jobId, step, async log => {
        // Upgraded like any guest, HyperProx's own container would cut this very run off. It normally goes last, through
        // the handoff; when which guest it is cannot be told (two have its name), none of them is touched.
        if (step.action !== 'snapshot' && !this.remote && guest.type === 'lxc' && guest.name === (this.deps.hostname ?? os.hostname())
          && step.action !== 'app' && step.action !== 'app-config' && step.action !== 'check' && !findSelfGuest([...(await this.guestMap()).values()], policy, this.deps.hostname)) {
          return { status: 'failed', reason: `${target} has the same name as the machine HyperProx runs in, and so does another guest, so HyperProx cannot tell which one is itself. Nothing was installed; name its own container in the Updates policy (self: vmid)` }
        }
        if (this.gated && (['docker', 'app', 'app-config', 'check'].includes(step.action) || (step.detail ?? '').startsWith(DETAIL.stoppedApt))) {
          const what = step.action === 'docker' ? 'its containers were not updated' : step.action === 'check' ? 'its health check was not run' : step.action === 'apt' ? 'a stopped guest is not started for its update' : 'its app was not updated'
          return { status: 'skipped', reason: `${what}: ${GATED_LEFT}` }
        }
        switch (step.action) {
          case 'snapshot': {
            // A prefix test, not detailKey(): that takes the first word, and this marker is two words, so the
            // guard never matched and every bind-mounted guest asked Proxmox for a snapshot it refuses.
            if ((step.detail ?? '').startsWith(DETAIL.snapshotNone)) return { status: 'skipped', reason: 'no snapshot possible: bind-mounted storage' }
            if (this.exec.noSnapshots?.()) return { status: 'skipped', reason: 'no snapshot possible: this run has no snapshot right (it started while HyperProx was locked)' }
            const name = `${SNAPSHOT_PREFIX}${new Date(this.exec.now()).toISOString().replace(/[-:T]/g, '').slice(0, 12)}`
            await this.exec.snapshot(guest, name)
            snapshot = name
            return { status: 'ok', output: `snapshot ${name}` }
          }
          case 'apt':    return (step.detail ?? '').startsWith(DETAIL.stoppedApt) ? this.guestStoppedApt(guest, policy, log, snapshot) : this.guestApt(guest, policy, log, snapshot, this.restartGuestsJobs.has(jobId))
          case 'apt-packages': return this.guestPackages(guest, policy, packagesOf(step.detail), log, snapshot)
          case 'docker': {
            // A chosen compose project: only that one, by its name and every config file Docker lists for it now
            // (never what the stored step says), or a policy directory by that directory.
            const key = /^compose-(dir|project) /.test(step.detail ?? '') ? composeKeyOf(step.detail) : undefined
            if (key === null) return { status: 'failed', reason: 'unreadable compose step' }
            if (key !== undefined) {
              const proj = await this.composeProjectNow(guest, policy, key)
              if (typeof proj === 'string') return { status: 'failed', reason: proj }
              // A project a plug-in's page manages has its own guarded update: refused here too, whatever the plan said.
              const owned = (await this.guardContext()).composeOwner?.(guest.vmid, proj)
              if (owned) return { status: 'skipped', reason: `${owned}; nothing was pulled` }
              const r = await this.exec.guestExec(guest, composeProjectScript(proj), log, 30 * 60_000)
              return r.code === 0 ? { status: 'ok', output: tail(r.output) } : { status: 'failed', reason: `containers not healthy${snapshot ? ` (snapshot ${snapshot})` : ''}`, output: tail(r.output) }
            }
            const g = await this.guardContext()
            const all = guestPolicy(policy, guest.vmid).composeDirs
            const left = all.filter(dir => !g.composeOwner?.(guest.vmid, { dir }))
            const kept = all.filter(dir => !left.includes(dir)).map(dir => `${dir}: ${g.composeOwner!(guest.vmid, { dir })}`)
            if (kept.length && !left.length) return { status: 'skipped', reason: `${kept.join('; ')}; nothing was pulled` }
            const dirs = left
            const r = await this.exec.guestExec(guest, guestDockerScript(dirs), log, 30 * 60_000)
            if (r.code === 0 && kept.length) return { status: 'ok', output: `${tail(r.output)}\nleft alone: ${kept.join('; ')}` }
            return r.code === 0 ? { status: 'ok', output: tail(r.output) } : { status: 'failed', reason: `containers not healthy${snapshot ? ` (snapshot ${snapshot})` : ''}`, output: tail(r.output) }
          }
          case 'app':
          case 'app-config': {
            if (!this.deps.apps) return { status: 'failed', reason: 'app updates are not available in this HyperProx' }
            return runAppStep(this.deps.apps, this.exec, guest, step.action, step.detail, snapshot, log)
          }
          case 'check': {
            const url = guestPolicy(policy, guest.vmid).check ?? step.detail ?? ''
            const r = await this.exec.guestExec(guest, guestCheckScript(url), log, 60_000)
            return r.code === 0 ? { status: 'ok', output: tail(r.output) } : { status: 'failed', reason: `check ${url} failed${snapshot ? ` (snapshot ${snapshot})` : ''}`, output: tail(r.output) }
          }
          default: return { status: 'failed', reason: `unexpected guest action ${step.action}` }
        }
      })
      if (out.status === 'failed' && this.locked() && SAFE_TO_REPEAT.includes(step.action)) {
        await this.setStep(step, { status: 'pending', reason: null, startedAt: null, endedAt: null })
        return
      }
      if (out.status === 'failed') return this.skipRest(steps, step)
    }
    if (guest && snapshot) await this.pruneSnapshots(guest)
    // This guest's row is read again now, so the lists follow the run machine by machine. Not waited for.
    if (guest) void this.rereadMachines([guest.vmid], [])
  }

  /**
   * "Roll back to <old version>": put one app back on the version HyperProx kept (its old compose file and old image), and
   * prove it healthy. Only on a person's request, never while a job runs, audited before it starts. Not a job: it is one
   * guest's one service, and the answer comes back when it has been checked.
   */
  async restoreApp(vmid: number, provider: string, key: string, actor?: string): Promise<{ ok: boolean; message: string; output?: string; version?: string }> {
    if (!this.deps.apps) throw new JobStateError('app updates are not available in this HyperProx')
    if (await this.store.activeJob()) throw new JobStateError('Another update job is running. Wait for it to finish, then try again.')
    const guest = (await this.guestMap()).get(vmid)
    if (!guest) throw new JobStateError(`No guest ${vmid}`)
    if (!guest.running) throw new JobStateError(`${guest.name} (${vmid}) is not running`)
    const policy = this.deps.loadPolicy().policy
    if (hasIgnoreTag(guest.tags)) throw new JobStateError('That guest is tagged hyperprox-ignore: left alone')
    if (guestPolicy(policy, vmid).excluded) throw new JobStateError('That guest is excluded in the Updates policy: left alone')
    const notInside = lookInsideReason(await lookInsideList(this.exec), guest)
    if (notInside) throw new JobStateError(`${LOOK_INSIDE_WORDS[notInside]}: left alone`)
    if (!selfMayUpdate(provider) && findSelfGuest(await this.exec.listGuests(), policy, this.deps.hostname)?.vmid === vmid) throw new JobStateError("That app is inside HyperProx's own container, which a run does not change")
    await this.store.audit('updates.app.restore', String(vmid), { provider, key, ...auditBy(actor) })
    const busy = `app-restore-${vmid}`
    try { registerLongJob({ id: busy, owner: 'updates', label: `Putting an app back on its earlier version in guest ${vmid}`, detached: false }) } catch { /* the marker is a courtesy to deploys */ }
    try { return await restoreApp(this.deps.apps, this.exec, guest, provider, key, line => this.log(line)) }
    finally { try { endLongJob(busy) } catch { /* ignore */ } }
  }

  /** The hp-upd-* snapshot this job took of `target`, if it took one. */
  private async snapshotOf(jobId: string, target: string): Promise<string | null> {
    const s = (await this.store.getSteps(jobId)).find(x => x.target === target && x.action === 'snapshot' && x.status === 'ok')
    const m = /snapshot (hp-upd-[0-9]{12})/.exec(s?.output ?? '')
    return m ? m[1] : null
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

  /** After a guest updated cleanly, keep only its newest hp-upd-* snapshot. Other snapshots are never touched. */
  private async pruneSnapshots(guest: GuestListing): Promise<void> {
    if (this.exec.noSnapshots?.()) return   // no right to delete one either; the next run started while signed in does it
    try {
      const ours = (await this.exec.listSnapshots(guest))
        .filter(s => s.name.startsWith(SNAPSHOT_PREFIX))
        .sort((a, b) => (b.snaptime ?? 0) - (a.snaptime ?? 0) || b.name.localeCompare(a.name))
      for (const old of ours.slice(1)) await this.exec.deleteSnapshot(guest, old.name)
    } catch (e: any) {
      this.log(`could not prune old snapshots of ${guest.vmid}: ${e.message}`, 'warn')
    }
  }

  private async skipRest(steps: StepRecord[], failed: StepRecord): Promise<void> {
    for (const s of steps.filter(x => x.seq > failed.seq)) await this.setStep(s, { status: 'skipped', reason: AFTER_GUEST_FAILURE })
  }

  /** Chosen packages in a guest: held ones are refused inside the guest, and nothing is installed new or removed. */
  private async guestPackages(guest: GuestListing, policy: Policy, pkgs: string[], log: LineSink, snapshot: string | null): Promise<Outcome> {
    if (!pkgs.length || pkgs.some(p => !PKG_NAME.test(p))) return { status: 'failed', reason: 'unreadable package list' }
    if (!guestPolicy(policy, guest.vmid).apt) return { status: 'failed', reason: `apt is off for ${guest.vmid} in the policy` }
    await this.cacheForGuest(guest, log)
    const r = await this.exec.guestExec(guest, guestPackagesScript(pkgs), log, 60 * 60_000)
    if (r.code !== 0) return { status: 'failed', reason: /refusing: /.test(r.output) ? (/refusing: [^\n]*/.exec(r.output)![0]) : `apt failed${snapshot ? ` (snapshot ${snapshot})` : ''}`, output: tail(r.output) }
    const wantsReboot = /HP_REBOOT_REQUIRED/.test(r.output)
    return { status: 'ok', output: tail(r.output) + (wantsReboot ? '\n(the guest asks for a reboot; a chosen package update does not reboot it)' : '') }
  }

  /** The chosen compose project as Docker lists it now (or a policy directory); a reason in words when it is not one. */
  private async composeProjectNow(guest: GuestListing, policy: Policy, key: string): Promise<{ name?: string; dir: string; files?: string[] } | string> {
    if (policy.guests[String(guest.vmid)]?.docker === 'none') return `docker is off for ${guest.vmid} in the policy`
    const r = await this.exec.guestExec(guest, COMPOSE_LS_SCRIPT, undefined, 60_000).catch((e: any) => ({ code: -1, output: String(e?.message ?? e), timedOut: false }))
    const ls = parseComposeLs(r.output)
    if (!key.startsWith('/')) {
      const p = ls.projects.find(x => x.name === key)
      return p ?? `${key} is no longer a compose project in ${guest.vmid}${ls.error ? ` (${ls.error})` : ''}; nothing was pulled`
    }
    const pol = guestPolicy(policy, guest.vmid)
    if (pol.docker !== 'none' && pol.composeDirs.includes(key)) return { dir: key }
    return `${key} is not a compose directory in the policy for ${guest.vmid}; nothing was pulled`
  }

  /** Was this step asked for by name (a ticked reboot row, the Reboot button)? From the plan, never the step's words. */
  private async forced(jobId: string, step: StepRecord): Promise<boolean> {
    const plan = (await this.store.getJob(jobId))?.plan
    return Boolean(plan?.forced?.includes(step.seq - (plan.stepOffset ?? 0)))
  }

  /**
   * Before any reboot sets a flag: the node's holds and kernel pin, read now, must be what its policy requires. A node
   * whose facts cannot be read, or whose pin or holds are gone, is not rebooted (it could come up on another kernel).
   */
  private async rebootGate(node: string, policy: Policy): Promise<{ facts: NodeFacts } | { stop: Outcome }> {
    let facts: NodeFacts
    try { facts = await this.nodeFacts(node) }
    catch (e: any) { return { stop: { status: 'failed', reason: `refusing to reboot ${node}: ${e?.message ?? e}. Nothing was changed.` } } }
    const g = holdsPinGate(node, facts, nodePolicy(policy, node))
    if (!g.ok) return { stop: { status: 'failed', reason: `refusing to reboot: ${g.reason}. Nothing was changed.` } }
    return { facts }
  }

  /**
   * What a node that keeps its kernel held or pinned must never get from an apt run: held packages, packages its
   * policy requires held, and any kernel, header or kernel metapackage. Ceph packages too, where Ceph runs. Null: fine.
   */
  private guardRefusal(policy: Policy, node: string, facts: NodeFacts, cephRuns: boolean): (name: string) => string | null {
    const pol = nodePolicy(policy, node)
    const guarded = nodeGuarded(policy, { node, held: facts.holds, pinned: facts.pinned })
    return (name: string) =>
      facts.holds.includes(name) ? `${name} is held`
        : pol.requireHolds.includes(name) ? `${name} must stay held (policy)`
        : guarded && isGuardedKernelPackage(name) ? `${name} moves the kernel, which ${node} keeps held or pinned`
        : isCephPackage(name) && cephRuns ? `${name} is a Ceph package (Ceph moves only through the Ceph item)` : null
  }

  /**
   * Chosen packages on a node: `apt-get install --only-upgrade`, after apt's own simulation shows exactly what moves.
   * Refused, with nothing installed, when the node's holds or pin cannot be read, when a required hold or the pin is
   * missing, or when anything that would move is held, required held, a Ceph package, or — on a node that keeps its
   * kernel held or pinned — a kernel, header or kernel metapackage. Never upgrade, dist-upgrade or full-upgrade.
   */
  private async nodePackages(jobId: string, node: string, pkgs: string[], policy: Policy, log: LineSink): Promise<Outcome> {
    if (!pkgs.length || pkgs.some(p => !PKG_NAME.test(p))) return { status: 'failed', reason: 'unreadable package list; nothing was installed' }
    const pol = nodePolicy(policy, node)
    let before: NodeFacts
    try { before = await this.nodeFacts(node) }
    catch (e: any) { return { status: 'failed', reason: `refusing to update packages on ${node}: ${e?.message ?? e}. Nothing was installed.` } }
    const pre = await this.combine([Promise.resolve(holdsPinGate(node, before, pol)), Promise.resolve(freeSpaceGate(node, before, policy))])
    if (!pre.ok) return { status: 'failed', reason: `stopped before installing: ${pre.reason}` }
    await this.cacheForNode(node, log)
    // A remote has no Ceph phase: its Ceph client libraries move like any package only where Ceph does not run.
    const cephRuns = this.remote ? await this.ceph(jobId) : true
    const refuse = this.guardRefusal(policy, node, before, cephRuns)
    const asked = pkgs.map(refuse).filter(Boolean)
    if (asked.length) return { status: 'failed', reason: `refusing: ${asked.join('; ')}. Nothing was installed.` }

    const sim = await this.exec.nodeExec(node, nodePackagesSimulateCommand(pkgs), undefined, 10 * 60_000)
    const parsed = sim.code === 0 ? parseAptSimulation(sim.output) : { changes: null, error: `the command exited ${sim.code}` }
    if (!parsed.changes) return { status: 'failed', reason: `could not simulate the update on ${node}, so nothing was installed: ${this.remote ? shortReason(parsed.error) : parsed.error}`, output: tail(sim.output) }
    const changes = parsed.changes
    const removed = changes.filter(c => c.action === 'remove').map(c => c.name)
    const pulled = changes.filter(c => c.action !== 'remove').map(c => refuse(c.name)).filter(Boolean)
    const fresh = changes.filter(c => c.action === 'install').map(c => c.name)
    if (removed.length || pulled.length || fresh.length) {
      const why = [removed.length ? `it would remove ${removed.join(', ')}` : '', fresh.length ? `it would install new packages (${fresh.join(', ')})` : '', ...pulled.map(p => `it would also move ${p}`)].filter(Boolean)
      return { status: 'failed', reason: `refusing: ${why.join('; ')}. Nothing was installed.`, output: tail(sim.output) }
    }
    log(`apt's simulation: ${changes.length} package${changes.length === 1 ? '' : 's'} move (${changes.map(c => `${c.name} ${c.from ?? ''} → ${c.to}`).join(', ')})`)

    // Exactly what the simulation showed, pinned: each chosen package at the version apt said it would install.
    const specs = pkgs.map(name => ({ name, version: changes.find(c => c.name === name)?.to ?? '' }))
    const missing = specs.filter(p => !p.version).map(p => p.name)
    if (missing.length) return { status: 'failed', reason: `refusing: apt's simulation does not upgrade ${missing.join(', ')}. Nothing was installed.`, output: tail(sim.output) }
    const r = await this.exec.nodeExec(node, nodePackagesCommand(specs as { name: string; version: string }[]), log, 60 * 60_000)
    if (r.code !== 0) return { status: 'failed', reason: 'apt-get install --only-upgrade failed', output: tail(r.output) }
    const svc = await this.exec.nodeExec(node, this.remote ? REMOTE_NODE_SERVICES_COMMAND : NODE_SERVICES_COMMAND, log, 60_000)
    if (svc.code !== 0) return { status: 'failed', reason: 'Proxmox services not all active after the update', output: tail(r.output + '\n' + svc.output) }
    let after: NodeFacts
    try { after = await this.nodeFacts(node) }
    catch (e: any) { return { status: 'failed', reason: `after the update: ${e?.message ?? e} — a person must look`, output: tail(r.output) } }
    const lost = before.holds.filter(h => !after.holds.includes(h))
    const problems = [
      holdsPinGate(node, after, pol).ok ? '' : holdsPinGate(node, after, pol).reason,
      lost.length ? `no longer on hold: ${lost.join(', ')}` : '',
      before.pinned && after.pinned !== before.pinned ? `the kernel pin changed from ${before.pinned} to ${after.pinned ?? 'none'}` : '',
      // On a node that keeps its kernel held or pinned, no kernel may appear or go.
      nodeGuarded(policy, { node, held: before.holds, pinned: before.pinned }) ? kernelsChanged(before, after) : '',
    ].filter(Boolean)
    if (problems.length) return { status: 'failed', reason: `after the update: ${problems.join('; ')} — not repaired; a person must look`, output: tail(r.output) }
    const v = await this.exec.nodeExec(node, installedVersionsCommand(changes.map(c => c.name)), undefined, 60_000)
    const off = readBackProblems(changes, parseInstalledVersions(v.output))
    if (off.length) return { status: 'failed', reason: `read-back: ${off.map(p => p.words).join('; ')}`, output: tail(r.output + '\nread-back:\n' + off.map(p => p.detail).join('\n')) }
    return { status: 'ok', output: tail(r.output) + `\nread-back: ${changes.length} package${changes.length === 1 ? '' : 's'} at the expected versions; holds and pin unchanged.` }
  }

  /** The package cache, just before apt in a guest (lib/updates/apt-cache.ts). Never fails the step. */
  private async cacheForGuest(guest: GuestListing, log: LineSink): Promise<void> {
    if (this.gated) return   // its script is not one the gate runs; a cache already set up stays in use
    await prepareAptCache(this.deps.aptCache, this.cluster.id, { key: `${guest.type}-${guest.vmid}`, kind: 'guest', name: guest.name || String(guest.vmid) },
      script => this.exec.guestExec(guest, script, undefined, 60_000), log, () => this.exec.now())
  }

  /** The same on a node, only when the cluster's setting turns nodes on (or to take it out again). */
  private async cacheForNode(node: string, log: LineSink): Promise<void> {
    if (this.gated) return
    await prepareAptCache(this.deps.aptCache, this.cluster.id, { key: `node:${node}`, kind: 'node', name: node },
      script => this.exec.nodeExec(node, script, undefined, 60_000), log, () => this.exec.now())
  }

  private async guestApt(guest: GuestListing, policy: Policy, log: LineSink, snapshot: string | null, restartWhenNeeded = false): Promise<Outcome> {
    await this.cacheForGuest(guest, log)
    const r = await this.exec.guestExec(guest, GUEST_UPGRADE_SCRIPT, log, 60 * 60_000)
    if (r.code !== 0) return { status: 'failed', reason: `apt failed${snapshot ? ` (snapshot ${snapshot})` : ''}`, output: tail(r.output) }
    if (this.remote) {
      // Read-back: what apt would still upgrade now. Held and kept-back packages are expected to stay.
      const again = await this.exec.guestExec(guest, GUEST_PENDING_SCRIPT, undefined, 120_000).catch((e: any) => ({ code: -1, output: String(e?.message ?? e), timedOut: false }))
      if (again.code !== 0) return { status: 'failed', reason: 'upgraded, but the read-back could not run (see the output)', output: tail(r.output + '\nread-back:\n' + again.output) }
      const left = parseGuestPending(again.output).pending
      if (left.length) return { status: 'failed', reason: `upgraded, but apt still offers ${left.length} package${left.length === 1 ? '' : 's'}: ${left.map(p => p.name).join(', ')}${snapshot ? ` (snapshot ${snapshot})` : ''}`, output: tail(r.output + '\nstill offered:\n' + left.map(p => `${p.name} ${p.from ?? ''} -> ${p.to}`).join('\n')) }
      log('read-back: nothing left to upgrade (held and kept-back packages untouched)')
    }
    // What the guest still has after the upgrade, said in the report: kept back or held (a guest cannot tell them apart).
    let leftNote = ''
    try {
      const again = await this.exec.guestExec(guest, GUEST_PENDING_SCRIPT, undefined, 120_000)
      if (again.code === 0) {
        const pg = parseGuestPending(again.output)
        const l = { heldByPolicy: [] as string[], keptBack: [...new Set(pg.keptBack)].sort(), pending: pg.pending.map(p => p.name).sort() }
        if (l.keptBack.length || l.pending.length) leftNote = `\n${leftLine(l)}`
      }
    } catch { /* the report simply has no left-behind line for this guest */ }
    const wantsReboot = /HP_REBOOT_REQUIRED/.test(r.output)
    if (wantsReboot && restartWhenNeeded) return this.restartAfterUpdate(guest, policy, log, r.output, leftNote)
    if (!(guest.type === 'qemu' && wantsReboot && guestPolicy(policy, guest.vmid).reboot === 'if-required')) {
      return { status: 'ok', output: tail(r.output) + leftNote + (wantsReboot ? '\n(reboot requested by the guest; policy does not reboot it)' : '') }
    }
    try { this.mustHaveTime({ action: 'guest-reboot', target: String(guest.vmid), detail: null }) }
    catch { return { status: 'ok', output: `${tail(r.output)}${leftNote}\nrestart needed, not done: HyperProx was locked, or about to lock itself. It is in the Restart plan.` } }
    const backup = await this.backupBusy(guest.node, guest.vmid)
    if (backup) return { status: 'ok', output: `${tail(r.output)}${leftNote}\nrestart needed, not done: a backup is running (${backup}). It is in the Restart plan.` }
    const reboot = await this.rebootGuest(guest, log)
    if (!reboot.ok) return { status: 'failed', reason: `upgraded, but the reboot failed: ${reboot.reason}`, output: tail(r.output) }
    return { status: 'ok', output: tail(r.output) + leftNote + '\nrebooted: ' + reboot.reason }
  }

  /**
   * "Update while stopped": start the guest, upgrade it, shut it down again. The policy is checked again now: a guest
   * that is "never start", or no longer opted in, is not started. A guest found running is upgraded and left running.
   * HA guests go through ha-manager (its desired state returns to stopped), others through pct/qm. The shutdown is
   * attempted even when the upgrade failed, and a guest that cannot be shut down is reported loudly.
   */
  private async guestStoppedApt(guest: GuestListing, policy: Policy, log: LineSink, snapshot: string | null): Promise<Outcome> {
    const pol = guestPolicy(policy, guest.vmid)
    if (pol.neverStart) return { status: 'skipped', reason: 'the policy says never start this guest' }
    if (!pol.updateWhileStopped) return { status: 'skipped', reason: 'the policy no longer allows updating this guest while it is stopped' }
    const noReboot: Policy = { ...policy, guests: { ...policy.guests, [String(guest.vmid)]: { ...policy.guests[String(guest.vmid)], reboot: 'never' } } }
    const now = (await this.exec.listGuests()).find(g => g.vmid === guest.vmid)
    if (!now) return { status: 'failed', reason: `guest ${guest.vmid} is no longer in the cluster` }
    if (now.running) {
      log('it is running now: updated in place and left running')
      await this.exec.guestExec(now, GUEST_REFRESH_SCRIPT, undefined, 10 * 60_000).catch(() => undefined)
      return this.guestApt(now, noReboot, log, snapshot)
    }
    const sid = `${now.type === 'lxc' ? 'ct' : 'vm'}:${now.vmid}`
    const ha = (await this.exec.haResources()).includes(sid)
    const isUp = async () => (await this.exec.listGuests()).some(g => g.vmid === now.vmid && g.running)
    log(`starting ${sid}${ha ? ' through ha-manager' : ''}`)
    await this.mustExec(now.node, ha ? haSetState(sid, 'started') : `${now.type === 'qemu' ? 'qm' : 'pct'} start ${now.vmid}`, log)
    // HA may start the guest on another node than the one it was stopped on (the same trap rebootGuest asks about): ask where it is each time.
    const where = async () => (await this.exec.listGuests()).find(g => g.vmid === now.vmid && g.type === now.type) ?? now
    let result: Outcome
    try {
      const up = await this.waitFor(async () => (await this.exec.guestExec(await where(), 'true', undefined, 30_000).catch(() => ({ code: 1 }))).code === 0, this.timing.guestBootMs)
      if (!up) result = { status: 'failed', reason: `${sid} was started but did not answer in time${now.type === 'qemu' ? ' (is its guest agent installed?)' : ''}; it is being shut down again` }
      else {
        const here = await where()
        const r = await this.exec.guestExec(here, GUEST_REFRESH_SCRIPT, undefined, 10 * 60_000).catch((e: any) => ({ code: -1, output: String(e?.message ?? e), timedOut: false }))
        if (r.code !== 0) log(`apt update failed (${tail(r.output, 200).trim()}); upgrading from the lists it has`)
        result = await this.guestApt(here, noReboot, log, snapshot)
      }
    } catch (e: any) {
      result = { status: 'failed', reason: `${e?.message ?? e}` }
    }
    log(`shutting ${sid} down again`)
    let down = false
    try {
      if (ha) await this.mustExec(now.node, haSetState(sid, 'stopped'), log)
      else await this.mustExec(now.node, `${now.type === 'qemu' ? 'qm' : 'pct'} shutdown ${now.vmid} --timeout 180`, log)
      down = await this.waitFor(async () => !(await isUp()), this.timing.guestBootMs)
    } catch { down = false }
    if (!down) return { status: 'failed', reason: `${result.status === 'ok' ? 'updated, but ' : ''}${sid} could NOT be shut down again and is still running: stop it by hand`, output: result.output }
    return result.status === 'ok' ? { ...result, output: `${result.output ?? ''}\nshut down again` } : result
  }

  /**
   * The run's "restart guests that need it" option: this guest's update is done and it says a restart is needed, so it is
   * restarted now, one at a time per node, and the step ends only when it answers again. Not HyperProx's own guest, and
   * not one the policy names `reboot: never` for: those say so in their row and wait in the restart plan.
   */
  private async restartAfterUpdate(guest: GuestListing, policy: Policy, log: LineSink, upgradeOutput: string, leftNote: string): Promise<Outcome> {
    const base = tail(upgradeOutput) + leftNote
    const skip = (why: string): Outcome => ({ status: 'ok', output: `${base}\nrestart needed, not done: ${why}. It is in the Restart plan.` })
    if (!this.remote && findSelfGuest(await this.exec.listGuests(), policy, this.deps.hostname)?.vmid === guest.vmid) return skip('this guest runs HyperProx itself')
    if (policy.guests[String(guest.vmid)]?.reboot === 'never') return skip('the policy says never restart this guest')
    // Stopping it and being locked before it is started again would leave it down.
    try { this.mustHaveTime({ action: 'guest-reboot', target: String(guest.vmid), detail: null }) } catch { return skip('HyperProx was locked, or about to lock itself') }
    let backup: string | null = null
    const run = async (): Promise<GateResult> => {
      // Its turn on this node may have taken a while to come.
      backup = await this.backupBusy(guest.node, guest.vmid)
      if (backup) return { ok: false, reason: 'a backup is running' }
      log('restarting the guest now that its update is finished'); return this.rebootGuest(guest, log)
    }
    const prev = this.nodeRestarts.get(guest.node) ?? Promise.resolve()
    const mine = prev.catch(() => undefined).then(run)
    this.nodeRestarts.set(guest.node, mine.catch(() => undefined))
    const res = await mine
    if (backup) return skip(`a backup is running (${backup})`)
    if (!res.ok) return { status: 'failed', reason: `updated, but the restart failed: ${res.reason}`, output: base }
    return { status: 'ok', output: `${base}\nrestarted: ${res.reason}` }
  }

  /**
   * A reboot a locked run started less than 30 minutes ago holds the cluster reboot lock: this one waits (a locked run's own gate takes it).
   * Fails closed: a check that errors, times out or answers anything but "free" means no reboot.
   */
  private async rebootLockCheck(node: string, log: LineSink): Promise<{ held: string } | { unchecked: string } | null> {
    if (this.remote || currentScheduler()) return null   // a remote server has no cluster filesystem
    try {
      const r = await this.exec.nodeExec(node, REBOOT_LOCK_CHECK_COMMAND, log, 30_000)
      if (r.code === 0 && /hp-reboot-lock-free/.test(r.output)) return null
      if (r.code === 1 && /hp-reboot-lock-held/.test(r.output)) return { held: tail(r.output, 120).trim() }
      log(`the cluster reboot lock check on ${node} gave an unexpected answer (exit ${r.code}): ${tail(r.output, 200).trim()}`)
    } catch (e: any) { log(`the cluster reboot lock check on ${node} failed: ${e?.message ?? e}`) }
    return { unchecked: 'Could not check the cluster reboot lock, so no reboot was done.' }
  }

  /** Ask HA for started until it takes it: from the guest's node, then (not for a locked run, whose gate finishes only its own restarts) from any other. */
  private async haStarted(guest: GuestListing, sid: string, log: LineSink): Promise<boolean> {
    for (let i = 0; i < 5; i++) {
      if (i) await this.exec.sleep(this.timing.pollMs)
      let from = guest.node
      if (i && !this.gated) from = await this.peerOf(guest.node).catch(() => guest.node)
      const r = await this.exec.nodeExec(from, haSetState(sid, 'started'), log, 120_000).catch((e: any) => ({ code: -1, output: String(e?.message ?? e), timedOut: false }))
      if (r.code === 0) return true
      // The gate knows of no unfinished restart here: it did ask for started, and only its answer was lost.
      if (this.gated && /was not stopped by a restart begun here/.test(r.output)) return true
      log(`setting ${sid} back to started failed (try ${i + 1} of 5): ${tail(r.output, 200).trim()}`)
    }
    return false
  }

  /** HA-managed guests go through ha-manager, never qm/pct: the HA stack owns their state. */
  private async rebootGuest(guest: GuestListing, log: LineSink): Promise<GateResult> {
    const sid = `${guest.type === 'lxc' ? 'ct' : 'vm'}:${guest.vmid}`
    const ha = (await this.exec.haResources()).includes(sid)
    if (ha && this.gated) {
      const r = await this.exec.nodeExec(guest.node, gateHaRestartCommand(sid), log, 10 * 60_000).catch((e: any) => ({ code: -1, output: String(e?.message ?? e), timedOut: false }))
      if (r.code === 126) return { ok: false, reason: `${guest.node} refused to restart ${sid}: ${tail(r.output, 200).trim()}` }
      // The gate asks for started whatever happens; when it could not say that it did, it is asked again from here.
      if (!/HP_HA_STARTED/.test(r.output) && !await this.haStarted(guest, sid, log)) return { ok: false, reason: `${sid} was stopped for its restart and could not be set back to started: set it by hand` }
      if (/HP_HA_NOT_STOPPED/.test(r.output)) return { ok: false, reason: `${sid} did not stop in time; its HA state was set back to started` }
    } else if (ha) {
      try { await this.mustExec(guest.node, haSetState(sid, 'stopped'), log) }
      catch (e: any) {   // it may have been taken although the answer was lost
        return { ok: false, reason: `${e?.message ?? e}; ${await this.haStarted(guest, sid, log) ? 'its HA state was set back to started' : 'setting its HA state back to started ALSO failed — set it by hand'}` }
      }
      if (!await this.waitFor(async () => (await this.exec.haStatus()).services.some(s => s.sid === sid && s.state === 'stopped'), this.timing.guestBootMs)) {
        // Never leave the HA desired state at "stopped" behind us.
        const back = await this.haStarted(guest, sid, log)
        return { ok: false, reason: `${sid} did not stop in time; ${back ? 'its HA state was set back to started' : 'setting its HA state back to started ALSO failed — set it by hand'}` }
      }
      if (!await this.haStarted(guest, sid, log)) return { ok: false, reason: `${sid} was stopped for its restart and could not be set back to started: set it by hand` }
    } else {
      await this.mustExec(guest.node, guestRebootCommand(guest.type, guest.vmid), log)
    }
    // HA may start the guest on another node than the one it stopped on, so ask where it is each time (guest.node goes stale).
    const back = await this.waitFor(async () => {
      const now = (await this.exec.listGuests()).find(g => g.vmid === guest.vmid && g.type === guest.type)
      return !!now && (await this.exec.guestExec(now, 'true', undefined, 30_000).catch(() => ({ code: 1 }))).code === 0
    }, this.timing.guestBootMs)
    return back ? { ok: true, reason: ha ? 'through ha-manager' : 'guest agent answering again' } : { ok: false, reason: 'the guest agent did not answer after the reboot' }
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

  // --- Ceph ---------------------------------------------------------------------------

  private async cephStep(jobId: string, step: StepRecord, policy: Policy, log: LineSink): Promise<Outcome> {
    const [verb, arg] = (step.detail ?? '').split(/\s+/)
    if (verb === DETAIL.cephInstall) {
      const pending = (await this.exec.nodeAptPending(step.target)).filter(p => isCephPackage(p.name))
      if (!pending.length) return { status: 'skipped', reason: 'no Ceph packages pending any more' }
      const odd = pending.filter(p => p.to !== arg)
      if (odd.length) return { status: 'failed', reason: `${step.target} would install ${odd.map(p => `${p.name} ${p.to}`).join(', ')}, not ${arg}` }
      const r = await this.exec.nodeExec(step.target, cephInstallCommand(pending), log, 30 * 60_000)
      return r.code === 0 ? { status: 'ok', output: tail(r.output) } : { status: 'failed', reason: 'Ceph package install failed', output: tail(r.output) }
    }
    if (verb === DETAIL.cephRestart && arg === 'osd') return this.cephOsdRestart(jobId, step, policy, log)
    if (verb === DETAIL.cephRestart && (arg === 'mon' || arg === 'mgr')) {
      const daemon = arg
      // Ceph offers ok-to-stop for mons (and mds), not for mgrs. A no turns the step into a dry run.
      const peer = await this.peerOf(step.target)
      if (daemon === 'mon') {
        const m = await monVerdict(this.exec, step.target, peer)
        if (!m.ok && !m.ids.length) return { status: 'failed', reason: `${m.reason}; nothing was restarted` }
        if (!m.ok) {
          return {
            status: 'skipped',
            reason: `${SAFETY_SKIP} ${m.reason}. Restarting mon ${m.ids.join(', ')} on ${step.target} could cost the cluster its quorum, so it was not restarted.`,
            output: `would run: ${cephRestartCommand('mon')}`,
          }
        }
        log(`ok-to-stop: ${m.reason}`)
      }
      const baseline = await this.readState(peer)
      const r = await this.exec.nodeExec(step.target, cephRestartCommand(daemon), log, 10 * 60_000)
      if (r.code !== 0) return { status: 'failed', reason: `restarting ceph-${daemon} failed`, output: tail(r.output) }
      const settled = await this.cephSettle(policy, peer, baseline)
      if (!settled.ok) return { status: 'failed', reason: `Ceph did not settle after restarting ceph-${daemon} on ${step.target}: ${settled.last}` }
      return { status: 'ok', output: tail(r.output) + `\nCeph settled: ${settled.last}` }
    }
    return { status: 'failed', reason: `unknown Ceph step "${step.detail}"` }
  }

  /**
   * A node's OSDs, one at a time. First, read-only (ceph-checks.osdVerdict): every pool's size and min_size,
   * which PGs live on this node's OSDs, and `ceph osd ok-to-stop` for all of them together. If a pool with
   * no second copy (size=1) has data here, or any PG would drop below min_size, or Ceph says no, nothing is
   * restarted: the step is a dry run that says what would go offline. Otherwise noout is set, each OSD is
   * asked about again, restarted alone and waited for. noout is cleared only when every OSD came back; on any
   * failure it stays set, so a failed restart never starts data moving, and a critical notification says so.
   */
  private async cephOsdRestart(jobId: string, step: StepRecord, policy: Policy, log: LineSink): Promise<Outcome> {
    const node = step.target
    const peer = await this.peerOf(node)
    const v = await osdVerdict(this.exec, node, peer, 'restarting')
    if (v.kind === 'unreadable') return { status: 'failed', reason: `${v.reason}; nothing was restarted` }
    if (v.kind === 'none') return { status: 'ok', output: v.reason }
    const osds = v.osds
    const names = osdNames(osds)
    if (v.kind === 'unsafe') {
      return {
        status: 'skipped',
        reason: `${SAFETY_SKIP} ${v.reason}. Nothing on ${node} was restarted; its OSDs keep running the previous Ceph until they are restarted by hand at a time when that is acceptable.`,
        output: ['Dry run only. With it safe, this step would set noout and then, one at a time with a health check between:',
          ...osds.map(o => `would run: ${cephOsdRestartCommand(o)}`)].join('\n'),
      }
    }
    log(`ok-to-stop for ${names}: ${v.reason}`)

    const baseline = await this.readState(peer)
    if (baseline.flags.has('noout')) return { status: 'failed', reason: `Ceph noout was turned on by somebody else just now; nothing on ${node} was restarted` }
    const perOsd = this.timing.cephSettleMs + 2 * 60_000
    // Kept with the job, so neither a lock nor a restart of HyperProx makes it restart one twice.
    const before = new Set<number>((await this.mustGet(jobId)).plan.osdsDone?.[step.id] ?? [])
    const keepDone = async (ids: number[] | null) => {
      const { plan } = await this.mustGet(jobId)
      const { [step.id]: _was, ...rest } = plan.osdsDone ?? {}
      await this.store.updateJob(jobId, { plan: { ...plan, osdsDone: ids ? { ...rest, [step.id]: ids } : rest } })
    }
    this.needTime(perOsd)
    await this.mustExec(peer, CEPH_NOOUT_SET, log)
    let held: Held | null = null
    const done: string[] = []
    let out: Outcome
    try {
      out = await (async (): Promise<Outcome> => {
        for (const [i, id] of osds.entries()) {
          if (before.has(id)) { done.push(`osd.${id} was restarted before HyperProx had to wait`); continue }
          // The idle lock is due before this one would be back: stop between two OSDs, with everything up and noout off again.
          try { this.needTime(perOsd) } catch (e) { if (e instanceof Held) { held = e; return { status: 'ok' } } throw e }
          const rest = osds.slice(i + 1).map(o => `osd.${o}`)
          const left = rest.length ? `; ${rest.join(', ')} not restarted` : ''
          const each = parseOsdOkToStop((await this.exec.nodeExec(peer, cephOsdOkToStopCommand([id]), undefined, 60_000)).output)
          if (!each.ok) return { status: 'failed', reason: `stopped before osd.${id} on ${node}: ${each.reason}${left}` }
          const cmd = cephOsdRestartCommand(id)
          log(`${node}$ ${cmd}`)
          const r = await this.exec.nodeExec(node, cmd, log, 10 * 60_000)
          if (r.code !== 0) return { status: 'failed', reason: `restarting osd.${id} failed${left}`, output: tail(r.output) }
          const settled = await this.cephSettle(policy, peer, baseline, id)
          if (!settled.ok) return { status: 'failed', reason: `Ceph did not recover after restarting osd.${id} on ${node}: ${settled.last}${left}` }
          before.add(id); await keepDone([...before])
          done.push(`osd.${id} back: ${settled.last}`)
          log(done[done.length - 1])
        }
        return { status: 'ok', output: done.join('\n') }
      })()
    } catch (e: any) {
      out = { status: 'failed', reason: e?.message ?? String(e) }
    }
    if (out.status === 'failed') {
      // Clearing noout now would let Ceph mark a down OSD out and start moving data. A person decides.
      const reason = `${out.reason}; noout is LEFT SET so no data moves — clear it by hand (ceph osd unset noout) once the OSDs are back`
      await this.announce({
        type: 'updates.ceph.noout_left_set', severity: 'critical',
        title: `Ceph noout is still set after a failed OSD restart on ${node}`,
        lines: [`${out.reason.replace(/\.$/, '')}.`, 'noout was left set on purpose so that no data starts moving.',
          'Bring the OSD back, then clear it with: ceph osd unset noout. Then resume or cancel the run on the Updates page.'],
      }, `${jobId}:noout`)
      return { ...out, reason }
    }
    const cleared = await this.exec.nodeExec(peer, CEPH_NOOUT_UNSET, log, 120_000).then(r => r.code === 0, () => false)
    if (!cleared) return { status: 'failed', reason: `${names} restarted, but noout could not be cleared — it is LEFT SET; clear it by hand (ceph osd unset noout)`, output: out.output }
    if (held) throw held
    await keepDone(null)
    return { ...out, output: `${out.output ?? ''}\nnoout cleared` }
  }

  /**
   * Before a node reboot: the same strict check as an OSD restart, over every OSD on the node. `stop` is null
   * when the reboot may go ahead; otherwise the outcome to return. An unsafe reboot is skipped and left
   * pending. `osds` is the node's OSD set, for the own-node handoff to check again right before it reboots.
   */
  private async rebootSafety(jobId: string, node: string, log: LineSink): Promise<{ stop: Outcome | null; osds: number[] }> {
    if (!await this.ceph(jobId)) return { stop: null, osds: [] }
    const v = await osdVerdict(this.exec, node, await this.peerOf(node), 'rebooting')
    if (v.kind === 'unreadable') return { stop: { status: 'failed', reason: `${v.reason}; ${node} was not rebooted` }, osds: [] }
    if (v.kind === 'unsafe') {
      this.rebootPending.add(node)
      return {
        stop: { status: 'skipped', reason: `${SAFETY_SKIP} ${v.reason}. ${node} was not rebooted; its packages are installed and the reboot is pending — reboot it by hand in a maintenance window.` },
        osds: v.osds,
      }
    }
    log(`reboot safety: ${v.reason}`)
    return { stop: null, osds: v.kind === 'safe' ? v.osds : [] }
  }

  private async readState(peer: string): Promise<CephState> {
    return parseCephState((await this.exec.nodeExec(peer, CEPH_STATE_COMMAND, undefined, 120_000)).output)
  }

  /**
   * After a daemon restart: health back to accepted warnings, and the cluster back to the state before the
   * step by identity (ceph-safety.judgeRestoredState). After an OSD restart that OSD must itself be up and
   * in with none of its PGs degraded or undersized. The only OSD map flag that may appear during the step is
   * the noout this step set; any other (pause, nodown…) fails the gate, whatever accepted_warnings says.
   */
  private async cephSettle(policy: Policy, peer: string, before: CephState, restarted?: number): Promise<{ ok: boolean; last: string }> {
    let last = ''
    // Give the daemon a moment to drop out and rejoin, so the first read is not taken before it went down.
    await this.exec.sleep(this.timing.pollMs)
    const allowed = new Set([...before.flags, ...(restarted !== undefined ? ['noout'] : [])])
    const ok = await this.waitFor(async () => {
      const h = await this.exec.cephHealth()
      const now = await this.readState(peer)
      const extra = [...now.flags].filter(f => !allowed.has(f))
      const accepted = policy.acceptedWarnings.filter(c => c !== 'OSDMAP_FLAGS')
      if (!extra.length) accepted.push('OSDMAP_FLAGS')
      const a = judgeCeph(h, accepted)
      const b = extra.length ? { ok: false, reason: `OSD map flag${extra.length > 1 ? 's' : ''} set during the step: ${extra.join(', ')}` }
        : judgeRestoredState(before, now, restarted)
      last = !b.ok ? b.reason : !a.ok ? a.reason : b.reason
      return a.ok && b.ok
    }, this.timing.cephSettleMs)
    return { ok, last }
  }

  /** Whether noout is set right now. Throws when the OSD map cannot be read. */
  private async nooutSet(): Promise<boolean> {
    const s = await this.exec.clusterStatus()
    const node = s.nodes.filter(n => n.online).map(n => n.name).sort()[0]
    if (!node) throw new Error('no online node to read the Ceph OSD map from')
    const flags = parseOsdFlags((await this.exec.nodeExec(node, CEPH_OSD_DUMP_COMMAND, undefined, 60_000)).output)
    if (!flags) throw new Error('could not read the Ceph OSD map flags')
    return flags.has('noout')
  }

  /**
   * Between steps noout is never ours: a run sets it only inside a step and clears it before the step ends,
   * unless an OSD failed to come back. So noout here was left by an earlier run, a crash, or a person, and
   * nothing restarts or reboots while it is set. Checked by name, so accepted_warnings cannot hide it.
   */
  private async nooutGate(jobId: string): Promise<GateResult> {
    if (!await this.ceph(jobId)) return { ok: true, reason: 'no Ceph on this cluster' }
    try {
      return await this.nooutSet()
        ? { ok: false, reason: STALE_NOOUT }
        : { ok: true, reason: 'noout not set' }
    } catch (e: any) { return { ok: false, reason: `could not tell whether Ceph noout is set: ${e.message}` } }
  }

  private async announceStaleNoout(jobId: string, when: string): Promise<void> {
    await this.announce({
      type: 'updates.ceph.noout_set', severity: 'critical',
      title: 'Ceph noout is set — Updates will not restart or reboot anything',
      lines: [`Found ${when}.`, `${STALE_NOOUT}.`],
    }, `${jobId}:noout-stale`)
  }

  // --- Nodes ---------------------------------------------------------------------------

  /** The node's holds, pin and kernels. Throws when they cannot be read whole: unknown is never "none". */
  private async nodeFacts(node: string): Promise<NodeFacts> {
    const r = await this.exec.nodeExec(node, NODE_FACTS_COMMAND, undefined, 60_000)
    const f = r.code === 0 ? parseNodeFacts(r.output) : null
    if (!f) throw new Error(`${node}'s package holds and kernel pin could not be read (${r.code === 0 ? 'incomplete answer' : `the command exited ${r.code}`})`)
    return f
  }

  private async nodeUpgrade(jobId: string, node: string, policy: Policy, log: LineSink, chosen = false): Promise<Outcome> {
    // The node's policy, read now, decides upgrade vs dist-upgrade — never the stored plan — and so does what is
    // on the node: held packages or a pinned kernel mean `upgrade` unless the policy names this node for more.
    const pol = nodePolicy(policy, node)
    // Unknown holds or pin refuse the upgrade, whatever the policy says (a pinned kernel must never be moved by a
    // dist-upgrade nobody could check).
    let before: NodeFacts
    try { before = await this.nodeFacts(node) }
    catch (e: any) { return { status: 'failed', reason: `refusing to upgrade ${node}: ${e?.message ?? e}. Nothing was installed.` } }
    const pre = await this.combine([Promise.resolve(holdsPinGate(node, before, pol)), Promise.resolve(freeSpaceGate(node, before, policy))])
    if (!pre.ok) return { status: 'failed', reason: `stopped before installing: ${pre.reason}` }
    await this.cacheForNode(node, log)
    const picked = effectiveUpgrade(policy, node, before)
    // A chosen node that keeps its kernel held or pinned gets apt-get upgrade, never dist-upgrade, whatever the policy.
    // A chosen node with any hold at all (a DKMS module, a driver, a kernel), or a pinned kernel, gets apt-get upgrade,
    // never dist-upgrade, whatever the policy: dist-upgrade may remove or replace what the hold protects.
    const strict = chosen && (before.holds.length > 0 || nodeGuarded(policy, { node, held: before.holds, pinned: before.pinned })) && picked.verb !== 'upgrade'
    const choice = strict ? { verb: 'upgrade' as const, note: `${node} holds packages or keeps its kernel pinned, so a chosen update gives it apt-get upgrade, never dist-upgrade.` } : picked
    const verb = choice.verb
    if (choice.note) log(choice.note)
    const said = choice.note ? `${choice.note}\n` : ''

    // Ceph moves only in the Ceph phase (one exact version, daemons in order). If the upgrade would touch a
    // Ceph package — one that arrived after the plan, say — the step refuses. No apt-mark hold: a hold
    // HyperProx placed and failed to lift would block the Ceph phase itself later.
    const sim = await this.exec.nodeExec(node, nodeSimulateCommand(verb), undefined, 10 * 60_000)
    const parsed = sim.code === 0 ? parseAptSimulation(sim.output) : { changes: null, error: `the command exited ${sim.code}` }
    if (!parsed.changes) return { status: 'failed', reason: `could not simulate apt-get ${verb} on ${node}, so nothing was installed: ${this.remote ? shortReason(parsed.error) : parsed.error}`, output: tail(sim.output) }
    const changes = parsed.changes
    // A node that keeps its kernel held or pinned: nothing in the simulation may be held, required held, or move a
    // kernel (proxmox-kernel-helper, a headers metapackage...). Then nothing is installed at all.
    const guardedNode = nodeGuarded(policy, { node, held: before.holds, pinned: before.pinned })
    if (guardedNode) {
      const refuseOne = this.guardRefusal(policy, node, before, false)
      const bad = changes.map(c => refuseOne(c.name)).filter(Boolean)
      if (bad.length) return { status: 'failed', reason: `refusing: apt-get ${verb} on ${node} would also move ${bad.join('; ')}. Nothing was installed; choose single packages instead.`, output: tail(sim.output) }
    }
    const ceph = changes.filter(c => isCephPackage(c.name))
    // On a remote cluster there is no Ceph phase. Ceph client libraries on a server that runs no Ceph move with
    // the node like any other package; with Ceph running, the upgrade refuses as it does at home.
    const cephHere = ceph.length > 0 && (!this.remote || await this.ceph(jobId))
    if (cephHere && this.remote) {
      return { status: 'failed', reason: `refusing: apt-get ${verb} on ${node} would also change Ceph packages, and this cluster runs Ceph. HyperProx restarts Ceph daemons in order only on the home cluster; upgrade this node by hand` }
    }
    if (cephHere && this.gated) return { status: 'skipped', reason: `Ceph packages are waiting on ${node} and go first: ${GATED_LEFT}` }
    if (cephHere) {
      const what = ceph.map(c => c.action === 'remove' ? `${c.name} removed` : `${c.name} ${c.from ?? 'new'} → ${c.to}`).join(', ')
      return {
        status: 'failed',
        reason: `refusing: apt-get ${verb} on ${node} would also change Ceph packages (${what}). Ceph is upgraded only in the Ceph phase, to one exact version on every node with its daemons restarted in order — start a new run so the plan includes it`,
      }
    }

    const r = await this.exec.nodeExec(node, nodeUpgradeCommand(verb), log, 60 * 60_000)
    if (r.code !== 0) return { status: 'failed', reason: `apt-get ${verb} failed`, output: tail(said + r.output) }

    const svc = await this.exec.nodeExec(node, this.remote ? REMOTE_NODE_SERVICES_COMMAND : NODE_SERVICES_COMMAND, log, 60_000)
    if (svc.code !== 0) return { status: 'failed', reason: 'Proxmox services not all active after the upgrade', output: tail(r.output + '\n' + svc.output) }

    let afterFacts: NodeFacts
    try { afterFacts = await this.nodeFacts(node) }
    catch (e: any) { return { status: 'failed', reason: `after the upgrade: ${e?.message ?? e} — a person must look`, output: tail(said + r.output) } }
    const after = holdsPinGate(node, afterFacts, pol)
    if (!after.ok) return { status: 'failed', reason: `after the upgrade: ${after.reason} — not repaired; a person must look`, output: tail(said + r.output) }
    const kern = guardedNode ? kernelsChanged(before, afterFacts) : ''
    if (kern) return { status: 'failed', reason: `after the upgrade: ${kern} — not repaired; a person must look`, output: tail(said + r.output) }
    if (!this.remote) return { status: 'ok', output: tail(said + r.output) + await this.leftBehindNote(node, verb, afterFacts, policy) }

    // Read-back (remote): every package where apt said it would land, held packages still held, the API answering.
    // The reason (which reaches the pause, the audit log and notifications) names packages only; versions and
    // anything an error said go in the step's output.
    const words: string[] = []
    const details: string[] = []
    const held = before.holds.filter(h => !afterFacts.holds.includes(h))
    if (held.length) { const w = `no longer on hold: ${held.join(', ')} (HyperProx never removes a hold; a person must look)`; words.push(w); details.push(w) }
    if (before.pinned && afterFacts.pinned !== before.pinned) {
      words.push('the kernel pin changed (HyperProx never moves a pin; a person must look)')
      details.push(`the kernel pin changed from ${before.pinned} to ${afterFacts.pinned ?? 'none'}`)
    }
    const v = await this.exec.nodeExec(node, installedVersionsCommand(changes.map(c => c.name)), undefined, 60_000)
    for (const p of readBackProblems(changes, parseInstalledVersions(v.output))) { words.push(p.words); details.push(p.detail) }
    try { await this.exec.clusterStatus() } catch (e: any) { words.push('the Proxmox API did not answer after the upgrade'); details.push(`Proxmox API: ${e.message}`) }
    const reboot = this.rebootNeeded(afterFacts) ? ` A reboot is needed (${afterFacts.runningKernel ?? 'unknown'} is running); HyperProx does not reboot this node on its own.` : ''
    if (reboot) this.rebootPending.add(node)
    if (words.length) return { status: 'failed', reason: shortReason(`read-back after apt-get ${verb}: ${words.join('; ')}`, 400), output: tail(said + r.output + '\nread-back:\n' + details.join('\n')) }
    return { status: 'ok', output: tail(said + r.output) + `\nread-back: ${changes.length} package${changes.length === 1 ? '' : 's'} at the expected versions; holds and pin unchanged.${reboot}` + await this.leftBehindNote(node, verb, afterFacts, policy) }
  }

  /**
   * After a node upgrade: what apt would still do (a second simulation, read-only), as a marker line the report reads.
   * Held-by-policy packages are named but are not "behind"; kept-back and still-pending ones are.
   */
  private async leftBehindNote(node: string, verb: 'upgrade' | 'dist-upgrade', facts: NodeFacts, policy: Policy): Promise<string> {
    try {
      const sim = await this.exec.nodeExec(node, nodeSimulateCommand(verb), undefined, 10 * 60_000)
      const parsed = sim.code === 0 ? parseAptSimulation(sim.output) : null
      if (!parsed?.changes) return '\nleft behind: could not be checked after the upgrade'
      const pol = nodePolicy(policy, node)
      const guarded = Boolean(pol.requireHolds.length || pol.requirePin || facts.pinned || facts.holds.some(isGuardedKernelPackage))
      const o = { held: facts.holds, requireHolds: pol.requireHolds, guarded }
      const pend = splitHeld(parsed.changes.filter(c => c.action !== 'remove').map(c => c.name), o)
      const kept = splitHeld(parsed.keptBack, o)
      const line = { heldByPolicy: [...new Set([...pend.heldByPolicy, ...kept.heldByPolicy])].sort(), keptBack: kept.behind, pending: pend.behind }
      return line.heldByPolicy.length || line.keptBack.length || line.pending.length ? `\n${leftLine(line)}` : '\nleft behind: nothing'
    } catch (e: any) { return `\nleft behind: could not be checked (${e?.message ?? e})` }
  }


  private rebootNeeded(f: NodeFacts): boolean { return nodeRebootNeeded(f) }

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

  private async setViewerWait(jobId: string, v: UpdatesViewerWait | null): Promise<void> {
    const job = await this.store.getJob(jobId)
    if (job && (v || job.plan.viewerWait)) await this.store.updateJob(jobId, { plan: { ...job.plan, viewerWait: v } })
  }

  /** Only a run a person started may be told not to wait. */
  private startedByHand(job: JobRecord): boolean { return job.trigger === 'manual' && job.plan.reboots?.kind !== 'window' }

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
  private async nextStep(left: StepRecord[], last: string | null, policy: Policy, quiet: boolean): Promise<StepRecord> {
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

  /** Wait out running backups, looked at every few minutes, until no restart may begin any more. Not being able to tell counts as running. */
  private async waitForBackups(jobId: string, step: StepRecord, policy: Policy, log: LineSink, busy: () => Promise<string | null>): Promise<GateResult> {
    const end = await this.lastRebootStart(jobId, policy)
    let shown = false
    try {
      for (;;) {
        this.mustBeOpen()
        const b = await busy()
        if (!b) return { ok: true, reason: 'no backup is running' }
        const next = this.exec.now() + this.timing.streamRecheckMs
        if (next > end) return { ok: false, reason: `a backup is running (${b}) until no restart may begin any more` }
        log(`a backup is running (${b}); ${step.target} waits, next look ${torontoClock(next)}`)
        shown = true
        await this.waiting(jobId, `a backup to finish (${b}), so ${step.target} is not restarted yet. Next look ${torontoClock(next)}; it gives up at ${torontoClock(end)}`)
        await this.nap(jobId, next - this.exec.now())
        if (this.cancelRequested.has(jobId)) return { ok: false, reason: 'cancelled while waiting for a backup to finish' }
      }
    } finally { if (shown) await this.waiting(jobId, null).catch(() => undefined) }
  }

  /**
   * Right before a restart begins: would it interrupt somebody now? The gates since the wait can take minutes, and HA may have
   * moved Plex here in them. True: go back and wait again.
   */
  private async viewersAgain(jobId: string, step: StepRecord, policy: Policy, log: LineSink): Promise<boolean> {
    if (this.viewersOverruled.has(step.id)) return false
    const quiet = !!(await this.rebootRunOf(jobId))?.quiet
    const g = await streamGate(this.exec, { ...policy, plexBlocksReboots: quiet || policy.plexBlocksReboots })
    if (g.ok || (await this.playbackConcern(step)).kind === 'no') return false
    log(`${g.reason}, and a restart of ${step.target} would interrupt them now: waiting again`)
    return true
  }

  /**
   * Before any restart, in every kind of run: no backup running, nobody watching, and (a locked run, `gap`) 30 minutes since the
   * node before. Each wait can be hours, so it is clear only when a backup did not begin during the others.
   */
  private async waitUntilClear(jobId: string, step: StepRecord, policy: Policy, log: LineSink, busy: () => Promise<string | null>, gap = false): Promise<GateResult> {
    for (;;) {
      if (gap) { const g = await this.waitForRebootGap(jobId, step, policy, log); if (!g.ok) return g }
      const b = await this.waitForBackups(jobId, step, policy, log, busy)
      if (!b.ok) return b
      const q = await this.waitForQuiet(jobId, step, policy, log)
      if (!q.ok || this.cancelRequested.has(jobId) || !await busy()) return q
    }
  }

  private async nodeReboot(jobId: string, step: StepRecord, policy: Policy, log: LineSink): Promise<Outcome> {
    const node = step.target
    const forced = await this.forced(jobId, step)
    if (detailKey(step) === DETAIL.rebootManual) {
      this.rebootPending.add(node)
      return { status: 'skipped', reason: 'reboot: manual — reboot pending' }
    }
    if (detailKey(step) === DETAIL.rebootStandalone) return this.standaloneReboot(step, policy, log)
    // A remote node is never rebooted as part of a run, whatever a stored plan says.
    if (this.remote) { this.rebootPending.add(node); return { status: 'skipped', reason: 'reboot: manual — reboot pending' } }
    // Automatic reboots: the node's policy, read now, must still opt in (reboot: auto, and not auto_reboot: false).
    if (await this.rebootRunOf(jobId)) { const refusal = nodePolicyRefusal(policy, node); if (refusal) return { status: 'skipped', reason: refusal } }
    const gate = await this.rebootGate(node, policy)
    if ('stop' in gate) return gate.stop
    const ceph = await this.ceph(jobId)
    const peer = await this.peerOf(node)

    if (!forced && !this.rebootNeeded(gate.facts)) {
      this.rebootPending.delete(node)
      return { status: 'skipped', reason: 'no reboot needed' }
    }
    const quiet = await this.waitUntilClear(jobId, step, policy, log, () => this.backupBusy(null, null), true)
    if (!quiet.ok) {
      this.rebootPending.add(node)
      return { status: 'skipped', reason: `${quiet.reason} — reboot pending` }
    }
    // The wait can be hours; the cluster that passed the gates before it is not the cluster now.
    const again = await this.clusterGates(jobId, policy)
    if (!again.ok) return { status: 'failed', reason: `after waiting for viewers: ${again.reason}` }
    if (this.cancelRequested.has(jobId)) { this.rebootPending.add(node); return { status: 'skipped', reason: 'cancelled before the reboot started — reboot pending' } }
    const first = await this.rebootSafety(jobId, node, log)
    if (first.stop) return first.stop

    // The wait for viewers can be hours: the holds and pin read before it are read again right before any flag.
    const fresh = await this.rebootGate(node, policy)
    if ('stop' in fresh) return fresh.stop
    // Automatic reboots: never a reboot that costs quorum; a node whose guests cannot move gets no HA maintenance
    // (HA restarts them in place); what runs on it now is checked back afterwards.
    const rr = await this.rebootRunOf(jobId)
    let maintenance = true
    let before: Awaited<ReturnType<UpdatesRunner['snapshotRunning']>> = []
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
      before = await this.snapshotRunning(node)
      await this.noteReboot(jobId, node, { kernelBefore: fresh.facts.runningKernel, inPlace: !maintenance })
    }
    const flagWords = [maintenance ? 'maintenance' : '', ceph ? 'noout' : ''].filter(Boolean).join(' and ') || 'nothing to clear'
    const bootBefore = await this.bootId(node)
    if (await this.viewersAgain(jobId, step, policy, log)) return this.nodeReboot(jobId, step, policy, log)
    const busyNow = await this.backupBusy(null, null)
    if (busyNow) { this.rebootPending.add(node); return { status: 'skipped', reason: `${BACKUP_RUNNING} (${busyNow}) — reboot pending` } }
    // The last moment nothing is on yet: the wait for viewers may have used up the time before the idle lock.
    this.mustHaveTime(step)
    await this.setFlags(jobId, peer, node, ceph, log, maintenance)
    const drained = !maintenance || await this.waitFor(async () =>
      !(await this.exec.haStatus()).services.some(s => s.node === node && !['stopped', 'disabled', 'ignored'].includes(s.state)),
      this.timing.haDrainMs, () => this.cancelRequested.has(jobId))
    if (!drained) {
      // The node never went down, so nothing is at risk from undoing the flags.
      await this.clearFlags(jobId, peer, node, log)
      if (this.cancelRequested.has(jobId)) { this.rebootPending.add(node); return { status: 'skipped', reason: `cancelled before the reboot started (${flagWords} cleared) — reboot pending` } }
      return { status: 'failed', reason: `HA could not move every guest off ${node}; ${flagWords} cleared, node not rebooted` }
    }
    // The drain can take minutes: check again right before the reboot. The node never went down, so the flags come off.
    const late = await this.rebootSafety(jobId, node, log)
    if (late.stop) {
      await this.clearFlags(jobId, peer, node, log)
      return { ...late.stop, reason: `${late.stop.reason} (checked again after HA moved the guests; ${flagWords} cleared)` } as Outcome
    }

    // And once more right before the reboot: the drain can take minutes. The node never went down, so the flags come off.
    const atReboot = await this.rebootGate(node, policy)
    if ('stop' in atReboot) {
      await this.clearFlags(jobId, peer, node, log)
      return { ...atReboot.stop, reason: `${(atReboot.stop as { reason: string }).reason} (checked again after HA moved the guests; ${flagWords} cleared)` } as Outcome
    }
    // The drain can take minutes, and a backup may have begun in them.
    const busyLate = await this.backupBusy(null, null)
    if (busyLate) {
      await this.clearFlags(jobId, peer, node, log)
      this.rebootPending.add(node)
      return { status: 'skipped', reason: `${BACKUP_RUNNING} (${busyLate}; ${flagWords} cleared) — reboot pending` }
    }
    // Right before the command: quorum, every node online, and (automatic reboots) still quorate with it gone.
    const lastQ = await this.quorumNow(node, peer, !!rr)
    if (!lastQ.ok) {
      await this.clearFlags(jobId, peer, node, log)
      return { status: 'failed', reason: `${lastQ.reason}; ${flagWords} cleared, ${node} not rebooted` }
    }
    const lock = await this.rebootLockCheck(node, log)
    if (lock) {
      await this.clearFlags(jobId, peer, node, log)
      return 'held' in lock
        ? { status: 'failed', reason: `another reboot holds the cluster reboot lock (${lock.held}); ${flagWords} cleared, ${node} not rebooted` }
        : { status: 'skipped', reason: `${lock.unchecked} ${flagWords} cleared.` }
    }
    log(`rebooting ${node}`)
    const sentAt = this.exec.now()
    let sent: { code: number; output: string; timedOut: boolean } | null = null
    try { sent = await this.exec.nodeExec(node, NODE_REBOOT_COMMAND, log, 30_000) }
    catch { /* the connection drops as the node goes down; that is the point */ }
    if (sent && sent.code > 0 && !sent.timedOut) {
      await this.clearFlags(jobId, peer, node, log)
      return { status: 'failed', reason: `${node} refused the reboot (${tail(sent.output, 200).trim()}); ${flagWords} cleared`, output: sent.output }
    }

    const deadline = this.exec.now() + this.timing.nodeReturnMs
    await this.exec.sleep(this.timing.rebootSettleMs)
    let last = 'not back yet'
    let upButSameBoot = false
    let back = false
    while (this.exec.now() < deadline) {
      // Only the latest poll counts: a node seen up on its old boot (still shutting down) that then goes
      // down and stays down is "did not come back", never "up the whole time".
      upButSameBoot = false
      try {
        const s = await this.exec.clusterStatus()
        const n = s.nodes.find(x => x.name === node)
        if (!s.quorate) last = 'cluster not quorate'
        else if (!n?.online) last = `${node} not online`
        else if ((await this.bootId(node)) === bootBefore) { last = `${node} has the same boot id: it has not rebooted`; upButSameBoot = true }
        else {
          const c = ceph ? judgeCephSettled(await this.exec.cephHealth()) : { ok: true, reason: 'no Ceph' }
          last = c.reason
          if (c.ok) { back = true; break }
        }
      } catch (e: any) { last = e.message }
      await this.exec.sleep(this.timing.pollMs)
    }
    if (back) {
      const downSeconds = Math.round((this.exec.now() - sentAt) / 1000)
      // Outside the poll loop: a flag that will not clear is its own failure, not "still waiting".
      this.rebootPending.delete(node)
      await this.clearFlags(jobId, peer, node, log)
      const said = `${node} rebooted (new boot id) and back; ${last}; ${maintenance ? 'maintenance off' : 'no HA maintenance (guests restarted in place)'}${ceph ? ', noout cleared' : ''}`
      if (!rr) return { status: 'ok', output: said }
      const after = await this.nodeFacts(node).catch(() => null)
      await this.noteReboot(jobId, node, { kernelAfter: after?.runningKernel ?? null, downSeconds })
      const g = await this.guestsBack(jobId, node, before, policy, log)
      return g.ok ? { status: 'ok', output: `${said}\nkernel ${after?.runningKernel ?? 'unknown'}; ${g.reason}` } : { status: 'failed', reason: g.reason, output: said }
    }
    this.rebootPending.add(node)
    if (upButSameBoot) {
      // Up the whole time: nothing is at risk, so the flags come off, but the step did not do its job.
      await this.clearFlags(jobId, peer, node, log)
      return { status: 'failed', reason: `${node} never rebooted (its boot id did not change); ${flagWords} cleared` }
    }
    return {
      status: 'failed', fatal: true,
      reason: maintenance
        ? `${node} did not come back within ${Math.round(this.timing.nodeReturnMs / 60_000)} min (${last}). ${ceph ? 'noout and ' : ''}HA maintenance ${ceph ? 'are' : 'is'} LEFT ON so data does not move; clear them by hand once the node is healthy.`
        : `${node} did not come back within ${Math.round(this.timing.nodeReturnMs / 60_000)} min (${last}).${ceph ? ' noout is LEFT ON so data does not move; clear it once every OSD is back.' : ''}`,
    }
  }

  /**
   * A one-node server, rebooted on a person's request. Nothing to drain and no flags to set: its running guests
   * stop with it. Waits for a new boot id, then reads back the running kernel and which guests came back.
   */
  private async standaloneReboot(step: StepRecord, policy: Policy, log: LineSink): Promise<Outcome> {
    const node = step.target
    const status = await this.exec.clusterStatus()
    if (!status.standalone) return { status: 'failed', reason: `${node} is no longer a one-node server; nothing was rebooted` }
    const gate = await this.rebootGate(node, policy)
    if ('stop' in gate) return gate.stop
    const clear = await this.waitForBackups(step.jobId, step, policy, log, () => this.backupBusy(null, null))
    if (!clear.ok) return { status: 'skipped', reason: `${clear.reason} — ${node} was not restarted` }
    const before = await this.runningGuestsOn(node)
    log(before.length ? `running now, will stop: ${before.map(g => `${g.vmid} (${g.name})`).join(', ')}` : 'no guests running')
    const bootBefore = await this.bootId(node)
    // Read again right before the reboot (reading the guests and the boot id took time).
    const fresh = await this.rebootGate(node, policy)
    if ('stop' in fresh) return fresh.stop
    const lock = await this.rebootLockCheck(node, log)
    if (lock) return 'held' in lock ? { status: 'failed', reason: `another reboot holds the cluster reboot lock (${lock.held}); ${node} not rebooted` } : { status: 'skipped', reason: lock.unchecked }
    log(`rebooting ${node}`)
    let sent: { code: number; output: string; timedOut: boolean } | null = null
    try { sent = await this.exec.nodeExec(node, NODE_REBOOT_COMMAND, log, 30_000) }
    catch { /* the connection drops as the node goes down */ }
    if (sent && sent.code > 0 && !sent.timedOut) return { status: 'failed', reason: `${node} refused the reboot (see the output)`, output: sent.output }

    const deadline = this.exec.now() + this.timing.nodeReturnMs
    await this.exec.sleep(this.timing.rebootSettleMs)
    let last = 'not back yet'
    let back = false
    while (this.exec.now() < deadline) {
      try {
        const s = await this.exec.clusterStatus()
        if (!s.nodes.find(x => x.name === node)?.online) last = `${node} not online`
        else if ((await this.bootId(node)) === bootBefore) last = `${node} has the same boot id: it has not rebooted`
        else { back = true; break }
      } catch (e: any) { last = e.message }
      await this.exec.sleep(this.timing.pollMs)
    }
    if (!back) {
      this.rebootPending.add(node)
      return { status: 'failed', fatal: true, reason: `${node} did not come back within ${Math.round(this.timing.nodeReturnMs / 60_000)} min (${shortReason(last)}). Nothing else was changed; check the server's console.`, output: last }
    }
    this.rebootPending.delete(node)
    const facts = await this.nodeFacts(node).catch(() => null)
    const wanted = before.filter(g => g.onboot)
    await this.waitFor(async () => {
      const running = new Set((await this.exec.listGuests()).filter(g => g.running).map(g => g.vmid))
      return wanted.every(g => running.has(g.vmid))
    }, this.timing.guestBootMs)
    const running = new Set((await this.exec.listGuests().catch(() => [])).filter(g => g.running).map(g => g.vmid))
    const up = before.filter(g => running.has(g.vmid)).map(g => `${g.vmid} (${g.name})`)
    const missing = wanted.filter(g => !running.has(g.vmid)).map(g => `${g.vmid} (${g.name})`)
    const stopped = before.filter(g => !g.onboot && !running.has(g.vmid)).map(g => `${g.vmid} (${g.name})`)
    const words = [
      `${node} rebooted (new boot id); running kernel ${facts?.runningKernel ?? 'unknown'}.`,
      up.length ? `Running again: ${up.join(', ')}.` : '',
      stopped.length ? `Still stopped (not set to start at boot): ${stopped.join(', ')}.` : '',
    ].filter(Boolean).join(' ')
    if (missing.length) return { status: 'failed', reason: `${words} Set to start at boot but NOT running: ${missing.join(', ')}.`, output: words }
    return { status: 'ok', output: words }
  }

  private async bootId(node: string): Promise<string> {
    const r = await this.exec.nodeExec(node, BOOT_ID, undefined, 20_000)
    const id = r.output.trim()
    if (r.code !== 0 || !/^[0-9a-f-]{36}$/.test(id)) throw new Error(`could not read ${node}'s boot id`)
    return id
  }

  /** What this run has on at a node now, in memory and (a rolling reboot) in the job, for the report and Make safe. */
  private async noteFlags(jobId: string, node: string, flags: { maintenance: boolean; noout: boolean }): Promise<void> {
    this.ownFlags.set(node, flags)
    await this.noteReboot(jobId, node, { flags })
  }

  /**
   * noout, then HA maintenance, each written down only once it is on. One that somebody else turned on since the gates is
   * theirs: nothing is set then. If maintenance cannot be turned on, noout comes back off before failing.
   */
  private async setFlags(jobId: string, peer: string, node: string, ceph: boolean, log: LineSink, maintenance = true): Promise<void> {
    if (ceph && await this.nooutSet()) throw new Error(`Ceph noout was turned on by somebody else just now; ${node} was not rebooted`)
    if (maintenance && (await this.exec.haStatus()).maintenanceNodes.includes(node)) throw new Error(`HA maintenance was turned on for ${node} by somebody else just now; it was not rebooted`)
    const on = { maintenance: false, noout: false }
    if (ceph) {
      try { await this.mustExec(peer, CEPH_NOOUT_SET, log) }
      // It was off a moment ago: on now, although the command failed, means the command did it.
      catch (e) { if (await this.nooutSet().catch(() => false)) { on.noout = true; await this.noteFlags(jobId, node, { ...on }) } throw e }
      on.noout = true; await this.noteFlags(jobId, node, { ...on })
    }
    if (!maintenance) return
    this.ownMaintenance.add(node)
    // The gate lets a node put only itself in maintenance (any node may take one out), so a locked run asks the node itself.
    try { await this.mustExec(this.gated ? node : peer, haMaintenance(node, true), log); on.maintenance = true; await this.noteFlags(jobId, node, { ...on }) }
    catch (e: any) {
      if (!ceph) throw e
      const undo = await this.exec.nodeExec(peer, CEPH_NOOUT_UNSET, log, 120_000).catch(() => ({ code: -1 }))
      if (undo.code === 0) await this.noteFlags(jobId, node, { ...on, noout: false })
      throw new Error(`${e.message}; ${undo.code === 0 ? 'noout cleared again' : 'noout is LEFT ON — clear it by hand'}`)
    }
  }

  /** The flags this run set, off again: each tried even if the other fails; any left on is named in the error. */
  private async clearFlags(jobId: string, peer: string, node: string, log: LineSink): Promise<void> {
    const on = { ...(this.ownFlags.get(node) ?? { maintenance: false, noout: false }) }
    const left: string[] = []
    if (on.maintenance) { try { await this.mustExec(peer, haMaintenance(node, false), log); on.maintenance = false } catch { left.push(`HA maintenance on ${node}`) } }
    if (on.noout) { try { await this.mustExec(peer, CEPH_NOOUT_UNSET, log); on.noout = false } catch { left.push('Ceph noout') } }
    await this.noteFlags(jobId, node, on)
    if (left.length) throw new Error(`could not clear ${left.join(' and ')} — LEFT ON, clear by hand`)
  }

  private async kernelCleanup(node: string, log: LineSink): Promise<Outcome> {
    const facts = await this.nodeFacts(node)
    const remove = kernelsToRemove(facts)
    const r = await this.exec.nodeExec(node, kernelPurgeCommand(remove), log, 20 * 60_000)
    return r.code === 0
      ? { status: 'ok', output: remove.length ? `removed ${remove.join(', ')}` : 'no old kernels to remove' }
      : { status: 'failed', reason: 'kernel cleanup refused or failed', output: tail(r.output) }
  }

  // --- HyperProx itself -----------------------------------------------------------------

  private async selfStep(jobId: string, step: StepRecord, policy: Policy, log: LineSink): Promise<Outcome> {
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

  private async collectHandoff(jobId: string, step: StepRecord): Promise<Outcome> {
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

  // ===========================================================================
  //  Plumbing
  // ===========================================================================

  private drive(jobId: string, fn: () => Promise<void>): void {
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

  private async runStep(jobId: string, step: StepRecord, fn: (log: LineSink) => Promise<Outcome>): Promise<Outcome> {
    let buffer = ''
    const log: LineSink = (line) => {
      buffer += line + '\n'
      if (buffer.length > 20_000) buffer = buffer.slice(-8000)
      this.deps.emit?.({ kind: 'log', jobId, stepId: step.id, line })
    }
    const started = await this.setStep(step, { status: 'running', reason: null, startedAt: step.startedAt ?? new Date(this.exec.now()), endedAt: null })
    step.startedAt = started.startedAt
    let out: Outcome
    try { try { out = await fn(log) } finally { this.viewersOverruled.delete(step.id) } }   // "Restart now anyway" was for this try only
    catch (e: any) {
      if (e instanceof Held) {
        // Nothing of the step was done, so it waits its turn again; one that goes on outside the API stays running.
        if (!e.keep) await this.setStep(step, { status: 'pending', startedAt: null, output: null })
        throw e
      }
      out = { status: 'failed', reason: e?.message ?? String(e) }
    }
    const output = tail([buffer.trim(), out.output ?? ''].filter(Boolean).join('\n'))
    await this.setStep(step, {
      status: out.status, reason: out.status === 'ok' ? null : (out.reason ?? null),
      output: output || null, endedAt: new Date(this.exec.now()),
    })
    return out
  }

  private async setStep(step: StepRecord, patch: Partial<Omit<StepRecord, 'id' | 'jobId'>>): Promise<StepRecord> {
    const s = await this.store.updateStep(step.id, patch)
    Object.assign(step, s)
    this.deps.emit?.({ kind: 'step', jobId: s.jobId, step: stepView(s) })
    return s
  }

  private async setJob(id: string, patch: Partial<Omit<JobRecord, 'id'>>): Promise<JobRecord> {
    const j = await this.store.updateJob(id, patch)
    await this.emitJob(j)
    return j
  }

  private async emitJob(j: JobRecord): Promise<void> {
    const { steps: _omit, ...job } = jobView(j)
    this.deps.emit?.({ kind: 'job', job })
  }

  /** Conditional status change, broadcast when it happened. */
  private async transition(id: string, from: UpdatesJobStatus[], patch: Partial<Omit<JobRecord, 'id'>>): Promise<JobRecord | null> {
    const j = await this.store.transitionJob(id, from, patch)
    if (j) await this.emitJob(j)
    return j
  }

  /** Re-read before every step: a job someone cancelled, or that another path paused, stops here. */
  private async stillRunning(jobId: string): Promise<boolean> {
    return (await this.store.getJob(jobId))?.status === 'running'
  }

  private async pause(jobId: string, reason: string): Promise<void> {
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

  private async cancelNow(jobId: string): Promise<void> {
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

  /**
   * Read some machines again on their own and hand the rows to the cache (which pushes them to the page). Best effort and
   * read-only: a failure here never touches a run, and the next check fixes what it missed.
   */
  async rereadMachines(guestIds: number[], nodes: string[]): Promise<void> {
    if (!this.deps.onMachines || (!guestIds.length && !nodes.length)) return
    try {
      const policy = this.deps.loadPolicy().policy
      const base = { rebootPending: this.rebootPending, hostname: this.deps.hostname, apps: this.deps.apps, ...this.inventoryOptions() }
      const r = await readInventory(this.exec, policy, {
        ...base,
        ...(guestIds.length ? { onlyGuests: new Set(guestIds) } : { noGuests: true }),
        onlyNodes: new Set(nodes),
        reuse: { inv: this.deps.cachedInventory?.() ?? null, maxAgeMs: 0 },
      })
      this.deps.onMachines(r.inventory)
    } catch (e: any) { this.deps.log?.(`[updates] could not read the machines again: ${e?.message ?? e}`, 'warn') }
  }

  /** The machines a job acted on (a step of theirs ran, or failed), read again. */
  private async rereadTouched(jobId: string): Promise<void> {
    try {
      const steps = (await this.store.getSteps(jobId)).filter(x => ['ok', 'failed', 'running'].includes(x.status) && x.action !== 'preflight' && x.action !== 'refresh')
      const guests = [...new Set(steps.filter(x => /^\d+$/.test(x.target)).map(x => Number(x.target)))]
      const nodes = [...new Set(steps.filter(x => !/^\d+$/.test(x.target) && x.target !== 'cluster').map(x => x.target))]
      await this.rereadMachines(guests, nodes)
    } catch (e: any) { this.deps.log?.(`[updates] could not work out what to read again: ${e?.message ?? e}`, 'warn') }
  }

  /** Null when the job was no longer in one of `from` (someone else finished or moved it first). */
  private async finish(jobId: string, status: 'done' | 'failed' | 'cancelled', reason?: string, report?: UpdatesReport,
                       from: UpdatesJobStatus[] = NOT_FINISHED): Promise<JobRecord | null> {
    const claimed = await this.store.transitionJob(jobId, from, { status, finishedAt: new Date(this.exec.now()), pauseReason: status === 'done' ? null : (reason ?? null) })
    if (!claimed) return null
    this.cancelRequested.delete(jobId)
    this.expectedHash.delete(jobId); this.onRunning.delete(jobId); this.pausedTold.delete(jobId)
    this.restartGuestsJobs.delete(jobId)
    for (const s of await this.store.getSteps(jobId)) {
      // Only a step that went on outside the API can still be running here (the run was cancelled or gave up meanwhile).
      if (s.status === 'running') await this.setStep(s, { status: 'failed', reason: `the run ended before the result of this step was read; look at ${s.target}`, endedAt: new Date(this.exec.now()) })
      if (s.status === 'pending') await this.setStep(s, { status: 'skipped', reason: status === 'cancelled' ? 'cancelled' : 'the run stopped before this step' })
    }
    const rep = report ?? await this.buildReport(jobId, status, reason)
    const job = await this.setJob(jobId, { report: rep })
    await this.store.releaseLock(jobId)
    try { this.deps.onJobFinished?.(job) } catch (e: any) { this.deps.log?.(`[updates] after-job hook: ${e?.message ?? e}`, 'warn') }
    // However the run ended (finished, failed, cancelled), the machines it touched are read again, so the lists are never
    // the copy from before it. Only those machines, in parallel; not waited for.
    void this.rereadTouched(jobId)
    this.runStartedAt.delete(jobId)
    this.cephKnown.delete(jobId)
    const steps = await this.store.getSteps(jobId)
    if (job.plan?.reboots) { await this.announceRebootRun(jobId, status, reason, steps); return (await this.store.getJob(jobId)) ?? job }
    const count = (st: string) => steps.filter(x => x.status === st).length
    const severity = reportSeverity(status, steps)
    const safety = safetySkips(steps)
    // Nobody watched an automatic run: its failure goes out in fixed words (alert-words.ts), the whole reason stays on the page.
    const bare = job.trigger === 'schedule' && status === 'failed'
    const title = status === 'cancelled' ? 'Updates cancelled' : status === 'failed' ? (job.trigger === 'schedule' ? 'Automatic updates failed' : 'Updates failed')
      : severity === 'info' ? 'Updates finished'
      : safety.length && !steps.some(x => x.status === 'failed') ? 'Updates finished with steps skipped for safety'
      : 'Updates finished with problems'
    await this.announce({
      type: 'updates.job.finished', severity, title,
      lines: [
        // Items (a guest, a node, one app) when the run has them: counted and named, with the reason for each that failed.
        // Steps only for a run without items.
        ...(rep.items?.length ? itemLines(rep.items) : [
          `${count('ok')} steps ok, ${count('skipped')} skipped, ${count('failed')} failed.`,
          ...(rep.changed.length ? [`Updated: ${rep.changed.map(c => `${c.target} (${c.packages})`).join(', ')}.`] : ['Nothing was updated.']),
        ]),
        ...(rep.leftBehind ?? []).map(l => isBehind(l) ? `Still behind: ${leftSentence(l)}.` : `Held by policy, not behind: ${l.target} (${l.heldByPolicy.join(', ')}).`),
        ...safety.map(x => `${x.target}: ${withoutSafetyNote(x.detail) || x.action} ${bare ? 'was not done, for safety.' : x.reason}`),
        ...(reason && status !== 'done' ? [bare ? `Why: ${alertReason(reason)}.` : `${reason.replace(/\.$/, '')}.`] : []),
        ...(rep.rebootsPending.length ? [`Reboot pending: ${rep.rebootsPending.join(', ')}.`] : []),
      ],
    }, jobId)
    return job
  }

  private async buildReport(jobId: string, status: string, reason?: string): Promise<UpdatesReport> {
    const steps = await this.store.getSteps(jobId)
    const changed = new Map<string, number>()
    for (const s of steps.filter(x => x.status === 'ok' && ['apt', 'apt-packages', 'node-upgrade', 'node-packages', 'self', 'ceph', 'app'].includes(x.action))) {
      const n = s.action === 'app' ? 1 : Number(/\((\d+) package/.exec(s.detail ?? '')?.[1] ?? 0)
      if (s.action === 'self' && detailKey(s) !== DETAIL.selfGuest) continue
      changed.set(s.target, (changed.get(s.target) ?? 0) + n)
    }
    const left = new Map<string, LeftBehind>()
    for (const s of steps.filter(x => x.status === 'ok' && ['apt', 'node-upgrade', 'node-packages', 'apt-packages'].includes(x.action))) {
      const l = parseLeft(s.target, s.output)
      if (l) left.set(s.target, l)
    }
    const leftBehind = [...left.values()]
    const behindNow = leftBehind.filter(isBehind)
    const skipped = steps.filter(s => s.status === 'skipped' && s.reason).map(s => ({ target: s.target, reason: `${s.action}: ${s.reason}` }))
    const count = (st: string) => steps.filter(s => s.status === st).length
    const pending = [...this.rebootPending].sort()
    const safety = safetySkips(steps)
    const job = await this.store.getJob(jobId)
    const items = job ? new Items(job.plan) : null
    const outcomes = items?.active ? items.outcomes(steps) : null
    const bad = outcomes?.filter(o => o.status !== 'ok') ?? []
    const kind = runKind(job?.plan)
    const targets = this.targetOutcomes(job, steps)
    const notInRun = this.notInRun(targets)
    const head = kind === 'restart' ? (status === 'done' ? (targets.some(t => t.outcome === 'restarted') ? 'Restart finished' : 'Restart ended, nothing was restarted') : status === 'cancelled' ? 'Restart cancelled' : 'Restart stopped')
      : status === 'done' ? (bad.length ? `Updates finished; ${bad.length} of ${outcomes!.length} chosen item${outcomes!.length === 1 ? '' : 's'} did not` : safety.length ? 'Updates finished with steps skipped for safety' : 'Updates finished')
      : status === 'cancelled' ? 'Updates cancelled' : 'Updates failed'
    return {
      ...(outcomes ? { items: outcomes } : {}),
      targets, ...(notInRun.length ? { notInRun } : {}),
      summary: `${head}: ${kind === 'restart' ? this.targetCounts(targets, kind) : `${count('ok')} ok, ${count('skipped')} skipped, ${count('failed')} failed`}.` +
        (reason && status !== 'done' ? ` ${reason}.` : '') +
        (safety.length ? ` Skipped for safety, nothing restarted: ${safety.map(s => `${withoutSafetyNote(s.detail) || s.action} on ${s.target}`).join(', ')}.` : '') +
        (pending.length ? ` Reboot pending: ${pending.join(', ')}.` : '') +
        (behindNow.length ? ` Still behind after the run: ${behindNow.map(leftSentence).join(' | ')}.` : '') +
        (leftBehind.length > behindNow.length ? ` Held by policy, not behind: ${leftBehind.filter(l => !isBehind(l)).map(l => `${l.target} (${l.heldByPolicy.join(', ')})`).join(', ')}.` : '') +
        (notInRun.length ? ` ${kind === 'restart' ? 'A restart installs nothing: updates still wait on' : 'Not part of this run, updates still wait on'} ${notInRun.map(x => x.name).join(', ')}.` : ''),
      ...(leftBehind.length ? { leftBehind } : {}),
      changed: [...changed].map(([target, packages]) => ({ target, packages })),
      skipped,
      rebootsPending: pending,
    }
  }

  /**
   * Every machine the run was for, once each, with what happened to it. A machine that was planned, chosen or asked for
   * and left alone is in it too, with the reason: a run never ends with one of them unmentioned.
   */
  private targetOutcomes(job: JobRecord | null, steps: StepRecord[]): UpdatesTargetOutcome[] {
    const inv = this.deps.cachedInventory?.() ?? null
    const nameOf = (t: string) => (/^\d+$/.test(t) ? inv?.guests.find(g => g.vmid === Number(t))?.name || t : t)
    const out = new Map<string, UpdatesTargetOutcome>()
    const put = (target: string, outcome: UpdatesTargetOutcome['outcome'], reason?: string | null) => out.set(target, { target, name: nameOf(target), outcome, ...(reason ? { reason } : {}) })
    const isRestart = (s: StepRecord) => s.action === 'node-reboot' || s.action === 'guest-reboot' || (s.action === 'self' && detailKey(s) === DETAIL.selfReboot)
    // Snapshots, checks and old kernels are not what the run was for.
    const main = steps.filter(s => !['preflight', 'refresh', 'snapshot', 'check', 'kernel-cleanup'].includes(s.action))
    for (const target of [...new Set(main.map(s => s.target))]) {
      const mine = main.filter(s => s.target === target)
      const failed = steps.find(s => s.target === target && s.status === 'failed' && s.action !== 'kernel-cleanup')
      const left = mine.find(s => s.status !== 'ok' && s.reason && !/^no (reboot needed|Ceph packages pending)/.test(s.reason)) ?? mine.find(s => s.status !== 'ok')
      const did = mine.filter(s => s.status === 'ok')
      if (failed) put(target, 'failed', failed.reason ?? 'no reason was recorded')
      else if (!did.length) put(target, 'skipped', left?.reason ?? 'not run')
      else put(target, did.every(isRestart) ? 'restarted' : 'updated', left && !/^no (reboot needed|Ceph packages pending)/.test(left.reason ?? '') ? `${isRestart(left) ? 'not restarted' : `${left.action} not done`}: ${left.reason ?? 'not run'}` : null)
    }
    // Chosen, but refused by the plan; asked to restart, but left out.
    for (const r of job?.plan?.refused ?? []) {
      const t = parseTargetId(r.id)
      const target = t && 'vmid' in t ? String(t.vmid) : t && 'node' in t ? t.node : r.id
      if (!out.has(target)) put(target, 'skipped', r.reason)
    }
    for (const r of job?.plan?.reboots?.skipped ?? []) if (!out.has(r.target)) put(r.target, 'skipped', r.reason)
    return [...out.values()]
  }

  /** Machines HyperProx updates that have packages waiting and were not in this run: published since its plan, or not chosen. */
  private notInRun(targets: UpdatesTargetOutcome[]): { target: string; name: string; packages: number }[] {
    const inv = this.deps.cachedInventory?.()
    if (!inv) return []
    const had = new Set(targets.map(t => t.target))
    return [
      ...inv.nodes.map(n => ({ target: n.node, name: n.node, packages: n.pending.filter(p => !n.heldPending?.includes(p.name)).length })),
      ...inv.guests.filter(g => g.managed).map(g => ({ target: String(g.vmid), name: g.name || String(g.vmid), packages: g.pending.length })),
    ].filter(x => x.packages > 0 && !had.has(x.target))
  }

  /** "2 restarted, 1 not restarted, 0 failed", in machines. */
  private targetCounts(targets: UpdatesTargetOutcome[], kind: 'update' | 'restart'): string {
    const n = (o: UpdatesTargetOutcome['outcome']) => targets.filter(t => t.outcome === o).length
    return `${n(kind === 'restart' ? 'restarted' : 'updated')} ${kind === 'restart' ? 'restarted' : 'updated'}, ${n('skipped')} ${kind === 'restart' ? 'not restarted' : 'skipped'}, ${n('failed')} failed`
  }

  /**
   * The summary of a rolling reboot: which nodes and guests rebooted, kernel before → after, how long each was away;
   * or, when it stopped, what happened, what was left on for safety, and the one fix. Also records what was left on
   * (read from the cluster, never assumed) for the Make safe action.
   */
  private async announceRebootRun(jobId: string, status: 'done' | 'failed' | 'cancelled', reason: string | undefined, steps: StepRecord[]): Promise<void> {
    const job = await this.store.getJob(jobId)
    const rr = job?.plan?.reboots
    if (!job || !rr) return
    let leftOn: UpdatesRebootRun['leftOn'] = null
    // Cancelled too: a run cancelled while its own node restarted can have left them on.
    if (status !== 'done') {
      // Only what this run itself set: the node whose step failed if it set flags, else the last node it set them on.
      const failed = steps.find(x => x.status === 'failed' && (x.action === 'node-reboot' || x.action === 'self'))
      const withFlags = steps.filter(x => rr.results[x.target]?.flags && (x.action === 'node-reboot' || x.action === 'self') && x.status !== 'pending' && x.status !== 'ok')
      const mine = (failed && rr.results[failed.target]?.flags ? failed : withFlags.at(-1)) ?? null
      const set = mine ? rr.results[mine.target].flags! : null
      if (mine && set && (set.maintenance || set.noout)) {
        try {
          const maint = set.maintenance && (await this.exec.haStatus()).maintenanceNodes.includes(mine.target)
          const noout = set.noout && await this.nooutSet()
          if (maint || noout) leftOn = { node: mine.target, maintenance: maint, noout }
        } catch {
          // Could not read: name what it set; Make safe reads the real state before clearing anything.
          leftOn = { node: mine.target, ...set }
        }
      }
      await this.store.updateJob(jobId, { plan: { ...job.plan, reboots: { ...rr, leftOn } } })
    }
    const mins = (s?: number | null) => (s == null ? '' : `, away about ${Math.max(1, Math.round(s / 60))} min`)
    const auto = rr.kind === 'window'
    const why = (r: string) => (auto ? alertReason(r) : r)   // fixed words for a run nobody watched
    const lines: string[] = []
    for (const x of steps.filter(s => s.action === 'node-reboot' || s.action === 'self' || s.action === 'guest-reboot')) {
      const r = rr.results[x.target] ?? {}
      const kernel = r.kernelBefore || r.kernelAfter ? `, kernel ${r.kernelBefore ?? '?'} → ${r.kernelAfter ?? '?'}` : ''
      const what = x.action === 'guest-reboot' ? `guest ${x.target}` : x.target
      lines.push(x.status === 'ok' ? `${what}: rebooted${kernel}${mins(r.downSeconds)}${r.inPlace ? ' (guests restarted in place)' : ''}.`
        : x.status === 'failed' ? `${what}: FAILED — ${why(x.reason ?? 'no reason recorded')}.`
        : `${what}: not rebooted — ${why(x.reason ?? x.status)}.`)
    }
    if (rr.skipped.length) lines.push(`Left out: ${rr.skipped.map(x => `${x.target} (${why(x.reason)})`).join('; ')}.`)
    if (status === 'failed') {
      lines.unshift(`${why(reason ?? 'it stopped').replace(/\.$/, '')}.`)
      if (leftOn) {
        const on = [leftOn.maintenance ? `HA maintenance on ${leftOn.node}` : '', leftOn.noout ? 'Ceph noout' : ''].filter(Boolean).join(' and ')
        lines.push(`Left on for safety: ${on}. Fix: open Updates, Automatic reboots, and press Make safe once ${leftOn.node} is healthy (noout comes off only when every OSD is up).`)
      } else lines.push(auto ? 'Nothing was left on. The rest waits for the next window.' : 'Nothing was left on. Press Reboot now to try again.')
    }
    else if (leftOn) lines.push(`Left on for safety: ${[leftOn.maintenance ? `HA maintenance on ${leftOn.node}` : '', leftOn.noout ? 'Ceph noout' : ''].filter(Boolean).join(' and ')}. Fix: open Updates, Automatic reboots, and press Make safe once ${leftOn.node} is healthy.`)
    const none = status === 'done' && !steps.some(x => x.status === 'ok' && (x.action === 'node-reboot' || x.action === 'self' || x.action === 'guest-reboot'))
    const title = none ? (auto ? 'Automatic reboots ended: nothing was restarted' : 'Rolling reboot ended: nothing was restarted')
      : status === 'failed' ? (auto ? 'Automatic reboots stopped' : 'Rolling reboot stopped')
      : status === 'cancelled' ? 'Rolling reboot cancelled' : (auto ? 'Automatic reboots finished' : 'Rolling reboot finished')
    await this.announce({
      type: status === 'failed' ? 'updates.reboots.stopped' : 'updates.reboots.finished',
      severity: leftOn ? 'critical' : status === 'failed' ? 'warning' : none || steps.some(x => x.status === 'failed') ? 'warning' : 'info',
      title, lines,
    }, jobId)
  }

  /** One message per run outcome, through the notification bus. Never fails the job. */
  private async announce(e: Omit<NotifyEventInput, 'link' | 'where'>, jobId: string): Promise<void> {
    if (!this.deps.publish) return
    // A remote cluster's messages name it and link to its own Updates page.
    const c = this.cluster
    const ev = c.kind === 'remote'
      ? { ...e, title: `${c.name} (remote): ${e.title}`, plain: [...(e.plain ?? []), c.name], link: `/clusters/${c.id}/updates` }
      : { ...e, link: '/updates' }
    try { await this.deps.publish({ ...ev, where: 'Updates page', fingerprint: `updates.job:${jobId}` }) }
    catch (err: any) { this.log(`could not announce the job: ${err?.name ?? 'error'}`, 'warn') }
  }

  private async startedRunning(jobId: string): Promise<void> {
    const f = this.onRunning.get(jobId)
    this.onRunning.delete(jobId)
    if (!f) return
    try { await f(jobId) } catch (e: any) { this.log(`[updates] after-start hook failed: ${e?.message ?? e}`, 'warn') }
  }

  /** The plan-time safety note on every Ceph restart and node reboot. A check that cannot run says so. */
  private async withSafety(jobId: string, plan: UpdatesPlan): Promise<UpdatesPlan> {
    try { return await annotatePlanSafety(this.exec, plan, await this.ceph(jobId)) }
    catch (e: any) { return { ...plan, warnings: [...plan.warnings, `Ceph safety not checked at plan time: ${e?.message ?? e}`] } }
  }

  private async ceph(jobId: string): Promise<boolean> {
    const known = this.cephKnown.get(jobId)
    if (known !== undefined) return known
    const present = await this.exec.cephPresent()
    this.cephKnown.set(jobId, present)
    return present
  }

  private async cephGateFor(jobId: string, policy: Policy): Promise<GateResult> {
    try { return await this.combine([cephGateRetrying(this.exec, policy, await this.ceph(jobId), this.gateWait(jobId, this.timing.transientWaitMs ?? 5 * 60_000)), this.nooutGate(jobId)]) }
    catch (e: any) { return { ok: false, reason: `could not tell whether Ceph is configured: ${e.message}` } }
  }

  /** Quorum, Ceph and HA: what must hold before anything that can take a machine down. */
  private async clusterGates(jobId: string, policy: Policy): Promise<GateResult> {
    if (this.remote) return this.combine([...await quorumHaGates(this.exec, true), this.cephGateFor(jobId, policy)].map(g => Promise.resolve(g)))
    return this.combine([quorumGate(this.exec), this.cephGateFor(jobId, policy), haGateRetrying(this.exec, () => [...this.ownMaintenance], this.gateWait(jobId, this.timing.haMaintenanceWaitMs ?? 10 * 60_000))])
  }

  /** The cluster gates, waited for up to cephSettleMs (never skipped): the last answer when they never pass. */
  private async settledGates(jobId: string, policy: Policy): Promise<GateResult> {
    let last: GateResult = { ok: false, reason: 'not checked' }
    const until = this.exec.now() + this.timing.cephSettleMs
    await this.waitFor(async () => {
      last = await this.clusterGates(jobId, policy)
      if (!last.ok) await this.waiting(jobId, `the cluster to settle (${last.reason}); gives up at ${torontoClock(until)}`)
      return last.ok
    }, this.timing.cephSettleMs, () => this.stopWaiting(jobId))
    return last
  }

  private async combine(gates: Promise<GateResult>[]): Promise<GateResult> {
    const all = await Promise.all(gates)
    const bad = all.filter(g => !g.ok)
    return bad.length ? { ok: false, reason: bad.map(g => g.reason).join('; ') } : { ok: true, reason: all.map(g => g.reason).join('; ') }
  }

  /** `stop`: end the wait early, as if the time were up (Cancel, where ending it is safe). */
  private async waitFor(cond: () => Promise<boolean>, maxMs: number, stop?: () => boolean): Promise<boolean> {
    const deadline = this.exec.now() + maxMs
    for (;;) {
      try { if (await cond()) return true } catch { /* keep waiting */ }
      if (this.exec.now() >= deadline || stop?.()) return false
      const next = this.exec.now() + this.timing.pollMs
      while (this.exec.now() < next && !stop?.()) await this.exec.sleep(stop ? Math.min(this.timing.waitSliceMs ?? DEFAULT_TIMING.waitSliceMs!, next - this.exec.now()) : next - this.exec.now())
    }
  }

  private async mustExec(node: string, command: string, log: LineSink): Promise<void> {
    log(`${node}$ ${command}`)
    const r = await this.exec.nodeExec(node, command, log, 120_000)
    if (r.code !== 0) throw new Error(`"${command}" on ${node} failed: ${tail(r.output, 300).trim()}`)
  }

  /** Another online node, to run cluster commands from while `node` is down. */
  private async peerOf(node: string): Promise<string> {
    const s = await this.exec.clusterStatus()
    const peer = s.nodes.filter(n => n.online && n.name !== node).map(n => n.name).sort()[0]
    if (!peer) throw new Error(`no other online node to coordinate ${node}'s reboot from`)
    return peer
  }

  private async guestMap(): Promise<Map<number, GuestListing>> {
    return new Map((await this.exec.listGuests()).map(g => [g.vmid, g]))
  }

  /**
   * The check before a run that only updates programs: each guest was read and answers, is running, and has no read
   * error. The plug-in's own pre-flight (disk space, health, who is using it) is part of the app's read and the plan.
   * Quorum and HA are asked (two quick questions); nothing else of the cluster is.
   */
  private async appOnlyPreflight(r: InventoryResult, guests: Set<number>): Promise<{ status: 'ok'; output: string } | { status: 'failed'; reason: string }> {
    const bad: string[] = []
    for (const v of guests) {
      const g = r.inventory.guests.find(x => x.vmid === v)
      if (!g) bad.push(`${v}: not found on this cluster`)
      else if (!g.running) bad.push(`${v} (${g.name}) is not running`)
      else if (g.error) bad.push(`${v} (${g.name}): ${g.error}`)
    }
    const [qa, ...ha] = await quorumHaGates(this.exec, this.remote)
    for (const x of [qa, ...ha]) if (!x.ok) bad.push(x.reason)
    return bad.length ? { status: 'failed', reason: bad.join('; ') } : { status: 'ok', output: `${[...guests].join(', ')} answered; ${qa.reason}` }
  }

  private async inventory(policy: Policy, composeFor?: Set<number>, onlyGuests?: Set<number>, more: Partial<InventoryOptions> = {}): Promise<InventoryResult> {
    const opts = this.inventoryOptions()
    if (composeFor) opts.discoverCompose = composeFor
    if (onlyGuests) opts.onlyGuests = onlyGuests
    const r = await readInventory(this.exec, policy, { rebootPending: this.rebootPending, hostname: this.deps.hostname, apps: this.deps.apps, ...opts, ...more })
    this.deps.onInventory?.(r)
    return r
  }

  /** How this cluster's inventory is read: home as always; a remote through apt's simulation, with backups. */
  inventoryOptions(): { noSelf?: boolean; nodePreview?: 'apt-simulation'; backups?: boolean; noSnapshotAck?: boolean; apps?: undefined; discoverCompose?: 'policy' | 'all' | Set<number>; onlyGuests?: Set<number> } {
    const compose = this.deps.discoverCompose ? { discoverCompose: 'policy' as const } : {}
    return this.remote ? { noSelf: true, nodePreview: 'apt-simulation', backups: true, noSnapshotAck: true, apps: undefined, ...compose } : compose
  }

  private selfVmid(inv: InventoryResult, policy: Policy): number | null {
    if (this.remote) return null
    return selfVmidOf(inv.inventory, policy, this.deps.hostname)
  }

  private async isSelfNode(node: string, policy: Policy): Promise<boolean> {
    if (this.remote) return false
    return findSelfGuest(await this.exec.listGuests(), policy, this.deps.hostname)?.node === node
  }

  private async seedRebootPending(): Promise<void> {
    const last = (await this.store.listJobs(10)).find(j => TERMINAL.includes(j.status) && j.trigger !== 'dry-run' && j.report)
    for (const n of last?.report?.rebootsPending ?? []) this.rebootPending.add(n)
  }

  private async mustGet(id: string): Promise<JobRecord> {
    const j = await this.store.getJob(id)
    if (!j) throw new JobStateError(`No job ${id}`)
    return j
  }

  private log(msg: string, level?: 'warn' | 'error') { this.deps.log?.(`[updates] ${msg}`, level) }
}

/**
 * The items of a run of chosen targets, mapped onto the job's steps. Empty (inactive) for a run of the whole plan,
 * which keeps its own rules: a failed guest holds the node phase, a failed node step pauses the run.
 */
class Items {
  readonly active: boolean
  private bySeq = new Map<number, UpdatesPlanItem>()
  constructor(private plan: UpdatesPlan) {
    this.active = Array.isArray(plan.items)
    const off = plan.stepOffset ?? 0
    for (const it of plan.items ?? []) for (const q of it.seqs) this.bySeq.set(q + off, it)
  }
  of(step: { seq: number }): UpdatesPlanItem | undefined { return this.bySeq.get(step.seq) }
  dependents(id: string): UpdatesPlanItem[] { return (this.plan.items ?? []).filter(i => i.dependsOn.includes(id)) }
  /** Did this item finish without a failure? A step skipped for a routine reason (nothing left to do) counts as done. */
  private finished(it: UpdatesPlanItem, steps: StepRecord[]): boolean {
    const off = this.plan.stepOffset ?? 0
    const mine = steps.filter(s => it.seqs.includes(s.seq - off))
    // Old kernels left behind are untidy, not unsafe: a failed cleanup does not hold back what waits for the item.
    return mine.every(s => s.status === 'ok' || (s.action === 'kernel-cleanup' && s.status === 'failed')
      || (s.status === 'skipped' && !retryable(s.reason) && s.reason !== 'cancelled'))
  }
  /** True when an earlier step of `step`'s own item failed or was skipped for a reason that is not routine. */
  brokenBefore(step: StepRecord, steps: StepRecord[]): boolean {
    const it = this.of(step)
    if (!it) return false
    const off = this.plan.stepOffset ?? 0
    return steps.some(s => s.seq < step.seq && it.seqs.includes(s.seq - off) && s.action !== 'kernel-cleanup'
      && (s.status === 'failed' || (s.status === 'skipped' && retryable(s.reason))))
  }
  /** The label of the first prerequisite of `step`'s item that did not finish, or null. */
  async unmet(step: StepRecord, steps: StepRecord[]): Promise<string | null> {
    const it = this.of(step)
    if (!it) return null
    for (const d of it.dependsOn) {
      const dep = (this.plan.items ?? []).find(i => i.id === d)
      if (dep && !this.finished(dep, steps)) return dep.label
    }
    return null
  }
  /** Each item's outcome, for the report and the history. */
  outcomes(steps: StepRecord[]): UpdatesItemOutcome[] {
    const off = this.plan.stepOffset ?? 0
    return (this.plan.items ?? []).map(it => {
      const mine = steps.filter(s => it.seqs.includes(s.seq - off))
      const failed = mine.find(s => s.status === 'failed' && s.action !== 'kernel-cleanup')
      const skipped = mine.find(s => s.status === 'skipped' && (retryable(s.reason) || s.reason === 'cancelled' || /^the run stopped/.test(s.reason ?? '')))
      const status: UpdatesItemOutcome['status'] = failed ? 'failed' : skipped ? 'skipped'
        : mine.some(s => s.status === 'running') ? 'running' : mine.some(s => s.status === 'pending') ? 'pending'
        : mine.every(s => s.status === 'skipped') ? 'skipped' : 'ok'
      const why = failed?.reason ?? skipped?.reason ?? (status === 'skipped' ? mine.find(s => s.reason)?.reason : null) ?? null
      return { id: it.id, label: it.label, status, ...(why ? { reason: why } : {}) }
    })
  }
}

/** Installed kernels that appeared or went, in words, or '' when the set is the same. */
function kernelsChanged(before: NodeFacts, after: NodeFacts): string {
  const a = new Set(before.kernelPackages), b = new Set(after.kernelPackages)
  const added = [...b].filter(k => !a.has(k)), gone = [...a].filter(k => !b.has(k))
  if (!added.length && !gone.length) return ''
  return `installed kernels changed (${[added.length ? `added ${added.join(', ')}` : '', gone.length ? `removed ${gone.join(', ')}` : ''].filter(Boolean).join('; ')})`
}
