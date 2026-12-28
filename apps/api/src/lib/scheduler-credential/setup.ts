// =============================================================================
//  HyperProx — scheduler credential: setup and the one-time migration
//
//  Runs with the signed-in admin's access (the vault is unlocked): creates the role, user and token, authorises the
//  scheduler's own SSH key on the nodes, seals the lot (index.ts). `migrateOnUnlock` is the existing-install path:
//  the next time an admin unlocks, if the setting is on and nothing is sealed yet. A fresh install gets the same call
//  on its first unlock (setup ends in one).
// =============================================================================

import { homePve } from '../pve-env'
import { productionExecutor } from '../updates/executor'
import { getSettings } from '../plugin-host'
import { inCidrs } from '../net/ip'
import { IGNORE_TAG } from '../guest-guard'
import { envExcludedSubnets } from '../auto-connect/core'
import { loadPolicy } from '../updates/policy'
import { guestPolicy, nodePolicy } from '../updates/policy'
import type { NodeMaintPolicy } from './gate'
import { CEPH_PRESENT_COMMAND, NODE_SERVICES_COMMAND } from '../updates/commands'
import { confirmedHomePins } from '../hostkey-pins'
import { KEYFILE, keyFileScript } from './keyfile'
import { GATE_PATH, GATE_PATTERNS_PATH, GATE_POLICY_PATH, GATE_STATE_DIR, authorizedKeyLine, installGateCommand } from './gate'
import { onUnlock } from '../vault/state'
import { whenProxmoxEnvReady } from '../credentials'
import { heldLoginStored } from '../setup-handoff'
import {
  SCHEDULER_ROLE, SCHEDULER_TOKEN, SCHEDULER_USER, forgetBundle, forgetSealKey, notePublicKey, openBundle, provisionSchedulerCredential, refreshSealed, runAsScheduler, saveProof, runsWhileLockedSetting, revokePending, setRevokePending, type SchedulerBundle,
} from './index'

const plexCopy = async () => {
  const s = await getSettings('plex').catch(() => ({} as Record<string, string>))
  return s.plex_url && s.plex_token ? { url: s.plex_url, token: s.plex_token } : undefined
}

/**
 * What a node's gate is told, from the app's own rules: this node's upgrade and reboot mode (updates.yaml), and every guest the
 * app leaves alone (policy exclude, the hyperprox-ignore tag, the "never look inside" list), plus the excluded subnets and the
 * guests set to reboot: never. Written at unlock only. The gate also re-reads each guest's tags and addresses live.
 * Anything unreadable here throws: a node is never given a thinner policy than the app's.
 */
export async function nodeMaintPolicies(exec: ReturnType<typeof productionExecutor>, nodes: string[]): Promise<Record<string, NodeMaintPolicy>> {
  const load = loadPolicy()
  const p = load.loaded ? load.policy : null
  const ids = new Set<number>(p ? p.exclude : [])
  for (const m of await (exec.lookInsideExclusions?.() ?? Promise.resolve([] as string[]))) { const n = /(\d+)$/.exec(String(m)); if (n) ids.add(Number(n[1])) }
  for (const g of await exec.listGuests()) if ((g.tags ?? []).includes(IGNORE_TAG)) ids.add(g.vmid)
  // Guests whose known address is on an excluded subnet (VMs by the guest agent, containers by their interfaces, static or DHCP).
  const subnetsEx = envExcludedSubnets()
  if (subnetsEx.length) {
    const pve = homePve()
    for (const g of await exec.listGuests()) {
      if (!g.running) continue
      try {
        const base = `/nodes/${encodeURIComponent(g.node)}/${g.type}/${g.vmid}`
        const ips: string[] = []
        if (g.type === 'lxc') for (const i of await pve.fetchStrict<any[]>(`${base}/interfaces`)) { for (const k of ['inet', 'inet6']) { const a = String(i?.[k] ?? '').split('/')[0]; if (a) ips.push(a) } }
        else { const r: any = await pve.fetchStrict<any>(`${base}/agent/network-get-interfaces`); for (const i of r?.result ?? r ?? []) for (const a of i?.['ip-addresses'] ?? []) ips.push(String(a['ip-address'] ?? '')) }
        if (ips.some(a => a && inCidrs(a, subnetsEx))) ids.add(g.vmid)
      } catch { /* a stopped or agent-less guest: the gate's own config check is the second layer */ }
    }
  }
  // Every guest by what the policy says of it now, the default included. A guest in neither list (new since) is not rebooted by stopping it.
  const all = p ? [...new Set([...(await exec.listGuests()).map(g => g.vmid), ...Object.keys(p.guests).filter(k => /^\d+$/.test(k)).map(Number)])].sort((a, b) => a - b) : []
  const noReboot = all.filter(v => guestPolicy(p!, v).reboot === 'never')
  const rebootGuests = all.filter(v => guestPolicy(p!, v).reboot !== 'never' && !ids.has(v))
  const neverStart = all.filter(v => guestPolicy(p!, v).neverStart)
  const subnets = envExcludedSubnets()
  return Object.fromEntries(nodes.map(n => {
    const np = p ? nodePolicy(p, n) : null   // no policy: the strictest
    return [n, { upgrade: np?.upgrade === 'dist-upgrade' ? 'dist-upgrade' : 'upgrade', rebootAuto: np?.reboot === 'auto', denyGuests: [...ids], noReboot, rebootGuests, neverStart, denySubnets: subnets } as NodeMaintPolicy]
  }))
}

