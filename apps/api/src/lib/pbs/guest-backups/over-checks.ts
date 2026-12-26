// =============================================================================
//  HyperProx — restoring over a guest: everything that can be known before it is stopped
//
//  A restore over a guest deletes it first, so every reason to refuse is looked for while it still runs. The rules are
//  Proxmox's own, read from its source (pve-container 6.1, qemu-server 9.2):
//    * a container: every disk it has now is deleted, the unused ones too, and the new disks are made BEFORE the old
//      ones go, so both must fit at once;
//    * a VM: a disk it has now is deleted when the BACKUP has a disk in the same slot, and kept (as an unused disk)
//      when it has not. backup=0 on the disk of today does not save it. The old disks go before the new ones are made;
//    * an API token may not restore a container whose backup has a bind mount or a passed-through device, and raw
//      lxc.* lines are dropped with a warning.
// =============================================================================

import { lockGuest } from '../../guest-lock'
import { sizeBytes } from '../../guest-disk'
import { BackupRefusal, kindOf, NODE_OK, seg, sidOf, type Loaded } from './context'
import { inBackups } from './plan'
import { checkSource, nameOf, rootStorage, statusOf, type Env, type Source } from './restore'

type Conf = Record<string, unknown>
/** A line of one of Proxmox's lists: nothing in it is taken for granted. */
export type Row = Record<string, unknown>
export interface OverParams {
  source: Source; node: string; vmid: number; confirmName: string
  /** What to keep of the current state: a new backup, or nothing (acknowledged). A snapshot is no way back: the restore deletes it. */
  safety: 'backup' | 'none'
  startAfter: boolean
  /** The cluster-wide page asks for the number typed, not the name. */
  confirmId?: string
  /** Where the disks go; without it a container goes back to its own root storage and a VM to where its disks were. */
  storage?: string
  /** Where the safety backup is written (default: the first storage of this backup server). */
  safetyStorage?: string
}

const refuse = (code: string, m: string): never => { throw new BackupRefusal(code, `${m} Nothing was changed.`, 409) }

/** The safety net a request asks for (a backup when it names none). */
export function overSafety(v: unknown): OverParams['safety'] {
  if (v === 'snapshot') throw new BackupRefusal('snapshot_not_kept', 'A snapshot cannot be the way back: restoring over a guest deletes its snapshots too. Choose to back it up first.', 409)
  return v === 'none' ? 'none' : 'backup'
}

const VM_SLOT = /^(?:(?:scsi|virtio|sata|ide)\d+|efidisk0|tpmstate0)$/
const isDisk = (k: string, v: unknown, type: 'lxc' | 'qemu') => (type === 'lxc' ? /^(rootfs|mp\d+|unused\d+)$/ : VM_SLOT).test(k) && !String(v).trim().startsWith('/') && !/(?:^|,)media=cdrom/.test(String(v)) && !/^none(?:,|$)/.test(String(v))
const volumeOf = (v: unknown) => String(v).split(',')[0].replace(/^(?:file|volume)=/, '')
const notInBackups = (v: unknown) => /(?:^|,)backup=(0|no|off|false)(?:,|$)/i.test(String(v))
const names = (o: Conf, keys: string[]) => keys.map(k => `${k} (${volumeOf(o[k])})`).join(', ')
/** The disks in a config, by slot. */
export const disksIn = (type: 'lxc' | 'qemu', conf: Conf): Record<string, string> => Object.fromEntries(Object.entries(conf).filter(([k, v]) => isDisk(k, v, type)).map(([k, v]) => [k, volumeOf(v)]))

/** A backup's own config, as Proxmox gives it (vzdump/extractconfig): its settings, its raw lxc lines, and which VM slots it has a disk for. */
export interface BackupConf { conf: Conf; lxc: string[]; slots: string[] }
export function parseBackupConf(raw: unknown): BackupConf | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const out: BackupConf = { conf: {}, lxc: [], slots: [] }
  for (const line of raw.split('\n')) {
    if (/^\s*\[/.test(line)) break   // snapshots and pending changes come after the config itself
    const map = /^#qmdump#map:([^:\s]+):/.exec(line), kv = /^([A-Za-z][\w.-]*)\s*[:=]\s*(.*?)\s*$/.exec(line)
    if (map) out.slots.push(map[1])
    else if (kv && kv[1].startsWith('lxc.')) out.lxc.push(line.trim())
    else if (kv) out.conf[kv[1]] = kv[2]
  }
  return Object.keys(out.conf).length ? out : null
}

