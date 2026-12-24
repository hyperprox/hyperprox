// =============================================================================
//  HyperProx — create a container on a remote cluster (Command center)
//
//  Everything goes through the remote's own Proxmox API over the pinned connection (pveFromEnv inside
//  runInCluster); the token is read from the vault by that client and never appears here. The steps, each read
//  back: validate, ask the remote what the token may do, pick a node that keeps 25% of its RAM free, check the
//  template and storage against the lists the remote gives, create, read the config back, start. If a step fails
//  after the create was sent, the container this request made (and only that, found by the marker it wrote into
//  the description) is removed by its ID.
// =============================================================================

import { randomBytes } from 'node:crypto'
import type { ProxmoxClient } from '../proxmox-client'
import { NODE_RE } from '../route-params'
import { ROOT_STORAGE_RANK, ROOTFS_EXCLUDED, pickTemplate, parseCidr } from '../wizard-placement'
import { containerNameserver, ipv6Only } from '../guest-dns'

export type CreateCode = 'invalid' | 'permission' | 'headroom' | 'limit' | 'busy' | 'role' | 'not-found'

export class CreateRefusal extends Error {
  constructor(message: string, readonly code: CreateCode = 'invalid', readonly extra: Record<string, unknown> = {}) { super(message) }
}

export interface CreateContainerSpec {
  /** Node to create on; left out, the node with the most room that keeps its headroom is chosen. */
  node?: string
  hostname: string
  /** A template volid exactly as the remote lists it (storage:vztmpl/name). */
  template: string
  /** Root storage, as the remote lists it for containers. */
  storage: string
  diskGb: number
  memoryMb: number
  cores: number
  swapMb?: number
  bridge?: string
  /** 'dhcp' (default) or a fixed IPv4 address. */
  ip?: 'dhcp' | { cidr: string; gateway?: string }
  unprivileged?: boolean
  /** Docker inside the container: nesting (and keyctl). */
  nesting?: boolean
  /** With nesting: leave keyctl off. Only root@pam may set keyctl, so a token creates with nesting alone and the caller adds keyctl another way. */
  nestingOnly?: boolean
  start?: boolean
  sshPublicKey?: string
  /** Leave out to take the cluster's next free ID. */
  vmid?: number
  /** A short note kept in the description beside the marker. */
  note?: string
}

export interface CreateContainerResult {
  ok: boolean
  vmid: number | null
  node: string | null
  hostname: string
  started: boolean
  rolledBack: boolean
  words: string
  steps: string[]
}

export interface CreateDeps {
  pve: Pick<ProxmoxClient, 'fetchStrict' | 'waitForTask'>
  sleep?: (ms: number) => Promise<void>
  waitMs?: number
  pollMs?: number
  /** Taken once the input and the token's permission have passed, before anything else is read or sent; returns its release. */
  slot?: () => () => void
  /** The marker's random part; tests fix it. */
  nonce?: () => string
}

// ── Limits ────────────────────────────────────────────────────────────────

export const LIMITS = Object.freeze({
  cores: [1, 16], memoryMb: [128, 65_536], diskGb: [1, 1000], swapMb: [0, 16_384],
  ramHeadroom: 0.25, perClusterPerHour: 5,
})
const HOUR = 3_600_000
const inFlight = new Set<string>()
const recent = new Map<string, number[]>()

/** Take the per-cluster slot: one create at a time, and at most `perClusterPerHour` an hour. Release with the returned function. */
export function takeCreateSlot(clusterId: string, now = Date.now()): () => void {
  if (inFlight.has(clusterId)) throw new CreateRefusal('A container is already being created on this cluster. Wait for it to finish.', 'busy')
  const list = (recent.get(clusterId) ?? []).filter(t => now - t < HOUR)
  if (list.length >= LIMITS.perClusterPerHour) throw new CreateRefusal(`${LIMITS.perClusterPerHour} containers were already created on this cluster in the last hour. Try again later.`, 'limit')
  list.push(now); recent.set(clusterId, list); inFlight.add(clusterId)
  return () => { inFlight.delete(clusterId) }
}
export const resetCreateLimits = () => { inFlight.clear(); recent.clear() }

// ── Validation ────────────────────────────────────────────────────────────

const HOST_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
const BRIDGE_RE = /^[A-Za-z][A-Za-z0-9_]{0,9}$/
const KEY_RE = /^(ssh-(ed25519|rsa)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) [A-Za-z0-9+/=]{20,1500}( [^\r\n]{0,100})?$/
const VOLID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}:vztmpl\/[A-Za-z0-9][A-Za-z0-9_.+-]{0,200}$/
const STORAGE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/

