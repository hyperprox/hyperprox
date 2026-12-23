// =============================================================================
//  HyperProx — Updates: automatic reboots, the service
//
//  Once a minute (well, every 30 s) at home: is it the reboot window, is anything waiting for a reboot, and are
//  automatic reboots on for it (or did a person tick "Reboot automatically in the next window" when starting an
//  update run)? Then one rolling reboot job starts (UpdatesRunner.startRebootRun), at most once per window. A run
//  that was carrying on through HyperProx's own node's reboot is picked up again here once HyperProx is unlocked.
//
//  Also the page's view (status) and the person's actions (settings, Reboot now, Make safe), each audited by the
//  route or here before anything changes. Remote clusters: HyperProx does not reboot their nodes on its own, so
//  the card says so and nothing here runs for them.
// =============================================================================

import { canRunWhileLocked, openBundle, runAsScheduler, type SchedulerBundle } from '../scheduler-credential'
import type { UpdatesRebootHistoryRow, UpdatesRebootSettings, UpdatesRebootStatus, UpdatesRebootWindowRow, UpdatesRestartPlan } from './types'
import { restartPlan, withoutCovered } from './restart-plan'
import type { ClusterUpdates } from './service'
import { HOME_ID } from '../clusters/registry'
import { orderNodes } from './planner'
import { jobView, type JobRecord, type StepRecord } from './store'
import { JobStateError } from './runner'
import {
  mergeRebootSettings, rebootTargets, settingsOf, unreadNodes, windowKey, windowState, type RebootStateStore, type RebootTargets,
} from './reboots'
import { selfVmidOf } from './inventory'
import { parseStreak, type FailStreak } from './auto-install'
import { deployRunning, isUpdatingItself } from '../maintenance'
import type { UpdatesInventory } from './types'
import type { Policy } from './policy'

export interface AutoRebootsDeps {
  /** The service for a cluster (lib/updates/service.ts). */
  service:    (clusterId: string) => ClusterUpdates
  state:      RebootStateStore
  isUnlocked: () => boolean
  /** The scheduler credential to run with while locked (tests); default the sealed one. */
  lockedCredential?: () => SchedulerBundle | null
  /** True while the daily check reads machines: a window waits a tick. */
  busy?:      () => boolean
  now?:       () => number
  log?:       (msg: string, level?: 'warn' | 'error') => void
  /** This host's name, to find HyperProx's own guest (never a reboot target). */
  hostname?:  string
  /** How long a run may wait for HyperProx to be unlocked after its restart before it is stopped. Default 60 min. */
  strandedMs?: number
  /** A window ended, or gave up, with something wrong (not merely nothing to do): tell the owner. */
  onWindowFailed?: (row: UpdatesRebootWindowRow) => void
  /** Machines that still wait after every third window in a row that put their restart off. */
  onPostponed?: (machines: Postponed[]) => void
}

export interface Postponed { target: string; count: number; reason: string }
const POSTPONED_TELL = 3

/** Windows kept for the page. */
const WINDOWS_KEPT = 14
/** After a read that failed, the machines are asked again this much later, for as long as the window is open. */
const READ_RETRY_MS = 10 * 60_000

export type TickResult = 'off' | 'outside' | 'done' | 'locked' | 'busy' | 'nothing' | 'started' | 'continued' | 'stopped' | 'error'

const REMOTE_WHY = 'HyperProx does not reboot the nodes of a remote cluster on its own. Reboot them from this page, one at a time, after moving their guests.'

export class AutoReboots {
  private timer: ReturnType<typeof setInterval> | null = null
  private ticking = false
  private readAgainAt = 0

  constructor(private deps: AutoRebootsDeps) {}

  private now(): number { return this.deps.now ? this.deps.now() : Date.now() }

  start(intervalMs = 30_000): void {
    if (this.timer) return
    this.timer = setInterval(() => { this.tick().catch(e => this.deps.log?.(`[updates] automatic reboots: ${e?.message ?? e}`, 'error')) }, intervalMs)
    this.timer.unref?.()
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null }

