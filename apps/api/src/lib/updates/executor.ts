// =============================================================================
//  HyperProx — Updates: the executor
//
//  Everything the Updates feature does to, or reads from, the cluster goes
//  through this interface. The runner, gates and inventory never import an SSH
//  or HTTP client; production binds them to proxmox-client and node-exec here,
//  and every test binds a fake. That is what lets a test fail an `apt` run on a
//  node, or keep a node from coming back, without a cluster.
// =============================================================================

import type { UpdatesPkgChange } from '@hyperprox/types'
import { livePve } from '../pve-env'
import { taskOk, waitPveTask } from '../pve-task'
import type { ProxmoxClient } from '../proxmox-client'
import { execOnNode, execInGuest, nodeCredential, nodeExec, vmScriptCommand, containerScriptCommand, type ExecResult } from '../node-exec'
import { lookup } from 'node:dns/promises'
import { currentScheduler, schedulerPlex, schedulerPlexStreams } from '../scheduler-credential'
import { runInCluster } from '../clusters/context'
import { remoteNodeAddress } from '../clusters/nodes'
import { runPluginMetrics } from '../plugin-host'
import { plexPlugin } from '../../plugins/plex'
import { CEPH_PRESENT_COMMAND, NODE_APT_REFRESH_COMMAND, parsePveAptList } from './commands'
import { ExclusionsUnknownRefusal, GuestExcludedRefusal, excludedMachineIds, guestExcluded, guestLeftAloneReason, parseTags } from '../guest-guard'
import { HARMLESS_TASKS, taskRunning, taskVmid, type RunningTask } from '../pve/tasks'
import { tunerHosts, type PlaybackSource } from './playback'
import { liveAddresses } from '../wizard-placement'
import { getSettings } from '../plugin-host'
import { parseHaRules, parseHaShutdownPolicy, sharedStorages, type HaRule } from './reboots'

export type { ExecResult }

export interface ClusterNode { name: string; online: boolean; ip?: string }
export interface ClusterStatus {
  quorate: boolean
  nodes: ClusterNode[]
  /** One node and no cluster at all (a standalone server): there is no quorum or HA to check. */
  standalone?: boolean
}

/** One row of Proxmox's /storage: the fields playback.ts reads. */
export interface StorageRow {
  storage: string; type: string; path?: string; server?: string
  /** Proxmox writes 1; a JSON client in between may have made it a string or a boolean. */
  shared?: number | string | boolean
  pool?: string; 'data-pool'?: string; monhost?: string; 'fs-name'?: string
}

/** A vzdump task as the node's task list shows it. `ok` null: still running. */
export interface BackupTask { node: string; at: number; ok: boolean | null; vmid: number | null }

export interface HaService { sid: string; node: string; state: string }
export interface HaStatus {
  services: HaService[]; maintenanceNodes: string[]
  /** HA's own services that are between two states, in words: a node's manager waiting for its lock, a master being elected. */
  settling?: string[]
}
/** What a node's HA manager (LRM) or the master (CRM) reports when all is well. Maintenance is read apart from this, and disarmed HA shows in its guests. */
const HA_WELL = new Set(['active', 'idle', 'maintenance', 'maintenance mode', 'disarm mode'])
/** What it looks like when a node's HA services are switched off. */
const HA_OFF = new Set(['old timestamp - dead?', 'unable to read lrm status'])
const LRM_WORDS: Record<string, string> = {
  wait_for_agent_lock: 'is waiting for its lock', lost_agent_lock: 'has lost its lock', startup: 'is starting', 'restart mode': 'is restarting',
  'old timestamp - dead?': 'does not answer', 'unable to read lrm status': 'cannot be read', 'detected time drift!': 'has a clock that differs',
}
/**
 * HA's own services that are not settled, from the status rows of Proxmox's HA (pve-ha-manager, API2/HA/Status.pm): anything
 * not known to be well counts. Only while HA looks after a running guest, and a node without one may have its HA services
 * switched off: many people do that, and it says nothing about the guests elsewhere.
 */
