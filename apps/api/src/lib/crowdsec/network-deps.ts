// =============================================================================
//  HyperProx — CrowdSec "Protect your network": the real cluster, vault, proxy list and router behind NetworkDeps
//
//  Kept apart from network-service.ts so the service is tested against stand-ins. The central container is made the
//  way the install wizard makes one (createFromPlan: the Proxmox API, unprivileged, template from the cluster's
//  vztmpl storage, fixed address); scripts reach containers through the Sites door (realCollectorDeps().run), which
//  refuses a guest HyperProx is told to leave alone.
// =============================================================================

import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { isIPv4 } from 'node:net'
import { auditOrThrow } from '../audit'
import { homePve } from '../pve-env'
import { listSites, type SiteRecord } from '../sites'
import { realCollectorDeps } from '../site-metrics/collector'
import { localAddresses } from '../site-metrics/own-addresses'
import { getSettings, saveSettings, PLUGIN_CATEGORY } from '../plugin-host'
import { setCredential } from '../credentials'
import { findPlugin } from '../../plugins'
import { createFromPlan, type InstallPlan } from '../catalogue-installer'
import type { CatalogueRecipe } from '../catalogue'
import { pickTemplate } from '../wizard-placement'
import { proxyService } from '../proxy'
import { applyPlan } from '../mikrotik-change'
import { mikrotikLink } from '../../routes/mikrotik'
import { makeClient, realConnection } from './client'
import { isLocalAddress } from './service'
import { isPrivateV4 } from './install'
import { proxyAddressOf } from './proxy-detect'
import { CENTRAL_HOSTNAME, CENTRAL_SIZE, isTailscale } from './network'
import { fileStateStore, NetworkRefusal, type CentralPlacement, type Guest, type NetworkDeps, type ProxyGuest } from './network-service'

