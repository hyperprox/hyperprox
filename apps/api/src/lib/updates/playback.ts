// =============================================================================
//  HyperProx — Updates: would restarting this machine interrupt playback?
//
//  Somebody watching Plex holds back a restart only when that restart would take something playback needs away:
//    - the guest Plex runs in, and the node that guest is on now (read each time: HA may have moved it);
//    - the machine the live-TV source runs on (Plex's own tuner list), and the node under it;
//    - a node or guest that serves the files those guests use (an NFS or SMB share);
//    - a node whose OSDs hold data of a Ceph pool they use that would be out of reach with the node down (one copy,
//      or fewer than min_size left), or the only metadata server of their CephFS. A replicated pool and a standby do not count.
//
//  Everything is read live and changes nothing. Whatever cannot be read is "unknown", which waits as before, with
//  the reason in words: never "it does not matter".
// =============================================================================

import type { GuestListing, StorageRow, UpdatesExecutor } from './executor'
import { CEPH_LAYOUT_COMMAND, MOUNTS_COMMAND, NODE_ADDRESSES_COMMAND, PLEX_HERE_SCRIPT } from './commands'
import { assessOsdRestart, parseCephLayout, type CephLayout } from './ceph-safety'
import { daemonVerdict, peerFor } from './ceph-checks'
import { configAddresses } from '../wizard-placement'

/** Where Plex is, and the addresses its live-TV tuners are read from. */
export interface PlaybackSource { url: string; liveTv: string[] }

export type Concern = { kind: 'yes' | 'unknown'; why: string } | { kind: 'no' }
export type RestartTarget = { node: string } | { vmid: number }

class CannotTell extends Error {}
const cannot = (why: string): never => { throw new CannotTell(why) }
const said = (e: unknown) => String((e as Partial<Error> | null | undefined)?.message ?? e).slice(0, 200)

export interface Mount { source: string; target: string; type: string; options: string[] }

/** /proc/mounts, with its octal escapes undone. */
export function parseMounts(text: string): Mount[] {
  const un = (s: string) => s.replace(/\\([0-7]{3})/g, (_m, o) => String.fromCharCode(parseInt(o, 8)))
  return text.split('\n').map(l => l.trim().split(/\s+/)).filter(f => f.length >= 4 && f[1].startsWith('/'))
    .map(f => ({ source: un(f[0]), target: un(f[1]), type: f[2], options: f[3].split(',') }))
}

const under = (p: string, dir: string) => dir === '/' || p === dir || p.startsWith(`${dir}/`)
/** The mount a path is on: the deepest one, the last mounted when two share a folder. */
export function mountOf(p: string, mounts: Mount[]): Mount | null {
  let best: Mount | null = null
  for (const m of mounts) if (under(p, m.target) && (!best || m.target.length >= best.target.length)) best = m
  return best
}

/** File systems on the machine's own disks or memory. */
const LOCAL_FS = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'vfat', 'exfat', 'ntfs3', 'fuseblk', 'tmpfs', 'overlay', 'squashfs', 'iso9660'])
const LOCAL_STORAGE = new Set(['lvm', 'lvmthin', 'zfspool', 'btrfs'])
/** Seen inside a guest: file systems whose files come from somewhere else. */
const REMOTE_FS = /^(nfs4?|cifs|smb3|ceph|virtiofs|9p|glusterfs|fuse(\..+)?)$/
const HARMLESS_FUSE = /^fuse\.(lxcfs|snapfuse|portal|gvfsd-fuse)$/

/** The host in `host:/export`, `[v6]:/export`, `//host/share`. */
function serverOf(source: string): string | null {
  return /^\/\/([^/]+)\//.exec(`${source}/`)?.[1] ?? /^\[([^\]]+)\]:/.exec(source)?.[1] ?? /^([^:/]+):/.exec(source)?.[1] ?? null
}

/** The name of a mounted CephFS (`user@fsid.name=/`, or the fs / mds_namespace option), or null for whichever is the default. */
function cephFsOf(m: Mount): string | null {
  const o = m.options.map(x => /^(?:fs|mds_namespace)=(.+)$/.exec(x)?.[1]).find(Boolean)
  return o ?? /^[^@]*@[^.]*\.([^=]+)=/.exec(m.source)?.[1] ?? null
}