export function haSettling(rows: { type?: string; node?: string; status?: string }[], services: HaService[]): string[] {
  const busy = new Set(services.filter(s => !['stopped', 'disabled', 'ignored'].includes(s.state)).map(s => s.node))
  if (!busy.size) return []
  // "<node> (<status>, <watchdog>, <time>)"
  const said = (r: { status?: string }) => (/\(([^,)]*)/.exec(r.status ?? '')?.[1] ?? r.status ?? '').trim()
  const lrm = rows.filter(r => r.type === 'lrm')
  return [
    ...lrm.filter(r => !HA_WELL.has(said(r)) && (busy.has(r.node ?? '') || !HA_OFF.has(said(r)))).map(r => `${r.node}'s HA manager ${LRM_WORDS[said(r)] ?? `reports "${said(r)}"`}`),
    ...[...busy].filter(n => !lrm.some(r => r.node === n)).map(n => `nothing is known of ${n}'s HA manager`),
    ...rows.filter(r => r.type === 'master' && !HA_WELL.has(said(r))).map(r => (said(r) === 'old timestamp - dead?' ? 'no HA master elected yet' : `the HA master reports "${said(r)}"`)),
  ]
}

export interface CephHealth {
  status:     string                     // HEALTH_OK | HEALTH_WARN | HEALTH_ERR
  checks:     string[]                   // health codes currently raised
  numOsds:    number
  numUpOsds:  number
  numInOsds:  number
  /** PG states and counts, e.g. { 'active+clean': 411, 'active+clean+scrubbing': 1 } */
  pgStates:   Record<string, number>
}

export interface GuestRef { vmid: number; type: 'lxc' | 'qemu'; node: string; name: string }
export interface GuestListing extends GuestRef {
  running: boolean; template: boolean
  /** Proxmox's own word: running, stopped, or anything else (unknown: it has not heard from the node). */
  status: string
  /** Proxmox tags, lower-case. `hyperprox-ignore` keeps HyperProx out of the guest. */
  tags?: string[]
}

export type LineSink = (line: string) => void

export interface UpdatesExecutor {
  // -- reads ------------------------------------------------------------------
  clusterStatus(): Promise<ClusterStatus>
  haStatus(): Promise<HaStatus>
  /** HA resource ids, e.g. "ct:101", "vm:102". */
  haResources(): Promise<string[]>
  /**
   * Whether this cluster runs Ceph at all, from /etc/pve/ceph.conf. Asked once
   * per job, explicitly, so that a failed health read can never be mistaken for
   * "no Ceph here".
   */
  cephPresent(): Promise<boolean>
  /** Throws when health cannot be read. Only meaningful when cephPresent() is true. */
  cephHealth(): Promise<CephHealth>
  listGuests(): Promise<GuestListing[]>
  guestConfig(guest: GuestRef): Promise<Record<string, any>>
  nodeAptPending(node: string): Promise<UpdatesPkgChange[]>
  /** Active Plex streams, or null when no Plex source is configured. Throws when the source does not answer. */
  plexStreams(): Promise<number | null>
  /** Recent vzdump tasks on every online node, newest first. Optional: without it no backup is reported. */
  backupTasks?(): Promise<BackupTask[]>
  /** What Proxmox is doing now on every online node, consoles left out. Throws when one node's list cannot be read. */
  runningTasks(): Promise<RunningTask[]>
  /** HA rules (/cluster/ha/rules). Optional: without it no guest is held to a node by a rule. Throws when unreadable. */
  haRules?(): Promise<HaRule[]>
  /** datacenter.cfg's HA shutdown policy (freeze, failover, conditional, migrate). Throws when unreadable. */
  haShutdownPolicy?(): Promise<string>
  /** Which storages every node reaches, by storage id (/storage). Throws when unreadable. */
  sharedStorages?(): Promise<Map<string, boolean>>
  /** Where Plex runs and what its live TV is read from (playback.ts). Absent or throwing: every restart waits for viewers. */
  playbackSource?(): Promise<PlaybackSource>
  /** /storage as Proxmox answers it. Throws when unreadable. */
  storageRows?(): Promise<StorageRow[]>
  /** The IPv4 addresses a running guest reports. Throws when it does not answer. */
  guestAddresses?(guest: GuestRef): Promise<string[]>
  /** A host name's IPv4 address, or null. */
  resolveHost?(host: string): Promise<string | null>