const within = (n: unknown, [lo, hi]: readonly number[]) => Number.isInteger(n) && (n as number) >= lo && (n as number) <= hi

export interface CleanSpec {
  node?: string; hostname: string; template: string; storage: string; diskGb: number; memoryMb: number; cores: number; swapMb: number
  bridge: string; net0: string; unprivileged: boolean; features: string; start: boolean; sshPublicKey?: string; vmid?: number; note: string
}

export function validateSpec(raw: unknown): CleanSpec {
  const s = (raw ?? {}) as Partial<CreateContainerSpec>
  const bad = (m: string): never => { throw new CreateRefusal(m, 'invalid') }
  if (s.node !== undefined && s.node !== '' && !NODE_RE.test(String(s.node))) bad('That is not a node name.')
  const hostname = String(s.hostname ?? '')
  if (!HOST_RE.test(hostname)) bad('The name must be lowercase letters, digits and dashes (1 to 63 characters), starting and ending with a letter or digit.')
  const template = String(s.template ?? '')
  if (!VOLID_RE.test(template)) bad('Pick a container template from the list.')
  const storage = String(s.storage ?? '')
  if (!STORAGE_RE.test(storage)) bad('Pick a storage from the list.')
  if (!within(s.cores, LIMITS.cores)) bad(`Cores must be a whole number from ${LIMITS.cores[0]} to ${LIMITS.cores[1]}.`)
  if (!within(s.memoryMb, LIMITS.memoryMb)) bad(`Memory must be a whole number of MB from ${LIMITS.memoryMb[0]} to ${LIMITS.memoryMb[1]}.`)
  if (!within(s.diskGb, LIMITS.diskGb)) bad(`The disk must be a whole number of GB from ${LIMITS.diskGb[0]} to ${LIMITS.diskGb[1]}.`)
  const swapMb = s.swapMb === undefined ? 512 : s.swapMb
  if (!within(swapMb, LIMITS.swapMb)) bad(`Swap must be a whole number of MB from ${LIMITS.swapMb[0]} to ${LIMITS.swapMb[1]}.`)
  const bridge = s.bridge === undefined || s.bridge === '' ? 'vmbr0' : String(s.bridge)
  if (!BRIDGE_RE.test(bridge)) bad('That is not a bridge name.')
  let ip = 'ip=dhcp'
  if (s.ip && s.ip !== 'dhcp') {
    const c = parseCidr(String(s.ip.cidr ?? ''))
    if (!c) return bad('A fixed address is written like 192.0.2.10/24.')
    ip = `ip=${c.ip}/${c.prefix}`
    if (s.ip.gateway) { if (!IPV4.test(s.ip.gateway)) bad('The gateway must be an IPv4 address.'); ip += `,gw=${s.ip.gateway}` }
  }
  const key = s.sshPublicKey === undefined ? undefined : String(s.sshPublicKey).trim()
  if (key && !KEY_RE.test(key)) bad('That does not look like an SSH public key (one line, starting ssh-ed25519, ssh-rsa or ecdsa-).')
  if (s.vmid !== undefined && !(Number.isInteger(s.vmid) && s.vmid >= 100 && s.vmid <= 999_999_999)) bad('That is not a valid container ID.')
  const note = String(s.note ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 100)
  const features = [s.nesting ? 'nesting=1' : '', s.nesting && !s.nestingOnly ? 'keyctl=1' : ''].filter(Boolean).join(',')
  return {
    node: s.node ? String(s.node) : undefined, hostname, template, storage, diskGb: s.diskGb!, memoryMb: s.memoryMb!, cores: s.cores!, swapMb,
    bridge, net0: `name=eth0,bridge=${bridge},${ip}`, unprivileged: s.unprivileged !== false, features, start: s.start !== false,
    sshPublicKey: key || undefined, vmid: s.vmid, note,
  }
}

// ── What the token may do ─────────────────────────────────────────────────

const VM_PRIVS = ['VM.Allocate', 'VM.Audit', 'VM.PowerMgmt', 'VM.Config.Disk', 'VM.Config.CPU', 'VM.Config.Memory', 'VM.Config.Network', 'VM.Config.Options']

export interface PermissionState { canCreate: boolean; missing: string[]; unreadable: boolean }

