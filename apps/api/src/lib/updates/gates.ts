// =============================================================================
//  HyperProx — Updates: gates
//
//  Each gate answers one question with pass or fail and a reason a person can
//  act on. The runner checks them before anything changes and between steps;
//  a failure pauses the run, and nothing retries a health failure on its own.
//  When a gate cannot get an answer at all, that is a failure too: "could not
//  read Ceph health" must never read as "Ceph is healthy".
// =============================================================================

import type { UpdatesExecutor, CephHealth, HaStatus } from './executor'
import type { Policy, NodePolicy } from './policy'
import { nodePolicy } from './policy'
import type { NodeFacts } from './commands'

export interface GateResult { ok: boolean; reason: string }

const pass = (reason: string): GateResult => ({ ok: true, reason })
const fail = (reason: string): GateResult => ({ ok: false, reason })

export async function quorumGate(exec: UpdatesExecutor): Promise<GateResult> {
  try {
    const s = await exec.clusterStatus()
    if (!s.quorate) return fail('the cluster is not quorate')
    const off = s.nodes.filter(n => !n.online).map(n => n.name)
    if (off.length) return fail(`node${off.length > 1 ? 's' : ''} offline: ${off.join(', ')}`)
    return pass(`quorate, ${s.nodes.length} node${s.nodes.length === 1 ? '' : 's'} online`)
  } catch (e: any) { return fail(`could not read cluster status: ${e.message}`) }
}

export function judgeCeph(h: CephHealth | null, accepted: string[]): GateResult {
  if (!h) return pass('no Ceph on this cluster')   // callers pass null only after cephPresent() said so
  const blocking = h.checks.filter(c => !accepted.includes(c))
  if (blocking.length) return fail(`Ceph ${h.status}: ${blocking.join(', ')} (not in ceph.accepted_warnings)`)
  return pass(h.checks.length ? `Ceph ${h.status}, only accepted warnings (${h.checks.join(', ')})` : 'Ceph HEALTH_OK')
}

/**
 * Warnings that follow a reboot or restart by themselves and clear within minutes: a monitor's clock catching up,
 * a monitor or OSD rejoining, PGs finishing their peering. A gate that meets only these waits before it pauses.
 */
export const TRANSIENT_CEPH_WARNINGS = ['MON_CLOCK_SKEW', 'MON_DOWN', 'OSD_DOWN', 'PG_AVAILABILITY', 'PG_DEGRADED']

export interface CephRetry { now: () => number; sleep: (ms: number) => Promise<void>; log: (line: string) => void | Promise<void>; /** True when the wait should end now (Cancel was pressed, HyperProx locked): the last answer stands. */ stop?: () => boolean; everyMs: number; maxMs: number; /** How long one HA status read may take (default 30 s). */ readMs?: number }

/** cephGate, but a failure caused only by transient warnings is re-checked every `everyMs` for up to `maxMs` first. */
export async function cephGateRetrying(exec: UpdatesExecutor, policy: Policy, present: boolean, retry: CephRetry): Promise<GateResult> {
  if (!present) return pass('no Ceph on this cluster')
  const deadline = retry.now() + retry.maxMs
  let told = false
  for (;;) {
    let h: CephHealth | null
    try { h = await exec.cephHealth() } catch (e: any) { return fail(`could not read Ceph health: ${e.message}`) }
    const res = judgeCeph(h, policy.acceptedWarnings)
    const blocking = (h?.checks ?? []).filter(c => !policy.acceptedWarnings.includes(c))
    const transient = !res.ok && blocking.length > 0 && blocking.every(c => TRANSIENT_CEPH_WARNINGS.includes(c))
    if (!transient || retry.now() >= deadline || retry.stop?.()) return res
    if (!told) { await retry.log('waiting for Ceph clocks to settle' + (blocking.every(c => c === 'MON_CLOCK_SKEW') ? '' : ` (${blocking.join(', ')})`)); told = true }
    await retry.sleep(retry.everyMs)
  }
}

/** `present` comes from exec.cephPresent(), decided once per job; a failed read is then always a FAIL. */
export async function cephGate(exec: UpdatesExecutor, policy: Policy, present: boolean): Promise<GateResult> {
  if (!present) return pass('no Ceph on this cluster')
  try { return judgeCeph(await exec.cephHealth(), policy.acceptedWarnings) }
  catch (e: any) { return fail(`could not read Ceph health: ${e.message}`) }
}

/** Scrubbing is a clean PG doing housekeeping; anything else beside active+clean is not settled. */
export function pgsClean(states: Record<string, number>): boolean {
  return Object.entries(states).every(([state, n]) =>
    n === 0 || state.split('+').filter(s => !['scrubbing', 'deep'].includes(s)).sort().join('+') === 'active+clean')
}

