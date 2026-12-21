// =============================================================================
//  HyperProx — Firewall: the service wired to a cluster, its vault and its audit log
//  One instance per cluster id (a remote cluster's pending change is its own). Every call into Proxmox or a node runs
//  inside that cluster's context, so the countdown timer (which has no request) still talks to the right cluster.
// =============================================================================

import dgram from 'node:dgram'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pveFromEnv } from '../pve-env'
import { auditCredentialUse } from '../audit'
import { nodeExec } from '../node-exec'
import { HOME_ID } from '../clusters/registry'
import { currentClusterId, runInCluster } from '../clusters/context'
import { nodeAddressInContext } from '../clusters/nodes'
import { FirewallArea, type FirewallDeps, type FwStore } from './service'
import { appLog } from '../log-once'

const instances = new Map<string, FirewallArea>()

const dataDir = (): string => process.env.HYPERPROX_DATA_DIR || path.resolve(__dirname, '..', '..', '..', '..', '..', 'data')
const fileFor = (id: string) => path.join(dataDir(), id === HOME_ID ? 'firewall-pending.json' : `firewall-pending-${id}.json`)

export function fileStore(id: string): FwStore {
  return {
    load() {
      try { const j = JSON.parse(fs.readFileSync(fileFor(id), 'utf8')); return { pending: j?.pending && typeof j.pending.id === 'string' ? j.pending : null, last: j?.last ?? null } } catch { return { pending: null, last: null } }
    },
    save(v) {
      const f = fileFor(id), t = `${f}.${process.pid}.tmp`
      fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 })
      fs.writeFileSync(t, JSON.stringify(v), { mode: 0o600 }); fs.renameSync(t, f)
    },
  }
}

const inCluster = <T>(id: string, fn: () => T): T => (id === HOME_ID ? fn() : runInCluster(id, fn))

/** The address of this machine as the Proxmox host sees it (the SSH client address), else the local address of a socket pointed at it. */
async function selfAddress(id: string, node: string | null): Promise<{ address: string | null; how: string }> {
  if (node) {
    try {
      const host = (n: string) => nodeAddressInContext(n, async () => String((await pveFromEnv().fetchStrict<any[]>('/cluster/status')).find((r: any) => r?.type === 'node' && r.name === n)?.ip ?? '') || null).then(a => { if (!a) throw new Error('no address'); return a })
      const r = await nodeExec(node, 'bash -s', { host, input: 'echo "${SSH_CLIENT%% *}"\n', timeoutMs: 8000 })
      const a = r && r.code === 0 ? r.output.trim().split(/\s+/).pop() ?? '' : ''
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(a)) return { address: a, how: `as ${node} sees it (its SSH client address)` }
    } catch { /* fall through */ }
  }
  const target = id === HOME_ID ? process.env.PROXMOX_HOST : ''
  if (target && /^\d{1,3}(\.\d{1,3}){3}$/.test(target)) {
    try {
      const a = await new Promise<string>((res, rej) => {
        const s = dgram.createSocket('udp4')
        s.once('error', e => { try { s.close() } catch { /* closed */ } rej(e) })
        s.connect(8006, target, () => { try { const a = s.address().address; s.close(); res(a) } catch (e) { rej(e) } })
      })
      if (a && a !== '0.0.0.0') return { address: a, how: 'the address this machine uses to reach Proxmox' }
    } catch { /* not found */ }
  }
  return { address: null, how: 'not found' }
}

function build(id: string): FirewallArea {
  const deps: FirewallDeps = {
    clusterId: id,
    pve: { fetchStrict: (p, m, b, t) => inCluster(id, () => pveFromEnv().fetchStrict(p, m, b, t) as any) },
    audit: (a, r, d) => inCluster(id, () => auditCredentialUse(a, r, d)),
    nodeExec: async (node, script, ms) => inCluster(id, async () => {
      const host = (n: string) => nodeAddressInContext(n, async () => { const rows = await pveFromEnv().fetchStrict<any[]>('/cluster/status'); return String(rows.find((r: any) => r?.type === 'node' && r.name === n)?.ip ?? '') || null }).then(a => { if (!a) throw new Error(`No address for node ${n}.`); return a })
      const r = await nodeExec(node, 'bash -s', { host, input: script, timeoutMs: ms ?? 20_000 })
      return r ? { code: r.code, output: r.output } : null
    }),
    selfAddress: node => inCluster(id, () => selfAddress(id, node)),
    selfIdentity: () => ({ macs: Object.values(os.networkInterfaces()).flat().filter(i => i && !i.internal).map(i => i!.mac), hostname: os.hostname() || null }),
    store: fileStore(id),
  }
  return new FirewallArea(deps)
}

/** The firewall service for the cluster this request (or job) is about. */
export function firewallArea(): FirewallArea {
  const id = currentClusterId()
  let a = instances.get(id)
  if (!a) { a = build(id); instances.set(id, a) }
  return a
}
export function setFirewallArea(id: string, a: FirewallArea | null): void { if (a) instances.set(id, a); else instances.delete(id) }

/** At start-up: every cluster with a change still waiting is loaded, and its countdown resumes (or it is undone at once). */
export async function resumeFirewall(): Promise<void> {
  let files: string[] = []
  try { files = fs.readdirSync(dataDir()).filter(f => /^firewall-pending(-[A-Za-z0-9]+)?\.json$/.test(f)) } catch { return }
  for (const f of files) {
    const id = f === 'firewall-pending.json' ? HOME_ID : f.slice('firewall-pending-'.length, -'.json'.length)
    try {
      if (instances.has(id)) continue
      const a = build(id); instances.set(id, a)
      void a.resume().catch(e => appLog.error(`[firewall] resume failed: ${String((e as Error)?.message ?? e)}`))
    } catch (e) { appLog.error(`[firewall] could not resume ${id} ${String((e as Error)?.message ?? e)}`) }
  }
}