/** The privileges the token holds on the paths a create touches, asked of the remote itself. */
export async function checkCreatePermission(pve: Pick<ProxmoxClient, 'fetchStrict'>, at: { storage?: string; templateStorage?: string; bridge?: string } = {}): Promise<PermissionState> {
  const held = async (path: string): Promise<Record<string, unknown> | null> => {
    const r = await pve.fetchStrict<any>(`/access/permissions?path=${path}`, 'GET', undefined, 10_000).catch(() => null)
    if (!r || typeof r !== 'object') return null
    const first = Object.values(r)[0]
    return first && typeof first === 'object' ? first as Record<string, unknown> : {}
  }
  const wants: Array<[string, string[]]> = [
    ['/vms', VM_PRIVS],
    [at.storage ? `/storage/${at.storage}` : '/storage', ['Datastore.AllocateSpace']],
    [at.templateStorage ? `/storage/${at.templateStorage}` : '/storage', ['Datastore.Audit']],
    [`/sdn/zones/localnetwork/${at.bridge ?? 'vmbr0'}`, ['SDN.Use']],
  ]
  const missing = new Set<string>()
  let unreadable = false
  for (const [path, privs] of wants) {
    const h = await held(path)
    if (h === null) { unreadable = true; privs.forEach(p => missing.add(p)); continue }
    for (const p of privs) if (!h[p]) missing.add(p)
  }
  return { canCreate: missing.size === 0, missing: [...missing], unreadable }
}

/** What to paste on the remote to allow creating; nothing secret. `tokenId` is "user@realm!name" when known. */
export function allowCommands(tokenId?: string | null): { commands: string[]; note: string } {
  const [user, tok] = String(tokenId ?? '').split('!')
  const who = user && tok ? `-user ${user}` : '-user <hyperprox user>'
  return {
    commands: [`pveum aclmod / ${who} -role PVEVMAdmin`, `pveum aclmod / ${who} -role PVEDatastoreUser`, `pveum aclmod / ${who} -role PVESDNUser`],
    note: user && tok ? `If the token ${tok} was made with privilege separation on, use -token '${user}!${tok}' instead of ${who}.` : 'If the token has privilege separation on, use -token <user!token> instead of -user.',
  }
}

export function noPermissionWords(clusterName: string, missing: string[], unreadable: boolean): string {
  return `${clusterName} is connected as watch-only: its token cannot create containers${missing.length ? ` (missing ${missing.join(', ')})` : ''}${unreadable ? ' (it also would not say what the token may do)' : ''}. Everything else still works. To allow creating, run the commands shown on that server, then check again.`
}

// ── Nodes, templates, storage ─────────────────────────────────────────────

export interface NodeRoom {
  node: string; online: boolean; memTotalMb: number; memUsedMb: number; committedMb: number
  /** The largest container memory (MB) that still leaves the headroom free. */
  maxNewMb: number
}

export function headroom(n: { memTotalMb: number; memUsedMb: number; committedMb: number }, needMb: number, frac = LIMITS.ramHeadroom): { ok: boolean; freeAfterMb: number; keepMb: number; usedMb: number } {
  const usedMb = Math.max(n.memUsedMb, n.committedMb)
  const freeAfterMb = n.memTotalMb - usedMb - needMb
  const keepMb = Math.ceil(n.memTotalMb * frac)
  return { ok: freeAfterMb >= keepMb, freeAfterMb, keepMb, usedMb }
}

const MB = 1048576

export async function readRoom(pve: Pick<ProxmoxClient, 'fetchStrict'>): Promise<NodeRoom[]> {
  const [nodes, guests] = await Promise.all([
    pve.fetchStrict<any[]>('/nodes'),
    pve.fetchStrict<any[]>('/cluster/resources?type=vm'),
  ])
  const committed = new Map<string, number>()
  for (const g of guests ?? []) if (g?.status === 'running' && g.node) committed.set(String(g.node), (committed.get(String(g.node)) ?? 0) + Number(g.maxmem ?? 0) / MB)
  return (nodes ?? []).map(n => {
    const memTotalMb = Math.round(Number(n.maxmem ?? 0) / MB), memUsedMb = Math.round(Number(n.mem ?? 0) / MB)
    const committedMb = Math.round(committed.get(String(n.node)) ?? 0)
    const room = { memTotalMb, memUsedMb, committedMb }
    return { node: String(n.node), online: n.status === 'online', ...room, maxNewMb: Math.max(0, memTotalMb - Math.max(memUsedMb, committedMb) - Math.ceil(memTotalMb * LIMITS.ramHeadroom)) }
  })
}

