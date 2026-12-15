// =============================================================================
//  HyperProx — grow a guest's disk (routes/guest-disk.ts)
//
//  Proxmox can only make a disk bigger, so this only ever grows: the request is "add N GiB" (+N) or "make it
//  N GiB", and anything that is not larger than today is refused here, before Proxmox is asked. It also refuses
//  a disk it cannot grow (a bind mount, a CD drive, a passed-through device), and a growth the storage cannot
//  hold. One Proxmox call does the work: PUT /nodes/{n}/{lxc|qemu}/{id}/resize with size=+NG.
// =============================================================================

import type { GuestPve } from './guest-config/service'

const GIB = 1024 ** 3
/** The most one request may add or set: 64 TiB, far past any disk here, and small enough to stay exact in a number. */
export const MAX_GIB = 65536

export class DiskRefusal extends Error {
  constructor(message: string, public code: 'bad_request' | 'refused' | 'not_found' | 'no_room' = 'refused') { super(message) }
}

/** A size as typed: "+10", "+10G", "+1.5T" (add) or "60G" (make it). Whole GiB only. */
export interface SizeRequest { add: boolean; gib: number }

/**
 * Strict: an optional "+", digits (a decimal point only with a T), then G/GB/GiB or T/TB/TiB (default G).
 * No sign other than "+", no exponent, no spaces inside, nothing else. The result is a whole number of GiB.
 */
export function parseSize(input: unknown): SizeRequest {
  if (typeof input !== 'string') throw new DiskRefusal('Give a size, like +10G.', 'bad_request')
  const m = /^(\+?)(\d{1,6}(?:\.\d{1,3})?) ?(g|gb|gib|t|tb|tib)?$/i.exec(input.trim())
  if (!m) throw new DiskRefusal('That is not a size. Use a number of GB, like +10 or 60G (T for terabytes).', 'bad_request')
  const tera = /^t/i.test(m[3] ?? '')
  if (m[2].includes('.') && !tera) throw new DiskRefusal('Sizes in GB must be whole numbers.', 'bad_request')
  const gib = Number(m[2]) * (tera ? 1024 : 1)
  if (!Number.isInteger(gib)) throw new DiskRefusal('That size is not a whole number of GB. Use GB instead.', 'bad_request')
  if (gib < 1) throw new DiskRefusal('The smallest step is 1 GB.', 'bad_request')
  if (gib > MAX_GIB) throw new DiskRefusal('That is larger than HyperProx will ask Proxmox for in one step.', 'bad_request')
  return { add: m[1] === '+', gib }
}

/** Bytes in a Proxmox size such as "32G", "512M", "1T" (a bare number is bytes). null when it is not one. */
export function sizeBytes(s: unknown): number | null {
  const m = /^(\d+(?:\.\d+)?)([KMGT]?)$/i.exec(String(s ?? '').trim())
  if (!m) return null
  const mult = { '': 1, K: 1024, M: 1024 ** 2, G: GIB, T: 1024 ** 4 }[m[2].toUpperCase() as '' | 'K' | 'M' | 'G' | 'T']
  return Math.round(Number(m[1]) * mult)
}

export interface DiskInfo {
  key: string
  /** The disk's line in the config, with the size. */
  storage: string | null
  volume: string | null
  bytes: number | null
  /** Why it cannot be grown, or null. */
  blocked: string | null
}

const LXC_KEY = /^(rootfs|mp\d{1,3})$/
const VM_KEY = /^(scsi|virtio|sata|ide)\d{1,2}$/

/** Is `key` a name this feature may touch for this guest type? (Anything else is refused before the config is read.) */
export function diskKeyOk(type: string, key: unknown): key is string {
  return typeof key === 'string' && (type === 'lxc' ? LXC_KEY : VM_KEY).test(key)
}