  /** Windows that failed one after the other (home). */
  failing(): FailStreak | null { return parseStreak(this.deps.state.get(HOME_ID).failing) }
  setFailing(v: FailStreak | null): void { this.deps.state.set(HOME_ID, { ...this.deps.state.get(HOME_ID), failing: v }) }

  /**
   * A window is over and these still wait for their restart. Counted per machine; one that is not among them was restarted, or no
   * longer needs it, and starts again at nothing.
   */
  notePostponed(waiting: { target: string; reason: string }[]): void {
    const st = this.deps.state.get(HOME_ID), was = st.postponed ?? {}
    const now = Object.fromEntries(waiting.map(w => [w.target, { count: (was[w.target]?.count ?? 0) + 1, reason: w.reason.slice(0, 300) }]))
    this.deps.state.set(HOME_ID, { ...st, postponed: now })
    const tell = Object.entries(now).filter(([, v]) => v.count % POSTPONED_TELL === 0).map(([target, v]) => ({ target, ...v }))
    if (tell.length) this.deps.onPostponed?.(tell)
  }

  /** The machines a window that never began would have restarted, from what was last read. */
  private stillWaiting(reason: string): { target: string; reason: string }[] {
    const svc = this.deps.service(HOME_ID), inv = svc.cached(), st = this.deps.state.get(HOME_ID)
    if (!inv) return []
    const t = this.targetsFor(inv, svc.loadPolicy().policy, settingsOf(st), st.queued)
    return [...t.nodes, ...t.guests.map(String)].map(target => ({ target, reason }))
  }

  settings(clusterId: string): UpdatesRebootSettings { return settingsOf(this.deps.state.get(clusterId)) }

  /** The settings a change would give, checked but not saved. Throws RebootSettingsError with a sentence. */
  checkSettings(clusterId: string, patch: unknown): UpdatesRebootSettings {
    return mergeRebootSettings(settingsOf(this.deps.state.get(clusterId)), patch)
  }

  /** Save settings checkSettings returned (the route confirms and audits first). */
  saveSettings(clusterId: string, next: UpdatesRebootSettings): void {
    const st = this.deps.state.get(clusterId)
    this.deps.state.set(clusterId, { ...st, settings: next })
  }

  /**
   * "Reboot automatically in the next window", from an update run: the next window reboots this run's own targets
   * (`only`: its nodes and guests; null: a run of the whole plan), even with the switches off, once. Your policy
   * still decides (reboot: auto per node and guest, auto_reboot: false, leave-alone, HyperProx's own guest).
   */
  queueNext(clusterId: string, by: string, jobId?: string, only: { nodes: string[]; guests: number[] } | null = null): void {
    const st = this.deps.state.get(clusterId)
    this.deps.state.set(clusterId, { ...st, queued: { at: new Date(this.now()).toISOString(), by, ...(jobId ? { jobId } : {}), only } })
  }

  /** What a window would reboot: what the switches cover, plus what a queued request names. */
  private targetsFor(inv: UpdatesInventory, policy: Policy, s: { nodes: boolean; guests: boolean }, queued: { only?: { nodes: string[]; guests: number[] } | null } | null | undefined): RebootTargets {
    const order = (nodes: UpdatesInventory['nodes']) => orderNodes(nodes, policy)
    const selfVmid = selfVmidOf(inv, policy, this.deps.hostname)
    const base = rebootTargets(inv, policy, s, order, { selfVmid })
    // A guest its node's reboot takes down and up again anyway is not restarted a second time.
    if (!queued) return withoutCovered(inv, base)
    const q = rebootTargets(inv, policy, { nodes: true, guests: true }, order, { selfVmid, only: queued.only ?? null })
    const nodes = order(inv.nodes).map(n => n.node).filter(n => base.nodes.includes(n) || q.nodes.includes(n))
    const guests = [...new Set([...base.guests, ...q.guests])].sort((a, b) => a - b)
    const skipped = [...base.skipped, ...q.skipped.filter(x => !base.skipped.some(y => y.target === x.target))]
    return withoutCovered(inv, { nodes, guests, skipped, never: base.never })
  }