  // -- actions --------------------------------------------------------------------
  /** `apt update` on a node, through the Proxmox API, waiting for the task. */
  nodeAptRefresh(node: string): Promise<void>
  nodeExec(node: string, command: string, onLine?: LineSink, timeoutMs?: number): Promise<ExecResult>
  guestExec(guest: GuestRef, script: string, onLine?: LineSink, timeoutMs?: number): Promise<ExecResult>
  /**
   * Remote access's "never look inside" list (machine ids, lxc-101), home only; throws when it cannot be read. Absent:
   * no such list applies (a remote cluster). guestExec refuses a guest on it by itself as well.
   */
  lookInsideExclusions?(): Promise<string[]>
  snapshot(guest: GuestRef, name: string): Promise<void>
  listSnapshots(guest: GuestRef): Promise<{ name: string; snaptime?: number }[]>
  deleteSnapshot(guest: GuestRef, name: string): Promise<void>
  /** Roll back to a snapshot and start the guest again. Only on a person's request (see runner.rollbackGuest). */
  rollbackSnapshot(guest: GuestRef, name: string): Promise<void>
  /** True when this executor cannot snapshot (a locked run's token has no VM.Snapshot): the run skips the step, saying why. */
  noSnapshots?(): boolean
  /**
   * True for a run on the scheduler's own credential (it started while HyperProx was locked): the nodes' gate lets it do the
   * fixed maintenance commands only. The runner leaves the rest out and says so, instead of being refused half-way.
   */
  gated?(): boolean
  /** Seconds each node has been up (/nodes), for the gate's wait between two reboots. Throws when unreadable. */
  nodeUptimes?(): Promise<Record<string, number>>

  // -- time, so tests do not wait ----------------------------------------------------
  now(): number
  sleep(ms: number): Promise<void>
}

// =============================================================================
//  Production binding
// =============================================================================

function lineSplitter(sink?: LineSink): ((chunk: string) => void) | undefined {
  if (!sink) return undefined
  let buf = ''
  return (chunk: string) => {
    buf += chunk.replace(/\r/g, '\n')
    const parts = buf.split('\n')
    buf = parts.pop() ?? ''
    for (const p of parts) if (p.trim()) sink(p)
  }
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/** Every read below fails on an error answer: a gate that cannot read must not pass. */
function mustArray<T = any>(v: unknown, what: string): T[] {
  if (!Array.isArray(v)) throw new Error(`Proxmox returned no ${what}`)
  return v as T[]
}

function mustObject(v: unknown, what: string): Record<string, any> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`Proxmox returned no ${what}`)
  return v as Record<string, any>
}

async function waitForTask(pve: ProxmoxClient, node: string, upid: string, timeoutMs: number): Promise<void> {
  await waitPveTask(async () => mustObject(await pve.fetchStrict<unknown>(`/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/status`), 'task status'), {
    timeoutMs, sleep,
    failed: exit => new Error(`task ${upid} ended: ${exit}`),
    late: () => new Error(`task ${upid} did not finish within ${Math.round(timeoutMs / 1000)}s`),
  })
}

export interface ExecutorOptions {
  /**
   * A remote cluster: nodes are reached on the address saved for them (never the one the node reports), only
   * over a login whose host key an admin confirmed (requirePin), and every script passes the script guard
   * (node-exec does that for any remote context). No Plex wait: the home Plex says nothing about a remote.
   */
  remote?: boolean
  /** Home: Remote access's "never look inside" list. Default lib/guest-guard.ts excludedMachineIds (fails closed). */
  exclusions?: () => Promise<string[]>
  /** Home: a guest's live Proxmox tags (null: not on the cluster). Default: /cluster/resources, reused for 5 s. */
  guestTags?: () => Promise<string[] | null>
}

/**
 * The address Proxmox records for a home node, never its name: a name would be looked up in DNS, and the host-key
 * pin is kept by address, so a lookup answered by someone else must not decide where the login goes.
 */
export function homeNodeAddress(ips: Record<string, string>, node: string): string {
  const ip = ips[node]
  if (!ip) throw new Error(`Proxmox lists no address for node ${node}, so HyperProx will not connect to it by name.`)
  return ip
}

