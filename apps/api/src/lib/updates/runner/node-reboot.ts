

import { unsureNodeWords, warnedAbout } from '../self-guest'
import type { UpdatesRebootPreview } from '@hyperprox/types'
import type { LineSink } from '../executor'
import type { Policy } from '../policy'
import { shortReason } from '../../redact-addresses'
import { detailKey, DETAIL } from '../planner'
import {
  nodePolicyRefusal, immovableReason, inPlaceAllowed, parseQuorumTool, QUORUM_VOTES_COMMAND, rebootQuorumGate, type HaRule, type QuorumVotes,
} from '../reboots'
import { quorumGate, judgeCephSettled, type GateResult } from '../gates'
import { NODE_REBOOT_COMMAND, tail } from '../commands'
import type { StepRecord } from '../store'
import { type Outcome, notRun, WINDOW_CLOSED, wordsOf } from './shared'
import { RunnerNodes } from './nodes'

/** Restarting a node: who goes down with it, the quorum, and getting it and its guests back. */
export abstract class RunnerReboots extends RunnerNodes {
  protected async runningGuestsOn(node: string): Promise<UpdatesRebootPreview['goingDown']> {
    const out: UpdatesRebootPreview['goingDown'] = []
    for (const g of (await this.exec.listGuests()).filter(x => x.node === node && x.running && !x.template).sort((a, b) => a.vmid - b.vmid)) {
      let onboot = false
      try { onboot = String((await this.exec.guestConfig(g)).onboot ?? '0') === '1' } catch { /* unknown: treated as not starting */ }
      out.push({ vmid: g.vmid, type: g.type, name: g.name, onboot })
    }
    return out
  }

  /** The guests running on a node now, with whether HA manages them, for the check after it is back. */
  protected async snapshotRunning(node: string): Promise<{ vmid: number; type: 'lxc' | 'qemu'; name: string; onboot: boolean; ha: boolean }[]> {
    const ha = new Set(await this.exec.haResources().catch(() => [] as string[]))
    return (await this.runningGuestsOn(node)).map(g => ({ ...g, ha: ha.has(`${g.type === 'lxc' ? 'ct' : 'vm'}:${g.vmid}`) }))
  }