  /** One look at home: carry on a run cut off by a restart, or start the window's run. */
  async tick(): Promise<TickResult> {
    if (this.ticking) return 'busy'
    this.ticking = true
    try { return await this.tickOnce() } finally { this.ticking = false }
  }

  private async tickOnce(): Promise<TickResult> {
    // Locked: a window still runs, with the scheduler credential, when that is on and set up (lib/scheduler-credential).
    if (!this.deps.isUnlocked()) {
      const cred = (this.deps.lockedCredential ?? (() => canRunWhileLocked() ? openBundle() : null))()
      if (cred) return runAsScheduler(cred, () => this.tickWith(true))
    }
    return this.tickWith(this.deps.isUnlocked())
  }

  private async tickWith(unlocked: boolean): Promise<TickResult> {
    const svc = this.deps.service(HOME_ID)
    if (unlocked) {
      try { if (await svc.runner.continueRebootRun()) return 'continued' } catch (e: any) { this.deps.log?.(`[updates] could not continue the reboot run: ${e?.message ?? e}`, 'error') }
    } else {
      // Locked: a run waiting to finish its checks does not hold the lock for ever.
      try { if (await svc.runner.expireStrandedRebootRun(this.deps.strandedMs ?? 60 * 60_000)) return 'stopped' } catch (e: any) { this.deps.log?.(`[updates] could not stop the waiting reboot run: ${e?.message ?? e}`, 'error') }
    }
    const st = this.deps.state.get(HOME_ID)
    const s = settingsOf(st)
    const now = this.now()
    const w = windowState(now, s.window, s.timezone)
    const key = w.current ? windowKey(w.current.start, s.timezone, HOME_ID) : null
    this.closeWaiting(now, key)
    if (!s.nodes && !s.guests && !st.queued) return 'off'
    if (!w.current || !key) return 'outside'
    if (st.lastWindow === key) return 'done'
    const cur = w.current
    // It cannot begin now. Looked at again while the window is open; if it never can, the window is written down with this reason.
    const wait = <R extends TickResult>(result: R, reason: string, failed = false): R => { this.noteWaiting(key, cur, reason, failed); return result }
    if (!unlocked) return wait('locked', 'HyperProx was locked, and scheduled maintenance while locked is turned off or not set up yet', true)
    if (this.deps.busy?.()) return wait('busy', 'the updates check was reading the machines')
    if (isUpdatingItself() || deployRunning()) return wait('busy', 'HyperProx itself was being updated')   // the window is looked at again when the deploy is over
    const active = await svc.store.activeJob()
    if (active) return wait('busy', ...busyWords(active))
    if (now < this.readAgainAt && this.deps.state.get(HOME_ID).waiting?.key === key) return 'error'
    const load = svc.loadPolicy()
    let targets: RebootTargets
    try {
      const inv = await svc.inventory(true)
      targets = this.targetsFor(inv, load.policy, s, st.queued)
      // A node that could not be asked is not a node that needs nothing.
      const unread = s.nodes || (st.queued && st.queued.only?.nodes.length !== 0) ? unreadNodes(inv, load.policy).filter(x => !targets.nodes.includes(x.target) && !targets.skipped.some(y => y.target === x.target)) : []
      if (unread.length && !targets.nodes.length && !targets.guests.length) throw new Error(unread.map(x => `${x.target}: ${x.reason}`).join('; '))
      targets.skipped.push(...unread)
    } catch (e: any) {
      this.readAgainAt = now + READ_RETRY_MS
      this.deps.log?.(`[updates] automatic reboots: could not read what needs a reboot: ${e?.message ?? e}`, 'warn')
      return wait('error', `what needs a restart could not be read: ${e?.message ?? e}`, true)
    }
    // One run per window, and a queued request is used up by the window that looked at it.
    this.deps.state.set(HOME_ID, { ...this.deps.state.get(HOME_ID), lastWindow: key, queued: null, waiting: null })
    const row = { start: new Date(cur.start).toISOString(), end: new Date(cur.end).toISOString() }
    if (!targets.nodes.length && !targets.guests.length) {
      this.recordWindow({ ...row, outcome: 'nothing', reason: targets.skipped.length ? `nothing was restarted: ${targets.skipped.map(x => `${x.target} (${x.reason})`).join('; ')}` : 'nothing needed a restart' })
      return 'nothing'
    }
    try {
      const job = await svc.runner.startRebootRun({ kind: 'window', windowEnd: cur.end, quiet: s.quiet, nodes: targets.nodes, guests: targets.guests, skipped: targets.skipped })
      this.recordWindow({ ...row, outcome: 'started', reason: null, jobId: job.id })
      return 'started'
    } catch (e: any) {
      this.deps.log?.(`[updates] automatic reboots did not start: ${e?.message ?? e}`, 'error')
      this.recordWindow({ ...row, outcome: 'failed', reason: `the restarts did not start: ${e?.message ?? e}` })
      return 'error'
    }
  }

