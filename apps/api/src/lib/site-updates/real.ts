// The production connections for website updates: the node login, Proxmox's snapshots, the site's public address.
import { realRun, siteProbe } from '../../routes/sites'
import { productionExecutor, type GuestRef } from '../updates/executor'
import { lxcSnapshotCapable } from '../updates/inventory'
import { isUnlocked } from '../vault/state'
import { listSites, getSite, type SiteRecord } from '../sites'
import { realBegin, realBusy, wizardKv, type ServiceDeps } from './service'
import type { RunRecord } from './run'

const ref = (s: SiteRecord): GuestRef => ({ vmid: s.vmid, type: 'lxc', node: s.node, name: s.name })

let deps: ServiceDeps | null = null
export function realServiceDeps(log: (m: string) => void = () => {}): ServiceDeps {
  if (deps) return deps
  const exec = productionExecutor()
  const store = wizardKv()
  deps = {
    run: realRun, probe: siteProbe, store, log, unlocked: isUnlocked,
    sites: listSites, site: getSite,
    snapshotCapable: async s => { try { return lxcSnapshotCapable(await exec.guestConfig(ref(s))) } catch { return null } },
    snapshot: (s, n) => exec.snapshot(ref(s), n),
    snapshots: async s => (await exec.listSnapshots(ref(s))).map(x => x.name),
    rollback: (s, n) => exec.rollbackSnapshot(ref(s), n),
    deleteSnapshot: (s, n) => exec.deleteSnapshot(ref(s), n),
    busy: realBusy, begin: realBegin,
    save: (r: RunRecord) => store.put('last', r.siteId, r),
    now: Date.now, sleep: ms => new Promise(r => setTimeout(r, ms)),
  }
  return deps
}