/**
 * Another HyperProx on the same cluster. The gate, its policy file and the scheduler's token exist once per cluster, so a second
 * HyperProx that set up its own would replace the first one's rules and token. Its key line in authorized_keys gives it away: the
 * gate's command with a key that is not ours. A line for our own address is this machine's earlier install, not somebody else.
 */
export const gateKeysScript = (file = KEYFILE) => `echo "seen \${SSH_CONNECTION%% *}"; sed -nE 's|^.*command="${GATE_PATH}",from="([^"]+)".* ssh-ed25519 ([^ ]+).*$|gate \\1 \\2|p' ${file}`
export function otherScheduler(output: string, ownBody: string | null): string | null {
  const seen = /^seen (\S+)/m.exec(output)?.[1] ?? null
  for (const m of output.matchAll(/^gate (\S+) (\S+)$/gm)) if (m[2] !== ownBody && m[1] !== seen) return m[1]
  return null
}
async function findOtherScheduler(exec: ReturnType<typeof productionExecutor>, node: string, ownBody: string | null): Promise<string | null> {
  const r = await exec.nodeExec(node, gateKeysScript(), undefined, 30_000)
  if (r.code !== 0 || !/^seen /m.test(r.output)) throw new Error(`could not read ${KEYFILE} on ${node}: ${r.output.slice(0, 160)}`)
  return otherScheduler(r.output, ownBody)
}
export const otherSchedulerText = (at: string) =>
  `another HyperProx (at ${at}) already looks after scheduled maintenance on this cluster, so this one leaves it alone. Maintenance you start yourself works in both. `
  + `If that HyperProx is gone, delete its line (the one with maint-gate and from="${at}") from ${KEYFILE} on a node and unlock this one again.`

const asResult = (e: any) => ({ code: -1, output: String(e?.message ?? e), timedOut: false })

/** On an unlock when it is already set up: refresh each node's gate and policy file (never over the key). */
export async function refreshNodePolicies(log: (m: string) => void = () => undefined): Promise<void> {
  const exec = productionExecutor()
  const online = (await exec.clusterStatus()).nodes.filter(x => x.online)
  const pols = await nodeMaintPolicies(exec, online.map(n => n.name))
  for (const n of online) {
    const r = await exec.nodeExec(n.name, installGateCommand(pols[n.name]), undefined, 60_000).catch(asResult)   // one node out of reach does not keep the others from being refreshed
    if (r.code !== 0) log(`[scheduler] could not refresh the maintenance policy on ${n.name}: ${r.output.slice(0, 120)}`)
  }
  // An existing key line with an older option string is replaced in place (the same safe rewrite as everywhere else).
  const b = openBundle()
  if (b) notePublicKey(b)   // sealed by a version that did not write it
  if (b && online.length) {
    const seen = await exec.nodeExec(online[0].name, 'echo "${SSH_CONNECTION%% *}"', undefined, 30_000)
    const line = authorizedKeyLine(b.ssh.publicKey, seen.output.trim().split(/\s+/).pop() ?? '')
    for (const n of online) {
      const r = await exec.nodeExec(n.name, keyFileScript({ body: b.ssh.publicKey.split(' ')[1], line }), undefined, 60_000).catch(asResult)
      if (r.code !== 0) log(`[scheduler] could not refresh the scheduler key line on ${n.name}: ${r.output.slice(0, 120)}`)
    }
  }
}

