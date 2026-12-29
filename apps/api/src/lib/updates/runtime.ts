// =============================================================================
//  HyperProx — Updates: the running parts, built once
//
//  Every cluster's service (lib/updates/service.ts), the daily check, the
//  home scheduler, and the read-only sources other code reads from them (the
//  assistant's "what updates does X have", the check summary, the guard on a
//  cluster rename). lib/services/bootstrap.ts builds the production one and
//  starts it; routes/updates.ts only answers requests with it.
//
//  Building one starts nothing. recover() and start() are the start-up steps,
//  each called once by the composition root.
// =============================================================================

import type { LocalIdentity } from '../remote/self'
import { isUnlocked, unlockOutlook, whenVaultSettled } from '../vault/state'
import { canRunWhileLocked, openBundle, runAsScheduler, type SchedulerBundle } from '../scheduler-credential'
import { registerLongJob, endLongJob } from '../long-jobs'
import { publish as publishEvent, type NotifyEventInput } from '../notify'
import { HOME_ID, clusterRow, listClusters, setRenameGuard } from '../clusters/registry'
import { loadPolicy as loadPolicyFile, renameRefusal, type PolicyLoad } from './policy'
import type { UpdatesExecutor } from './executor'
import type { RunnerTiming, UpdatesRunner } from './runner'
import { UpdatesScheduler } from './scheduler'
import { isCancelling, type UpdatesStore } from './store'
import { productionAppEnv, type AppEnv } from './apps'
import { UpdatesServices, type ClusterUpdates } from './service'
import { jobCluster } from './cluster-store'
import type { InventorySnapshots } from './inventory-snapshot'
import { UpdatesChecker, FileCheckState, type CheckStateStore } from './check'
import { setCheckSummarySource } from './check-summary'
import { setTargetsSource } from './targets-summary'
import { selfVmidOf } from './self-guest'
import { buildTargets, type GuardContext } from './targets'
import { guardsFrom, homeGuards, homeGuardsCached } from './guards'
import { lastComposeOwnership } from '../compose-owners'
import { busyJobs } from '../long-jobs'
import { productionAptCacheHook, type AptCacheHook } from './apt-cache'
import type { UpdatesInventory, UpdatesWsPayload } from '@hyperprox/types'
import { AutoReboots, type Postponed } from './auto-reboots'
import { FileAutoInstall, FileAutoRun, addFailure, recordAutoRun, withAutoInstall, type AutoInstallStore, type AutoRunStore, type FailStreak } from './auto-install'
import { PUT_OFF, alertName, alertReason, alertStep, namedIn } from './alert-words'
import { restartsPostponedEvent, scheduledFailedEvent, sendScheduledFailedAlert, sendSkippedInstallAlert } from '../vault/lock-alert'
import type { JobRecord } from './store'
import { FileRebootState, type RebootStateStore } from './reboots'
import { detectProtections, ensurePolicyFile, readSeed } from './policy-seed'
import { policyPath } from './policy'