  /** Remember why an open window has not begun, on disk: a restart of HyperProx does not forget it. A fault is not replaced by a mere delay. */
  private noteWaiting(key: string, w: { start: number; end: number }, reason: string, failed: boolean): void {
    const st = this.deps.state.get(HOME_ID)
    const old = st.waiting?.key === key ? st.waiting : null
    if (old && (old.reason === reason || (old.failed && !failed))) return
    this.deps.state.set(HOME_ID, { ...st, waiting: { key, start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString(), reason: reason.slice(0, 600), failed } })
  }

  /** The window a reason was kept for is over: it never began, so that is what is written down. */
  private closeWaiting(now: number, key: string | null): void {
    const st = this.deps.state.get(HOME_ID)
    const x = st.waiting
    if (!x || (x.key === key && now < Date.parse(x.end))) return
    this.deps.state.set(HOME_ID, { ...st, waiting: null })
    if (st.lastWindow !== x.key) this.recordWindow({ start: x.start, end: x.end, outcome: x.failed ? 'failed' : 'skipped', reason: x.reason })
  }

  private recordWindow(row: UpdatesRebootWindowRow): void {
    const st = this.deps.state.get(HOME_ID)
    this.deps.state.set(HOME_ID, { ...st, windows: [row, ...(st.windows ?? []).filter(x => x.start !== row.start)].slice(0, WINDOWS_KEPT) })
    if (row.outcome !== 'started') this.deps.log?.(`[updates] reboot window ${row.start}: ${row.outcome}: ${row.reason}`, row.outcome === 'failed' ? 'error' : undefined)
    if (row.outcome === 'nothing' || row.outcome === 'skipped') {
      try { this.notePostponed(row.outcome === 'skipped' ? this.stillWaiting(row.reason ?? '') : []) } catch (e: any) { this.deps.log?.(`[updates] could not count the waiting restarts: ${e?.message ?? e}`, 'warn') }
    }
    if (row.outcome === 'failed') { try { this.deps.onWindowFailed?.(row) } catch (e: any) { this.deps.log?.(`[updates] could not raise the failed-window alert: ${e?.message ?? e}`, 'warn') } }
  }

