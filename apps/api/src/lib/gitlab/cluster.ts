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
import { pveFromEnv } from '../pve-env'
import type { ClusterReading } from './service'

/** What a guest's own config says it has: cores (sockets x cores for a VM), memory in MB, and whether a GPU is passed through to it. */
export function guestFacts(g: { type: 'lxc' | 'qemu'; config: Record<string, unknown> | null; maxmemMb?: number }): { cores: number | null; memMb: number | null; gpu: boolean } {
  const c = g.config ?? {}, num = (v: unknown) => { const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN; return Number.isFinite(n) && n > 0 ? n : null }
  const cores = c.cores === undefined && c.sockets === undefined && c.vcpus === undefined ? null : g.type === 'qemu' ? (num(c.vcpus) ?? (num(c.cores) ?? 1) * (num(c.sockets) ?? 1)) : num(c.cores)
  const memMb = num(c.memory) ?? num(g.maxmemMb)
  const keys = Object.keys(c)
  const gpu = keys.some(k => /^hostpci\d+$/.test(k)) || keys.some(k => /^dev\d+$/.test(k) && /\/dev\/(dri|nvidia|kfd)/.test(String(c[k]))) || keys.some(k => /^lxc\./.test(k) && /nvidia|\/dev\/dri|195:|226:/.test(`${k} ${String(c[k])}`))
  return { cores, memMb, gpu }
}

const frac = (n: number | undefined) => (typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null)

/** The wizard's own client is always the home cluster's, so the client of the cluster in context is passed in: a remote is read only through its own. */
export async function readOne(client: ReturnType<typeof pveFromEnv> = pveFromEnv()): Promise<Pick<ClusterReading, 'nodes' | 'guests'>> {
  const { view, deps } = await wizardView({ client })
  const live = await readLiveAddresses(deps.client, view.guests)
  return {
    nodes: view.nodes.map(n => ({ node: n.node, online: n.online, cpu: frac(n.cpuLoad), ram: n.memTotalMb ? frac(n.memUsedMb / n.memTotalMb) : null, cores: n.cores > 0 ? n.cores : null, memMb: n.memTotalMb > 0 ? n.memTotalMb : null })),
    guests: view.guests.map(g => ({ vmid: g.vmid, node: g.node, name: g.name, cpu: frac(g.cpu), addresses: live.seen.find(s => s.vmid === g.vmid)?.addresses ?? [], kind: g.type, ...guestFacts(g) })),
  }
}

export async function readClusters(over: { list?: typeof listClusters; run?: typeof runInCluster; read?: typeof readOne } = {}): Promise<ClusterReading[]> {
  const out: ClusterReading[] = []
  const list = over.list ?? listClusters, run = over.run ?? runInCluster, read = over.read ?? readOne
  for (const c of list()) {
    const remote = c.kind === 'remote'
    try {
      const r = remote ? await run(c.id, () => read()) : await read()
      out.push({ id: c.id, name: c.name, remote, readable: true, ...r })
    } catch {
      out.push({ id: c.id, name: c.name, remote, readable: false, nodes: [], guests: [] })
    }
  }
  return out
}