export interface UpdatesRuntimeDeps {
  store:       UpdatesStore
  /** Home's executor. */
  exec?:       UpdatesExecutor
  /** A remote cluster's executor (tests); default the production one bound to that cluster. */
  remoteExec?: (clusterId: string) => UpdatesExecutor
  /** The policy file; its top level is home's, `clusters:` holds the remotes'. Default: the file on disk. */
  loadPolicy?: () => PolicyLoad
  /** Where the last inventory read is kept between restarts (tests pass a memory one; none under a test executor). */
  inventorySnapshots?: InventorySnapshots | null
  /** Where the daily check keeps its result. Default data/updates-check.json. */
  checkState?: CheckStateStore
  /** The daily check's pauses between machines. */
  checkGapMs?: number
  /** Quiet time after a job ends before the check looks again (tests). */
  checkAfterJobMs?: number
  /** How HyperProx reaches a remote now (tests); default lib/pve-env.ts connectionKey. */
  connection?: (clusterId: string) => string
  /** Whether the person who started a run may still have it done (lib/users/approvals.ts). Production: set by bootstrap. */
  startedByChanged?: (email: string, sinceMs: number) => Promise<string | null>
  /** This machine's network cards and addresses (tests). */
  local?:      LocalIdentity
  timing?:     Partial<RunnerTiming>
  /** App-update providers. Default: the bundled plug-ins' — but only with the production executor. */
  apps?:       AppEnv
  /** The notification bus; default the installed one (a no-op until it is installed). */
  publish?:    (e: NotifyEventInput) => Promise<void>
  /** Where job progress goes (the admin sockets: lib/updates/broadcast.ts). */
  emit?:       (payload: UpdatesWsPayload) => void
  /** What the plug-ins say about home guests (lib/updates/guards.ts); default read live. Tests set it. */
  guards?:     () => Promise<GuardContext>
  /** The package cache step before apt. Default: the package cache's service, but only with the production executor. */
  aptCache?:   AptCacheHook
  log:         (msg: string, level?: 'warn' | 'error') => void
  /** Automatic reboot settings, per cluster. Default data/updates-reboots.json. */
  rebootState?: RebootStateStore
  /** Where the "Install updates automatically" switch is kept. Default data/updates-auto.json. */
  autoInstall?: AutoInstallStore
  autoRun?: AutoRunStore
  /** Tells people an automatic install was skipped while locked (tests). Default: the alert channels that work while locked. */
  skippedAlert?: (when: string) => Promise<unknown>
  /** The channels that work while locked, for a failed automatic run (tests). */
  failedAlert?: (e: NotifyEventInput) => Promise<'sent' | 'unconfigured' | 'failed'>
  /** Whether HyperProx is unlocked (tests). Default the vault's state. */
  isUnlocked?: () => boolean
  /** The scheduler credential while locked (tests). Default the sealed one. */
  lockedCredential?: () => import('../scheduler-credential').SchedulerBundle | null
  /** The clock automatic reboots read their window with (tests). */
  now?:        () => number
  /**
   * Write the safe-default rules file when there is none, then read the nodes' holds and pins into it. Default: on
   * with the production executor only, so a test never writes the real file.
   */
  seedPolicy?: boolean
  /** The rules file seeding writes (tests). Default the policy file's path. */
  policyFile?: string
  /** How often seeding looks again for an unlocked HyperProx and reachable nodes. */
  seedRetryMs?: number
}

export class UpdatesRuntime {
  readonly store: UpdatesStore
  readonly loadPolicy: () => PolicyLoad
  readonly apps: AppEnv | undefined
  /** The app-update providers a home plan may name. */
  readonly appProviders: string[] | undefined
  readonly services: UpdatesServices
  readonly checker: UpdatesChecker
  /** Home's runner (scheduled runs are home-only). */
  readonly runner: UpdatesRunner
  /** The "Install updates automatically" switch. */
  readonly autoInstall: AutoInstallStore
  /** What happened to the last automatic install (started, skipped while locked), for the page and the unlock screen. */
  readonly autoRun: AutoRunStore
  private readonly scheduler: UpdatesScheduler
  /** Automatic reboots: the window timer, the card's status and its actions. */
  readonly reboots: AutoReboots
  private readonly guardsDep: (() => Promise<GuardContext>) | undefined
  private readonly log: UpdatesRuntimeDeps['log']
  private readonly lockedCredential: () => SchedulerBundle | null
  private readonly unlocked: () => boolean
  private readonly publish: (e: NotifyEventInput) => Promise<unknown>
  private readonly failedAlert: NonNullable<UpdatesRuntimeDeps['failedAlert']>
  private readonly seed: { on: boolean; file: () => string; retryMs: number; unlocked: () => boolean; exec?: UpdatesExecutor }
  private seedTimer: ReturnType<typeof setTimeout> | null = null
  private detecting: Promise<void> | null = null