/** Every folder or volume a guest's config takes from its node: `store:volume`, or an absolute path. */
export function guestVolumes(type: 'lxc' | 'qemu', cfg: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const [k, v] of Object.entries(cfg)) {
    if (!(type === 'lxc' ? /^(rootfs|mp\d+)$/ : /^((scsi|virtio|sata|ide)\d+|efidisk\d+)$/).test(k)) continue
    const s = String(v), vol = s.split(',')[0].replace(/^(volume|file)=/, '')
    if (/media=cdrom/.test(s) || vol === 'none' || vol === 'cdrom') continue
    out.push(vol)
  }
  for (const x of Array.isArray(cfg.lxc) ? cfg.lxc : []) {
    const [k, v] = Array.isArray(x) ? [String(x[0]), String(x[1] ?? '')] : (String(x).split(/[:=]\s*(.*)/s) as [string, string])
    const src = k === 'lxc.mount.entry' ? v.trim().split(/\s+/)[0] : ''
    if (src.startsWith('/') && !/^\/(dev|proc|sys)(\/|$)/.test(src)) out.push(src)
  }
  return out
}

/** Only a VM, or a container allowed to mount, can hold a network mount its config does not show. */
function mayMountItself(type: 'lxc' | 'qemu', cfg: Record<string, unknown>): boolean {
  return type === 'qemu' || !(cfg.unprivileged === 1 || cfg.unprivileged === '1' || cfg.unprivileged === true) || /(^|,)(mount=|fuse=1)/.test(String(cfg.features ?? ''))
}

/**
 * One look at what playback needs. Reads are shared between the targets asked about, so ask a fresh one each time a
 * restart is about to begin.
 */
export class PlaybackNeeds {
  private nodes = new Map<string, string>()
  private guests = new Map<number, string>()
  private unknown: string | null = null
  private pools = new Map<string, string>()      // Ceph pool -> whose
  private cephfs = new Set<string | null>()      // CephFS names in use; null: whichever this cluster has
  private listing: GuestListing[] = []
  private status: { name: string; online: boolean; ip?: string | null }[] = []
  private storages: StorageRow[] | null = null
  private mounts = new Map<string, Mount[]>()
  private configs = new Map<number, Record<string, unknown>>()
  private layout: CephLayout | null = null
  private addresses: Promise<Addresses> | null = null

  private constructor(private exec: UpdatesExecutor) {}

  static async read(exec: UpdatesExecutor): Promise<PlaybackNeeds> {
    const p = new PlaybackNeeds(exec)
    try { await p.look() } catch (e) { p.unknown ??= said(e) }
    return p
  }

  private async look(): Promise<void> {
    if (!this.exec.playbackSource) return cannot('where Plex runs is not known')
    this.listing = (await this.exec.listGuests()).filter(g => !g.template)
    this.status = (await this.exec.clusterStatus()).nodes
    let src: PlaybackSource
    try { src = await this.exec.playbackSource() } catch (e) { return cannot(said(e)) }
    let u: URL
    try { u = new URL(src.url) } catch { return cannot('the Plex address could not be read') }
    // Behind a web proxy the address is the proxy's, not Plex's own.
    if (!u.port) return cannot('the Plex address has no port, so it may be a web proxy and not Plex itself')
    const host = u.hostname.replace(/^\[|\]$/g, '')
    if (/^(localhost|127\.|::1$)/.test(host)) return cannot('Plex is set up under a loopback address')
    const at = await this.owner(host)
    if (at.kind === 'outside') return cannot(`Plex (${host}) is not on a machine of this cluster, so where its files come from is not known`)
    const queue: GuestListing[] = []
    const need = (o: Owner, what: string) => {
      if (o.kind === 'node') this.nodes.set(o.node, this.nodes.get(o.node) ?? what)
      if (o.kind === 'guest' && !this.guests.has(o.guest.vmid)) { this.guests.set(o.guest.vmid, what); queue.push(o.guest) }
    }
    if (at.kind === 'guest') {
      // The address may be a forwarder's or a proxy's, whatever its port: only the machine Plex runs in counts as Plex.
      const r = await this.exec.guestExec(at.guest, PLEX_HERE_SCRIPT, undefined, 30_000).catch(() => null)
      const here = r?.code === 0 && /HP_PLEX_HERE/.test(r.output), who = `${at.guest.vmid} (${at.guest.name || at.guest.type})`
      if (!here) this.unknown = r?.code === 0 && /HP_PLEX_ELSEWHERE/.test(r.output)
        ? `the Plex address ${host} is guest ${who}, but Plex itself does not run in it (a proxy or a forwarder?)`
        : `whether Plex itself runs in guest ${who} could not be read`
      need(at, here ? 'Plex runs' : 'Plex is reached')
    } else need(at, 'Plex runs')
    // Plex on a node itself: its folders are anywhere on it.
    if (at.kind === 'node') this.unknown = `Plex runs on ${at.node} itself, so where its files come from is not known`
    for (const a of src.liveTv) {
      if (/^(localhost|127\.|::1$)/.test(a)) continue   // beside Plex
      await this.attempt(async () => need(await this.owner(a), 'the live-TV source runs'))
    }
    for (let g = queue.shift(); g; g = queue.shift()) {
      const guest = g
      if (!this.nodes.has(guest.node)) this.nodes.set(guest.node, this.guests.get(guest.vmid)!)
      await this.attempt(() => this.storageOf(guest, need))
    }
    if (this.pools.size || this.cephfs.size) await this.attempt(() => this.ceph())
  }