  /** Guests on `node` that cannot move to another node, in words; empty when HA maintenance can empty it. */
  protected async immovableOn(node: string): Promise<string[]> {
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

  /** Of an automatic restart: refused when it costs quorum, and whether the node gets HA maintenance (not when a guest on it cannot move). */
  protected async restartTerms(node: string, log: LineSink): Promise<{ stop: Outcome } | { maintenance: boolean }> {
    const q = rebootQuorumGate(await this.exec.clusterStatus(), node)
    if (!q.ok) return { stop: { status: 'failed', reason: `${q.reason}; ${node} was not rebooted` } }
    log(q.reason)
    const stuck = await this.immovableOn(node)
    let maintenance = true
    if (stuck.length) {
      const sp = await this.inPlaceGate()
      if (!sp.ok) return { stop: { status: 'failed', reason: `guests on ${node} cannot move (${stuck.join('; ')}) and ${sp.reason}; nothing was changed` } }
      maintenance = false; log(`guests that cannot move: ${stuck.join('; ')} — no HA maintenance; HA restarts them on ${node} when it is back (${sp.reason})`)
    }
    return { maintenance }
  }

  /**
   * Restarting guests in place relies on HA freezing them while the node reboots (shutdown_policy freeze, or
   * conditional, Proxmox's default). With failover or migrate HA would try to start them elsewhere, which they
   * cannot do: refused, with nothing changed. Unreadable is refused too.
   */
  protected async inPlaceGate(): Promise<GateResult> {
    if (!this.exec.haShutdownPolicy) return { ok: false, reason: "HA's shutdown policy could not be read" }
    try {
      const p = await this.exec.haShutdownPolicy()
      return inPlaceAllowed(p) ? { ok: true, reason: `HA shutdown policy ${p}` }
        : { ok: false, reason: `HA's shutdown policy is ${p}, so HA would not restart these guests on this node; set it to freeze or conditional (Datacenter, Options, HA settings), or reboot this node by hand` }
    } catch (e: any) { return { ok: false, reason: `HA's shutdown policy could not be read (${e?.message ?? e})` } }
  }

  /**
   * HyperProx's own node is never restarted like any other: it would go offline with noout and HA maintenance on, and nobody to clear
   * them. One that may be its own is only restarted when a person asked for it and the plan said so.
   */
  private async ownNodeStop(jobId: string, node: string, policy: Policy): Promise<Outcome | null> {
    const s = await this.selfNow(policy, undefined, true).catch(() => null)
    const job = await this.store.getJob(jobId), asked = job?.trigger !== 'schedule' && warnedAbout(job?.plan.warnings ?? [], node)
    const reason = s?.node === node ? `HyperProx itself runs on ${node}; it is restarted as the last step of a new run, through another node`
      : (!s || s.unsureNodes.includes(node)) && !asked ? unsureNodeWords(node) : null
    if (reason) this.rebootPending.add(node)
    return reason ? { status: 'skipped', reason } : null
  }

  protected async nodeReboot(jobId: string, step: StepRecord, policy: Policy, log: LineSink): Promise<Outcome> {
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
    const quiet = await this.waitUntilClear(jobId, step, policy, log, () => this.taskBusy(null, null), true)
    if (!quiet.ok) {
      this.rebootPending.add(node)
      return { status: 'skipped', reason: `${quiet.reason} — reboot pending` }
    }
    // The wait can be hours; the cluster that passed the gates before it is not the cluster now.
    const again = await this.clusterGates(jobId, policy)
    if (this.cancelRequested.has(jobId)) { this.rebootPending.add(node); return { status: 'skipped', reason: 'cancelled before the reboot started — reboot pending' } }
    if (!again.ok) this.mustBeOpen()   // locked during that wait: it carries on after the sign-in
    if (!again.ok) return { status: 'failed', reason: `after waiting for viewers: ${again.reason}` }
    const first = await this.rebootSafety(jobId, node, log)
    if (first.stop) return first.stop

    // The wait for viewers can be hours: the holds and pin read before it are read again right before any flag.
    const fresh = await this.rebootGate(node, policy)
    if ('stop' in fresh) return fresh.stop
    // Automatic reboots: never a reboot that costs quorum; a node whose guests cannot move gets no HA maintenance
    // (HA restarts them in place); what runs on it now is checked back afterwards.
    const rr = await this.rebootRunOf(jobId)
    let maintenance = true
    let before: Awaited<ReturnType<RunnerReboots['snapshotRunning']>> = []
    if (rr) {
      const how = await this.restartTerms(node, log)
      if ('stop' in how) return how.stop
      maintenance = how.maintenance
      before = await this.snapshotRunning(node)
      await this.noteReboot(jobId, node, { kernelBefore: fresh.facts.runningKernel, inPlace: !maintenance })
    }
    const flagWords = [maintenance ? 'maintenance' : '', ceph ? 'noout' : ''].filter(Boolean).join(' and ') || 'nothing to clear'
    const bootBefore = await this.bootId(node)
    if (await this.viewersAgain(jobId, step, policy, log)) return this.nodeReboot(jobId, step, policy, log)
    // Begun since that wait: wait again, and read everything again after it.
    const begun = await this.taskBusy(null, null)
    if (begun) {
      const over = await this.taskAgain(jobId, step, policy, log, begun)
      if (!over) return this.nodeReboot(jobId, step, policy, log)
      this.rebootPending.add(node)
      return { status: 'skipped', reason: `${over} — reboot pending` }
    }
    if (await this.rebootWindowOver(jobId)) { this.rebootPending.add(node); return { status: 'skipped', reason: WINDOW_CLOSED } }
    // Whether HyperProx runs here, asked now: the plan may be hours old.
    const own = await this.ownNodeStop(jobId, node, policy)
    if (own) return own
    // The last moment nothing is on yet: the wait for viewers may have used up the time before the idle lock.
    this.mustHaveTime(step)
    const cleared = `${flagWords} cleared`
    /** Turns the flags on, then everything that is asked again right before the command: the outcome that calls it off, or null. */
    const lastChecks = async (): Promise<(Outcome & { reason: string }) | null> => {
      // One deadline for HA's moves and for the tasks they leave: timeNeeded counts on it.
      const until = this.exec.now() + this.timing.haDrainMs
      const left = () => Math.max(0, until - this.exec.now())
      await this.setFlags(jobId, peer, node, ceph, log, maintenance)
      const stopped = (): Outcome & { reason: string } => { this.rebootPending.add(node); return { status: 'skipped', reason: `cancelled before the reboot started (${cleared}) — reboot pending` } }
      const drained = !maintenance || await this.waitFor(async () =>
        !(await this.exec.haStatus()).services.some(s => s.node === node && !['stopped', 'disabled', 'ignored'].includes(s.state)),
        left(), () => this.cancelRequested.has(jobId))
      if (!drained) return this.cancelRequested.has(jobId) ? stopped() : { status: 'failed', reason: `HA could not move every guest off ${node}; ${cleared}, node not rebooted` }
      // HA's own moves off this node may still be writing their last lines: they get what is left of that time, and one look when nothing is.
      if (maintenance) await this.waitFor(async () => !await this.taskBusy(null, null), left(), () => this.cancelRequested.has(jobId))
      // The drain can take minutes, so all of it is asked again.
      const late = await this.rebootSafety(jobId, node, log)
      const gate = late.stop ? { stop: late.stop } : await this.rebootGate(node, policy)
      if ('stop' in gate) return { ...gate.stop, reason: `${(gate.stop as { reason: string }).reason} (checked again after HA moved the guests; ${cleared})` } as Outcome & { reason: string }
      if (this.cancelRequested.has(jobId)) return stopped()
      if (await this.rebootWindowOver(jobId)) { this.rebootPending.add(node); return { status: 'skipped', reason: `${WINDOW_CLOSED} (${cleared})` } }
      // Right before the command: quorum, every node online, and (automatic reboots) still quorate with it gone.
      const lastQ = await this.quorumNow(node, peer, !!rr)
      if (!lastQ.ok) return { status: 'failed', reason: `${lastQ.reason}; ${cleared}, ${node} not rebooted` }
      const lock = await this.rebootLockCheck(node, log)
      if (lock) {
        return 'held' in lock
          ? { status: 'failed', reason: `another reboot holds the cluster reboot lock (${lock.held}); ${cleared}, ${node} not rebooted` }
          : { status: 'skipped', reason: `${lock.unchecked} ${cleared}.` }
      }
      // The very last question, after the checks that take time: a task begun during them holds the restart too.
      const busyLate = await this.taskBusy(null, null)
      if (!busyLate) return null
      this.rebootPending.add(node)
      return { status: 'skipped', reason: `${notRun(busyLate)} (${cleared}) — reboot pending` }
    }
    // The node never went down in any of this, so nothing is at risk from undoing the flags: they come off, whatever stopped it.
    this.ownFlags.delete(node)   // the gates found neither on: an older note is not about these
    let off: Awaited<ReturnType<typeof lastChecks>>
    try { off = await lastChecks() }
    catch (e) {
      const on = this.ownFlags.get(node)
      if (!on?.maintenance && !on?.noout) throw e
      const undone = await this.clearFlags(jobId, peer, node, log).then(() => `${[on.maintenance ? 'maintenance' : '', on.noout ? 'noout' : ''].filter(Boolean).join(' and ')} cleared again`, wordsOf)
      throw new Error(`${wordsOf(e)}; ${undone}; ${node} was not rebooted`)
    }
    if (off) {
      const { reason } = off
      await this.clearFlags(jobId, peer, node, log).catch((x: unknown) => { throw new Error(reason.replace(cleared, wordsOf(x))) })
      return off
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
    const clear = await this.waitForTasks(step.jobId, step, policy, log, () => this.taskBusy(null, null))
    if (!clear.ok) return { status: 'skipped', reason: `${clear.reason} — ${node} was not restarted` }
    const before = await this.runningGuestsOn(node)
    log(before.length ? `running now, will stop: ${before.map(g => `${g.vmid} (${g.name})`).join(', ')}` : 'no guests running')
    const bootBefore = await this.bootId(node)
    // Read again right before the reboot (reading the guests and the boot id took time).
    const fresh = await this.rebootGate(node, policy)
    if ('stop' in fresh) return fresh.stop
    const lock = await this.rebootLockCheck(node, log)
    if (lock) return 'held' in lock ? { status: 'failed', reason: `another reboot holds the cluster reboot lock (${lock.held}); ${node} not rebooted` } : { status: 'skipped', reason: lock.unchecked }
    // Begun since the wait: wait again.
    const begun = await this.taskBusy(null, null)
    if (begun) {
      const over = await this.taskAgain(step.jobId, step, policy, log, begun)
      return over ? { status: 'skipped', reason: `${over} — ${node} was not restarted` } : this.standaloneReboot(step, policy, log)
    }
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
}
