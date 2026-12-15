// =============================================================================
//  HyperProx — GitLab: the real parts of the runner deploy
//
//  Node capacity from the same cluster read the Catalogue wizard uses, the container made by the Templates guest-create
//  path (plan, apply, clean-up: so ID, address, naming rules and the busy marks are all the wizard's own), and the install
//  run inside it with `pct exec` over the node login HyperProx already holds. Home cluster only.
// =============================================================================

import { wizardView, proposeFor } from '../catalogue-installer'
import { storageFor } from '../wizard-placement'
import { execInGuest, nodeCredential } from '../node-exec'
import { auditOrThrow } from '../audit'
import * as wiz from '../templates/wizard'
import * as svc from '../templates/service'
import type { GitlabClient } from './service'
import type { DeployDeps, DeployNode, Suggestion } from './deploy'

export async function homeDeployNodes(): Promise<Array<DeployNode & { hasLogin: boolean; template: string | null }>> {
  const { view, deps } = await wizardView()
  const vols = await svc.listVolumes(deps.client as any, 'vztmpl').catch(() => ({ volumes: [] as any[], targets: [] as any[] }))
  return Promise.all(view.nodes.map(async n => {
    const roots = view.storages.filter(s => s.node === n.node && s.active && s.content.includes('rootdir'))
    return {
      node: n.node, online: n.online, cores: n.cores, cpuLoad: n.cpuLoad, memTotalMb: n.memTotalMb, memUsedMb: n.memUsedMb,
      freeDiskGb: roots.length ? Math.max(...roots.map(s => s.freeGb)) : 0,
      hasLogin: Boolean(await nodeCredential(n.node).catch(() => null)),
      template: (vols.volumes as any[]).find(v => /^debian-13-standard.*\.tar\.zst$/.test(v.name) && (v.shared || v.node === n.node))?.volid ?? null,
    }
  }))
}

export function realDeployDeps(gitlab: GitlabClient, gitlabUrl: string, owner: string, tpl: wiz.TplDeps): DeployDeps {
  return {
    gitlab, gitlabUrl,
    audit: (a, d) => auditOrThrow(a, 'plugin:gitlab', d),
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    async createGuest(node: string, name: string, size: Suggestion, onStage?: (text: string) => void) {
      onStage?.('Planning the container')
      const full = await tpl.cluster()
      const template = (await homeDeployNodes()).find(n => n.node === node)?.template
      if (!template) throw new Error('No Debian 13 container template is downloaded on this node yet. Download one in Templates first.')
      const storage = storageFor(full.view.storages, node, size.diskGb).storage
      if (!storage) throw new Error('No storage on this node can hold the container.')
      const p = await proposeFor(node, full.view, full.live, full.naming)
      const planned = await wiz.plan(tpl, {
        kind: 'ct', node, vmid: p.vmid, name, source: template, cores: size.cores, memoryMb: size.memoryMb, diskGb: size.diskGb, storage: storage.storage,
        bridge: p.bridge, ip: p.ip, ...(p.gateway ? { gateway: p.gateway } : {}), ...(p.dns.length ? { dns: p.dns.join(' ') } : {}), access: 'none', start: true, ha: false, unprivileged: true, onboot: true,
      }, owner)
      if (!planned.plan) throw new Error(planned.errors.join(' ') || 'The container plan was refused.')
      onStage?.('Creating and starting the container')
      const { job, done } = await wiz.apply(tpl, planned.plan.id, owner)
      await done
      const j = wiz.getJob(job.jobId)
      if (!j || j.status !== 'done') { await wiz.cleanup(tpl, job.jobId, owner).catch(() => undefined); throw new Error(j?.error ?? 'The container could not be created.') }
      return { vmid: j.vmid, remove: async () => { await wiz.cleanup(tpl, job.jobId, owner) } }
    },
    async runInGuest(node, vmid, script, timeoutMs, onData) {
      const cred = await nodeCredential(node)
      if (!cred) throw new Error(`No SSH login is stored for node ${node}, so nothing can be installed in the container.`)
      const status = await (tpl.pve as any).fetchStrict('/cluster/status') as any[]
      const host = status.find(r => r.type === 'node' && r.name === node)?.ip
      if (!host) throw new Error(`No address found for node ${node}.`)
      const r = await execInGuest({ host, cred, vmid, script, timeoutMs, onData })
      return { code: r.code ?? 1, output: String(r.output ?? '') }
    },
  }
}