export async function authorizeOnNodes(exec: ReturnType<typeof productionExecutor>, pub: string): Promise<void> {
  const st = await exec.clusterStatus()
  const online = st.nodes.filter(x => x.online)
  // Phase 1: the gate and its allow-list on every node, before any key can reach them.
  const pols = await nodeMaintPolicies(exec, online.map(n => n.name))
  for (const n of online) {
    const r = await exec.nodeExec(n.name, installGateCommand(pols[n.name]), undefined, 60_000)
    if (r.code !== 0 || !/hp-gate-installed/.test(r.output)) throw new Error(`could not install the maintenance gate on ${n.name}: ${r.output.slice(0, 200)}`)
  }
  // Phase 2: the key, from the address the node sees HyperProx at (detected now, never configured or hard-coded).
  const seen = await exec.nodeExec(online[0].name, 'echo "${SSH_CONNECTION%% *}"', undefined, 30_000)
  const from = seen.output.trim().split(/\s+/).pop() ?? ''
  const line = authorizedKeyLine(pub, from)   // throws unless it is an address
  for (const n of online) {
    const r = await exec.nodeExec(n.name, keyFileScript({ body: pub.split(' ')[1], line }), undefined, 60_000)
    if (r.code !== 0 || !/hp-(appended|rewritten|nothing-to-do)/.test(r.output)) throw new Error(`could not authorise the scheduler key on ${n.name}: ${r.output.slice(0, 200)}`)
  }
}

/** The confirmed host keys of every node Proxmox lists, by the address HyperProx connects to. */
async function nodeHostKeys(exec: ReturnType<typeof productionExecutor>): Promise<Record<string, string>> {
  return confirmedHomePins((await exec.clusterStatus()).nodes.map(n => n.ip).filter((a): a is string => !!a))
}

/**
 * Try the credential as a locked run uses it (its key, its sealed host keys, the node's gate) on every online node, with
 * commands that change nothing. The outcome is kept and shown: a credential that does not work must be known today, not
 * from the run that needed it. Returns the problem in words, or null.
 */
export async function proveSchedulerCredential(b: SchedulerBundle, exec: ReturnType<typeof productionExecutor> = productionExecutor()): Promise<string | null> {
  const bad: string[] = []
  try {
    await runAsScheduler(b, async () => {
      for (const n of (await exec.clusterStatus()).nodes.filter(x => x.online)) {
        try {
          const r = await exec.nodeExec(n.name, NODE_SERVICES_COMMAND, undefined, 30_000)
          if (r.code === 126 || !/active|inactive|failed/.test(r.output)) throw new Error(`its gate answered: ${r.output.trim().slice(0, 120) || `exit ${r.code}`}`)
          const c = await exec.nodeExec(n.name, CEPH_PRESENT_COMMAND, undefined, 30_000)
          if (!/HP_CEPH_(YES|NO)/.test(c.output)) throw new Error(`its gate is out of date: ${c.output.trim().slice(0, 120) || `exit ${c.code}`}`)
        } catch (e: any) { bad.push(`${n.name}: ${e?.message ?? e}`) }
      }
    })
  } catch (e: any) { bad.push(`Proxmox: ${e?.message ?? e}`) }
  const problem = bad.length ? bad.join('; ').slice(0, 600) : null
  saveProof(problem)
  return problem
}

export async function setUpSchedulerCredential(log: (m: string) => void = () => undefined): Promise<SchedulerBundle> {
  const exec = productionExecutor()
  const pve = homePve()
  const first = (await exec.clusterStatus()).nodes.find(x => x.online)
  const other = first ? await findOtherScheduler(exec, first.name, null) : null
  if (other) { const text = otherSchedulerText(other); saveProof(text); throw new Error(text) }
  const b = await provisionSchedulerCredential({
    admin: pve, host: process.env.PROXMOX_HOST ?? '', port: Number(process.env.PROXMOX_PORT ?? 8006), log, plex: plexCopy,
    authorizeKey: pub => authorizeOnNodes(exec, pub), hostKeys: () => nodeHostKeys(exec),
  })
  // Prove it works, from the scheduler context, before anyone relies on it.
  const problem = await proveSchedulerCredential(b, exec)
  if (problem) throw new Error(`the scheduler credential was made but does not work: ${problem}`)
  return b
}

let migrating = false
/** Where the lines of an unlock go: anything that did not work is a warning, never one line among the informational ones. */
export const unlockLog = (log: { info(m: string): void; warn(m: string): void }) =>
  (m: string, level?: 'warn' | 'error'): void => { if (level) log.warn(m); else log.info(m) }