  constructor(d: UpdatesRuntimeDeps) {
    this.seed = { on: d.seedPolicy ?? !d.exec, file: () => d.policyFile ?? policyPath(), retryMs: d.seedRetryMs ?? 5 * 60_000, unlocked: d.isUnlocked ?? isUnlocked, exec: d.exec }
    this.store = d.store
    this.loadPolicy = d.loadPolicy ?? (() => loadPolicyFile())
    this.autoInstall = d.autoInstall ?? new FileAutoInstall()
    this.autoRun = d.autoRun ?? new FileAutoRun()
    this.apps = d.apps ?? (d.exec ? undefined : productionAppEnv())
    this.appProviders = this.apps?.providers.map(r => r.provider.id)
    this.guardsDep = d.guards
    this.log = d.log
    const publish = d.publish ?? publishEvent
    this.services = new UpdatesServices({
      store: d.store, exec: d.exec, remoteExec: d.remoteExec, loadPolicy: this.loadPolicy,
      local: d.local, timing: d.timing, apps: this.apps,
      publish, emit: d.emit, onJobFinished: (job, id) => { this.checker?.jobEnded(); if (id === HOME_ID) this.scheduledEnded(job) },
      onJobPaused: (job, id) => { if (id === HOME_ID) this.scheduledEnded(job) },
      log: d.log, connection: d.connection, guards: d.guards,
      aptCache: d.aptCache ?? (d.exec ? undefined : productionAptCacheHook()),
      snapshots: d.inventorySnapshots,
      // A test's pretend cluster needs no logins, so it is held back by a lock only when the test says there is one.
      isUnlocked: d.isUnlocked ?? (d.exec ? undefined : isUnlocked),
      startedByChanged: d.startedByChanged, runsWhileLocked: () => this.lockedCredential() !== null,
      lockOutlook: d.exec ? undefined : () => { const o = unlockOutlook(); return { at: o.idleLocksAt ? Date.parse(o.idleLocksAt) : null, idleMs: o.idleMinutes * 60_000 } },
    })
    this.publish = publish
    this.failedAlert = d.failedAlert ?? (e => sendScheduledFailedAlert(e, { log: { info: m => d.log(m), warn: m => d.log(m, 'warn') } }))
    this.lockedCredential = d.lockedCredential ?? (() => (canRunWhileLocked() ? openBundle() : null))
    this.unlocked = d.isUnlocked ?? isUnlocked
    this.runner = this.services.get(HOME_ID).runner
    this.checker = new UpdatesChecker({
      clusters: () => listClusters().map(c => {
        const s = this.services.get(c.id)
        return { ref: { id: c.id, name: c.name, kind: c.kind }, exec: s.exec, loadPolicy: s.loadPolicy, remote: s.remote, cached: () => s.cached(), merge: inv => s.merge(inv) }
      }),
      loadPolicy: this.loadPolicy, isUnlocked: d.isUnlocked ?? isUnlocked,
      activeJob: () => d.store.activeJob(),
      state: d.checkState ?? new FileCheckState(),
      publish,
      log: d.log,
      settled: d.exec ? undefined : whenVaultSettled,
      markBusy: d.exec ? undefined : on => { if (on) registerLongJob({ id: 'updates-check', owner: 'updates', label: 'An Updates check is reading the machines', detached: false }); else endLongJob('updates-check') },
      gapMs: d.checkGapMs, clusterGapMs: d.checkGapMs, afterJobMs: d.checkAfterJobMs,
    })
    // Scheduled runs are home-only. The daily check covers every cluster, read-only.
    this.scheduler = new UpdatesScheduler({ runner: this.runner, loadPolicy: () => withAutoInstall(this.loadPolicy(), this.autoInstall.load()),
      // The automatic install is read in the cluster's time zone (the reboot window's), so 08:00 is 08:00 there.
      tz: () => (this.autoInstall.load().enabled ? this.reboots.settings(HOME_ID).timezone : undefined), isUnlocked: d.isUnlocked ?? isUnlocked, lockedCredential: d.lockedCredential, busy: () => this.checker.running, log: d.log,
      record: r => { recordAutoRun(this.autoRun, { at: r.at.toISOString(), outcome: r.outcome, ...(r.jobId ? { jobId: r.jobId } : {}) }) },
      onNotStarted: (at, reason, job) => { void this.installNotStarted(at, reason, job) },
      onSkippedLocked: at => { void (d.skippedAlert ?? ((w: string) => sendSkippedInstallAlert(w, { log: d.log ? { info: m => d.log!(m), warn: m => d.log!(m, 'warn') } : undefined })))(this.whenLabel(at)).catch(() => undefined) } })
    this.reboots = new AutoReboots({
      service: id => this.services.get(id), state: d.rebootState ?? new FileRebootState(),
      isUnlocked: d.isUnlocked ?? isUnlocked, lockedCredential: d.lockedCredential, busy: () => this.checker.running, now: d.now, log: d.log,
      onPostponed: m => this.postponed(m),
      onWindowFailed: row => this.failed('restarts', new Date(row.start), row.reason ?? 'no reason recorded', undefined, false),
    })
  }