  /** One part that cannot be read leaves the rest standing: a node known to matter is still known. */
  private async attempt(f: () => Promise<void>): Promise<void> {
    try { await f() } catch (e) { this.unknown ??= said(e) }
  }

  /** Whose address this is: a node's, a running guest's, or a machine outside the cluster. */
  private async owner(host: string): Promise<Owner> {
    let ip: string | null = host
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
      const node = this.status.find(n => n.name === host)
      if (node) return { kind: 'node', node: node.name }
      ip = this.exec.resolveHost ? await this.exec.resolveHost(host).catch(() => null) : null
      if (!ip) return cannot(`the address of ${host} could not be looked up`)
    }
    const running = this.listing.filter(g => g.running)
    const pick = (l: GuestListing[]): Owner | null => l.length > 1 ? cannot(`${ip} belongs to more than one running guest (${l.map(g => g.vmid).join(', ')})`) : l.length ? { kind: 'guest', guest: l[0] } : null
    // What is written down first: it needs no answer from anybody.
    const known = this.status.find(n => n.ip === ip)
    if (known) return { kind: 'node', node: known.name }
    const written = await Promise.all(running.map(async g => ({ g, a: configAddresses(await this.config(g).catch(() => null)) })))
    const byConfig = pick(written.filter(x => x.a.includes(ip!)).map(x => x.g))
    if (byConfig) return byConfig
    // Then every address each node and guest really has: a second one is in no config HyperProx reads.
    const all = await (this.addresses ??= this.readAddresses(running))
    const node = all.nodes.find(n => n.a?.includes(ip!))
    if (node) return { kind: 'node', node: node.name }
    const byAnswer = pick(all.guests.filter(x => x.a?.includes(ip!)).map(x => x.g))
    if (byAnswer) return byAnswer
    const silent = [...all.nodes.filter(n => !n.a).map(n => n.name), ...all.guests.filter(x => !x.a).map(x => `${x.g.vmid}${x.g.name ? ` (${x.g.name})` : ''}`)]
    if (silent.length) return cannot(`${ip} may belong to a machine whose addresses could not be read: ${silent.join(', ')}`)
    return { kind: 'outside' }
  }

  /** Every address of every node and running guest, null for one that did not answer. Read once per look. */
  private async readAddresses(running: GuestListing[]): Promise<Addresses> {
    const [nodes, guests] = await Promise.all([
      Promise.all(this.status.map(async n => {
        const r = n.online ? await this.exec.nodeExec(n.name, NODE_ADDRESSES_COMMAND, undefined, 30_000).catch(() => null) : null
        const a = r?.code === 0 ? [...r.output.matchAll(/\sinet (\d+(?:\.\d+){3})/g)].map(m => m[1]) : []
        return { name: n.name, a: a.length ? a : null }
      })),
      Promise.all(running.map(async g => {
        const a = this.exec.guestAddresses ? await this.exec.guestAddresses(g).catch(() => null) : null
        return { g, a: a?.length ? a : null }
      })),
    ])
    return { nodes, guests }
  }

  /** Whether any of these Ceph monitors is one of the nodes, by whichever address. */
  private async monitorsHere(hosts: string[]): Promise<boolean> {
    if (hosts.some(h => this.status.some(n => n.ip === h || n.name === h))) return true
    let blind: unknown = null
    for (const h of hosts) { try { if ((await this.owner(h)).kind === 'node') return true } catch (e) { blind ??= e } }
    if (blind) throw blind
    return false
  }

  private async config(g: GuestListing): Promise<Record<string, unknown>> {
    let c = this.configs.get(g.vmid)
    if (!c) { c = await this.exec.guestConfig(g); this.configs.set(g.vmid, c) }
    return c
  }

  private async nodeMounts(node: string): Promise<Mount[]> {
    let m = this.mounts.get(node)
    if (!m) {
      const r = await this.exec.nodeExec(node, MOUNTS_COMMAND, undefined, 30_000)
      m = r.code === 0 ? parseMounts(r.output) : []
      if (!m.length) return cannot(`what is mounted on ${node} could not be read`)
      this.mounts.set(node, m)
    }
    return m
  }

  private async storageOf(g: GuestListing, need: (o: Owner, what: string) => void): Promise<void> {
    const cfg = await this.config(g)
    const files = `files ${g.vmid} (${g.name || g.type}) uses are served`
    for (const vol of guestVolumes(g.type, cfg)) {
      await this.attempt(() => vol.startsWith('/') ? this.path(g, vol, need, files) : this.storage(g, vol.split(':')[0], need, files))
    }
    if (!mayMountItself(g.type, cfg)) return
    const r = await this.exec.guestExec(g, MOUNTS_COMMAND, undefined, 30_000).catch((e: unknown) => ({ code: -1, output: said(e) }))
    const inside = r.code === 0 ? parseMounts(r.output) : []
    if (!inside.length) return cannot(`what is mounted inside ${g.vmid} (${g.name || g.type}) could not be read`)
    // A container also lists what its node bound into it: judged as the node's mount, which says more.
    const outer = g.type === 'lxc' ? await this.nodeMounts(g.node) : []
    for (const x of inside.filter(x => REMOTE_FS.test(x.type) && !HARMLESS_FUSE.test(x.type))) await this.attempt(() => this.mount(outer.find(o => o.source === x.source && o.type === x.type) ?? x, `inside ${g.vmid}`, need, files))
  }

  private async path(g: GuestListing, p: string, need: (o: Owner, what: string) => void, files: string): Promise<void> {
    const m = mountOf(p, await this.nodeMounts(g.node))
    if (!m) return cannot(`where ${p} on ${g.node} is stored could not be read`)
    await this.mount(m, `on ${g.node}`, need, files)
  }

  private async mount(m: Mount, where: string, need: (o: Owner, what: string) => void, files: string): Promise<void> {
    if (LOCAL_FS.has(m.type)) {
      if (/^\/dev\/rbd/.test(m.source)) return cannot(`${m.target} ${where} is a hand-mapped Ceph disk, and which pool it is in is not known`)
      return
    }
    if (m.type === 'ceph' || m.type === 'fuse.ceph' || m.type === 'fuse.ceph-fuse') {
      if (!await this.ownCephFs(m)) return cannot(`${m.target} ${where} is a CephFS, and whether it is this cluster's own is not known`)
      this.cephfs.add(cephFsOf(m)); return
    }
    const host = /^(nfs4?|cifs|smb3)$/.test(m.type) ? serverOf(m.source) : null
    if (!host) return cannot(`${m.target} ${where} is a ${m.type} mount, and where its files are is not known`)
    need(await this.owner(host), files)
  }

  /** This cluster's own CephFS: its monitors are these nodes, or it is where Proxmox mounts one of its own. */
  private async ownCephFs(m: Mount): Promise<boolean> {
    const mons = (m.options.map(x => /^mon_addr=(.+)$/.exec(x)?.[1]).find(Boolean) ?? (/^[^@=]+:\//.test(m.source) ? m.source.replace(/:\/.*$/, '') : ''))
      .split(/[,/]/).map(h => h.replace(/^\[?(?:v[12]:)?/, '').replace(/[\]:].*$/, '')).filter(Boolean)
    if ((await this.storageList()).some(s => s.type === 'cephfs' && !s.monhost && m.target === (s.path ?? `/mnt/pve/${s.storage}`))) return true
    return this.monitorsHere(mons)
  }

  private async storageList(): Promise<StorageRow[]> {
    if (!this.storages) {
      if (!this.exec.storageRows) return cannot('the storage list could not be read')
      this.storages = await this.exec.storageRows()
    }
    return this.storages
  }

  private async storage(g: GuestListing, id: string, need: (o: Owner, what: string) => void, files: string): Promise<void> {
    const s = (await this.storageList()).find(x => String(x?.storage) === id)
    if (!s) return cannot(`storage ${id} is not in the storage list`)
    const type = String(s.type)
    if (LOCAL_STORAGE.has(type) && !(s.shared === 1 || s.shared === true || s.shared === '1')) return
    if (type === 'rbd' || type === 'cephfs') {
      if (s.monhost) {
        // Another Ceph cluster, unless its monitors are these nodes.
        const mons = String(s.monhost).split(/[\s,;]+/).filter(Boolean).map(h => h.replace(/^\[|\]$|:\d+$/g, ''))
        if (!await this.monitorsHere(mons)) { for (const h of mons) need(await this.owner(h), files); return }
      }
      if (type === 'cephfs') this.cephfs.add(s['fs-name'] ? String(s['fs-name']) : null)
      else for (const p of [s.pool ?? 'rbd', s['data-pool']]) if (p) this.pools.set(String(p), files)
      return
    }
    if (type === 'dir' && s.path) return this.path(g, String(s.path), need, files)
    if (type === 'nfs' || type === 'cifs') { need(await this.owner(String(s.server)), files); return }
    return cannot(`where storage ${id} (${type}) keeps its data is not known`)
  }

  /** The nodes a pool in use would lose data or stop with. */
  private async ceph(): Promise<void> {
    const via = this.status.filter(n => n.online).map(n => n.name).sort()[0]
    if (!via) return cannot('no node is online to ask Ceph')
    try { this.layout = parseCephLayout((await this.exec.nodeExec(via, CEPH_LAYOUT_COMMAND, undefined, 120_000)).output) }
    catch (e) { return cannot(`the Ceph layout could not be read: ${said(e)}`) }
    const l = this.layout
    for (const fs of this.cephfs) {
      const mine = l.pools.filter(p => p.cephfs.length && (fs === null || p.cephfs.includes(fs)))
      if (!mine.length) return cannot(`which Ceph pools ${fs ? `CephFS ${fs}` : 'CephFS'} uses could not be read`)
      for (const p of mine) this.pools.set(p.name, 'media')
    }
    const gone = [...this.pools.keys()].filter(p => !l.pools.some(x => x.name === p))
    if (gone.length) return cannot(`Ceph has no pool named ${gone.join(', ')}`)
    for (const n of this.status) {
      const osds = [...new Set([...(l.osdsByHost[n.name] ?? []), ...Object.entries(l.osdHost).filter(([, h]) => h === n.name).map(([id]) => Number(id))])]
      if (!osds.length || this.nodes.has(n.name)) continue
      const hit = assessOsdRestart(l, osds).find(b => this.pools.has(b.pool))
      if (hit) this.nodes.set(n.name, `the Ceph pool ${hit.pool}, which playback uses, needs its disks: they are`)
    }
  }

  async of(t: RestartTarget): Promise<Concern> {
    if ('vmid' in t) {
      const why = this.guests.get(t.vmid)
      return why ? { kind: 'yes', why: `${why} in it` } : this.unknown ? { kind: 'unknown', why: this.unknown } : { kind: 'no' }
    }
    const why = this.nodes.get(t.node)
    if (why) return { kind: 'yes', why: `${why} on it` }
    if (this.unknown) return { kind: 'unknown', why: this.unknown }
    if (this.cephfs.size) {
      try {
        const v = await daemonVerdict(this.exec, 'mds', t.node, await peerFor(this.exec, t.node))
        if (!v.ok) return v.ids.length ? { kind: 'yes', why: `no other Ceph metadata server could take over from it (${v.reason})` } : { kind: 'unknown', why: v.reason }
      } catch (e) { return { kind: 'unknown', why: `its Ceph metadata servers could not be read: ${said(e)}` } }
    }
    return { kind: 'no' }
  }
}

interface Addresses { nodes: { name: string; a: string[] | null }[]; guests: { g: GuestListing; a: string[] | null }[] }
type Owner = { kind: 'node'; node: string } | { kind: 'guest'; guest: GuestListing } | { kind: 'outside' }

type OneOrMore<T> = T | T[] | null | undefined
interface DvrAnswer { MediaContainer?: { Dvr?: OneOrMore<{ Device?: OneOrMore<{ uri?: unknown }> }> } }

/** The tuner addresses in Plex's /livetv/dvrs answer. A tuner plugged into the machine itself (usb, dvb) has none. */
export function tunerHosts(body: unknown): string[] {
  const list = <T>(v: OneOrMore<T>): T[] => (Array.isArray(v) ? v : v ? [v] : [])
  const out = new Set<string>()
  for (const d of list((body as DvrAnswer | null | undefined)?.MediaContainer?.Dvr)) for (const dev of list(d?.Device)) {
    const uri = String(dev?.uri ?? '')
    if (!uri) throw new Error('Plex lists a live-TV tuner without an address')
    if (!/^https?:/i.test(uri)) continue
    out.add(new URL(uri).hostname.replace(/^\[|\]$/g, ''))
  }
  return [...out]
}
