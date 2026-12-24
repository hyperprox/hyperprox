

import os from 'node:os'
import type { GuestListing, LineSink } from '../executor'
import { prepareAptCache } from '../apt-cache'
import { type Policy, guestPolicy } from '../policy'
import { findSelfGuest } from '../inventory'
import { DETAIL } from '../planner'
import { guestPolicyRefusal, SELF_GUEST_WORDS } from '../reboots'
import type { GateResult } from '../gates'
import {
  GUEST_REFRESH_SCRIPT, GUEST_UPGRADE_SCRIPT, guestCheckScript, guestDockerScript, gateHaRestartCommand, guestRebootCommand, guestStartCommand,
  haSetState, GUEST_PENDING_SCRIPT, parseGuestPending, tail, guestPackagesScript, PKG_NAME, COMPOSE_LS_SCRIPT, parseComposeLs, composeProjectScript,
  GUEST_REBOOT_REQUIRED_SCRIPT,
} from '../commands'
import { REBOOT_LOCK_CHECK_COMMAND } from '../../scheduler-credential/gate'
import { currentScheduler } from '../../scheduler-credential'
import { hasIgnoreTag } from '../../guest-guard'
import { LOOK_INSIDE_WORDS, lookInsideList, lookInsideReason } from '../look-inside'
import { packagesOf, composeKeyOf } from '../targets'
import { runAppStep, restoreApp } from '../apps'
import { selfMayUpdate } from '../self-apps'
import { registerLongJob, endLongJob } from '../../long-jobs'
import type { StepRecord } from '../store'
import { leftLine } from '../behind'
import { auditBy } from '../../http/request-actor'
import { JobStateError, type Outcome, Held, SAFE_TO_REPEAT, GATED_LEFT, AFTER_GUEST_FAILURE, WINDOW_CLOSED } from './shared'
import { RunnerCeph } from './ceph'

const SNAPSHOT_PREFIX = 'hp-upd-'

/** Guest steps: snapshot, packages, compose projects, apps and restart. */
export abstract class RunnerGuests extends RunnerCeph {
  /**
   * After a node is back: every guest that was running on it is running again somewhere. HA guests come back by
   * themselves (moved back after maintenance, or restarted in place); a non-HA guest set to start at boot is started
   * by Proxmox; any other non-HA guest that was running is started here. Leave-alone guests are never started by
   * HyperProx; they are reported.
   */
  protected async guestsBack(jobId: string, node: string, before: { vmid: number; type: 'lxc' | 'qemu'; name: string; onboot: boolean; ha: boolean }[], policy: Policy, log: LineSink): Promise<GateResult> {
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
  protected async guestRebootStep(jobId: string, step: StepRecord, policy: Policy, log: LineSink): Promise<Outcome> {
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
    if (await this.rebootWindowOver(jobId)) return { status: 'skipped', reason: WINDOW_CLOSED }
    const t0 = this.exec.now()
    const back = await this.rebootGuest(guest, log)
    if (!back.ok) return { status: 'failed', reason: back.reason }
    await this.noteReboot(jobId, step.target, { downSeconds: Math.round((this.exec.now() - t0) / 1000) })
    return { status: 'ok', output: `rebooted ${back.reason}` }
  }

  protected async runGuest(jobId: string, target: string, steps: StepRecord[], guest: GuestListing | undefined, policy: Policy): Promise<void> {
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
  protected async snapshotOf(jobId: string, target: string): Promise<string | null> {
    const s = (await this.store.getSteps(jobId)).find(x => x.target === target && x.action === 'snapshot' && x.status === 'ok')
    const m = /snapshot (hp-upd-[0-9]{12})/.exec(s?.output ?? '')
    return m ? m[1] : null
  }

  /** After a guest updated cleanly, keep only its newest hp-upd-* snapshot. Other snapshots are never touched. */
  protected async pruneSnapshots(guest: GuestListing): Promise<void> {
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

  /** The package cache, just before apt in a guest (lib/updates/apt-cache.ts). Never fails the step. */
  private async cacheForGuest(guest: GuestListing, log: LineSink): Promise<void> {
    if (this.gated) return   // its script is not one the gate runs; a cache already set up stays in use
    await prepareAptCache(this.deps.aptCache, this.cluster.id, { key: `${guest.type}-${guest.vmid}`, kind: 'guest', name: guest.name || String(guest.vmid) },
      script => this.exec.guestExec(guest, script, undefined, 60_000), log, () => this.exec.now())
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
  protected async rebootLockCheck(node: string, log: LineSink): Promise<{ held: string } | { unchecked: string } | null> {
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

  protected async runStep(jobId: string, step: StepRecord, fn: (log: LineSink) => Promise<Outcome>): Promise<Outcome> {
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
    catch (e) {
      if (e instanceof Held) {
        // Nothing of the step was done, so it waits its turn again; one that goes on outside the API stays running.
        if (!e.keep) await this.setStep(step, { status: 'pending', startedAt: null, output: null })
        throw e
      }
      out = { status: 'failed', reason: (e as Partial<Error> | null | undefined)?.message ?? String(e) }
    }
    const output = tail([buffer.trim(), out.output ?? ''].filter(Boolean).join('\n'))
    await this.setStep(step, {
      status: out.status, reason: out.status === 'ok' ? null : (out.reason ?? null),
      output: output || null, endedAt: new Date(this.exec.now()),
    })
    return out
  }
}