  /** A scheduled run ended, or stopped half-way and waits for a person. One that finishes ends the row of failures. */
  private scheduledEnded(job: JobRecord): void {
    if (job.trigger !== 'schedule' || job.status === 'cancelled') return
    const what = job.plan?.reboots ? 'restarts' as const : 'updates' as const
    if (job.status === 'done') {
      this.setStreak(what, null)
      if (what === 'restarts') void this.countPostponed(job.id).catch((e: any) => this.log(`[updates] could not count the waiting restarts: ${e?.message ?? e}`, 'warn'))
      return
    }
    const reason = job.status === 'paused' ? `it stopped half-way and waits for you: ${job.pauseReason ?? 'see the Updates page'}` : job.pauseReason ?? job.report?.summary ?? 'see the Updates page'
    this.failed(what, new Date(job.startedAt), reason, job.id, true)
  }

  /** A restart window's run ended well, but may have put restarts off (a backup, people watching, no time left). */
  private async countPostponed(jobId: string): Promise<void> {
    const steps = (await this.store.getSteps(jobId)).filter(s => ['node-reboot', 'guest-reboot', 'self'].includes(s.action))
    this.reboots.notePostponed(steps.filter(s => s.status === 'skipped' && PUT_OFF.test(s.reason ?? '')).map(s => ({ target: s.target, reason: s.reason! })))
  }

  /** The same machines waited through three windows in a row (and again after every third): say so, by name, with why. */
  private postponed(list: Postponed[]): void {
    const by = new Map<string, string[]>()
    for (const m of list) { const n = alertName(m.target); if (n) by.set(alertReason(m.reason), [...(by.get(alertReason(m.reason)) ?? []), n]) }
    if (!by.size) return
    const e = restartsPostponedEvent([...by].map(([reason, names]) => ({ reason, names })), Math.max(...list.map(m => m.count)), list.some(m => /backup/i.test(m.reason)))
    this.log(`[updates] ${e.title}`, 'warn')
    void (async () => {
      const direct = this.unlocked() ? 'unconfigured' : await this.failedAlert(e).catch(() => 'failed' as const)
      if (direct !== 'sent') await this.publish({ ...e, type: 'updates.restarts_postponed' })
    })().catch((err: any) => this.log(`[updates] could not send the waiting-restarts alert: ${err?.message ?? err}`, 'warn'))
  }

  /** The install was due and could not begin. Another run that is simply busy is no failure; one that waits for a person is. */
  private async installNotStarted(at: Date, reason: string, blocking?: string): Promise<void> {
    if (blocking) {
      const j = await this.store.getJob(blocking).catch(() => null)
      if (!j || !(j.status === 'awaiting-confirm' || (j.status === 'paused' && !j.plan?.hold))) return
      reason = `an earlier update run (${this.whenLabel(new Date(j.startedAt))}) is ${j.status === 'paused' ? 'paused and waits for you to press Resume or Cancel' : 'waiting for you to confirm it'}`
    }
    this.failed('updates', at, reason, undefined, false)
  }