  /** "Reboot now (rolling)": the same engine, now, waiting for viewers at most the window's length. */
  async rebootNow(clusterId: string, opts: { all?: boolean; actor?: string; guest?: number }) {
    const svc = this.deps.service(clusterId)
    if (svc.remote) throw new JobStateError(REMOTE_WHY)
    const s = settingsOf(this.deps.state.get(clusterId))
    const load = svc.loadPolicy()
    const inv = await svc.inventory(true)
    // One guest asked for by number: only it is considered, and only if the policy lets HyperProx reboot it.
    const only = opts.guest !== undefined ? { nodes: [], guests: [opts.guest] } : null
    const t = withoutCovered(inv, rebootTargets(inv, load.policy, { nodes: true, guests: true, allNodes: !!opts.all && !only }, nodes => orderNodes(nodes, load.policy), { selfVmid: selfVmidOf(inv, load.policy, this.deps.hostname), only }))
    if (only && !t.guests.length) throw new JobStateError(`Guest ${opts.guest} is not asking for a reboot, or the policy keeps it from being rebooted by HyperProx.`)
    if (!t.nodes.length && !t.guests.length) {
      throw new JobStateError(t.skipped.length ? `Nothing can be rebooted: ${t.skipped.map(x => `${x.target} (${x.reason})`).join('; ')}` : 'Nothing needs a reboot.')
    }
    return svc.runner.startRebootRun({
      kind: 'now', windowEnd: this.now() + s.window.hours * 3_600_000, quiet: s.quiet,
      nodes: t.nodes, guests: t.guests, skipped: t.skipped, forceNodes: !!opts.all, actor: opts.actor,
    })
  }

  /** The plan for "Restart everything that needs it", from what was last read. Reads no machine. */
  async plan(clusterId: string): Promise<UpdatesRestartPlan> {
    const svc = this.deps.service(clusterId)
    if (svc.remote) throw new JobStateError(REMOTE_WHY)
    const load = svc.loadPolicy()
    const inv = svc.cached() ?? await svc.inventory(false)
    return restartPlan(inv, load.policy, nodes => orderNodes(nodes, load.policy), selfVmidOf(inv, load.policy, this.deps.hostname))
  }

  /**
   * "Restart everything that needs it": the plan above, run by the existing rolling-reboot engine now, or queued for the
   * next quiet window (the engine's own queue: the window run restarts exactly these and is used up).
   */
  async restartAll(clusterId: string, opts: { when: 'now' | 'window'; actor?: string }) {
    const svc = this.deps.service(clusterId)
    const p = await this.plan(clusterId)
    const nodes = p.nodes.map(n => n.node), guests = p.guests.map(g => g.vmid)
    if (!nodes.length && !guests.length) {
      throw new JobStateError(p.skipped.length ? `Nothing can be restarted: ${p.skipped.map(x => `${x.target} (${x.reason})`).join('; ')}` : 'Nothing needs a restart.')
    }
    if (opts.when === 'window') {
      this.queueNext(clusterId, opts.actor ?? 'an admin', undefined, { nodes, guests })
      await svc.store.audit('updates.reboots.queued', 'restart-all', { nodes, guests, by: opts.actor ?? 'an admin' })
      return null
    }
    const s = settingsOf(this.deps.state.get(clusterId))
    return svc.runner.startRebootRun({ kind: 'now', windowEnd: this.now() + s.window.hours * 3_600_000, quiet: s.quiet, nodes, guests, skipped: p.skipped, actor: opts.actor })
  }

