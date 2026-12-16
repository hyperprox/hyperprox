// The production connections for website updates: the node login, Proxmox's snapshots, the site's public address.
import { realRun, siteProbe } from '../../routes/sites'
import { productionExecutor, type GuestRef } from '../updates/executor'
import { lxcSnapshotCapable } from '../updates/inventory'
import { homePve } from '../pve-env'
import { isUnlocked } from '../vault/state'
import { listSites, getSite, type SiteRecord } from '../sites'
import { realBegin, realBusy, wizardKv, type ServiceDeps } from './service'
import type { RunRecord } from './run'

/** The container's node right now: it may have moved since the site was recorded. */
async function liveRef(s: SiteRecord): Promise<GuestRef> {
  let node = s.node
  try {
    const rows = await homePve().fetchStrict<any[]>('/cluster/resources?type=vm')
    const r = Array.isArray(rows) ? rows.find((x: any) => x?.type === 'lxc' && Number(x.vmid) === Number(s.vmid) && x.node) : null
    if (r) node = r.node
  } catch { /* keep the recorded node */ }
  return { vmid: s.vmid, type: 'lxc', node, name: s.name }
}

let deps: ServiceDeps | null = null
export function realServiceDeps(log: (m: string) => void = () => {}): ServiceDeps {
  if (deps) return deps
  const exec = productionExecutor()
  const store = wizardKv()
  deps = {
    run: realRun, probe: siteProbe, store, log, unlocked: isUnlocked,
    sites: listSites, site: getSite,
    snapshotCapable: async s => { try { return lxcSnapshotCapable(await exec.guestConfig(await liveRef(s))) } catch { return null } },
    snapshot: async (s, n) => exec.snapshot(await liveRef(s), n),
    snapshots: async s => (await exec.listSnapshots(await liveRef(s))).map(x => x.name),
    rollback: async (s, n) => exec.rollbackSnapshot(await liveRef(s), n),
    deleteSnapshot: async (s, n) => exec.deleteSnapshot(await liveRef(s), n),
    busy: realBusy, begin: realBegin,
    save: (r: RunRecord) => store.put('last', r.siteId, r),
    now: Date.now, sleep: ms => new Promise(r => setTimeout(r, ms)),
  }
  return deps
}