/** After a node returns: every OSD up and in, every PG active+clean. */
export function judgeCephSettled(h: CephHealth | null): GateResult {
  if (!h) return pass('no Ceph on this cluster')
  if (h.numUpOsds < h.numOsds) return fail(`${h.numOsds - h.numUpOsds} OSD(s) down`)
  if (h.numInOsds < h.numOsds) return fail(`${h.numOsds - h.numInOsds} OSD(s) out`)
  if (!pgsClean(h.pgStates)) {
    const odd = Object.entries(h.pgStates).filter(([s]) => !pgsClean({ [s]: 1 })).map(([s, n]) => `${n} ${s}`)
    return fail(`PGs not active+clean: ${odd.join(', ')}`)
  }
  return pass('all OSDs up, all PGs active+clean')
}

const SETTLED_HA =new Set(['started', 'stopped', 'disabled', 'ignored'])
/** What a guest is in only for a while: after a restart of Proxmox's HA services (a package upgrade does that), or on its way to another node. */
const PASSING_HA = new Set(['starting', 'stopping', 'queued', 'deleting', 'freeze', 'migrate', 'relocate', 'request_start', 'request_start_balance', 'request_stop'])

/** `settling`: what HA's own services are still doing on a node or for the cluster, in words. */
export function judgeHa(s: HaStatus): GateResult {
  const moving = [...s.services.filter(x => !SETTLED_HA.has(x.state)).map(x => `${x.sid} ${x.state}`), ...(s.settling ?? [])]
  if (moving.length) return fail(`HA not settled: ${moving.join(', ')}`)
  if (s.maintenanceNodes.length) return fail(`HA maintenance is on for ${s.maintenanceNodes.join(', ')} — clear it first`)
  return pass('HA settled')
}

export async function haGate(exec: UpdatesExecutor): Promise<GateResult> {
  try { return judgeHa(await exec.haStatus()) }
  catch (e: any) { return fail(`could not read HA status: ${e.message}`) }
}

/** How the HA gate waits: `maxMs` for maintenance this run set, and for a passing state no longer than `passingUntil` (the run's window). */
export interface HaRetry extends CephRetry { log: (line: string, until?: number) => void | Promise<void>; passingUntil?: number }

/**
 * haGate, but what ends by itself is given time to end: maintenance that this run itself set on a node (`own`; a node's HA
 * manager leaves it a little after the flag is cleared), and guests or HA services in a passing state. Re-checked every
 * `everyMs` for up to `maxMs`. Maintenance this run did not set, a guest in error or being fenced, lost quorum and every
 * other HA problem fail at once.
 */
export async function haGateRetrying(exec: UpdatesExecutor, own: () => string[], retry: HaRetry): Promise<GateResult> {
  const deadline = retry.now() + retry.maxMs
  const passingEnd = Math.min(deadline, retry.passingUntil ?? deadline)
  let told = ''
  for (;;) {
    let s: HaStatus
    // A read that never answers must not hold the run: it counts as a failed read after readMs.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      s = await Promise.race([
        exec.haStatus(),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`no answer in ${Math.round((retry.readMs ?? 30_000) / 1000)} s`)), retry.readMs ?? 30_000) }),
      ])
    } catch (e: any) { return fail(`could not read HA status: ${e.message}`) } finally { if (timer) clearTimeout(timer) }
    const res = judgeHa(s)
    if (res.ok || retry.stop?.()) return res
    const mine = own()
    const odd = s.services.filter(x => !SETTLED_HA.has(x.state))
    const passing = odd.length > 0 || !!s.settling?.length
    if (!s.maintenanceNodes.every(n => mine.includes(n)) || !odd.every(x => PASSING_HA.has(x.state))) return res
    const end = passing ? passingEnd : deadline
    if (retry.now() >= end) {
      if (passing) return res
      const mins = Math.max(1, Math.round(retry.maxMs / 60_000))
      return fail(`${s.maintenanceNodes.join(', ')} ${s.maintenanceNodes.length > 1 ? 'are' : 'is'} back but still in HA maintenance after ${mins} min`)
    }
    // Without quorum nothing settles: say so now, not when the time is up (the quorum gate beside this one names it).
    if (passing && !(await quorumGate(exec)).ok) return res
    const line = passing ? `waiting for the cluster to settle (${res.reason})` : `waiting for ${s.maintenanceNodes.join(', ')} to leave maintenance`
    if (line !== told) { told = line; await retry.log(line, end) }
    await retry.sleep(Math.min(retry.everyMs, end - retry.now()))
  }
}

export function freeSpaceGate(node: string, facts: NodeFacts | null | undefined, policy: Policy): GateResult {
  if (!facts || facts.rootFreeMb === null) return fail(`${node}: could not read root free space`)
  if (facts.rootFreeMb < policy.minRootFreeMb) return fail(`${node}: ${facts.rootFreeMb} MB free on /, policy wants ${policy.minRootFreeMb} MB`)
  return pass(`${node}: ${facts.rootFreeMb} MB free on /`)
}