/** One config line ("local-lvm:vm-1-disk-0,size=8G,...") as a disk, or the reason it cannot be grown. */
export function describeDisk(key: string, value: unknown): DiskInfo {
  const parts = String(value ?? '').split(',')
  const first = parts[0] ?? ''
  const opts = Object.fromEntries(parts.slice(1).map(p => { const i = p.indexOf('='); return i < 0 ? [p, ''] : [p.slice(0, i), p.slice(i + 1)] }))
  const bytes = sizeBytes(opts.size)
  const base = { key, storage: null as string | null, volume: null as string | null, bytes }
  if (opts.media === 'cdrom' || first === 'none' || /^[\w.-]+:iso\//.test(first)) return { ...base, blocked: 'This is a CD/DVD drive, not a disk.' }
  if (first.startsWith('/')) return { ...base, blocked: 'This is a bind mount or a passed-through device: it has no size Proxmox can grow.' }
  const m = /^([A-Za-z0-9][\w.-]*):([^,]+)$/.exec(first)
  if (!m) return { ...base, blocked: 'This does not name a volume on a storage.' }
  const out = { ...base, storage: m[1], volume: m[2] }
  if (bytes === null) return { ...out, blocked: 'Its size is not in the config, so it cannot be grown from here.' }
  return { ...out, blocked: null }
}

/** Every disk of a guest's config that could be listed here: rootfs and mp0… for a container; the bus disks for a VM. */
export function disksOf(type: string, config: Record<string, unknown>): DiskInfo[] {
  const re = type === 'lxc' ? LXC_KEY : VM_KEY
  return Object.keys(config).filter(k => re.test(k)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map(k => describeDisk(k, config[k]))
}

export interface DiskPlan { disk: string; fromBytes: number; addGiB: number; toBytes: number; storage: string; availBytes: number | null }

/** The words after a VM's disk grew: Proxmox grows the virtual disk, never what is written on it. */
export const VM_AFTER = 'The virtual disk is bigger, but the operating system inside the VM still sees the old partition. Grow the partition and its filesystem inside the VM (for example growpart and resize2fs on Linux, Disk Management on Windows).'
export const CT_AFTER = 'The container’s filesystem was grown with the disk; there is nothing more to do.'

/**
 * Decide the growth. `avail` is the free bytes on the backing storage (null when Proxmox does not say, which is
 * refused: a growth that cannot be checked is not made). A request that does not make the disk larger is refused,
 * and a "make it N" is turned into the number of GiB to add.
 */
export function planGrow(disk: DiskInfo, req: SizeRequest, avail: number | null): DiskPlan {
  if (disk.blocked) throw new DiskRefusal(disk.blocked)
  if (disk.bytes === null || disk.storage === null) throw new DiskRefusal('This disk’s size is unknown.')
  const addBytes = req.add ? req.gib * GIB : req.gib * GIB - disk.bytes
  if (addBytes <= 0) throw new DiskRefusal('A disk can only be made bigger. Proxmox cannot shrink one, so this is refused.')
  const addGiB = Math.ceil(addBytes / GIB)
  if (addGiB > MAX_GIB) throw new DiskRefusal('That is larger than HyperProx will ask Proxmox for in one step.', 'bad_request')
  if (avail === null) throw new DiskRefusal(`Proxmox did not say how much room ${disk.storage} has, so HyperProx will not grow the disk.`, 'no_room')
  if (addGiB * GIB > avail) throw new DiskRefusal(`${disk.storage} has no room for that: ${addGiB} GB more is needed and ${Math.floor(avail / GIB)} GB is free.`, 'no_room')
  return { disk: disk.key, fromBytes: disk.bytes, addGiB, toBytes: disk.bytes + addGiB * GIB, storage: disk.storage, availBytes: avail }
}

export interface GuestRef { node: string; type: 'lxc' | 'qemu'; vmid: number }
export interface DiskView { guest: GuestRef; template: boolean; disks: Array<DiskInfo & { freeBytes: number | null; usedBytes: number | null }>; after: string }

const base = (g: GuestRef) => `/nodes/${encodeURIComponent(g.node)}/${g.type}/${g.vmid}`

async function freeOn(pve: GuestPve, node: string, storage: string): Promise<number | null> {
  try {
    const s = await pve.get<any>(`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/status`)
    const a = Number(s?.avail)
    return Number.isFinite(a) && a >= 0 ? a : null
  } catch { return null }
}

/** The disks of one guest, each with the free space on its storage and (a container's root disk) what is used. */
export async function readDisks(pve: GuestPve, g: GuestRef): Promise<DiskView> {
  let config: Record<string, unknown>
  try { config = await pve.get(`${base(g)}/config`) } catch { throw new DiskRefusal('That guest could not be read.', 'not_found') }
  const disks = disksOf(g.type, config ?? {})
  const free = new Map<string, number | null>()
  for (const d of disks) if (d.storage && !free.has(d.storage)) free.set(d.storage, await freeOn(pve, g.node, d.storage))
  let used: number | null = null
  if (g.type === 'lxc') { try { const s = await pve.get<any>(`${base(g)}/status/current`); used = Number.isFinite(Number(s?.disk)) ? Number(s.disk) : null } catch { /* unknown */ } }
  return {
    guest: g, template: Number((config as any)?.template) === 1,
    disks: disks.map(d => ({ ...d, freeBytes: d.storage ? free.get(d.storage) ?? null : null, usedBytes: g.type === 'lxc' && d.key === 'rootfs' ? used : null })),
    after: g.type === 'qemu' ? VM_AFTER : CT_AFTER,
  }
}

export interface GrowResult { plan: DiskPlan; task: string | null; after: string }

/** Re-reads the guest and the storage, plans, and asks Proxmox to grow. Audits before and after. */
export async function growDisk(pve: GuestPve, g: GuestRef, body: { disk?: unknown; size?: unknown }, audit: (action: string, resource: string, details: Record<string, unknown>) => Promise<void>, by: Record<string, unknown>): Promise<GrowResult> {
  if (!diskKeyOk(g.type, body.disk)) throw new DiskRefusal(g.type === 'lxc' ? 'Name rootfs or a mount point such as mp0.' : 'Name a disk such as scsi0 or virtio0.', 'bad_request')
  const req = parseSize(body.size)
  const view = await readDisks(pve, g)
  if (view.template) throw new DiskRefusal('A template’s disk cannot be grown.')
  const disk = view.disks.find(d => d.key === body.disk)
  if (!disk) throw new DiskRefusal(`${body.disk} is not a disk of this guest.`, 'not_found')
  const plan = planGrow(disk, req, disk.freeBytes)
  const detail = { ...by, node: g.node, disk: plan.disk, storage: plan.storage, fromBytes: plan.fromBytes, addGiB: plan.addGiB }
  await audit('guest.disk.resize', `${g.type}/${g.vmid}`, { ...detail, step: 'start' }).catch(() => {})
  try {
    const task = await pve.put<unknown>(`${base(g)}/resize`, { disk: plan.disk, size: `+${plan.addGiB}G` })
    await audit('guest.disk.resize', `${g.type}/${g.vmid}`, { ...detail, step: 'sent' }).catch(() => {})
    return { plan, task: typeof task === 'string' && task.startsWith('UPID:') ? task : null, after: view.after }
  } catch (e) {
    await audit('guest.disk.resize', `${g.type}/${g.vmid}`, { ...detail, step: 'failed', error: String((e as Error)?.message ?? e).slice(0, 300) }).catch(() => {})
    throw e
  }
}
