// =============================================================================
//  HyperProx — restoring over a guest: everything that is known before anything is changed
//
//  A restore over a guest deletes it first, so every reason to refuse is looked for beforehand. The rules are Proxmox's
//  own, read from its source (pve-container 6.1, qemu-server 9.2):
//    * a container: every disk it has now is deleted, the unused ones too, and the new disks are made BEFORE the old
//      ones go, so both must fit at once;
//    * a VM: a disk it has now is deleted when the BACKUP has a disk in the same slot, and kept (as an unused disk)
//      when it has not. backup=0 on the disk of today does not save it. The old disks go before the new ones are made;
//    * an API token may not restore a container whose backup has a bind mount or a passed-through device, and raw
//      lxc.* lines are dropped with a warning.
//  /cluster/resources is up to ten seconds old, so nothing is decided from it: the guest's own node is asked.
// =============================================================================

import { sizeBytes } from '../../guest-disk'
import { guestIdentity } from '../../remote/self'
import { BackupRefusal, kindOf, NODE_OK, seg, sidOf, type Loaded } from './context'
import { inBackups } from './plan'
import { checkSource, nameOf, statusOf, type Env, type Source } from './restore'

export type Conf = Record<string, unknown>
/** A line of one of Proxmox's lists: nothing in it is taken for granted. */
export type Row = Record<string, unknown>
export interface OverParams {
  source: Source; node: string; vmid: number
  /** The guest's name as typed; the cluster-wide page asks for the number instead. */
  confirmName?: string; confirmId?: string
  /** Where the disks go; without it, where they were. A container with disks on more than one storage needs it. */
  storage?: string
  /** Where the safety backup is written (default: the first storage of this backup server). */
  safetyStorage?: string
}

const refuse = (code: string, m: string): never => { throw new BackupRefusal(code, `${m} Nothing was changed.`, 409) }
/** The note on every safety backup, so a person can find the old ones. */
export const SAFETY_NOTE = 'Before a restore by HyperProx'

const VM_SLOT = /^(?:(?:scsi|virtio|sata|ide)\d+|efidisk0|tpmstate0)$/
const isDisk = (k: string, v: unknown, type: 'lxc' | 'qemu') => (type === 'lxc' ? /^(rootfs|mp\d+|unused\d+)$/ : VM_SLOT).test(k) && !String(v).trim().startsWith('/') && !/(?:^|,)media=cdrom/.test(String(v)) && !/^none(?:,|$)/.test(String(v))
const volumeOf = (v: unknown) => String(v).split(',')[0].replace(/^(?:file|volume)=/, '')
const storeOf = (v: unknown) => volumeOf(v).split(':')[0]
const sizeOf = (v: unknown) => sizeBytes(/(?:^|,)size=([^,]+)/.exec(String(v))?.[1]) ?? 0
const notInBackups = (v: unknown) => /(?:^|,)backup=(0|no|off|false)(?:,|$)/i.test(String(v))
/** The disks in a config, by slot. */
export const disksIn = (type: 'lxc' | 'qemu', conf: Conf): Record<string, string> => Object.fromEntries(Object.entries(conf).filter(([k, v]) => isDisk(k, v, type)).map(([k, v]) => [k, volumeOf(v)]))

/** A backup's own config, as Proxmox gives it (vzdump/extractconfig): its settings, its raw lxc lines, and which VM slots it has a disk for (and the storage each was on). */
export interface BackupConf { conf: Conf; lxc: string[]; slots: Record<string, string> }
export function parseBackupConf(raw: unknown): BackupConf | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const out: BackupConf = { conf: {}, lxc: [], slots: {} }
  for (const line of raw.split('\n')) {
    if (/^\s*\[/.test(line)) break   // snapshots and pending changes come after the config itself
    const map = /^#qmdump#map:([^:\s]+):[^:]*:([^:]*)/.exec(line), kv = /^([A-Za-z][\w.-]*)\s*[:=]\s*(.*?)\s*$/.exec(line)
    if (map) out.slots[map[1]] = map[2]
    else if (kv && kv[1].startsWith('lxc.')) out.lxc.push(line.trim())
    else if (kv) out.conf[kv[1]] = kv[2]
  }
  return Object.keys(out.conf).length ? out : null
}

