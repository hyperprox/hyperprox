// =============================================================================
//  HyperProx — Updates: one service per cluster
//
//  Each cluster (home, and every remote) gets its own executor, policy, runner and inventory cache, created on
//  first use and kept by cluster id — never by node name, since a remote node may share a name with a home node.
//  The routes pick the service for the cluster the request is about (lib/clusters/context.ts), so a plan read for
//  one cluster is never applied to another: its jobs live in that cluster's view of the store (cluster-store.ts).
//
//  Home is built exactly as before: the same executor, the policy file's top level, the scheduler. A remote's
//  executor is bound to that cluster (lib/updates/executor.ts remoteExecutor: its pinned API client, its saved
//  node addresses, node logins only with a confirmed host key, every script through the script guard) and its
//  policy is its own section of the file, or the built-in remote defaults.
// =============================================================================

import type { LocalIdentity } from '../remote/self'
import type { UpdatesClusterRef, UpdatesInventory, UpdatesWsPayload } from '@hyperprox/types'
import { clusterBound, productionExecutor, remoteExecutor, type UpdatesExecutor } from './executor'
import { policyForCluster, type PolicyLoad } from './policy'
import { readInventory } from './inventory'
import { UpdatesRunner, type RunnerTiming } from './runner'
import { ScopedStore } from './cluster-store'
import type { JobRecord, UpdatesStore } from './store'
import type { AppEnv } from './apps'
import type { NotifyEventInput } from '../notify/types'
import { HOME_ID, clusterRow } from '../clusters/registry'
import { connectionKey } from '../pve-env'
import type { GuardContext } from './targets'
import type { AptCacheHook } from './apt-cache'
import { FileInventorySnapshots, type InventorySnapshots } from './inventory-snapshot'

export interface ClusterUpdates {
  ref:        UpdatesClusterRef
  remote:     boolean
  exec:       UpdatesExecutor
  store:      ScopedStore
  runner:     UpdatesRunner
  loadPolicy: () => PolicyLoad
  /** The inventory, read once and shared by the page's inventory and plan requests; per cluster. */
  /** `discover`: also look for compose projects in every guest (a person asked), not only where the policy turns docker on. */
  /** `join`: while a read is under way, wait for that one instead of returning the old copy (a page asking again after a 202). */
  inventory(refresh: boolean, discover?: boolean, join?: boolean): Promise<UpdatesInventory>
  /** The last inventory read, without reading anything (null before the first read). */
  cached(): UpdatesInventory | null
  /** Replace the rows of the machines a read covered (the daily check, a run's re-read), pushing each to the page. */
  merge(part: UpdatesInventory): void
}

export interface UpdatesServicesDeps {
  /** The shared job store (one lock for all clusters). */
  store:       UpdatesStore
  /** Home's executor. Default: the production one, bound to the home cluster. */
  exec?:       UpdatesExecutor
  /** A remote's executor. Default: remoteExecutor(id). */
  remoteExec?: (id: string) => UpdatesExecutor
  /** The policy file (its top level is home's). */
  loadPolicy:  () => PolicyLoad
  /** This machine's network cards and addresses (tests). */
  local?:      LocalIdentity
  timing?:     Partial<RunnerTiming>
  apps?:       AppEnv
  publish?:    (e: NotifyEventInput) => Promise<void>
  emit?:       (payload: UpdatesWsPayload) => void
  log?:        (msg: string) => void
  /** How HyperProx reaches a remote now (lib/pve-env.ts connectionKey). */
  connection?: (id: string) => string
  /** What the plug-ins say about home guests (lib/updates/guards.ts). Default: read live. */
  guards?:     () => Promise<GuardContext>
  /** The package cache step before apt (lib/updates/apt-cache.ts), for every cluster; its setting is per cluster. */
  aptCache?:   AptCacheHook
  /** Where the last inventory read is kept between restarts. Default: a file in data/ (none under a test executor). */
  snapshots?:  InventorySnapshots | null
  /** Any cluster's runner finished a job (the daily check looks again). */
  onJobFinished?: (job: JobRecord, clusterId: string) => void
  onJobPaused?: (job: JobRecord, clusterId: string) => void
  /** Whether HyperProx is unlocked, and when the idle lock is due: a run waits for a sign-in instead of failing. */
  isUnlocked?: () => boolean
  lockOutlook?: () => { at: number | null; idleMs: number }
  /** Whether scheduled maintenance can run while HyperProx is locked. */
  runsWhileLocked?: () => boolean
  /** Why the person who started a run may not have it carried on any more, or null. */
  startedByChanged?: (email: string, sinceMs: number) => Promise<string | null>
}