export interface TemplateRow { volid: string; name: string; storage: string; sizeBytes: number }
export interface StorageRow { storage: string; type: string; availGb: number; shared: boolean }

export async function listTemplates(pve: Pick<ProxmoxClient, 'fetchStrict'>, node: string): Promise<TemplateRow[]> {
  const stores = (await pve.fetchStrict<any[]>(`/nodes/${encodeURIComponent(node)}/storage?content=vztmpl&enabled=1`).catch(() => [])) ?? []
  const out: TemplateRow[] = []
  for (const s of stores.filter(x => Number(x.active ?? 1) === 1)) {
    const items = (await pve.fetchStrict<any[]>(`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(String(s.storage))}/content?content=vztmpl`).catch(() => [])) ?? []
    for (const t of items) if (typeof t?.volid === 'string') out.push({ volid: t.volid, name: t.volid.split('/').pop()!.replace(/\.tar\.(gz|zst|xz)$/, ''), storage: String(s.storage), sizeBytes: Number(t.size ?? 0) })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
}

/** Root storages the remote offers on this node, best first (block storage before file shares; CIFS never). */
export async function listRootStorages(pve: Pick<ProxmoxClient, 'fetchStrict'>, node: string): Promise<StorageRow[]> {
  const rows = (await pve.fetchStrict<any[]>(`/nodes/${encodeURIComponent(node)}/storage?content=rootdir&enabled=1`).catch(() => [])) ?? []
  return rows.filter(s => Number(s.active ?? 1) === 1 && !ROOTFS_EXCLUDED[String(s.type)])
    .map(s => ({ storage: String(s.storage), type: String(s.type), availGb: Math.floor(Number(s.avail ?? 0) / 1024 ** 3), shared: Number(s.shared ?? 0) === 1 }))
    .sort((a, b) => (ROOT_STORAGE_RANK[b.type] ?? 1) - (ROOT_STORAGE_RANK[a.type] ?? 1) || b.availGb - a.availGb)
}

export async function listBridges(pve: Pick<ProxmoxClient, 'fetchStrict'>, node: string): Promise<string[]> {
  const rows = (await pve.fetchStrict<any[]>(`/nodes/${encodeURIComponent(node)}/network?type=any_bridge`).catch(() => [])) ?? []
  return rows.map(r => String(r.iface)).filter(i => BRIDGE_RE.test(i)).sort()
}

export interface CreateOptions {
  permission: PermissionState
  nextId: number | null
  nodes: Array<NodeRoom & { templates: TemplateRow[]; storages: StorageRow[]; bridges: string[]; suggestedTemplate: string; suggestedStorage: string }>
}

/** What the page offers: read from the remote, never hard-coded. */
export async function createOptions(d: CreateDeps): Promise<CreateOptions> {
  const permission = await checkCreatePermission(d.pve)
  const room = await readRoom(d.pve)
  const nextId = Number(await d.pve.fetchStrict<any>('/cluster/nextid').catch(() => NaN))
  const nodes = await Promise.all(room.map(async n => {
    const [templates, storages, bridges] = n.online ? await Promise.all([listTemplates(d.pve, n.node), listRootStorages(d.pve, n.node), listBridges(d.pve, n.node)]) : [[], [], []] as [TemplateRow[], StorageRow[], string[]]
    return { ...n, templates, storages, bridges, suggestedTemplate: pickTemplate(templates.map(t => t.volid)), suggestedStorage: storages[0]?.storage ?? '' }
  }))
  return { permission, nextId: Number.isInteger(nextId) ? nextId : null, nodes }
}

// ── Rollback ──────────────────────────────────────────────────────────────

const base = (node: string, vmid: number) => `/nodes/${encodeURIComponent(node)}/lxc/${vmid}`
const marker = (nonce: string) => `[hpx-cc:${nonce}]`

/**
 * Remove the container with this ID only if its description carries this request's marker. Stopped first when running,
 * deleted with its disks (purge, never destroy-unreferenced-disks), then read back as gone.
 */
export async function rollback(d: CreateDeps, node: string, vmid: number, nonce: string): Promise<{ done: boolean; words: string }> {
  const cfg = await d.pve.fetchStrict<any>(`${base(node, vmid)}/config`).catch(() => null)
  if (!cfg || typeof cfg !== 'object') return { done: false, words: `Nothing named ${vmid} exists on ${node}, so there was nothing to remove.` }
  if (!String(cfg.description ?? '').includes(marker(nonce))) return { done: false, words: `A container ${vmid} exists on ${node} but this request did not make it, so it was left alone.` }
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
  const wait = (upid: unknown) => typeof upid === 'string' && upid.startsWith('UPID:') ? d.pve.waitForTask(node, upid, { timeoutMs: d.waitMs ?? 600_000, intervalMs: d.pollMs ?? 2000, sleep }) : Promise.resolve()
  try {
    const st = await d.pve.fetchStrict<any>(`${base(node, vmid)}/status/current`).catch(() => null)
    if (st?.status === 'running') await wait(await d.pve.fetchStrict<string>(`${base(node, vmid)}/status/stop`, 'POST', ''))
    await wait(await d.pve.fetchStrict<string>(`${base(node, vmid)}?purge=1`, 'DELETE'))
    const left = await d.pve.fetchStrict<any[]>('/cluster/resources?type=vm')
    const gone = !(left ?? []).some(r => Number(r?.vmid) === vmid)
    return gone ? { done: true, words: `The container ${vmid} this request made was removed (read back: it is no longer listed).` } : { done: false, words: `The container ${vmid} is still listed after the removal. Remove it in Proxmox.` }
  } catch (e: any) {
    return { done: false, words: `The container ${vmid} could not be removed (${String(e?.message ?? e).split('\n')[0]}). Remove it in Proxmox.` }
  }
}

// ── The create ────────────────────────────────────────────────────────────

const form = (p: Record<string, string | number>) => new URLSearchParams(Object.entries(p).map(([k, v]) => [k, String(v)] as [string, string])).toString()

/**
 * Create one container, every step read back. Refusals before anything is sent throw CreateRefusal. Once the create has
 * been sent, a failure returns ok:false with what was rolled back; the container is never left half made by this code.
 */
export async function createContainer(d: CreateDeps, input: unknown, clusterName = 'that cluster'): Promise<CreateContainerResult> {
  const spec = validateSpec(input)
  const steps: string[] = []
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))

  const perm = await checkCreatePermission(d.pve, { storage: spec.storage, templateStorage: spec.template.split(':')[0], bridge: spec.bridge })
  if (!perm.canCreate) throw new CreateRefusal(noPermissionWords(clusterName, perm.missing, perm.unreadable), 'permission', { missing: perm.missing })

  const release = d.slot?.()
  try { return await createChecked(d, spec, steps, sleep, clusterName) } finally { release?.() }
}

