// What every part of the runner uses: its timing and dependencies, the errors it throws, and the words and lists of steps.

import type { LocalIdentity } from '../../remote/self'
import type { UpdatesClusterRef, UpdatesInventory, UpdatesStepAction, UpdatesWsPayload } from '@hyperprox/types'
import type { UpdatesExecutor } from '../executor'
import type { AptCacheHook } from '../apt-cache'
import { SAFETY_SKIP } from '../ceph-checks'
import type { PolicyLoad } from '../policy'
import type { InventoryResult } from '../inventory'
import { DEPENDS_ON, type GuardContext } from '../targets'
import type { AppEnv } from '../apps'
import type { JobRecord, StepRecord, UpdatesStore } from '../store'
import type { NotifyEventInput, Severity } from '../../notify/types'

export class PolicyRequiredError extends Error {
  constructor(detail?: string) {
    super(`A real run needs a valid policy file (config/updates.yaml). ${detail ?? 'See config/updates.example.yaml.'} Dry runs work without one.`)
    this.name = 'PolicyRequiredError'
  }
}
export class JobStateError extends Error {
  constructor(message: string) { super(message); this.name = 'JobStateError' }
}

export interface RunnerTiming {
  nodeReturnMs:    number   // a rebooting node must be back within this
  rebootSettleMs:  number   // wait before the first "is it back" poll
  pollMs:          number
  streamRecheckMs: number
  /** HA emptying the node and its last tasks ending, together. With nodeReturnMs it must fit in the default idle lock of 30 minutes (timeNeeded). */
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
  /** This machine's network cards and addresses (tests). */
  local?:     LocalIdentity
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

export type Outcome =
  | { status: 'ok' | 'skipped'; reason?: string; output?: string }
  | { status: 'failed'; reason: string; output?: string; fatal?: boolean }

/** Thrown where a run must stop and wait for HyperProx to be unlocked. `keep`: the step in progress goes on outside the API. */
export class Held extends Error {
  /** `never`: the idle lock is shorter than the step may take, so waiting for a sign-in would not help: why, in words. */
  constructor(readonly kind: 'locked' | 'lock-soon', readonly keep = false, readonly about = '', readonly never = '') { super(never || `held: ${kind}`); this.name = 'Held' }
}
/** Steps cut off by a restart or a lock that may simply run again: they change nothing in the machine. */
export const SAFE_TO_REPEAT: UpdatesStepAction[] = ['snapshot', 'check']

/** Steps that belong to the guest phase. */
export const GUEST_ACTIONS: UpdatesStepAction[] = ['snapshot', 'apt', 'apt-packages', 'docker', 'app-config', 'app', 'check']   // preflight, refresh

/** Why a run that started while HyperProx was locked leaves a step out: the nodes let its key do the fixed maintenance commands only. */
export const GATED_LEFT = 'this run started while HyperProx was locked. It waits for an update started while signed in'
/** The nodes' gate restarts one only when every node has been up this long (lib/scheduler-credential/gate.ts). */
export const GATE_REBOOT_GAP_MS = 30 * 60_000

/** An automatic reboot run reached the end of its window: what is left waits for the next one. */
export const WINDOW_CLOSED = 'the reboot window closed; it waits for the next window'
export const AFTER_GUEST_FAILURE = 'an earlier step for this guest failed'
/** A chosen item stopped at a failed step: the rest of that item is not run. */
export const AFTER_ITEM_FAILURE = 'an earlier step of this item failed'
/** A Proxmox task was running where the item would act (`busy`, from taskBusy): the item is left alone, and Resume tries it again. */
export const notRun = (busy: string) => `not run: ${busy}`
/** What an error says, whatever was thrown. */
export const wordsOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))
/** Words as the start of a sentence. */
export const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const TASK_BUSY = /^not run: .*( is running \(on |its task list could not be read|HyperProx could not read its own list of restores)/
/** A plug-in's long job was running in the guest (lib/updates/guards.ts words it): Resume tries the guest again. */
export const PLUGIN_BUSY = /^not run: .*nothing in it is updated until that finishes$/
export const retryable = (r: string | null | undefined) => !!r && (r === AFTER_GUEST_FAILURE || r === AFTER_ITEM_FAILURE || r.startsWith(DEPENDS_ON) || TASK_BUSY.test(r) || PLUGIN_BUSY.test(r))
export const STALE_NOOUT = 'Ceph noout is set — left by an earlier run that stopped (a failed OSD restart, a node that did not return, a HyperProx restart mid-step) or set by hand. Nothing restarts or reboots while it is set: bring every OSD back up, then clear it with `ceph osd unset noout`'
/** A plan nobody confirmed within this long is cancelled; nothing was changed. */
export const PLAN_EXPIRY_MS = 24 * 60 * 60_000
export const PLAN_EXPIRED_REASON = 'Not confirmed within a day; nothing was changed'
export const BOOT_ID = 'cat /proc/sys/kernel/random/boot_id'

// Reasons a step is skipped in an ordinary, healthy run: not worth more than an "info" message.
export const ROUTINE_SKIP = /^(no reboot needed|no Ceph packages pending|cancelled|the run stopped before|reboot: manual|no snapshot possible|rolled back to)/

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