export function productionExecutor(pve: ProxmoxClient = livePve(), opts: ExecutorOptions = {}): UpdatesExecutor {
  let ips: Record<string, string> = {}
  const remote = !!opts.remote

  async function hostFor(node: string): Promise<string> {
    if (remote) {
      const a = remoteNodeAddress(node)
      if (!a) throw new Error(`No address is saved for node ${node} on this server. Add it under Edit server, Nodes and logins.`)
      return a
    }
    if (!ips[node]) await exec.clusterStatus()
    return homeNodeAddress(ips, node)
  }

  const noLoginFor = (node: string) => new Error(remote
    ? `No saved login for node ${node} on this server. Add one under Edit server, Nodes and logins.`
    : `No saved login for node ${node}. Add one under Settings → Setup checklist (Add node login) before running updates.`)

  async function credFor(node: string) {
    const cred = await nodeCredential(node)
    if (!cred) throw noLoginFor(node)
    return cred
  }

  // Remote only: the pinned login's own port, and a host key an admin confirmed. Home is unchanged.
  const pin = (cred: { port?: number }) => (remote ? { requirePin: true, port: Number(cred.port) || 22 } : {})

  const exec: UpdatesExecutor = {
    async clusterStatus() {
      const rows = mustArray(await pve.fetchStrict<any[]>('/cluster/status'), 'cluster status')
      const cluster = rows.find(r => r.type === 'cluster')
      const nodes = rows.filter(r => r.type === 'node').map(r => ({ name: String(r.name), online: r.online === 1, ip: r.ip }))
      if (!nodes.length) throw new Error('Proxmox cluster status lists no nodes')
      ips = Object.fromEntries(nodes.filter(n => n.ip).map(n => [n.name, n.ip as string]))
      // A single-node install has no cluster row and is quorate by definition.
      const standalone = !cluster && nodes.length === 1
      return standalone ? { quorate: true, nodes, standalone } : { quorate: cluster ? cluster.quorate === 1 : nodes.length === 1, nodes }
    },

    async haStatus() {
      const rows = mustArray(await pve.fetchStrict<any[]>('/cluster/ha/status/current'), 'HA status')
      const services = rows.filter(r => r.type === 'service').map(r => ({ sid: String(r.sid), node: String(r.node), state: String(r.state ?? r.crm_state ?? '') }))
      return {
        services, settling: haSettling(rows, services),
        maintenanceNodes: rows.filter(r => r.type === 'lrm' && /maintenance/i.test(String(r.status))).map(r => String(r.node)),
      }
    },

    async haRules() {
      return parseHaRules(mustArray(await pve.fetchStrict<any[]>('/cluster/ha/rules'), 'HA rules'))
    },

    async haShutdownPolicy() {
      return parseHaShutdownPolicy(mustObject(await pve.fetchStrict<any>('/cluster/options'), 'cluster options').ha)
    },

    async playbackSource() {
      if (remote) throw new Error('playback is not looked at on a remote cluster')
      const sealed = schedulerPlex()
      const s = sealed === undefined ? await getSettings('plex') : null
      const url = (sealed ? sealed.url : s?.plex_url ?? '').replace(/\/+$/, ''), token = sealed ? sealed.token : s?.plex_token
      if (!url || !token) throw new Error('the Plex plug-in has no Plex address and token, so where Plex runs is not known')
      const r = await fetch(`${url}/livetv/dvrs`, { headers: { 'X-Plex-Token': token, Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
        .catch(() => { throw new Error('Plex did not answer when asked for its live-TV tuners') })
      if (r.status === 404) return { url, liveTv: [] }
      if (!r.ok) throw new Error(`Plex answered HTTP ${r.status} when asked for its live-TV tuners`)
      return { url, liveTv: tunerHosts(await r.json()) }
    },

    async storageRows() { return mustArray<StorageRow>(await pve.fetchStrict<unknown>('/storage'), 'storage list') },

    async guestAddresses(g) {
      const base = `/nodes/${encodeURIComponent(g.node)}/${g.type}/${g.vmid}`
      return liveAddresses(await pve.fetchStrict<unknown>(g.type === 'lxc' ? `${base}/interfaces` : `${base}/agent/network-get-interfaces`, 'GET', undefined, 8000))
    },

    async resolveHost(host) { return (await lookup(host, { family: 4 }).catch(() => null))?.address ?? null },

    async sharedStorages() {
      return sharedStorages(mustArray(await pve.fetchStrict<any[]>('/storage'), 'storage list'))
    },

    async haResources() {
      return mustArray(await pve.fetchStrict<any[]>('/cluster/ha/resources'), 'HA resource list').map(r => String(r.sid))
    },

    async cephPresent() {
      const s = await exec.clusterStatus()
      const node = s.nodes.filter(n => n.online).map(n => n.name).sort()[0]
      if (!node) throw new Error('no online node to ask whether Ceph is configured')
      // /etc/pve is the cluster filesystem, so any node answers for all of them.
      const r = await exec.nodeExec(node, CEPH_PRESENT_COMMAND, undefined, 30_000)
      if (/HP_CEPH_YES/.test(r.output)) return true
      if (/HP_CEPH_NO/.test(r.output)) return false
      throw new Error(`could not tell whether Ceph is configured: ${r.output.slice(0, 200)}`)
    },

    async cephHealth() {
      const s = mustObject(await pve.fetchStrict<any>('/cluster/ceph/status'), 'Ceph status')
      if (!s.health?.status) throw new Error('Proxmox returned Ceph status without health')
      const pgStates: Record<string, number> = {}
      for (const r of s.pgmap?.pgs_by_state ?? []) pgStates[String(r.state_name)] = Number(r.count)
      return {
        status:    String(s.health.status),
        checks:    Object.keys(s.health.checks ?? {}),
        numOsds:   Number(s.osdmap?.num_osds ?? 0),
        numUpOsds: Number(s.osdmap?.num_up_osds ?? 0),
        numInOsds: Number(s.osdmap?.num_in_osds ?? 0),
        pgStates,
      }
    },

    async listGuests() {
      return mustArray(await pve.fetchStrict<any[]>('/cluster/resources?type=vm'), 'guest list')
        .filter((r: any) => r.type === 'lxc' || r.type === 'qemu')
        .map((r: any) => ({
          vmid: Number(r.vmid), type: r.type, node: String(r.node), name: String(r.name ?? ''),
          running: r.status === 'running', status: String(r.status ?? 'unknown'), template: r.template === 1,
          tags: parseTags(r.tags),
        }))
    },

    async guestConfig(g) {
      return mustObject(await pve.fetchStrict<any>(`/nodes/${encodeURIComponent(g.node)}/${g.type}/${g.vmid}/config`), `config for ${g.vmid}`)
    },

    async nodeAptPending(node) {
      // GET lists what the node's last `apt update` already knows; it changes nothing.
      return parsePveAptList(mustArray(await pve.fetchStrict<any[]>(`/nodes/${encodeURIComponent(node)}/apt/update`), `pending list for ${node}`))
    },

    async runningTasks() {
      const out: RunningTask[] = []
      for (const n of (await exec.clusterStatus()).nodes.filter(x => x.online)) {
        const rows = await pve.fetchStrict<Array<Record<string, unknown>>>(`/nodes/${encodeURIComponent(n.name)}/tasks?source=active&limit=1000`).catch(e => { throw new Error(`${n.name}: ${e?.message ?? e}`) })
        for (const t of mustArray(rows, `task list for ${n.name}`)) {
          if (taskRunning(t) && !HARMLESS_TASKS.includes(t.type)) out.push({ node: n.name, type: String(t.type), vmid: taskVmid(t.id), since: Number(t.starttime) * 1000 })
        }
      }
      return out
    },

    async backupTasks() {
      const s = await exec.clusterStatus()
      const out: BackupTask[] = []
      for (const n of s.nodes.filter(x => x.online)) {
        const rows = await pve.fetchStrict<any[]>(`/nodes/${encodeURIComponent(n.name)}/tasks?typefilter=vzdump&limit=20&source=all`).catch(() => [])
        for (const t of Array.isArray(rows) ? rows : []) {
          const at = Number(t.starttime) * 1000
          if (!Number.isFinite(at)) continue
          out.push({ node: n.name, at, ok: taskRunning(t) ? null : taskOk(t.status), vmid: taskVmid(t.id) })
        }
      }
      return out.sort((a, b) => b.at - a.at)
    },

    async plexStreams() {
      if (remote) return null
      const sealed = await schedulerPlexStreams()   // a scheduled job while locked reads the sealed copy
      if (sealed !== undefined) return sealed
      try {
        const rows = await runPluginMetrics(plexPlugin)
        const all = rows.find(r => r.name === 'plex_streams' && r.labels?.decision === 'all')
        if (!all) throw new Error('the Plex plug-in reported no stream count')
        return all.value
      } catch (e: any) {
        if (/Not configured yet/.test(String(e?.message))) return null
        throw e
      }
    },

    async nodeAptRefresh(node) {
      if (currentScheduler()) {   // the scheduler's token cannot modify nodes: the gate runs apt-get update instead
        const r = await exec.nodeExec(node, NODE_APT_REFRESH_COMMAND, undefined, 10 * 60_000)
        if (r.code !== 0) throw new Error(`apt update on ${node} failed: ${r.output.slice(-200)}`)
        return
      }
      const upid = await pve.fetchStrict<string>(`/nodes/${encodeURIComponent(node)}/apt/update`, 'POST')
      if (typeof upid !== 'string' || !upid.startsWith('UPID:')) throw new Error(`apt update on ${node} was not started`)
      await waitForTask(pve, node, upid, 10 * 60_000)
    },

    async nodeExec(node, command, onLine, timeoutMs) {
      return nodeExec(node, command, {
        host: hostFor, noLogin: noLoginFor, timeoutMs, onData: lineSplitter(onLine),
        // The login's own port: a remote's, or the one sealed with the scheduler's key. Home otherwise: 22, as before.
        ...(remote ? { requirePin: true, port: (cred: { port?: number }) => Number(cred.port) || 22 } : currentScheduler() ? { port: (cred: { port?: number }) => Number(cred.port) || 22 } : {}),
      })
    },

    async guestExec(g, script, onLine, timeoutMs) {
      // Home: a guest tagged hyperprox-ignore (read live from Proxmox) or on Remote access's "never look inside"
      // list is never entered, whichever feature asked (certificate deploy and plug-in app steps come only here).
      // Either unreadable: none is entered.
      if (!remote) {
        const why = await guestLeftAloneReason(pve, () => pve.fetchStrict<any[]>('/cluster/resources?type=vm'), { kind: g.type, vmid: g.vmid },
          { exclusions: opts.exclusions, guestTags: opts.guestTags })
        if (why) throw new GuestExcludedRefusal(g.name || String(g.vmid), why)
      }
      // A locked run: the scheduler key's gate on the node runs only known guest scripts for a guest the policy does not exclude
      // (lib/scheduler-credential/gate.ts), so the script goes straight to the guest on stdin, not through a staged file.
      if (currentScheduler() && !remote) {
        const h = await hostFor(g.node), c = await credFor(g.node)
        if (g.type === 'lxc') return execOnNode({ host: h, cred: c, port: Number(c.port) || 22, command: `pct exec ${g.vmid} -- bash -s`, input: script, timeoutMs, onData: lineSplitter(onLine) })
        const secs = Math.ceil((timeoutMs ?? 30 * 60_000) / 1000)
        const r = await execOnNode({ host: h, cred: c, port: Number(c.port) || 22, timeoutMs: (secs + 30) * 1000, command: `qm guest exec ${g.vmid} --timeout ${secs} --pass-stdin 1 -- bash`, input: script })
        if (r.code !== 0) return r
        try { const j = JSON.parse(r.output); const output = `${j['out-data'] ?? ''}${j['err-data'] ?? ''}`; lineSplitter(onLine)?.(output + '\n'); return { code: j.exited ? Number(j.exitcode ?? 0) : -1, output, timedOut: !j.exited } }
        catch { return { code: -1, output: r.output, timedOut: false } }
      }
      const host = await hostFor(g.node)
      const cred = await credFor(g.node)
      if (g.type === 'lxc') {
        if (remote) return execOnNode({ host, cred, command: containerScriptCommand(g.vmid), input: script, timeoutMs, onData: lineSplitter(onLine), ...pin(cred) })
        return execInGuest({ host, cred, vmid: g.vmid, script, timeoutMs, onData: lineSplitter(onLine) })
      }
      // VMs through the QEMU guest agent. The script goes on stdin, never on a command line: no quoting layer
      // can mangle it, and a certificate deploy's private key is not left in any process list.
      const secs = Math.ceil((timeoutMs ?? 30 * 60_000) / 1000)
      const r = await execOnNode({
        host, cred, timeoutMs: (secs + 30) * 1000,
        command: vmScriptCommand(g.vmid, secs), input: script, ...pin(cred),
      })
      if (r.code !== 0) return r
      try {
        const j = JSON.parse(r.output)
        const output = `${j['out-data'] ?? ''}${j['err-data'] ?? ''}`
        lineSplitter(onLine)?.(output + '\n')
        return { code: j.exited ? Number(j.exitcode ?? 0) : -1, output, timedOut: !j.exited }
      } catch {
        return { code: -1, output: r.output, timedOut: false }
      }
    },

    noSnapshots: () => !!currentScheduler(),
    gated: () => !!currentScheduler(),

    async nodeUptimes() {
      const rows = mustArray(await pve.fetchStrict<any[]>('/nodes'), 'node list')
      return Object.fromEntries(rows.filter(r => Number.isFinite(Number(r.uptime ?? NaN))).map(r => [String(r.node), Number(r.uptime)]))
    },

    async snapshot(g, name) {
      const upid = await pve.fetchStrict<string>(`/nodes/${encodeURIComponent(g.node)}/${g.type}/${g.vmid}/snapshot`, 'POST',
        new URLSearchParams({ snapname: name, description: 'Taken by HyperProx before updating' }).toString(), 60_000)
      if (typeof upid !== 'string' || !upid.startsWith('UPID:')) throw new Error('Proxmox refused the snapshot')
      await waitForTask(pve, g.node, upid, 10 * 60_000)
    },

    async listSnapshots(g) {
      return mustArray(await pve.fetchStrict<any[]>(`/nodes/${encodeURIComponent(g.node)}/${g.type}/${g.vmid}/snapshot`), `snapshots of ${g.vmid}`)
        .filter((x: any) => x.name && x.name !== 'current')
        .map((x: any) => ({ name: String(x.name), snaptime: x.snaptime ? Number(x.snaptime) : undefined }))
    },

    async deleteSnapshot(g, name) {
      const upid = await pve.fetchStrict<string>(`/nodes/${encodeURIComponent(g.node)}/${g.type}/${g.vmid}/snapshot/${encodeURIComponent(name)}`, 'DELETE', undefined, 60_000)
      if (typeof upid === 'string' && upid.startsWith('UPID:')) await waitForTask(pve, g.node, upid, 10 * 60_000)
    },

    async rollbackSnapshot(g, name) {
      const upid = await pve.fetchStrict<string>(`/nodes/${encodeURIComponent(g.node)}/${g.type}/${g.vmid}/snapshot/${encodeURIComponent(name)}/rollback`, 'POST',
        new URLSearchParams({ start: '1' }).toString(), 60_000)
      if (typeof upid !== 'string' || !upid.startsWith('UPID:')) throw new Error('Proxmox refused the rollback')
      await waitForTask(pve, g.node, upid, 15 * 60_000)
    },

    now: () => Date.now(),
    sleep,
  }
  if (!remote) exec.lookInsideExclusions = () => (opts.exclusions ?? excludedMachineIds)()
  return exec
}

const EXECUTOR_METHODS: (keyof UpdatesExecutor)[] = [
  'clusterStatus', 'haStatus', 'haResources', 'cephPresent', 'cephHealth', 'listGuests', 'guestConfig', 'nodeAptPending',
  'plexStreams', 'backupTasks', 'runningTasks', 'nodeAptRefresh', 'nodeExec', 'guestExec', 'snapshot', 'listSnapshots', 'deleteSnapshot',
  'rollbackSnapshot', 'noSnapshots', 'gated', 'nodeUptimes', 'now', 'sleep', 'lookInsideExclusions', 'haRules', 'haShutdownPolicy', 'sharedStorages',
  'playbackSource', 'storageRows', 'guestAddresses', 'resolveHost',
]

/**
 * Every call of `exec` runs as if a request for cluster `id` had arrived: the Proxmox client, node logins and
 * node addresses it reaches are that cluster's, whatever context the caller (a background job, the scheduler,
 * the daily check) happens to be in. Time stays the caller's.
 */
export function clusterBound(id: string, exec: UpdatesExecutor): UpdatesExecutor {
  const out: any = {}
  for (const key of EXECUTOR_METHODS) {
    const v = (exec as any)[key]
    if (typeof v !== 'function') continue
    out[key] = key === 'now' || key === 'sleep' ? v.bind(exec) : (...args: any[]) => runInCluster(id, () => v.apply(exec, args))
  }
  return out as UpdatesExecutor
}

/** The production executor for a remote cluster, bound to it. */
export function remoteExecutor(id: string): UpdatesExecutor {
  return clusterBound(id, productionExecutor(livePve(), { remote: true }))
}