async function createChecked(d: CreateDeps, spec: CleanSpec, steps: string[], sleep: (ms: number) => Promise<void>, clusterName: string): Promise<CreateContainerResult> {
  const room = await readRoom(d.pve)
  let node: NodeRoom | undefined
  if (spec.node) {
    node = room.find(n => n.node === spec.node)
    if (!node) throw new CreateRefusal(`${spec.node} is not a node of ${clusterName}.`, 'not-found')
    if (!node.online) throw new CreateRefusal(`${spec.node} is not online.`, 'invalid')
  }
  const fits = (n: NodeRoom) => n.online && headroom(n, spec.memoryMb).ok
  if (!node) node = room.filter(fits).sort((a, b) => b.maxNewMb - a.maxNewMb)[0]
  if (!node) throw new CreateRefusal(`No node of ${clusterName} can take ${spec.memoryMb} MB and still keep 25% of its RAM free.`, 'headroom', { nodes: room.map(n => ({ node: n.node, maxNewMb: n.maxNewMb })) })
  const h = headroom(node, spec.memoryMb)
  if (!h.ok) {
    const others = room.filter(n => n.node !== node!.node && fits(n)).map(n => n.node)
    throw new CreateRefusal(`${node.node} would be left with ${Math.max(0, h.freeAfterMb)} MB free; it must keep ${h.keepMb} MB (25% of ${node.memTotalMb} MB), counting ${h.usedMb} MB in use or promised.${others.length ? ` These nodes have room: ${others.join(', ')}.` : ` The most it can take now is ${node.maxNewMb} MB.`}`, 'headroom', { nodes: room.map(n => ({ node: n.node, maxNewMb: n.maxNewMb })) })
  }
  steps.push(`${node.node} keeps ${Math.max(0, h.freeAfterMb)} MB free after this (needs ${h.keepMb} MB).`)

  const [templates, storages] = await Promise.all([listTemplates(d.pve, node.node), listRootStorages(d.pve, node.node)])
  if (!templates.some(t => t.volid === spec.template)) throw new CreateRefusal(`${spec.template} is not a container template on ${node.node}.${templates.length ? '' : ' It has none; download one in Proxmox (the storage\'s CT Templates), then try again.'}`, 'not-found')
  if (!storages.some(s => s.storage === spec.storage)) throw new CreateRefusal(`${spec.storage} does not hold container disks on ${node.node}. Pick one of: ${storages.map(s => s.storage).join(', ') || 'none'}.`, 'not-found')

  const used = ((await d.pve.fetchStrict<any[]>('/cluster/resources?type=vm')) ?? []).map(r => Number(r?.vmid))
  let vmid = spec.vmid
  if (vmid === undefined) vmid = Number(await d.pve.fetchStrict<any>('/cluster/nextid'))
  if (!Number.isInteger(vmid) || vmid < 100) throw new CreateRefusal('Proxmox did not give a free container ID.', 'invalid')
  if (used.includes(vmid)) throw new CreateRefusal(`ID ${vmid} is already used by another guest.`, 'invalid')

  const nonce = (d.nonce ?? (() => randomBytes(6).toString('hex')))()
  const description = `${spec.note ? `${spec.note} ` : ''}Created by HyperProx Command center ${marker(nonce)}`
  const body: Record<string, string | number> = {
    vmid, hostname: spec.hostname, ostemplate: spec.template, storage: spec.storage, rootfs: `${spec.storage}:${spec.diskGb}`,
    memory: spec.memoryMb, swap: spec.swapMb, cores: spec.cores, net0: spec.net0, unprivileged: spec.unprivileged ? 1 : 0, start: 0, description,
    nameserver: await containerNameserver(p => d.pve.fetchStrict(p), node.node, undefined, { v6: ipv6Only({ net0: spec.net0 }) }),
  }
  if (spec.features) body.features = spec.features
  if (spec.sshPublicKey) body['ssh-public-keys'] = spec.sshPublicKey

  const fail = async (why: string): Promise<CreateContainerResult> => {
    const rb = await rollback(d, node!.node, vmid!, nonce)
    steps.push(why, rb.words)
    return { ok: false, vmid: vmid!, node: node!.node, hostname: spec.hostname, started: false, rolledBack: rb.done, words: `${why} ${rb.words}`, steps }
  }
  const brief = (e: any) => String(e?.message ?? e).split('\n').slice(0, 2).join(' ').slice(0, 300)

  try {
    const upid = await d.pve.fetchStrict<string>(`/nodes/${encodeURIComponent(node.node)}/lxc`, 'POST', form(body))
    if (typeof upid === 'string' && upid.startsWith('UPID:')) await d.pve.waitForTask(node.node, upid, { timeoutMs: d.waitMs ?? 600_000, intervalMs: d.pollMs ?? 2000, sleep })
  } catch (e) { return fail(`Proxmox did not finish creating ${spec.hostname}: ${brief(e)}`) }

  const cfg = await d.pve.fetchStrict<any>(`${base(node.node, vmid)}/config`).catch(() => null)
  if (!cfg || cfg.hostname !== spec.hostname || !String(cfg.description ?? '').includes(marker(nonce))) return fail(`The create finished but ${vmid} does not read back as ${spec.hostname}.`)
  steps.push(`${spec.hostname} (${vmid}) exists on ${node.node} (read back).`)

  let started = false
  if (spec.start) {
    try {
      const upid = await d.pve.fetchStrict<string>(`${base(node.node, vmid)}/status/start`, 'POST', '')
      if (typeof upid === 'string' && upid.startsWith('UPID:')) await d.pve.waitForTask(node.node, upid, { timeoutMs: d.waitMs ?? 180_000, intervalMs: d.pollMs ?? 2000, sleep })
      const deadline = Date.now() + 20_000
      let st = await d.pve.fetchStrict<any>(`${base(node.node, vmid)}/status/current`)
      while (st?.status !== 'running' && Date.now() < deadline) { await sleep(d.pollMs ?? 2000); st = await d.pve.fetchStrict<any>(`${base(node.node, vmid)}/status/current`) }
      if (st?.status !== 'running') return fail(`${spec.hostname} was started but Proxmox reports it as ${st?.status ?? 'unknown'}.`)
      started = true
      steps.push(`${spec.hostname} is running (read back).`)
    } catch (e) { return fail(`${spec.hostname} did not start: ${brief(e)}`) }
  }
  return { ok: true, vmid, node: node.node, hostname: spec.hostname, started, rolledBack: false, words: `${spec.hostname} (${vmid}) was created on ${node.node} of ${clusterName}${started ? ' and is running' : ''} (read back from Proxmox).`, steps }
}