/** The cluster as the registry names it now (a rename shows up without a restart). */
function liveRef(id: string): UpdatesClusterRef {
  const fallback = { id, name: id === HOME_ID ? 'Home cluster' : id, kind: (id === HOME_ID ? 'home' : 'remote') as 'home' | 'remote' }
  return {
    id,
    get name() { return clusterRow(id)?.name ?? fallback.name },
    get kind() { return (clusterRow(id)?.kind ?? fallback.kind) as 'home' | 'remote' },
  } as UpdatesClusterRef
}

export class UpdatesServices {
  private byId = new Map<string, ClusterUpdates>()

  constructor(private deps: UpdatesServicesDeps) {}

  /** The service for a cluster, made on first use. Throws for a cluster the registry does not know. */
  get(id: string): ClusterUpdates {
    const hit = this.byId.get(id)
    if (hit) return hit
    const row = clusterRow(id)
    if (!row) throw new Error(`No such cluster: ${id}`)
    const svc = this.make(id, row.kind === 'remote')
    this.byId.set(id, svc)
    return svc
  }

  /** Services already made, home first. */
  made(): ClusterUpdates[] {
    return [...this.byId.values()].sort((a, b) => (a.ref.id === HOME_ID ? -1 : b.ref.id === HOME_ID ? 1 : 0))
  }

  /** Drop a removed cluster's service. */
  forget(id: string): void { if (id !== HOME_ID) this.byId.delete(id) }

