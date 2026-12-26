

import type { UpdatesJobStatus, UpdatesRebootRun, UpdatesReport, UpdatesTargetOutcome } from '@hyperprox/types'
import { withoutSafetyNote } from '../ceph-checks'
import { readInventory } from '../inventory'
import { detailKey, DETAIL } from '../planner'
import { parseTargetId } from '../targets'
import { runKind, type JobRecord, type StepRecord } from '../store'
import type { NotifyEventInput } from '../../notify/types'
import { parseLeft, leftSentence, isBehind, type LeftBehind } from '../behind'
import { itemLines } from '../item-lines'
import { taskNamedIn } from '../../pve/tasks'
import { alertName, alertReason } from '../alert-words'
import { STALE_NOOUT, reportSeverity, safetySkips } from './shared'
import { Items } from './items'
import { RunnerBase } from './base'

const NOT_FINISHED: UpdatesJobStatus[] = ['planned', 'awaiting-confirm', 'running', 'paused']

/** How a run ends or pauses, its report, and who is told. */
export abstract class RunnerReporting extends RunnerBase {
  protected async announceStaleNoout(jobId: string, when: string): Promise<void> {
    await this.announce({
      type: 'updates.ceph.noout_set', severity: 'critical',
      title: 'Ceph noout is set — Updates will not restart or reboot anything',
      lines: [`Found ${when}.`, `${STALE_NOOUT}.`],
    }, `${jobId}:noout-stale`)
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

  /** Null when the job was no longer in one of `from` (someone else finished or moved it first). `quiet`: people were told already. */
  protected async finish(jobId: string, status: 'done' | 'failed' | 'cancelled', reason?: string, report?: UpdatesReport,
                       from: UpdatesJobStatus[] = NOT_FINISHED, quiet = false): Promise<JobRecord | null> {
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
    if (quiet) return job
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
          // A task that hangs would otherwise put the same restart off night after night with nobody told why.
          ...new Set(steps.filter(x => x.status === 'skipped' && (bare || !safety.includes(x))).flatMap(x => { const t = taskNamedIn(x.reason ?? ''); return t ? [`Not done on ${alertName(x.target) ?? x.target}: ${t}.`] : [] })),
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
  protected async announce(e: Omit<NotifyEventInput, 'link' | 'where'>, jobId: string): Promise<void> {
    if (!this.deps.publish) return
    // A remote cluster's messages name it and link to its own Updates page.
    const c = this.cluster
    const ev = c.kind === 'remote'
      ? { ...e, title: `${c.name} (remote): ${e.title}`, plain: [...(e.plain ?? []), c.name], link: `/clusters/${c.id}/updates` }
      : { ...e, link: '/updates' }
    try { await this.deps.publish({ ...ev, where: 'Updates page', fingerprint: `updates.job:${jobId}` }) }
    catch (err: any) { this.log(`could not announce the job: ${err?.name ?? 'error'}`, 'warn') }
  }
}
