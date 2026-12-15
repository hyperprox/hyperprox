// =============================================================================
//  HyperProx — GitLab: deploy a runner on a remote cluster
//
//  Offers each remote cluster's nodes (read through Command Center's own create options) and builds the deploy's parts
//  for one. The container is made by createContainerOnCluster (its permission check, 25% RAM headroom, one at a time,
//  a read-back at each step, and a rollback of only what that call made). The install runs inside it with `pct exec`
//  over that cluster's own node login, and GitLab's reachability is checked from the remote node before anything is
//  made. Nothing here reads the home cluster's logins, and the runner token only ever goes to the container on stdin.
// =============================================================================

import { randomBytes } from 'node:crypto'
import { createContainerOnCluster, containerOptionsForCluster } from '../clusters/create-container-cluster'
import { rollback } from '../clusters/create-container'
import { runInCluster } from '../clusters/context'
import { remoteNodeAddress } from '../clusters/nodes'
import { pveFromEnv } from '../pve-env'
import { nodeCredential, execOnNode, containerScriptCommand } from '../node-exec'
import { auditOrThrow } from '../audit'
import { SAFE_URL, suggestSize, type DeployDeps, type Suggestion } from './deploy'
import { logTail, type GitlabClient } from './service'
import type { RequestActor } from '../http/request-actor'
import type { CreateDeps } from '../clusters/create-container'

export interface RemoteNodeOption { node: string; online: boolean; suggestion: Suggestion; deployable: boolean; reason: string | null }
export interface RemoteOption {
  id: string; name: string
  /** True when at least one node can take a runner now. */
  deployable: boolean
  /** Why not, in plain words, when nothing can. */
  reason: string | null
  /** Commands to run on the remote to allow creating, when its token can only watch. */
  help: { commands: string[]; note: string } | null
  nodes: RemoteNodeOption[]
}

const DEBIAN13 = /(^|\/)debian-13-standard.*\.tar\.zst$/
const none = (reason: string): Suggestion => ({ fits: false, reason, cores: 0, memoryMb: 0, diskGb: 0, concurrency: 0, freeCores: 0, freeMemMb: 0, usableMemMb: 0 })
const first = (e: unknown) => String((e as any)?.message ?? e).split('\n')[0].slice(0, 200)

/** One remote cluster, read inside its own context. Never throws: a cluster that cannot be read says why. */
export async function remoteOption(id: string, name: string, actor: RequestActor, deps: { pve?: CreateDeps['pve']; hasLogin?: (node: string) => Promise<boolean>; address?: (node: string) => string | null } = {}): Promise<RemoteOption> {
  const out = (reason: string | null, nodes: RemoteNodeOption[] = [], help: RemoteOption['help'] = null): RemoteOption => ({ id, name, deployable: nodes.some(n => n.deployable), reason, help, nodes })
  let o
  try { o = await containerOptionsForCluster(id, actor, { pve: deps.pve }) }
  catch (e) { return out(`${name} did not answer (${first(e)}). It may be offline, or its connection needs attention in Command Center.`) }
  if (o.watchOnly) return out(o.watchOnly, [], o.help)
  const nodes: RemoteNodeOption[] = []
  for (const n of o.nodes) {
    const tpl = n.templates.find(t => DEBIAN13.test(t.volid))
    const usable = n.storages.slice().sort((a, b) => b.availGb - a.availGb)
    const sg = n.online ? suggestSize({ node: n.node, online: true, cores: 4, cpuLoad: 0.5, memTotalMb: n.memTotalMb, memUsedMb: Math.max(n.memUsedMb, n.committedMb), freeDiskGb: usable[0]?.availGb ?? 0 }) : none('The node is offline.')
    const hasLogin = deps.hasLogin ? await deps.hasLogin(n.node) : Boolean(await runInCluster(id, () => nodeCredential(n.node)).catch(() => null))
    const address = deps.address ? deps.address(n.node) : runInCluster(id, () => remoteNodeAddress(n.node)) ?? null
    const blocked = !n.online ? 'The node is offline.'
      : !sg.fits ? sg.reason
      : !tpl ? 'No Debian 13 container template is on this node. Download one in Proxmox (the storage\'s CT Templates), then reopen this.'
      : !usable.length ? 'No storage on this node holds container disks.'
      : !hasLogin ? 'No node login is saved for this cluster, so nothing can be installed in the container. Add one on the cluster\'s Edit page.'
      : !address ? 'No address is saved for this node. Add it on the cluster\'s Edit page.'
      : null
    nodes.push({ node: n.node, online: n.online, suggestion: sg, deployable: !blocked, reason: blocked })
  }
  if (!nodes.length) return out(`${name} lists no nodes.`)
  const any = nodes.find(n => n.deployable)
  return out(any ? null : nodes[0].reason ?? `No node of ${name} can take a runner.`, nodes)
}