  private make(id: string, remote: boolean): ClusterUpdates {
    const d = this.deps
    const ref = liveRef(id)
    const exec = remote
      ? (d.remoteExec ?? remoteExecutor)(id)
      : (d.exec ?? clusterBound(HOME_ID, productionExecutor()))
    const loadPolicy = remote ? () => policyForCluster(d.loadPolicy(), ref) : d.loadPolicy
    const connection = remote ? () => (d.connection ?? connectionKey)(id) : undefined
    const store = new ScopedStore(d.store, { cluster: ref, connection, nameOf: x => clusterRow(x)?.name ?? null })
    const snapshots = d.snapshots === undefined ? (d.exec || d.remoteExec ? null : new FileInventorySnapshots()) : d.snapshots
    let cached: UpdatesInventory | null = null
    let reading: Promise<UpdatesInventory> | null = null
    // The copy in `cached` came from disk after a restart: one background read follows, whatever asks first.
    let fromDisk = false
    const ensure = (): UpdatesInventory | null => {
      if (!cached && snapshots) { const sv = snapshots.load(ref.id); if (sv) { cached = { ...sv, cluster: { ...ref } }; fromDisk = true } }
      return cached
    }
    const keep = (inv: UpdatesInventory): UpdatesInventory => {
      cached = { ...inv, cluster: { ...ref } }; fromDisk = false
      snapshots?.save(ref.id, cached)
      d.emit?.({ kind: 'inventory', cluster: ref.id, inventory: cached })
      return cached
    }
    // The one copy of what every machine has pending. A read of some machines (a guest a run just finished, what a run
    // touched, what the daily check read) replaces only their rows, and each is pushed to the page as it lands.
    const merge = (part: UpdatesInventory): void => {
      if (!ensure() || !cached) return
      const nodes = new Map(cached.nodes.map(n => [n.node, n]))
      const guests = new Map(cached.guests.map(g => [g.vmid, g]))
      for (const n of part.nodes) nodes.set(n.node, n)
      for (const g of part.guests) guests.set(g.vmid, g)
      cached = {
        ...cached, refreshedAt: part.refreshedAt, ...(part.notice !== undefined ? { notice: part.notice } : {}),
        nodes: [...nodes.values()].sort((a, b) => a.node.localeCompare(b.node)),
        guests: [...guests.values()].sort((a, b) => a.vmid - b.vmid),
      }
      fromDisk = false
      snapshots?.save(ref.id, cached)
      for (const n of part.nodes) d.emit?.({ kind: 'machine', cluster: ref.id, node: n, refreshedAt: part.refreshedAt })
      for (const g of part.guests) d.emit?.({ kind: 'machine', cluster: ref.id, guest: g, refreshedAt: part.refreshedAt })
    }
    const runner = new UpdatesRunner({
      store, exec, loadPolicy,
      emit: d.emit,
      onInventory: r => { keep(r.inventory) },
      cachedInventory: ensure,
      onMachines: merge,
      log: d.log,
      local: d.local,
      timing: d.timing,
      apps: remote ? undefined : d.apps,
      publish: d.publish,
      cluster: ref,
      remote,
      checkJob: store.checkJob,
      guards: remote ? undefined : d.guards,
      aptCache: d.aptCache,
      onJobFinished: job => d.onJobFinished?.(job, ref.id), onJobPaused: job => d.onJobPaused?.(job, ref.id),
      isUnlocked: d.isUnlocked, lockOutlook: d.lockOutlook, runsWhileLocked: d.runsWhileLocked, startedByChanged: d.startedByChanged,
      // The compose projects running in each guest are found too, so each can be chosen on its own: home and remote
      // alike, through that cluster's executor (a remote's: its pinned logins and the script guard). Only where the
      // policy turns docker on, unless a person asks; `docker: none`, exclusions and hyperprox-ignore always win.
      discoverCompose: true,
    })
    const svc: ClusterUpdates = {
      ref, remote, exec, store, runner, loadPolicy,
      cached: ensure, merge,
      async inventory(refresh: boolean, discover = false, join = false) {
        if (!cached && snapshots) {
          const s = snapshots.load(ref.id)
          if (s) { cached = { ...s, cluster: { ...ref } }; fromDisk = true }
        }
        if (cached && fromDisk && !reading) {
          // A read from before the restart is shown at once; a new one is made behind it (never while a job is active).
          fromDisk = false
          void store.activeJob().then(job => {
            if (job || reading) return
            reading = readInventory(exec, loadPolicy().policy, { rebootPending: runner.rebootPending, apps: remote ? undefined : d.apps, ...runner.inventoryOptions() })
              .then(r => keep(r.inventory)).finally(() => { reading = null })
            reading.catch(() => undefined)
          }).catch(() => undefined)
        }
        if (cached && !refresh && !discover && !(join && reading)) return cached
        // While a job is active the runner keeps the cache current; a page refresh must not send a second round
        // of reads into guests mid-upgrade.
        if (cached && !reading && await store.activeJob()) return cached
        if (!reading) {
          reading = readInventory(exec, loadPolicy().policy, {
            rebootPending: runner.rebootPending,
            apps: remote ? undefined : d.apps, ...runner.inventoryOptions(),
            ...(discover ? { discoverCompose: 'all' as const } : {}),
            // A locked run cannot look at Docker and the apps: what was read last is kept beside the fresh packages.
            ...(exec.gated?.() && cached ? { reuse: { inv: cached, maxAgeMs: 0 } } : {}),
          })
            .then(r => keep(r.inventory))
            .finally(() => { reading = null })
        }
        return reading
      },
    }
    return svc
  }
}
