

import type { LineSink } from '../executor'
import { prepareAptCache } from '../apt-cache'
import { type Policy, nodePolicy, effectiveUpgrade } from '../policy'
import { shortReason } from '../../redact-addresses'
import { holdsPinGate, freeSpaceGate } from '../gates'
import {
  NODE_SERVICES_COMMAND, isCephPackage, kernelPurgeCommand, kernelsToRemove, nodeUpgradeCommand, nodeSimulateCommand, parseAptSimulation,
  REMOTE_NODE_SERVICES_COMMAND, installedVersionsCommand, parseInstalledVersions, readBackProblems, tail, type NodeFacts, nodePackagesCommand,
  nodePackagesSimulateCommand, isGuardedKernelPackage, PKG_NAME,
} from '../commands'
import { nodeGuarded } from '../targets'
import type { StepRecord } from '../store'
import { leftLine, splitHeld } from '../behind'
import { type Outcome, GATED_LEFT } from './shared'
import { RunnerGuests } from './guests'

/** Installed kernels that appeared or went, in words, or '' when the set is the same. */
function kernelsChanged(before: NodeFacts, after: NodeFacts): string {
  const a = new Set(before.kernelPackages), b = new Set(after.kernelPackages)
  const added = [...b].filter(k => !a.has(k)), gone = [...a].filter(k => !b.has(k))
  if (!added.length && !gone.length) return ''
  return `installed kernels changed (${[added.length ? `added ${added.join(', ')}` : '', gone.length ? `removed ${gone.join(', ')}` : ''].filter(Boolean).join('; ')})`
}

/** Node steps that do not restart the node: its packages and old kernels. */
export abstract class RunnerNodes extends RunnerGuests {
  /** Was this step asked for by name (a ticked reboot row, the Reboot button)? From the plan, never the step's words. */
  protected async forced(jobId: string, step: StepRecord): Promise<boolean> {
    const plan = (await this.store.getJob(jobId))?.plan
    return Boolean(plan?.forced?.includes(step.seq - (plan.stepOffset ?? 0)))
  }

  /**
   * Before any reboot sets a flag: the node's holds and kernel pin, read now, must be what its policy requires. A node
   * whose facts cannot be read, or whose pin or holds are gone, is not rebooted (it could come up on another kernel).
   */
  protected async rebootGate(node: string, policy: Policy): Promise<{ facts: NodeFacts } | { stop: Outcome }> {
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
  protected async nodePackages(jobId: string, node: string, pkgs: string[], policy: Policy, log: LineSink): Promise<Outcome> {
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

  /** The same on a node, only when the cluster's setting turns nodes on (or to take it out again). */
  private async cacheForNode(node: string, log: LineSink): Promise<void> {
    if (this.gated) return
    await prepareAptCache(this.deps.aptCache, this.cluster.id, { key: `node:${node}`, kind: 'node', name: node },
      script => this.exec.nodeExec(node, script, undefined, 60_000), log, () => this.exec.now())
  }

  protected async nodeUpgrade(jobId: string, node: string, policy: Policy, log: LineSink, chosen = false): Promise<Outcome> {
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

  protected async kernelCleanup(node: string, log: LineSink): Promise<Outcome> {
    const facts = await this.nodeFacts(node)
    const remove = kernelsToRemove(facts)
    const r = await this.exec.nodeExec(node, kernelPurgeCommand(remove), log, 20 * 60_000)
    return r.code === 0
      ? { status: 'ok', output: remove.length ? `removed ${remove.join(', ')}` : 'no old kernels to remove' }
      : { status: 'failed', reason: 'kernel cleanup refused or failed', output: tail(r.output) }
  }
}