/** The disks the restore deletes, those of them that no backup has, and those Proxmox keeps. */
export function diskFate(type: 'lxc' | 'qemu', now: Conf, b: BackupConf): { deleted: string[]; lost: string[]; kept: string[] } {
  const all = Object.keys(disksIn(type, now)).sort()
  if (type === 'lxc') return { deleted: all, lost: all.filter(k => k !== 'rootfs' && (!inBackups(now[k]) || k.startsWith('unused'))), kept: [] }
  const deleted = all.filter(k => k in b.slots)
  return { deleted, lost: deleted.filter(k => notInBackups(now[k])), kept: all.filter(k => !(k in b.slots)) }
}

/** A number can be used again for another guest. The same one shares an id with its backup: Proxmox's own, its birth time, a VM's UUID, or a network card. Without any to compare, the name. */
export function sameGuest(now: Conf, then: Conf): boolean {
  const ids = (c: Conf) => {
    const m = String(c.meta ?? ''), of = (re: RegExp, v: unknown) => re.exec(String(v ?? ''))?.[1]?.toLowerCase()
    return [of(/(?:^|,)uid=([^,]+)/, m), of(/(?:^|,)ctime=(\d+)/, m), of(/(?:^|,)uuid=([^,]+)/, c.smbios1), ...guestIdentity(c).macs.map(x => x.toLowerCase())]
  }
  const [uid, ctime, uuid, ...macs] = ids(now), [uid2, ctime2, uuid2, ...macs2] = ids(then)
  if (uid && uid2) return uid === uid2
  if ((ctime && ctime === ctime2) || (uuid && uuid === uuid2) || macs.some(m => macs2.includes(m))) return true
  return !((ctime && ctime2) || (uuid && uuid2) || (macs.length && macs2.length)) && nameOf(now, 0) === nameOf(then, 0)
}

/** The storages a container's disks are on: those it has now, and those the backup brings that it no longer has. */
const storesOf = (now: Conf, b: BackupConf): string[] => {
  const back = Object.fromEntries(Object.entries(disksIn('lxc', b.conf)).filter(([k]) => k === 'rootfs' || inBackups(b.conf[k])))
  return [...new Set(Object.values({ ...back, ...disksIn('lxc', now) }).map(storeOf))].sort()
}

/** What is known without asking Proxmox again: said on the page at once, not as a failed job. */
export function validateOver(l: Loaded, p: OverParams): { name: string; type: 'lxc' | 'qemu' } {
  const g = l.guests.find(x => x.vmid === p.vmid)
  if (!g) throw new BackupRefusal('no_guest', `No guest ${p.vmid} in this cluster. Restore it as a new guest instead.`, 404)
  if (g.template) throw new BackupRefusal('template', 'That guest is a template.')
  if (kindOf(g.type) !== p.source.type || p.source.id !== p.vmid) throw new BackupRefusal('mismatch', `That backup is of ${p.source.type}/${p.source.id}, not of ${kindOf(g.type)}/${p.vmid}.`)
  if (g.isPbsServer) throw new BackupRefusal('self_restore', `${g.name} is the backup server itself: restoring over it would delete the very server the backup is being read from. Restore it as a new guest, or from the backup server's own console.`, 409)
  const name = nameOf(l.configs.get(p.vmid) ?? null, p.vmid)
  if (p.confirmId !== undefined) {
    if (String(p.confirmId).trim() !== String(p.vmid)) throw new BackupRefusal('confirm', `Type the guest's number exactly (${p.vmid}) to restore over it.`, 428)
  } else if (String(p.confirmName ?? '') !== name) throw new BackupRefusal('confirm', `Type the guest's name exactly (${name}) to restore over it.`, 428)
  if (p.node !== g.node || !NODE_OK.test(p.node)) throw new BackupRefusal('bad_node', `${name} is on ${g.node}, not ${p.node}.`)
  return { name, type: g.type }
}

/** A read that must succeed: without it the restore is refused, with what could not be read. */
async function must<T>(read: Promise<T>, what: string): Promise<T> {
  return read.catch((e: unknown) => refuse('unread', `${what} could not be read (${String((e as Error)?.message ?? e).slice(0, 160)}).`))
}
async function mustList(read: Promise<Row[]>, what: string): Promise<Row[]> {
  const r = await must(read, what)
  return Array.isArray(r) ? r : refuse('unread', `${what} could not be read.`)
}
export const unlockWords = (type: 'lxc' | 'qemu', vmid: number, node: string, lock: string) =>
  `Proxmox still has it locked ("${lock}") and no task is running for it: a task was cut off, for example by a power cut. Check the guest's disks in Proxmox. If they are all there, run this on ${node} as root: ${type === 'lxc' ? 'pct' : 'qm'} unlock ${vmid}.`