/**
 * Existing installs: on an unlock, set it up once if it is on and nothing is sealed; otherwise refresh the nodes' gates, the copied
 * host keys and the Plex copy, and try the credential on every node.
 * The unlock callbacks run before the vault's Proxmox values reach the environment, so the work starts only when
 * `whenProxmoxEnvReady` says the Proxmox client is usable (or does nothing if HyperProx locks first). Never a retry loop.
 */
export function migrateOnUnlock(log: (m: string, level?: 'warn' | 'error') => void): void {
  onUnlock(() => {
    if (migrating) return
    const revoking = !runsWhileLockedSetting()
    if (revoking && !revokePending()) return
    migrating = true
    void (async () => {
      try {
        if (!(await whenProxmoxEnvReady())) return   // locked again before Proxmox was usable: nothing was done
        if (revoking) { await revokeSchedulerCredential(m => log(m)); setRevokePending(false) }
        else if (openBundle()) {
          await refreshNodePolicies(m => log(m, 'warn')).catch(e => log(`[scheduler] could not refresh the nodes' maintenance gates: ${e?.message ?? e}`, 'warn'))   // first: reaching the nodes also verifies a host key that still needs it
          await refreshSealed({ plex: plexCopy, hostKeys: () => nodeHostKeys(productionExecutor()) })
          const problem = await proveSchedulerCredential(openBundle()!)
          if (problem) log(`[scheduler] scheduled maintenance would not work while HyperProx is locked: ${problem}`, 'error')
          else log('[scheduler] checked: scheduled maintenance can reach every online node while HyperProx is locked')
        }
        else {
          await heldLoginStored()   // the first sign-in after setup: the node login reaches the vault just after the unlock
          await setUpSchedulerCredential(m => log(m))
        }
      } catch (e: any) { log(revoking ? `[scheduler] revoke is still pending: ${e?.message ?? e}` : `[scheduler] could not set up the scheduler credential: ${e?.message ?? e}`, 'warn') }
      finally { migrating = false }
    })()
  })
}

/** Remove the scheduler credential everywhere: the nodes (key line, gate, allow-list, policy, state), Proxmox (token, user, role), this host. */
export async function revokeSchedulerCredential(log: (m: string) => void = () => undefined): Promise<void> {
  const b = openBundle()
  const exec = productionExecutor()
  const pve = homePve()
  const body = b?.ssh.publicKey.split(' ')[1]
  const online = (await exec.clusterStatus()).nodes.filter(x => x.online)
  // Another HyperProx's gate, rules and user are the same files and names: they stay for it. Only what is ours goes.
  const shared = online.length ? await findOtherScheduler(exec, online[0].name, body ?? null) : null
  if (shared && !b) { forgetBundle(); forgetSealKey(); log(`[scheduler] nothing of this HyperProx's to remove; the one at ${shared} keeps its own`); return }
  for (const n of online) {
    // authorized_keys is a link into the cluster filesystem: the safe rewrite (lib/scheduler-credential/keyfile.ts) or nothing.
    if (body) {
      const k = await exec.nodeExec(n.name, keyFileScript({ body, line: null }), undefined, 60_000)
      if (k.code !== 0 || !/hp-(rewritten|nothing-to-do)/.test(k.output)) throw new Error(`could not remove the scheduler key from ${n.name}: ${k.output.slice(0, 160)}`)
    }
    if (shared) continue
    const r = await exec.nodeExec(n.name, `rm -rf ${GATE_PATH} ${GATE_PATTERNS_PATH} ${GATE_POLICY_PATH} ${GATE_STATE_DIR}; echo hp-revoked`, undefined, 60_000)
    if (r.code !== 0 || !/hp-revoked/.test(r.output)) throw new Error(`could not remove the scheduler key from ${n.name}: ${r.output.slice(0, 160)}`)
  }
  if (!shared) for (const [path, method] of [[`/access/users/${encodeURIComponent(SCHEDULER_USER)}/token/${SCHEDULER_TOKEN}`, 'DELETE'], [`/access/users/${encodeURIComponent(SCHEDULER_USER)}`, 'DELETE'], [`/access/roles/${SCHEDULER_ROLE}`, 'DELETE']] as const) {
    try { await pve.fetchStrict(path, method) } catch (e: any) { if (!/HTTP 404|does not exist|no such/i.test(String(e?.message))) throw e }
  }
  forgetBundle(); forgetSealKey()
  log(shared ? `[scheduler] this HyperProx's key was removed; the gate and the Proxmox user stay for the HyperProx at ${shared}` : '[scheduler] the scheduler credential was removed from the nodes, Proxmox and this host')
}