  /** What the Automatic reboots card shows. Reads only what is cached and stored; never a machine. */
  async status(clusterId: string): Promise<UpdatesRebootStatus> {
    const svc = this.deps.service(clusterId)
    const st = this.deps.state.get(clusterId)
    const s = settingsOf(st)
    const now = this.now()
    const w = windowState(now, s.window, s.timezone)
    const load = svc.loadPolicy()
    const inv = svc.cached()
    // Everything that needs a reboot and may get one on its own; the rest (policy says by hand, HyperProx itself) listed.
    const t = inv ? rebootTargets(inv, load.policy, { nodes: true, guests: true }, nodes => orderNodes(nodes, load.policy), { selfVmid: selfVmidOf(inv, load.policy, this.deps.hostname) }) : null
    // The window that will take them: this one if it has not run yet, else the next.
    const thisOne = w.current && st.lastWindow !== windowKey(w.current.start, s.timezone, clusterId) ? w.current : null
    const when = (thisOne ?? w.next)
    const iso = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString())
    const jobs = (await svc.store.listJobs(60)).filter(j => j.plan?.reboots)
    const active = jobs.find(j => ['running', 'paused', 'awaiting-confirm'].includes(j.status)) ?? null
    const history: UpdatesRebootHistoryRow[] = []
    for (const j of jobs.filter(x => x !== active).slice(0, 10)) history.push(historyRow(j, await svc.store.getSteps(j.id)))
    const last = jobs.find(j => (j.status === 'failed' || j.status === 'cancelled') && j.plan.reboots?.leftOn)
    const lastAny = jobs.find(j => j !== active)
    const leftOn = last && last === lastAny && last.plan.reboots?.leftOn ? { jobId: last.id, ...last.plan.reboots.leftOn } : null
    const remote = svc.remote
    return {
      cluster: { ...svc.ref },
      available: !remote, ...(remote ? { unavailable: REMOTE_WHY } : {}),
      settings: s,
      inWindow: w.inWindow,
      nextWindow: when ? { start: new Date(when.start).toISOString(), end: new Date(when.end).toISOString() } : null,
      queued: st.queued ? { at: st.queued.at, by: st.queued.by } : null,
      waiting: {
        nodes: (t?.nodes ?? []).map(n => ({ node: n, why: whyNode(inv!, n) })),
        guests: (t?.guests ?? []).map(v => { const g = inv!.guests.find(x => x.vmid === v)!; return { vmid: v, name: g.name, node: g.node } }),
        at: !remote && (s.nodes || (st.queued && (!st.queued.only || st.queued.only.nodes.length))) ? iso(when?.start) : null,
        guestsAt: !remote && (s.guests || (st.queued && (!st.queued.only || st.queued.only.guests.length))) ? iso(when?.start) : null,
      },
      never: t ? t.never : [],
      byHand: t ? t.skipped.filter(x => !/^(offline|left alone)/.test(x.reason)) : [],
      active: active ? jobView(active, await svc.store.getSteps(active.id)) : null,
      leftOn,
      history,
      windows: st.windows ?? [],
    }
  }
}

/** Why an active job kept the window waiting; one that waits for a person is a fault, one that is running is not. */
function busyWords(j: JobRecord): [string, boolean] {
  if (j.status === 'paused' && !j.plan?.hold) return [`an earlier update run is paused and waits for you to press Resume or Cancel${j.pauseReason ? ` (${j.pauseReason})` : ''}`, true]
  if (j.status === 'awaiting-confirm') return ['an update plan was waiting for somebody to confirm it', true]
  return ['another update run was still going', false]
}

function whyNode(inv: NonNullable<ReturnType<ClusterUpdates['cached']>>, node: string): string {
  const n = inv.nodes.find(x => x.node === node)
  if (!n) return 'needs a reboot'
  if (n.rebootPending) return 'a reboot an update run left pending'
  return 'a new kernel or a package asks for a reboot'
}

function historyRow(j: { id: string; status: any; startedAt: Date; finishedAt: Date | null; plan: any; report: any; pauseReason: string | null }, steps: StepRecord[]): UpdatesRebootHistoryRow {
  const rr = j.plan.reboots
  const machines = steps.filter(s => s.action === 'node-reboot' || s.action === 'self' || s.action === 'guest-reboot').map(s => ({
    target: s.target, kind: (s.action === 'guest-reboot' ? 'guest' : 'node') as 'guest' | 'node', status: s.status, reason: s.reason,
    ...(rr?.results?.[s.target] ? { result: { ...rr.results[s.target], before: undefined } } : {}),
  }))
  const ok = machines.filter(m => m.status === 'ok').length
  const why = machines.find(m => m.status === 'skipped' && m.reason && m.reason !== 'cancelled')?.reason
  const summary = j.status === 'failed' ? `Stopped: ${j.pauseReason ?? 'see the steps'}`
    : `${ok ? `${ok} of ${machines.length} rebooted` : 'Nothing was rebooted'}${ok < machines.length && why ? `: ${why}` : ''}`
  return {
    id: j.id, kind: rr?.kind ?? 'window', status: j.status, startedAt: j.startedAt.toISOString(), finishedAt: j.finishedAt ? j.finishedAt.toISOString() : null,
    summary, machines,
  }
}