/** What runs on a node now. */
export const runningOn = (env: Env, node: string, filter: string): Promise<Row[]> =>
  env.pve.fetchStrict<Row[]>(`/nodes/${seg(node)}/tasks?${filter}&source=active&limit=500`).then(r => (Array.isArray(r) ? r.filter(t => !t?.endtime) : Promise.reject(new Error('no list'))))

/** The changes that wait for a restart. Proxmox keeps a guest's own id there after a restore that failed ("meta"): not a change of a person. */
const waitingIn = (rows: Row[]) => rows.filter(x => x && ('pending' in x || x.delete) && x.key !== 'meta').map(x => String(x.key))

export interface OverPlan { name: string; type: 'lxc' | 'qemu'; volid: string; conf: Conf; fate: ReturnType<typeof diskFate>; storage?: string; safetyStorage: string }

/** Every check, on what Proxmox says now. Throws a refusal, or returns the plan; changes nothing. */
export async function checkOver(env: Env, l: Loaded, p: OverParams): Promise<OverPlan> {
  const { name, type } = validateOver(l, p)
  const node = `/nodes/${seg(p.node)}`, base = `${node}/${type}/${p.vmid}`
  const conf = await must(env.pve.fetchStrict<Conf>(`${base}/config`), `The configuration of ${name}`)
  if (conf.lock) {
    const active = await must(runningOn(env, p.node, `vmid=${p.vmid}`), 'The running tasks')
    refuse('locked', active.length ? `${name} is locked (${String(conf.lock)}): a task is working on it. Try again when it has finished.` : `${name}: ${unlockWords(type, p.vmid, p.node, String(conf.lock))}`)
  }
  // Only a guest that is off: nothing has to be stopped, started or handed back to HA, and it is never the one HyperProx runs in.
  if ((await must(statusOf(env, p.node, type, p.vmid), `The state of ${name}`))?.status !== 'stopped') refuse('running', `${name} is running. Shut it down first, then restore over it.`)
  const ha = (await mustList(env.pve.fetchStrict<Row[]>('/cluster/ha/resources'), 'The HA settings')).find(r => String(r?.sid) === sidOf({ type, vmid: p.vmid }))
  if (ha && !['stopped', 'disabled', 'ignored'].includes(String(ha.state))) refuse('ha_on', `HA is set to run ${name}, so it would start it in the middle of the restore. Set its HA state to stopped first.`)
  if (/^(1|yes|on|true)$/i.test(String(conf.protection ?? ''))) refuse('protected', `${name} has Protection switched on in Proxmox (Options), so Proxmox will not delete it. Switch it off there first.`)
  const waiting = waitingIn(await mustList(env.pve.fetchStrict<Row[]>(`${base}/pending`), 'The changes that wait for a restart'))
  if (waiting.length) refuse('pending', `${name} has changes that wait for a restart (${waiting.join(', ')}). Start it once or undo them first.`)
  // A node makes one backup at a time: with any other one running, the safety backup would wait for it, for hours if need be.
  if ((await must(runningOn(env, p.node, 'typefilter=vzdump'), 'The running tasks')).length) refuse('backup_running', `A backup is running on ${p.node}, and a node makes one at a time. Try again when it has finished.`)

  const volid = await checkSource(env, l, p.source, p.node)
  const row = (await must(backupsOf(env, p.node, p.source.storage, p.vmid), 'The list of backups')).find(r => r.volid === volid)
  const b = parseBackupConf(await must(env.pve.fetchStrict<string>(`${node}/vzdump/extractconfig?volume=${seg(volid)}`, 'GET', undefined, 120_000), 'The configuration in that backup'))
  if (!b || (type === 'qemu' && !Object.keys(b.slots).length)) return refuse('unread', 'The configuration in that backup could not be read, so HyperProx cannot tell which disks the restore would delete.')
  if (!sameGuest(conf, b.conf)) refuse('other_guest', `That backup is of another guest that had the number ${p.vmid} before: ${nameOf(b.conf, p.vmid)}. Restore it as a new guest.`)
  const byHand = `As root on ${p.node} it works: pct restore ${p.vmid} ${volid} --force 1. Back the container up first.`
  if (type === 'lxc') {
    const host = Object.entries(b.conf).filter(([k, v]) => /^(rootfs|mp\d+)$/.test(k) && /^(?:volume=)?\//.test(String(v))).map(([k]) => k)
    if (host.length) refuse('bind_mounts', `That backup has folders or devices of the node mounted into the container (${host.join(', ')}), and Proxmox lets only root restore those. ${byHand}`)
    if (b.lxc.length) refuse('raw_lxc', `That backup has hand-written LXC settings (${b.lxc.slice(0, 3).join('; ')}${b.lxc.length > 3 ? '; …' : ''}). Restored from here, Proxmox would leave them out. ${byHand}`)
  }

  const fate = diskFate(type, conf, b)
  if (fate.lost.length) {
    // An unused disk is never backed up, so it has to be attached (or removed) first.
    const unused = fate.lost.filter(k => k.startsWith('unused')), left = fate.lost.filter(k => !unused.includes(k))
    refuse('disks_not_in_backups', `The restore would delete ${fate.lost.map(k => `${k} (${volumeOf(conf[k])})`).join(', ')} of ${name}, which no backup has.${left.length ? ` For ${left.join(', ')}: switch Backup on for it in Proxmox.` : ''}${unused.length ? ` For ${unused.join(', ')}: Proxmox never backs up an unused disk, so attach it to the container with Backup on, or remove it if you do not need it.` : ''} Or restore the backup as a new guest instead.`)
  }
  // The proof, after a failure, that nothing was deleted. When Proxmox does not show HyperProx a disk, there is no such proof.
  const hidden = await must(missingDisks(env, p.node, p.vmid, Object.values(disksIn(type, conf))), `The disks of ${name}`)
  if (hidden.length) refuse('disks_unseen', `Proxmox does not list ${hidden.join(', ')} as a disk of ${name}. The disk is missing or belongs to another guest, or HyperProx's Proxmox token may not see it (it needs VM.Config.Disk). Without that, HyperProx could not tell whether the guest is whole if the restore failed.`)

  // A VM's disks go back to their own storages. Proxmox puts all disks of a container on one, so without a choice there must be only one.
  const stores = type === 'lxc' ? storesOf(conf, b) : []
  if (!p.storage && stores.length > 1) refuse('more_storages', `${name} has disks on more than one storage (${stores.join(', ')}), and Proxmox puts all disks of a restored container on one. Choose that storage on the Backups page, under "Put the disks on".`)
  const storage = p.storage ?? stores[0]
  await checkRoom(env, l, p.node, type, conf, b, storage, Number(row?.size) || Infinity)
  const safetyStorage = p.safetyStorage ?? l.mine[0]?.storage ?? ''
  if (!safetyStorage) refuse('no_safety_storage', 'There is no storage to write the safety backup to.')
  await checkSafety(env, l, p.node, type, p.vmid, safetyStorage)
  return { name, type, volid, conf, fate, storage, safetyStorage }
}

/** Can a protected backup of this guest be written there? */
async function checkSafety(env: Env, l: Loaded, node: string, type: 'lxc' | 'qemu', vmid: number, storage: string): Promise<void> {
  const s = await must(env.pve.fetchStrict<Row>(`/nodes/${seg(node)}/storage/${seg(storage)}/status`), `The storage ${storage}`)
  if (!Number(s?.active) || !Number(s?.avail)) refuse('no_safety_storage', `${storage} is not available on ${node} or is full, so the safety backup cannot be written.`)
  // A node can leave paths out of every container backup (/etc/vzdump.conf): the safety backup would not have them.
  if (type === 'lxc') {
    const d = await must(env.pve.fetchStrict<Row>(`/nodes/${seg(node)}/vzdump/defaults?storage=${seg(storage)}`), `The backup settings of ${node}`)
    if (String(d?.['exclude-path'] ?? '')) refuse('node_excludes', `${node} leaves paths out of every backup (exclude-path in /etc/vzdump.conf: ${String(d['exclude-path'])}), so the safety backup would not have them.`)
  }
  // Proxmox allows 5 protected backups of a guest on a storage, unless the storage says otherwise or the token has Datastore.Allocate.
  const path = `/storage/${storage}`, set = (l.storages.find(x => x.storage === storage) as Row | undefined)?.['max-protected-backups']
  const rights = await env.pve.fetchStrict<Record<string, Row>>(`/access/permissions?path=${seg(path)}`).catch(() => null)
  const max = set !== undefined ? Number(set) : rights?.[path]?.['Datastore.Allocate'] !== undefined ? -1 : 5
  const kept = (await must(backupsOf(env, node, storage, vmid), `The backups on ${storage}`)).filter(r => Number(r.protected) === 1)
  if (max >= 0 && kept.length >= max) {
    const old = kept.filter(r => String(r.notes ?? '').startsWith(SAFETY_NOTE)).map(r => String(r.volid))
    refuse('too_many_protected', `Proxmox allows ${max} protected backups of one guest on ${storage}, and there are ${kept.length} already, so the safety backup would be refused. ${old.length ? `HyperProx made these: ${old.join(', ')}. Each has the guest as it was at the time in its name, just before a restore was to begin. On the Backups page, unprotect and remove those` : 'On the Backups page, unprotect or remove those'} you no longer need.`)
  }
}

/** Which of these volumes Proxmox does not list for the guest. */
export async function missingDisks(env: Env, node: string, vmid: number, disks: string[]): Promise<string[]> {
  const seen = new Set<string>()
  for (const storage of new Set(disks.map(storeOf))) {
    const rows = await env.pve.fetchStrict<Row[]>(`/nodes/${seg(node)}/storage/${seg(storage)}/content?vmid=${vmid}`)
    if (!Array.isArray(rows)) throw new Error(`the disks on ${storage} cannot be listed`)
    for (const r of rows) seen.add(String(r?.volid))
  }
  return disks.filter(d => !seen.has(d))
}

export const backupsOf = async (env: Env, node: string, storage: string, vmid: number): Promise<Row[]> => {
  const r = await env.pve.fetchStrict<Row[]>(`/nodes/${seg(node)}/storage/${seg(storage)}/content?content=backup&vmid=${vmid}`)
  if (!Array.isArray(r)) throw new Error(`the backups on ${storage} cannot be listed`)
  return r
}

/**
 * Room for the new disks on every storage they go to. A thick volume takes its full size at once; a thin one what is in
 * it, which the backup's size tells roughly. A VM's old disks go first, so their size counts as free.
 */
async function checkRoom(env: Env, l: Loaded, node: string, type: 'lxc' | 'qemu', now: Conf, b: BackupConf, to: string | undefined, backupSize: number): Promise<void> {
  const need = new Map<string, number>()
  for (const [k, v] of Object.entries(b.conf)) if (type === 'lxc' ? k === 'rootfs' || (/^mp\d+$/.test(k) && inBackups(v)) : k in b.slots) {
    const s = to || b.slots[k] || storeOf(v)
    need.set(s, (need.get(s) ?? 0) + sizeOf(v))
  }
  for (const [storage, full] of need) {
    const s = await must(env.pve.fetchStrict<Row>(`/nodes/${seg(node)}/storage/${seg(storage)}/status`), `The storage ${storage}`)
    if (!Number(s?.active)) refuse('no_room', `The storage ${storage} is not available on ${node}.`)
    const cfg = l.storages.find(x => x.storage === storage) as Row | undefined
    const thick = cfg?.type === 'lvm' || (type === 'qemu' && cfg?.type === 'zfspool' && !Number(cfg.sparse))
    const freed = type === 'lxc' ? 0 : Object.keys(b.slots).filter(k => now[k] && storeOf(now[k]) === storage).reduce((n, k) => n + sizeOf(now[k]), 0)
    const want = thick ? full : Math.min(full, backupSize), avail = Number(s?.avail) + freed
    const gb = (n: number) => `${Math.ceil(n / 1024 ** 3)} GB`
    if (Number.isFinite(avail) && want > avail) refuse('no_room', `${storage} has room for ${gb(avail)} and the restored guest needs about ${gb(want)}.${type === 'lxc' ? ' Proxmox makes the new disks before it deletes the old ones, so both must fit.' : ''}`)
  }
}