/** The deploy's parts for one remote node. `gitlabUrl` is checked from the remote before anything is made. */
export function realRemoteDeployDeps(id: string, gitlab: GitlabClient, gitlabUrl: string, actor: RequestActor, deps: { pve?: CreateDeps['pve']; allowDocker?: (node: string, vmid: number) => Promise<{ code: number | null; output: string }> } = {}): DeployDeps {
  const url = gitlabUrl.trim().replace(/\/+$/, '')
  const reach = (node: string) => runInCluster(id, async (): Promise<string | null> => {
    if (!SAFE_URL.test(url)) return 'The GitLab address cannot be checked from a remote.'
    const host = remoteNodeAddress(node)
    const cred = await nodeCredential(node).catch(() => null)
    if (!host || !cred) return `No address and login are saved for ${node}, so GitLab's reachability cannot be checked from there.`
    let r
    try { r = await execOnNode({ host, cred, command: `curl -sS -o /dev/null --max-time 15 '${url}'`, timeoutMs: 30_000, port: Number(cred.port) || 22 }) }
    catch (e) { return `Could not check from ${node}: ${first(e)}` }
    if (r.code === 0) return null
    return `GitLab at ${url} cannot be reached from ${node}. A GitLab that only answers on your home network is not visible from a remote cluster. Expose GitLab to it (a VPN or a public address), or register the runner there by hand. ${logTail(r.output, 2, 200)}`.trim()
  })
  return {
    gitlab, gitlabUrl,
    audit: (a, d) => auditOrThrow(a, 'plugin:gitlab', { ...d, cluster: id }),
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    reach,
    async createGuest(node, name, size, onStage) {
      onStage?.('Creating the container')
      const o = await containerOptionsForCluster(id, actor, { pve: deps.pve })
      const n = o.nodes.find(x => x.node === node)
      const template = n?.templates.find(t => DEBIAN13.test(t.volid))?.volid
      const storage = n?.storages.slice().sort((a, b) => b.availGb - a.availGb).find(s => s.availGb >= size.diskGb * 1.2)?.storage
      if (!n || !template) throw new Error(`No Debian 13 container template is on ${node}. Download one in Proxmox, then try again.`)
      if (!storage) throw new Error(`No storage on ${node} has ${size.diskGb} GB free for the container.`)
      const nonce = randomBytes(6).toString('hex')
      const r = await createContainerOnCluster(id, {
        node, hostname: name, template, storage, diskGb: size.diskGb, memoryMb: size.memoryMb, cores: size.cores,
        bridge: n.bridges.includes('vmbr0') ? 'vmbr0' : n.bridges[0], ip: 'dhcp', unprivileged: true, nesting: true, nestingOnly: true, start: false, note: 'GitLab runner',
      }, actor, { pve: deps.pve, nonce: () => nonce })
      if (!r.ok || r.vmid == null) throw new Error(r.words)
      const vmid = r.vmid
      const remove = async () => {
        const rb = await runInCluster(id, () => rollback({ pve: deps.pve ?? pveFromEnv() }, node, vmid, nonce))
        if (!rb.done) throw new Error(rb.words)
      }
      // Docker needs keyctl, and Proxmox lets only root@pam set it, so a token creates with nesting alone. The saved node login adds keyctl, then starts it.
      onStage?.('Allowing Docker in the container, then starting it')
      try {
        const x = deps.allowDocker ? await deps.allowDocker(node, vmid) : await runInCluster(id, async () => {
          const host = remoteNodeAddress(node)
          const cred = await nodeCredential(node)
          if (!host || !cred) throw new Error(`No address and login are saved for ${node}, so Docker cannot be allowed in the container.`)
          return execOnNode({ host, cred, command: `pct set ${Number(vmid)} --features nesting=1,keyctl=1 && pct start ${Number(vmid)}`, timeoutMs: 120_000, port: Number(cred.port) || 22 })
        })
        if (x.code !== 0) throw new Error(`pct set/start exited ${x.code}. ${logTail(String(x.output ?? ''), 3, 300)}`)
      } catch (e) {
        await remove().catch(() => undefined)
        throw new Error(`The container was made but Docker could not be allowed in it (keyctl), so it was removed. ${first(e)}`)
      }
      return { vmid, steps: r.steps, remove }
    },
    async runInGuest(node, vmid, script, timeoutMs, onData) {
      return runInCluster(id, async () => {
        const host = remoteNodeAddress(node)
        const cred = await nodeCredential(node)
        if (!host || !cred) throw new Error(`No address and login are saved for ${node}, so nothing can be installed in the container.`)
        const r = await execOnNode({ host, cred, command: containerScriptCommand(vmid), input: script, timeoutMs, onData, port: Number(cred.port) || 22 })
        return { code: r.code ?? 1, output: String(r.output ?? '') }
      })
    },
  }
}