/** The disks the restore deletes, and those of them that no backup has. */
export function diskFate(type: 'lxc' | 'qemu', now: Conf, b: BackupConf, safety: OverParams['safety']): { deleted: string[]; lost: string[]; kept: string[] } {
  const all = Object.keys(now).filter(k => isDisk(k, now[k], type)).sort()
  if (type === 'qemu') {
    const deleted = all.filter(k => b.slots.includes(k))
    return { deleted, lost: deleted.filter(k => notInBackups(now[k])), kept: all.filter(k => !b.slots.includes(k)) }
  }
  // Without a safety backup, what this backup does not have is gone too.
  const lost = all.filter(k => k !== 'rootfs' && (!inBackups(now[k]) || k.startsWith('unused') || (safety === 'none' && !inBackups(b.conf[k]))))
  return { deleted: all, lost, kept: [] }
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
export const unlockWords = (type: 'lxc' | 'qemu', vmid: number, node: string, lock: string) =>
  `Proxmox still has it locked ("${lock}") and no task is running for it: a task was cut off, for example by a power cut. Check the guest's disks in Proxmox. If they are all there, run this on ${node} as root: ${type === 'lxc' ? 'pct' : 'qm'} unlock ${vmid}.`

/** Proxmox's own task list for one guest: what runs now. */
export const runningFor = (env: Env, node: string, vmid: number): Promise<Row[]> =>
  env.pve.fetchStrict<Row[]>(`/nodes/${seg(node)}/tasks?vmid=${vmid}&source=active`).then(r => (Array.isArray(r) ? r.filter(t => !t?.endtime) : Promise.reject(new Error('no list'))))

export interface OverPlan {
  name: string; type: 'lxc' | 'qemu'; volid: string; conf: Conf
  /** The HA state it has now; null: HA does not run it ("ignored" counts as that, as in Proxmox). */
  ha: string | null
  running: boolean; sourceProtected: boolean; fate: ReturnType<typeof diskFate>; storage?: string; safetyStorage?: string
}

/** Every check, on what Proxmox says now. Throws a refusal, or returns the plan; changes nothing. */
export async function checkOver(env: Env, l: Loaded, p: OverParams): Promise<OverPlan> {
  const { name, type } = validateOver(l, p)
  const node = `/nodes/${seg(p.node)}`, base = `${node}/${type}/${p.vmid}`
  const conf = await must(env.pve.fetchStrict<Conf>(`${base}/config`), `The configuration of ${name}`)
  const running = (await must(statusOf(env, p.node, type, p.vmid), `The state of ${name}`))?.status !== 'stopped'

  // HyperProx cannot restore the guest it runs in: it would switch itself off half-way. A stopped guest is never that one.
  if (env.own !== 'elsewhere' && running) {
    const own = env.own ? await env.own().catch(() => null) : null
    if (own === p.vmid) refuse('own_guest', `HyperProx itself runs in ${name}. It would switch itself off half-way and could not finish. Restore it on ${p.node} in Proxmox.`)
    if (own === null) refuse('own_guest_unknown', `HyperProx cannot tell which guest it runs in itself, so it cannot rule out that it is ${name}. If it is not, shut ${name} down in Proxmox first, then restore over it here.`)
  }

  const haRows = await must(env.pve.fetchStrict<Row[]>('/cluster/ha/resources'), 'The HA settings')
  if (!Array.isArray(haRows)) refuse('unread', 'The HA settings could not be read.')
  const haRow = haRows.find(r => String(r?.sid) === sidOf({ type, vmid: p.vmid })), ha = !haRow || haRow.state === 'ignored' ? null : String(haRow.state ?? 'started')
  if ((ha === 'stopped' || ha === 'disabled') && running) refuse('ha_busy', `HA is set to keep ${name} off, but it is running. Wait until HA has stopped it, or change that first.`)

  if (conf.lock) {
    const active = await must(runningFor(env, p.node, p.vmid), 'The running tasks')
    refuse('locked', active.length ? `${name} is locked (${String(conf.lock)}): a task is working on it. Try again when it has finished.` : `${name}: ${unlockWords(type, p.vmid, p.node, String(conf.lock))}`)
  }
  if (/^(1|yes|on|true)$/i.test(String(conf.protection ?? ''))) refuse('protected', `${name} has Protection switched on in Proxmox (Options), so Proxmox will not delete it. Switch it off there first.`)
  const pending = await must(env.pve.fetchStrict<Row[]>(`${base}/pending`), 'The changes that wait for a restart')
  const waiting = (Array.isArray(pending) ? pending : []).filter(x => x && ('pending' in x || x.delete)).map(x => String(x.key))
  if (waiting.length) refuse('pending', `${name} has changes that wait for a restart (${waiting.join(', ')}). Restart it or undo them first.`)

  const tasks = await must(env.pve.fetchStrict<Row[]>('/cluster/tasks'), 'The cluster task list')
  if (!Array.isArray(tasks)) refuse('unread', 'The cluster task list could not be read, so HyperProx cannot tell whether a backup of this guest is running.')
  if (tasks.some(t => t?.type === 'vzdump' && !t?.endtime && ['', String(p.vmid)].includes(String(t?.id ?? '')))) refuse('backup_running', 'A backup is running. Try again when it has finished.')

  const volid = await checkSource(env, l, p.source, p.node)
  const row = (await backupsOf(env, p.node, p.source.storage, p.vmid)).find(r => r.volid === volid)
  const b = parseBackupConf(await must(env.pve.fetchStrict<string>(`${node}/vzdump/extractconfig?volume=${seg(volid)}`, 'GET', undefined, 120_000), 'The configuration in that backup'))
  if (!b || (type === 'qemu' && !b.slots.length)) return refuse('unread', 'The configuration in that backup could not be read, so HyperProx cannot tell which disks the restore would delete.')
  const byHand = `As root on ${p.node} it works: pct restore ${p.vmid} ${volid} --force 1. Stop the container and back it up first.`
  if (type === 'lxc') {
    const host = Object.entries(b.conf).filter(([k, v]) => /^(rootfs|mp\d+)$/.test(k) && /^(?:volume=)?\//.test(String(v))).map(([k]) => k)
    if (host.length) refuse('bind_mounts', `That backup has folders or devices of the node mounted into the container (${host.join(', ')}), and Proxmox lets only root restore those. ${byHand}`)
    if (b.lxc.length) refuse('raw_lxc', `That backup has hand-written LXC settings (${b.lxc.slice(0, 3).join('; ')}${b.lxc.length > 3 ? '; …' : ''}). Restored from here, Proxmox would leave them out. ${byHand}`)
  }

  const fate = diskFate(type, conf, b, p.safety)
  if (fate.lost.length) refuse('disks_not_in_backups', `The restore would delete ${names(conf, fate.lost)} of ${name}, and ${fate.lost.length > 1 ? 'those disks are' : 'that disk is'} left out of its backups. Restore the backup as a new guest instead, or have ${fate.lost.length > 1 ? 'them' : 'it'} backed up first.`)

  // The proof, after a failure, that nothing was deleted. When Proxmox does not show HyperProx a disk, there is no such proof.
  const hidden = await must(missingDisks(env, p.node, p.vmid, Object.values(disksIn(type, conf))), `The disks of ${name}`)
  if (hidden.length) refuse('disks_unseen', `Proxmox does not list ${hidden.join(', ')} as a disk of ${name}. The disk is missing or belongs to another guest, or HyperProx's Proxmox token may not see it (it needs VM.Config.Disk). Without that, HyperProx could not tell whether the guest is whole if the restore failed.`)

  const storage = p.storage ?? (type === 'lxc' ? rootStorage(conf) ?? undefined : undefined)
  await checkRoom(env, l, p, type, b, storage, Number(row?.size) || 0)
  const safetyStorage = p.safety === 'backup' ? p.safetyStorage ?? l.mine[0]?.storage : undefined
  if (p.safety === 'backup') {
    if (!safetyStorage) refuse('no_safety_storage', 'There is no storage to write the safety backup to.')
    const s = await must(env.pve.fetchStrict<Row>(`${node}/storage/${seg(safetyStorage!)}/status`), `The storage ${safetyStorage}`)
    if (!Number(s?.active) || !Number(s?.avail)) refuse('no_safety_storage', `${safetyStorage} is not available on ${p.node} or is full, so the safety backup cannot be written.`)
    // A node can leave paths out of every container backup (/etc/vzdump.conf): the safety backup would not have them.
    if (type === 'lxc') {
      const d = await must(env.pve.fetchStrict<Row>(`${node}/vzdump/defaults?storage=${seg(safetyStorage!)}`), `The backup settings of ${p.node}`)
      if (String(d?.['exclude-path'] ?? '')) refuse('node_excludes', `${p.node} leaves paths out of every backup (exclude-path in /etc/vzdump.conf: ${String(d['exclude-path'])}), so the safety backup would not have them.`)
    }
  }
  return { name, type, volid, conf, ha, running, sourceProtected: Number(row?.protected) === 1, fate, storage, safetyStorage }
}

/** Which of these volumes Proxmox does not list for the guest. */
export async function missingDisks(env: Env, node: string, vmid: number, disks: string[]): Promise<string[]> {
  const seen = new Set<string>()
  for (const storage of new Set(disks.map(d => d.split(':')[0]))) {
    const rows = await env.pve.fetchStrict<Row[]>(`/nodes/${seg(node)}/storage/${seg(storage)}/content?vmid=${vmid}`)
    if (!Array.isArray(rows)) throw new Error(`the disks on ${storage} cannot be listed`)
    for (const r of rows) seen.add(String(r?.volid))
  }
  return disks.filter(d => !seen.has(d))
}

export const backupsOf = async (env: Env, node: string, storage: string, vmid: number): Promise<Row[]> => {
  const r = await env.pve.fetchStrict<Row[]>(`/nodes/${seg(node)}/storage/${seg(storage)}/content?content=backup&vmid=${vmid}`)
  return Array.isArray(r) ? r : []
}

/** Room for the new disks. A thick volume takes its full size at once; a thin one what is in it, which the backup's size tells roughly. */
async function checkRoom(env: Env, l: Loaded, p: OverParams, type: 'lxc' | 'qemu', b: BackupConf, storage: string | undefined, backupSize: number): Promise<void> {
  if (!storage || (type === 'qemu' && !p.storage)) return   // a VM's old disks go first and the new ones take their place
  const s = await must(env.pve.fetchStrict<Row>(`/nodes/${seg(p.node)}/storage/${seg(storage)}/status`), `The storage ${storage}`)
  if (!Number(s?.active)) refuse('no_room', `The storage ${storage} is not available on ${p.node}.`)
  const full = Object.entries(b.conf).filter(([k, v]) => (type === 'lxc' ? k === 'rootfs' || (/^mp\d+$/.test(k) && inBackups(v)) : b.slots.includes(k)))
    .reduce((n, [, v]) => n + (sizeBytes(/(?:^|,)size=([^,]+)/.exec(String(v))?.[1]) ?? 0), 0)
  const cfg = l.storages.find(x => x.storage === storage) as (Record<string, unknown> & { type?: string }) | undefined
  const thick = cfg?.type === 'lvm' || (type === 'qemu' && cfg?.type === 'zfspool' && !Number(cfg.sparse))
  const need = thick ? full : Math.min(full || Infinity, backupSize), avail = Number(s?.avail)
  const gb = (n: number) => `${Math.ceil(n / 1024 ** 3)} GB`
  if (Number.isFinite(avail) && need > avail) refuse('no_room', `${storage} has ${gb(avail)} free and the restored guest needs about ${gb(need)}.${type === 'lxc' ? ' Proxmox makes the new disks before it deletes the old ones, so both must fit.' : ''}`)
}

/** One change per guest: a disk change or another restore waits. */
export function holdGuest(env: Env, vmid: number): () => void { return lockGuest(vmid, 'a restore', env.cluster) }