/** Required holds and pin present. Missing is a stop, never something to repair. */
/** Policy keys that name nodes the cluster does not have: a typo would silently fall back to the defaults. */
export function unknownPolicyNodes(policy: Policy, clusterNodes: string[]): GateResult {
  const unknown = Object.keys(policy.nodes).filter(n => !clusterNodes.includes(n)).sort()
  return unknown.length
    ? fail(`the policy names node${unknown.length > 1 ? 's' : ''} not in this cluster: ${unknown.join(', ')} (a typo would apply nodes.default instead)`)
    : pass('every node named in the policy exists')
}

export function holdsPinGate(node: string, facts: NodeFacts | null | undefined, pol: NodePolicy): GateResult {
  if (!pol.requireHolds.length && !pol.requirePin) return pass(`${node}: no holds or pin required`)
  if (!facts) return fail(`${node}: could not read holds and pin`)
  const missing = pol.requireHolds.filter(h => !facts.holds.includes(h))
  if (missing.length) return fail(`${node}: required hold${missing.length > 1 ? 's' : ''} missing: ${missing.join(', ')}`)
  if (pol.requirePin && facts.pinned !== pol.requirePin) {
    return fail(`${node}: kernel pin is ${facts.pinned ?? 'not set'}, policy requires ${pol.requirePin}`)
  }
  return pass(`${node}: holds and pin in place`)
}

export interface StreamGate extends GateResult { /** true when the reason is viewers, so waiting can help */ waiting: boolean; /** How many are watching; null when Plex did not say. */ viewers?: number | null }

export async function streamGate(exec: UpdatesExecutor, policy: Policy): Promise<StreamGate> {
  if (!policy.plexBlocksReboots) return { ok: true, waiting: false, reason: 'streams do not block reboots (policy)' }
  try {
    const n = await exec.plexStreams()
    if (n === null) return { ok: true, waiting: false, reason: 'no Plex source configured' }
    if (n > 0) return { ok: false, waiting: true, viewers: n, reason: `${n} Plex stream${n === 1 ? '' : 's'} active` }
    return { ok: true, waiting: false, viewers: 0, reason: 'no Plex streams' }
  } catch (e: any) {
    // Not knowing whether anyone is watching is treated like someone watching.
    return { ok: false, waiting: true, reason: `the Plex source did not answer (${e.message})` }
  }
}

/** A one-node server has no quorum and no HA. Said in words, so the skipped gates are never silent. */
export const STANDALONE_GATES = 'standalone server: no quorum or HA to check (skipped), node online'

/** HA first: its gate may wait, and quorum is then read as it is now. */
async function haThenQuorum(exec: UpdatesExecutor, ha: () => Promise<GateResult>): Promise<GateResult[]> {
  const h = await ha()
  return [await quorumGate(exec), h]
}

/** Quorum and HA on a cluster; on a one-node server only that the node answers, and that it is standalone. `ha`: a gate that waits, for a run. */
export async function quorumHaGates(exec: UpdatesExecutor, standalone: boolean, ha = () => haGate(exec)): Promise<GateResult[]> {
  if (!standalone) return haThenQuorum(exec, ha)
  try {
    const s = await exec.clusterStatus()
    if (!s.standalone) return haThenQuorum(exec, ha)   // it has become a cluster: check it as one
    return s.nodes.every(n => n.online) ? [pass(STANDALONE_GATES)] : [fail(`node offline: ${s.nodes.map(n => n.name).join(', ')}`)]
  } catch (e: any) { return [fail(`could not read the server's status: ${e.message}`)] }
}

/** Everything before a run changes anything. All gates run, so the report lists every problem at once. */
export async function preflight(exec: UpdatesExecutor, policy: Policy, facts: Record<string, NodeFacts | null>, cephPresent: boolean,
                                standalone = false, only?: Set<string>, ha?: () => Promise<GateResult>): Promise<GateResult> {
  const [qa, ...rest] = await quorumHaGates(exec, standalone, ha)
  const results: GateResult[] = [
    qa, await cephGate(exec, policy, cephPresent), ...rest,
    unknownPolicyNodes(policy, Object.keys(facts)),
  ]
  // `only`: a run of chosen targets checks free space, holds and pin on the nodes it acts on (cluster gates always).
  for (const node of Object.keys(facts).sort().filter(n => !only || only.has(n))) {
    results.push(freeSpaceGate(node, facts[node], policy))
    results.push(holdsPinGate(node, facts[node], nodePolicy(policy, node)))
  }
  const bad = results.filter(r => !r.ok)
  return bad.length
    ? fail(bad.map(r => r.reason).join('; '))
    : pass(results.map(r => r.reason).join('; '))
}