const enc = encodeURIComponent
const ipOfConfig = (cfg: any): string | null => {
  for (const k of Object.keys(cfg ?? {})) if (/^net\d+$/.test(k)) { const m = /(?:^|,)ip=(\d{1,3}(?:\.\d{1,3}){3})\//.exec(String(cfg[k])); if (m) return m[1] }
  return null
}

async function lxcs(): Promise<Array<Guest & { name: string }>> {
  const rows = await homePve().fetchStrict<any[]>('/cluster/resources?type=vm')
  return (rows ?? []).filter(r => r?.type === 'lxc' && r.node && Number.isSafeInteger(Number(r.vmid))).slice(0, 500).map(r => ({ node: String(r.node), vmid: Number(r.vmid), name: String(r.name ?? '') }))
}
const configOf = (g: Guest) => homePve().fetchStrict<any>(`/nodes/${enc(g.node)}/lxc/${g.vmid}/config`).catch(() => null)

async function guestByAddress(ip: string): Promise<(Guest & { name: string }) | null> {
  for (const g of await lxcs()) if (ipOfConfig(await configOf(g)) === ip) return g
  return null
}

const ping = (ip: string) => new Promise<boolean>(res => execFile('ping', ['-c', '1', '-W', '1', ip], { timeout: 4000 }, e => res(!e)))

async function createCentral(p: CentralPlacement, _by: string): Promise<Guest & { ip: string }> {
  const pve = homePve()
  const [ip, bits] = p.ip.split('/')
  if (!isIPv4(ip) || !isPrivateV4(ip) || !/^\d{1,2}$/.test(bits ?? '') || Number(bits) < 8 || Number(bits) > 30) throw new NetworkRefusal('bad_address', 'Give the container a private address with its network size, such as 10.20.0.40/24.', 400)
  if (!isIPv4(p.gateway)) throw new NetworkRefusal('bad_gateway', 'The gateway must be an IPv4 address.', 400)
  const bridge = p.bridge && /^[A-Za-z0-9_.-]{1,15}$/.test(p.bridge) ? p.bridge : 'vmbr0'
  // the address must be free: no guest config names it, and nothing answers on it
  for (const g of await lxcs()) if (ipOfConfig(await configOf(g)) === ip) throw new NetworkRefusal('address_taken', `${ip} is already set on container ${g.vmid}.`)
  if (await ping(ip)) throw new NetworkRefusal('address_taken', `Something already answers on ${ip}. Pick a free address.`)
  const nodes = ((await pve.fetchStrict<any[]>('/nodes')) ?? []).filter(n => n?.status === 'online')
  const node = p.node ? nodes.find(n => n.node === p.node)?.node : nodes.sort((a, b) => (b.maxmem - b.mem) - (a.maxmem - a.mem))[0]?.node
  if (!node) throw new NetworkRefusal('no_node', p.node ? `${p.node} is not online.` : 'No node is online.')
  const stores = ((await pve.fetchStrict<any[]>(`/nodes/${enc(node)}/storage`)) ?? []).filter(s => s?.active)
  const volids: string[] = []
  for (const s of stores.filter(s => String(s.content ?? '').includes('vztmpl'))) {
    for (const c of (await pve.fetchStrict<any[]>(`/nodes/${enc(node)}/storage/${enc(s.storage)}/content?content=vztmpl`).catch(() => [])) ?? []) if (c?.volid) volids.push(c.volid)
  }
  const template = pickTemplate(volids)
  if (!/debian-\d+-standard/.test(template)) throw new NetworkRefusal('no_template', `No Debian template on ${node}. Download one in Proxmox first (storage → CT Templates).`)
  const root = stores.filter(s => String(s.content ?? '').includes('rootdir')).sort((a, b) => Number(b.shared ?? 0) - Number(a.shared ?? 0) || Number(b.avail ?? 0) - Number(a.avail ?? 0))[0]
  if (!root) throw new NetworkRefusal('no_storage', `No storage on ${node} holds containers.`)
  const vmid = Number(await pve.fetchStrict<any>('/cluster/nextid'))
  const plan = { recipeId: 'crowdsec', node, vmid, hostname: CENTRAL_HOSTNAME, cores: CENTRAL_SIZE.cores, memoryMb: CENTRAL_SIZE.memoryMb, swapMb: CENTRAL_SIZE.swapMb, diskGb: CENTRAL_SIZE.diskGb, storage: root.storage, bridge, ip: `${ip}/${bits}`, gateway: p.gateway, template } as InstallPlan
  const recipe = { id: 'crowdsec', name: 'CrowdSec' } as CatalogueRecipe
  await createFromPlan(plan, recipe, `crowdsec-${randomBytes(4).toString('hex')}`, pve)
  for (let i = 0; i < 24; i++) {
    const st = await pve.fetchNode<any>(`/nodes/${enc(node)}/lxc/${vmid}/status/current`).catch(() => null)
    if (st?.status === 'running') break
    await new Promise(r => setTimeout(r, 5000))
  }
  return { node, vmid, ip }
}

async function findProxy(): Promise<ProxyGuest | null> {
  const svc = proxyService()
  const npm = (await svc.listInstances()).filter((i: any) => i.kind === 'npm' && i.url)
  if (!npm.length) return null
  const { hosts } = await svc.allHosts()
  for (const inst of npm as any[]) {
    const ip = await proxyAddressOf(inst.url)
    if (!ip) continue
    const g = inst.managed?.node && inst.managed?.vmid ? { node: String(inst.managed.node), vmid: Number(inst.managed.vmid), name: String(inst.name ?? 'proxy') } : await guestByAddress(ip)
    if (!g) continue
    const names = [...new Set(hosts.filter((h: any) => h.instanceId === inst.id).flatMap((h: any) => h.domains as string[]))].filter(d => !d.startsWith('*.')).slice(0, 20)
    return { node: g.node, vmid: g.vmid, ip, name: String(inst.name ?? g.name ?? 'proxy'), hosts: names }
  }
  return null
}

export function realNetworkDeps(): NetworkDeps {
  const run = realCollectorDeps().run
  return {
    store: fileStateStore(),
    run: (g, script, maxBytes, timeoutMs) => run({ id: `guest-${g.vmid}`, recipeId: 'crowdsec', name: `CT ${g.vmid}`, node: g.node, vmid: g.vmid } as SiteRecord, script, maxBytes, timeoutMs),
    async findCentral() {
      const g = (await lxcs()).find(x => x.name === CENTRAL_HOSTNAME)
      if (!g) return null
      const ip = ipOfConfig(await configOf(g))
      return ip ? { node: g.node, vmid: g.vmid, ip } : null
    },
    createCentral,
    sites: async () => (await listSites()).filter(s => Number.isSafeInteger(Number(s.vmid))).map(s => ({ id: s.id, name: s.name, node: s.node, vmid: Number(s.vmid) })),
    proxy: findProxy,
    clusterAddresses: async () => ((await homePve().fetchNode<any[]>('/cluster/status').catch(() => [])) ?? []).filter((r: any) => r?.type === 'node' && r.ip).map((r: any) => String(r.ip)),
    hasTailscale: () => localAddresses().some(a => isIPv4(a) && isTailscale(a)),
    probe: url => fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(4000) }).then(r => r.ok).catch(() => false),
    hyperproxAddress: () => localAddresses().find(a => isIPv4(a) && isLocalAddress(a) && !a.startsWith('127.') && !a.startsWith('100.')) ?? null,
    async saveLogin(v) {
      const p = findPlugin('crowdsec')
      if (!p) throw new Error('The CrowdSec plug-in is not present.')
      await saveSettings(p.manifest, { url: v.url, machine: v.machine, password: v.password })
      await setCredential(PLUGIN_CATEGORY, 'crowdsec', 'guest', v.guest)
      if ((await getSettings('crowdsec')).url !== v.url) throw new Error('The login was not kept.')
    },
    prove: async (url, login, password) => { await makeClient(url, login, password).get('/v1/alerts?limit=1', 20_000) },
    lapi: async () => (await realConnection())?.client ?? null,
    async router() {
      if (!findPlugin('mikrotik')) return null
      try {
        const link = mikrotikLink()
        const base = await link.prepare()
        return { client: base.router, wan: base.wan, engine: async (by, audit) => (await link.engineDeps(by, audit)).d }
      } catch { return null }
    },
    applyChange: (d, plan) => applyPlan(d, plan),
    audit: (a, d) => auditOrThrow(a, 'plugin:crowdsec', d),
    now: Date.now,
    secret: () => randomBytes(24).toString('base64url'),
    wait: ms => new Promise(r => setTimeout(r, ms)),
  }
}
