

import type { UpdatesPlan } from '@hyperprox/types'
import type { LineSink } from '../executor'
import { parseOsdOkToStop, parseCephState, judgeRestoredState, type CephState } from '../ceph-safety'
import { SAFETY_SKIP, osdVerdict, osdNames, monVerdict, annotatePlanSafety } from '../ceph-checks'
import type { Policy } from '../policy'
import { DETAIL } from '../planner'
import { cephGateRetrying, haGateRetrying, judgeCeph, quorumHaGates, type GateResult } from '../gates'
import {
  CEPH_NOOUT_SET, CEPH_NOOUT_UNSET, cephInstallCommand, cephRestartCommand, cephOsdRestartCommand, CEPH_STATE_COMMAND, cephOsdOkToStopCommand,
  haMaintenance, isCephPackage, tail,
} from '../commands'
import type { StepRecord } from '../store'
import { torontoClock, DEFAULT_TIMING, type Outcome, Held, STALE_NOOUT, wordsOf } from './shared'
import { RunnerWaits } from './waits'

/** Ceph: its gates, its own updates and daemon restarts, and the noout and maintenance flags around a node restart. */
export abstract class RunnerCeph extends RunnerWaits {
  // --- Ceph ---------------------------------------------------------------------------

  protected async cephStep(jobId: string, step: StepRecord, policy: Policy, log: LineSink): Promise<Outcome> {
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
  protected async rebootSafety(jobId: string, node: string, log: LineSink): Promise<{ stop: Outcome | null; osds: number[] }> {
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

  /**
   * Between steps noout is never ours: a run sets it only inside a step and clears it before the step ends,
   * unless an OSD failed to come back. So noout here was left by an earlier run, a crash, or a person, and
   * nothing restarts or reboots while it is set. Checked by name, so accepted_warnings cannot hide it.
   */
  protected async nooutGate(jobId: string): Promise<GateResult> {
    if (!await this.ceph(jobId)) return { ok: true, reason: 'no Ceph on this cluster' }
    try {
      return await this.nooutSet()
        ? { ok: false, reason: STALE_NOOUT }
        : { ok: true, reason: 'noout not set' }
    } catch (e: any) { return { ok: false, reason: `could not tell whether Ceph noout is set: ${e.message}` } }
  }

  /** What this run has on at a node now, in memory and (a rolling reboot) in the job, for the report and Make safe. */
  protected async noteFlags(jobId: string, node: string, flags: { maintenance: boolean; noout: boolean }): Promise<void> {
    this.ownFlags.set(node, flags)
    await this.noteReboot(jobId, node, { flags })
  }

  /**
   * noout, then HA maintenance, each written down only once it is on. One that somebody else turned on since the gates is
   * theirs: nothing is set then. When it throws, what is on is written down: the caller turns it off (clearFlags).
   */
  protected async setFlags(jobId: string, peer: string, node: string, ceph: boolean, log: LineSink, maintenance = true): Promise<void> {
    if (ceph && await this.nooutSet()) throw new Error(`Ceph noout was turned on by somebody else just now; ${node} was not rebooted`)
    if (maintenance && (await this.exec.haStatus()).maintenanceNodes.includes(node)) throw new Error(`HA maintenance was turned on for ${node} by somebody else just now; it was not rebooted`)
    const on = { maintenance: false, noout: false }
    if (ceph) {
      try { await this.mustExec(peer, CEPH_NOOUT_SET, log) }
      // It was off a moment ago: on now, although the command failed, means the command did it. Unreadable counts as on, so it is turned off.
      catch (e) { if (await this.nooutSet().catch(() => true)) { on.noout = true; await this.noteFlags(jobId, node, { ...on }) } throw e }
      on.noout = true; await this.noteFlags(jobId, node, { ...on })
    }
    if (!maintenance) return
    this.ownMaintenance.add(node)
    // The gate lets a node put only itself in maintenance (any node may take one out), so a locked run asks the node itself.
    try { await this.mustExec(this.gated ? node : peer, haMaintenance(node, true), log); on.maintenance = true; await this.noteFlags(jobId, node, { ...on }) }
    // As above, but HA takes up a request some seconds later: looked at for half a minute. Never readable counts as on, so it is turned off.
    catch (e) { if (!on.maintenance && await this.maintenanceShows(node)) { on.maintenance = true; await this.noteFlags(jobId, node, { ...on }) } throw e }
  }

  private async maintenanceShows(node: string): Promise<boolean> {
    let read = false
    const on = await this.waitFor(async () => { const h = await this.exec.haStatus(); read = true; return h.maintenanceNodes.includes(node) }, 30_000)
    return on || !read
  }

  /** The flags this run set, off again: each tried even if the other fails; any left on is named in the error. */
  protected async clearFlags(jobId: string, peer: string, node: string, log: LineSink): Promise<void> {
    const on = { ...(this.ownFlags.get(node) ?? { maintenance: false, noout: false }) }
    const left: string[] = []
    if (on.maintenance) { try { await this.mustExec(peer, haMaintenance(node, false), log); on.maintenance = false } catch { left.push(`HA maintenance on ${node}`) } }
    if (on.noout) { try { await this.mustExec(peer, CEPH_NOOUT_UNSET, log); on.noout = false } catch { left.push('Ceph noout') } }
    // They are off (or named below) whether or not that can be written down.
    await this.noteFlags(jobId, node, on).catch((e: unknown) => log(`the flags on ${node} could not be written down: ${wordsOf(e)}`))
    if (left.length) throw new Error(`could not clear ${left.join(' and ')} — LEFT ON, clear by hand`)
  }

  /** The plan-time safety note on every Ceph restart and node reboot. A check that cannot run says so. */
  protected async withSafety(jobId: string, plan: UpdatesPlan): Promise<UpdatesPlan> {
    try { return await annotatePlanSafety(this.exec, plan, await this.ceph(jobId)) }
    catch (e: any) { return { ...plan, warnings: [...plan.warnings, `Ceph safety not checked at plan time: ${e?.message ?? e}`] } }
  }

  protected async ceph(jobId: string): Promise<boolean> {
    const known = this.cephKnown.get(jobId)
    if (known !== undefined) return known
    const present = await this.exec.cephPresent()
    this.cephKnown.set(jobId, present)
    return present
  }

  protected async cephGateFor(jobId: string, policy: Policy, maxMs = this.timing.transientWaitMs ?? 5 * 60_000): Promise<GateResult> {
    try { return await this.combine([cephGateRetrying(this.exec, policy, await this.ceph(jobId), this.gateWait(jobId, maxMs)), this.nooutGate(jobId)]) }
    catch (e: any) { return { ok: false, reason: `could not tell whether Ceph is configured: ${e.message}` } }
  }

  private get haWaitMs(): number { return this.timing.haMaintenanceWaitMs ?? 10 * 60_000 }
  /** The end of the run's own window, or null for a run without one. */
  private async windowEndOf(jobId: string): Promise<number | null> {
    const job = await this.mustGet(jobId)
    return job.plan.reboots ? Date.parse(job.plan.reboots.windowEnd) : this.scheduleEnd(job)
  }

  /** HA settled. What passes by itself is waited out, shown on the run, never past the run's own window. */
  protected async haGateFor(jobId: string, maxMs = this.haWaitMs): Promise<GateResult> {
    const end = await this.windowEndOf(jobId)
    const wait = this.gateWait(jobId, maxMs)
    let told = false
    try {
      return await haGateRetrying(this.exec, () => [...this.ownMaintenance], {
        ...wait, log: (l, until) => { told = true; return wait.log(l, until) }, ...(end === null ? {} : { passingUntil: end }),
      })
    } finally { if (told) await this.waiting(jobId, null) }
  }

  /** Quorum, Ceph and HA: what must hold before anything that can take a machine down. */
  protected async clusterGates(jobId: string, policy: Policy): Promise<GateResult> {
    // Each gate may wait for minutes, and what was read before that is old by then. So all three are read once more together,
    // with nothing waited for; if one changed, the waiting goes on, within the limit the HA wait began with.
    const until = Math.min(this.exec.now() + this.haWaitMs, await this.windowEndOf(jobId) ?? Infinity)
    const left = () => Math.max(0, until - this.exec.now())
    let g = await this.waitedGates(jobId, policy)
    let told = false
    try {
      while (g.ok) {
        const now = await this.gatesNow(jobId, policy)
        if (now.ok || !left() || this.stopWaiting(jobId)) return now
        told = true
        await this.waiting(jobId, `the cluster to settle (${now.reason}); gives up at ${torontoClock(until)}`)
        await this.exec.sleep(Math.min(this.timing.waitSliceMs ?? DEFAULT_TIMING.waitSliceMs!, left()))
        g = await this.waitedGates(jobId, policy, left())
      }
      return g
    } finally { if (told) await this.waiting(jobId, null) }
  }

  private async waitedGates(jobId: string, policy: Policy, maxMs?: number): Promise<GateResult> {
    // HA first: it waits longest.
    const ha = await quorumHaGates(this.exec, this.remote, () => this.haGateFor(jobId, maxMs))
    return this.combine([...ha.map(x => Promise.resolve(x)), this.cephGateFor(jobId, policy, maxMs === undefined ? undefined : Math.min(maxMs, this.timing.transientWaitMs ?? 5 * 60_000))])
  }

  private async gatesNow(jobId: string, policy: Policy): Promise<GateResult> {
    return this.combine([quorumHaGates(this.exec, this.remote).then(g => this.combine(g.map(x => Promise.resolve(x)))), this.cephGateFor(jobId, policy, 0)])
  }

  /** The cluster gates, waited for up to cephSettleMs but not past the reboot window (never skipped): the last answer when they never pass. */
  protected async settledGates(jobId: string, policy: Policy): Promise<GateResult> {
    let last: GateResult = { ok: false, reason: 'not checked' }
    const rr = await this.rebootRunOf(jobId), now = this.exec.now()
    const until = Math.min(now + this.timing.cephSettleMs, rr ? Math.max(now, Date.parse(rr.windowEnd)) : Infinity)
    await this.waitFor(async () => {
      last = await this.clusterGates(jobId, policy)
      if (!last.ok) await this.waiting(jobId, `the cluster to settle (${last.reason}); gives up at ${torontoClock(until)}`)
      return last.ok
    }, until - now, () => this.stopWaiting(jobId))
    return last
  }
}