  /** A failure for a message that leaves HyperProx: the step and the machines by name, and a fixed phrase for why. */
  private async alertWords(raw: string, jobId?: string): Promise<string> {
    const steps = jobId ? await this.store.getSteps(jobId).catch(() => []) : []
    const bad = steps.find(s => s.status === 'failed')
    const step = bad ? alertStep(bad.action, bad.target) : null
    const inv = this.services.get(HOME_ID).cached()
    const names = namedIn(raw, (inv?.nodes ?? []).map(n => n.node)).filter(n => !step?.includes(n))
    return `${step ? `${step}: ` : ''}${alertReason(bad?.reason ?? raw)}${names.length ? ` (${names.join(', ')})` : ''}`
  }

  private streak(what: 'updates' | 'restarts') { return what === 'updates' ? this.autoRun.load().failing : this.reboots.failing() }
  private setStreak(what: 'updates' | 'restarts', v: FailStreak | null): void {
    if (what === 'restarts') return this.reboots.setFailing(v)
    const { failing: _was, ...rest } = this.autoRun.load()
    this.autoRun.save({ ...rest, ...(v ? { failing: v } : {}) })
  }

  /**
   * Tell the owner, the first time and every time after, louder from the second in a row. Locked (the usual case: nobody is
   * there) it goes to the channels that work while locked. `told`: the run already sent its own report to every channel (one kept
   * in the vault gets it at the next sign-in), so signed in the first failure is not said twice.
   */
  private failed(what: 'updates' | 'restarts', at: Date, reason: string, jobId: string | undefined, told: boolean): void {
    try {
      const f = addFailure(this.streak(what), at.toISOString(), reason, jobId)
      if (!f) return
      this.setStreak(what, f)
      const locked = !this.unlocked()
      this.log(`[updates] automatic ${what} failed${f.count > 1 ? ` ${f.count} times in a row` : ''}: ${f.reason}`, 'error')
      void (async () => {
        const e = scheduledFailedEvent({ what, when: this.whenLabel(at), reason: await this.alertWords(f.reason, jobId), inRow: f.count, since: this.whenLabel(new Date(f.since)) })
        const direct = locked ? await this.failedAlert(e).catch(() => 'failed' as const) : 'unconfigured'
        if (direct !== 'sent' && locked) this.log('[updates] no channel that works while locked took the failed-run alert; it goes out at the next sign-in', 'warn')
        if (!told || (direct !== 'sent' && (locked || f.count > 1))) await this.publish({ ...e, type: `updates.automatic_${what}_failed` })
      })().catch((err: any) => this.log(`[updates] could not send the failed-run alert: ${err?.message ?? err}`, 'warn'))
    } catch (err: any) { this.log(`[updates] could not record the failed run: ${err?.message ?? err}`, 'warn') }
  }

