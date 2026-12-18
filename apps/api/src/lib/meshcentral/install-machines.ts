// =============================================================================
//  MeshCentral — the machines "Add a machine" can install on, and how each is reached.
//
//    container  its node's saved login, then `pct exec`           (home and connected remote clusters)
//    VM         its qemu guest agent from the node when it answers, otherwise its saved Deck login over SSH
//    hand-added its saved Deck login over SSH
//  All through lib/remote/executor.ts, which also refuses any guest HyperProx must leave alone (the hyperprox-ignore
//  tag, Remote access's "never look inside" list) and checks pinned host keys.
// =============================================================================

import { livePve } from '../pve-env'
import { listClusters, HOME_ID } from '../clusters/registry'
import { productionRemoteExecutor } from '../remote/executor'
import type { Machine } from '../remote/types'
import { listManualHosts } from '../terminal-hosts'
import { macsFromConfig } from '../terminal-targets'
import { parseTags } from '../guest-guard'
import { inTargetCluster, parseMachineTarget, targetId } from '../machine-target'
import { InstallRefusal, type ResolvedMachine } from './install-jobs'

export interface InstallTarget {
  id:      string
  name:    string
  kind:    'lxc' | 'qemu' | 'host'
  /** The remote cluster's name; null for the home cluster and hand-added hosts. */
  cluster: string | null
  running: boolean
  /** How HyperProx reaches it, in words. */
  via:     string
}

const VIA = {
  lxc: 'Through its node (pct exec)',
  qemu: 'Through the QEMU guest agent, or its saved Deck login',
  host: 'Over SSH with its saved Deck login',
} as const

/** Guests of the cluster this runs in, templates left out. */
async function guestsHere(clusterId: string, clusterName: string | null): Promise<InstallTarget[]> {
  const rows = (await livePve().fetchStrict<any[]>('/cluster/resources?type=vm')) ?? []
  return rows.filter(r => (r.type === 'lxc' || r.type === 'qemu') && r.template !== 1).map(r => ({
    id: targetId({ cluster: clusterId, kind: r.type, vmid: Number(r.vmid) }),
    name: String(r.name ?? r.vmid), kind: r.type as 'lxc' | 'qemu', cluster: clusterName, running: r.status === 'running', via: VIA[r.type as 'lxc' | 'qemu'],
  }))
}

/** Every machine an install could target, home first. A remote cluster that cannot be read is named in `problems`. */
export async function listInstallTargets(): Promise<{ targets: InstallTarget[]; problems: string[] }> {
  const targets: InstallTarget[] = [], problems: string[] = []
  try { targets.push(...await guestsHere(HOME_ID, null)) } catch { problems.push('The home cluster could not be read.') }
  for (const h of await listManualHosts().catch(() => [])) targets.push({ id: h.id, name: h.name, kind: 'host', cluster: null, running: true, via: VIA.host })
  for (const c of listClusters().filter(x => x.kind === 'remote')) {
    try { targets.push(...await inTargetCluster({ cluster: c.id }, () => guestsHere(c.id, c.name))) }
    catch { problems.push(`${c.name} could not be read.`) }
  }
  return { targets, problems }
}

/** The machine `id` names, bound to its cluster and ready to run a script. */
export async function resolveInstallMachine(id: string): Promise<ResolvedMachine> {
  const t = parseMachineTarget(id)
  if (!t) throw new InstallRefusal('bad_target', 'That is not a container, VM or hand-added host.', 400)
  return inTargetCluster(t, async () => {
    const ex = productionRemoteExecutor()
    let machine: Machine, macs: string[] = [], windows = false
    if (t.kind === 'host') {
      const h = (await listManualHosts()).find(x => x.id === t.hostId)
      if (!h) throw new InstallRefusal('no_target', 'That host is no longer in the Deck.', 404)
      machine = { id: `host-${h.id}`, kind: 'host', name: h.name, running: true, address: h.address }
    } else {
      const pve = livePve()
      const g = ((await pve.fetchStrict<any[]>('/cluster/resources?type=vm')) ?? []).find(r => r.type === t.kind && Number(r.vmid) === t.vmid)
      if (!g) throw new InstallRefusal('no_target', `There is no ${t.kind === 'lxc' ? 'container' : 'VM'} ${t.vmid} on that cluster.`, 404)
      const config = (await pve.fetchStrict<any>(`/nodes/${encodeURIComponent(g.node)}/${t.kind}/${t.vmid}/config`).catch(() => ({}))) ?? {}
      macs = macsFromConfig(config)
      windows = t.kind === 'qemu' && /^(win|w2k)/i.test(String(config.ostype ?? ''))
      machine = { id: `${t.kind}-${t.vmid}`, kind: t.kind, name: String(g.name ?? t.vmid), node: String(g.node), vmid: t.vmid, running: g.status === 'running', tags: parseTags(g.tags) }
    }
    return {
      name: machine.name, macs, running: machine.running, windows,
      run: (script, o) => inTargetCluster(t, () => ex.run(machine, script, o)),
    }
  })
}
