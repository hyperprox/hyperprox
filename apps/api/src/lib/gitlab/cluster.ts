// =============================================================================
//  HyperProx — GitLab: where runners can run
//
//  One reading per cluster: its nodes with live CPU and RAM, and its guests with the addresses they hold. The home
//  cluster is read directly; each remote cluster (Command Center) is read inside that cluster's own context, so its
//  token and node logins are the only ones used. A cluster that cannot be read is listed as unreadable, never guessed.
// =============================================================================

import { listClusters } from '../clusters/registry'
import { runInCluster } from '../clusters/context'
import { wizardView, readLiveAddresses } from '../catalogue-installer'
import type { ClusterReading } from './service'

const frac = (n: number | undefined) => (typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null)

async function readOne(): Promise<Pick<ClusterReading, 'nodes' | 'guests'>> {
  const { view, deps } = await wizardView()
  const live = await readLiveAddresses(deps.client, view.guests)
  return {
    nodes: view.nodes.map(n => ({ node: n.node, online: n.online, cpu: frac(n.cpuLoad), ram: n.memTotalMb ? frac(n.memUsedMb / n.memTotalMb) : null })),
    guests: view.guests.map(g => ({ vmid: g.vmid, node: g.node, name: g.name, addresses: live.seen.find(s => s.vmid === g.vmid)?.addresses ?? [] })),
  }
}

export async function readClusters(): Promise<ClusterReading[]> {
  const out: ClusterReading[] = []
  for (const c of listClusters()) {
    const remote = c.kind === 'remote'
    try {
      const r = remote ? await runInCluster(c.id, readOne) : await readOne()
      out.push({ id: c.id, name: c.name, remote, readable: true, ...r })
    } catch {
      out.push({ id: c.id, name: c.name, remote, readable: false, nodes: [], guests: [] })
    }
  }
  return out
}