  /** A due time as people read it: "Mon 08:00" in the cluster's time zone. */
  whenLabel(at: Date): string {
    const tz = this.reboots?.settings(HOME_ID).timezone
    try {
      const parts = new Intl.DateTimeFormat('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(tz ? { timeZone: tz } : {}) }).formatToParts(at)
      const g = (t: string) => parts.find(p => p.type === t)?.value ?? ''
      return `${g('weekday')} ${g('hour')}:${g('minute')}`
    } catch { return at.toISOString().slice(0, 16).replace('T', ' ') }
  }

  /** The service for one cluster. */
  get(clusterId: string): ClusterUpdates { return this.services.get(clusterId) }

  /** What the plug-ins say about home guests now: the compose projects their pages manage, their long jobs. */
  async guardsFor(s: ClusterUpdates): Promise<GuardContext> { return s.remote ? {} : (this.guardsDep ?? homeGuards)() }

  /** For plans and read-only pages: the same from a read within the last minute, never waiting on a slow plug-in (a run reads live). */
  async guardsForRead(s: ClusterUpdates): Promise<GuardContext> { return s.remote ? {} : (this.guardsDep ?? homeGuardsCached)() }

  /** The same, from what was read last, for callers that cannot wait (the assistant's summary). */
  lastGuards(s: ClusterUpdates): GuardContext { return s.remote ? {} : guardsFrom(lastComposeOwnership(), busyJobs()) }

  /** What the tree is built from, for one cluster: the cached inventory, its policy and HyperProx's own guest. */
  treeFor(s: ClusterUpdates, inv: UpdatesInventory, guards: GuardContext = this.lastGuards(s)) {
    const load = s.loadPolicy()
    const selfVmid = s.remote ? null : selfVmidOf(inv, load.policy)
    return { load, selfVmid, guards, targets: buildTargets(inv, load.policy, { selfVmid, remote: s.remote, ...guards }) }
  }

  /**
   * The read-only sources other code asks: the check summary, the guard on a cluster rename, and the assistant's
   * "what updates does X have" (answered from what was last read, never by reading). Sets module-wide hooks, so the
   * composition root calls it once (tests that build routes without a runtime get one that calls it too).
   */
  installSources(): void {
    setCheckSummarySource(id => this.checker.summary(id))
    // A rename must not quietly attach a name-keyed policy section written for another server.
    setRenameGuard((c, newName) => { const l = this.loadPolicy(); return renameRefusal(l.loaded ? l.policy : null, c, newName) })
    setTargetsSource(id => {
      if (!clusterRow(id)) return null
      const s = this.services.get(id)
      const inv = s.cached()
      return inv ? { refreshedAt: inv.refreshedAt, cluster: { ...s.ref }, targets: this.treeFor(s, inv).targets } : null
    })
  }

  /** The database needs no vault, so a job interrupted by a restart is paused before anyone can press anything. */
  async recover(): Promise<void> {
    const failed = (e: any) => this.log(`[updates] restart recovery failed: ${e.message}`, 'error')
    await this.runner.recoverAfterRestart().catch(failed)
    const active = await this.store.activeJob().catch(() => null)
    const id = active ? jobCluster(active) : HOME_ID
    if (active && id !== HOME_ID) {
      if (clusterRow(id)) await this.services.get(id).runner.recoverAfterRestart().catch(failed)
      else {
        await this.store.transitionJob(active.id, ['planned', 'awaiting-confirm', 'running', 'paused'], { status: 'failed', pauseReason: 'Its cluster was removed from HyperProx; nothing more was done', finishedAt: new Date() })
        await this.store.releaseLock(active.id)
      }
    }
  }

  /**
   * Take up a run that was held (HyperProx restarted under it, or was locked), whichever cluster's it is, or stop one that
   * waited past its limit. A scheduled run may also carry on while locked, with the scheduler credential it could have
   * started with; a person's run waits for a sign-in. Returns the job id, or null.
   */
  async continueHeld(): Promise<string | null> {
    await this.runner.checkUnended().catch(() => undefined)
    const active = await this.store.activeJob().catch(() => null)
    if (!active || !(active.status === 'paused' && active.plan?.hold) && !(active.status === 'running' && isCancelling(active.pauseReason))) return null
    const id = jobCluster(active)
    if (!clusterRow(id)) return null
    const go = () => this.services.get(id).runner.continueHeld()
    const cred = !this.unlocked() && active.trigger === 'schedule' && id === HOME_ID ? this.lockedCredential() : null
    try { return await (cred ? runAsScheduler(cred, go) : go()) }
    catch (e: any) { this.log(`[updates] could not carry on the waiting run: ${e?.message ?? e}`, 'error'); return null }
  }

  /** Cancel a plan nobody confirmed within a day, and end a scheduled run that stayed paused past its own window (any cluster's). Returns the job id, or null. */
  async expireWaitingPlans(): Promise<string | null> {
    const active = await this.store.activeJob().catch(() => null)
    if (!active || !['awaiting-confirm', 'paused'].includes(active.status)) return null
    const id = jobCluster(active)
    if (!clusterRow(id)) return null
    const { runner } = this.services.get(id)
    return (active.status === 'paused' ? runner.expirePausedSchedule() : runner.expireUnconfirmed()).catch((e: unknown) => { this.log(`[updates] could not end a waiting run: ${e instanceof Error ? e.message : String(e)}`, 'error'); return null })
  }

  /** The home scheduler and the daily check's timer. Each waits for an unlocked HyperProx itself. Returns the stop. */
  /**
   * First start: write the safe-default rules when there is no file (audited), then read each node's holds and
   * pinned kernel into them once HyperProx is unlocked and the nodes answer. Never overwrites a file.
   */
  async seedPolicy(): Promise<void> {
    if (!this.seed.on) return
    const file = this.seed.file()
    const r = await ensurePolicyFile({
      file,
      audit: async i => { await this.store.audit('updates.policy.created', HOME_ID, { path: i.path, by: 'HyperProx', reason: 'no rules file: wrote the safe defaults' }) },
    })
    if (r.result === 'created') this.log(`[updates] no rules file: wrote the safe defaults to ${file}`)
    if (r.result === 'failed') this.log(`[updates] ${r.error}`, 'error')
    this.detectProtectionsSoon(0)
  }

  /** Read the nodes' holds and pins into the rules when that is still to do; looks again later until it is done. */
  detectProtectionsSoon(delayMs = 0): void {
    if (!this.seed.on) return
    if (this.seedTimer) clearTimeout(this.seedTimer)
    this.seedTimer = setTimeout(() => { this.seedTimer = null; void this.detectNow() }, delayMs)
    this.seedTimer.unref?.()
  }

  /** Retry from the page: read the nodes now, whatever the last read said (only for rules HyperProx wrote). */
  async detectProtectionsNow(): Promise<void> { if (this.seed.on) await this.detectNow(true) }

  private async detectNow(force = false): Promise<void> {
    if (this.detecting) return this.detecting
    const file = this.seed.file()
    const seed = readSeed(file)
    if (!seed || (!force && !seed.detectPending)) return
    if (!this.seed.unlocked()) { this.detectProtectionsSoon(this.seed.retryMs); return }
    this.detecting = (async () => {
      try {
        const exec = this.seed.exec ?? this.services.get(HOME_ID).exec
        const r = await detectProtections(exec, {
          file, log: this.log,
          audit: async i => { await this.store.audit('updates.policy.protections', HOME_ID, { nodes: i.nodes, detected: i.detected, by: 'HyperProx' }) },
        })
        if (r.nodes.length) this.log(`[updates] protected the holds and pinned kernels found on ${r.nodes.join(', ')}`)
        if (r.unread.length) this.detectProtectionsSoon(this.seed.retryMs)
      } catch (e: any) {
        this.log(`[updates] reading holds and pins failed: ${e.message}; trying again later`, 'warn')
        this.detectProtectionsSoon(this.seed.retryMs)
      } finally { this.detecting = null }
    })()
    return this.detecting
  }

  start(): () => void {
    void this.seedPolicy().catch(e => this.log(`[updates] writing the rules file failed: ${e.message}`, 'error'))
    this.scheduler.start()
    this.checker.start()
    this.reboots.start()
    const expiry = setInterval(() => { this.expireWaitingPlans().catch(() => undefined) }, 10 * 60_000)
    expiry.unref?.()
    this.expireWaitingPlans().catch(() => undefined)
    // A held run is looked at often: it should carry on seconds after a restart or a sign-in, not minutes.
    const held = setInterval(() => { void this.continueHeld() }, 5_000)
    held.unref?.()
    void this.continueHeld()
    return () => { clearInterval(held); this.scheduler.stop(); this.checker.stop(); this.reboots.stop(); clearInterval(expiry); if (this.seedTimer) clearTimeout(this.seedTimer); this.seedTimer = null }
  }
}

let production: UpdatesRuntime | null = null

/** The runtime lib/services/bootstrap.ts built. Throws before then: the routes are registered after it. */
export function updatesRuntime(): UpdatesRuntime {
  if (!production) throw new Error('Updates has not been started (lib/services/bootstrap.ts runs before the routes are registered).')
  return production
}
export function setUpdatesRuntime(r: UpdatesRuntime | null): void { production = r }
