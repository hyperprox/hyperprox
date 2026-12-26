// =============================================================================
//  HyperProx — Proxmox Backup Server: restoring a guest
//
//  Three ways, all through the cluster's own Proxmox API with HyperProx's own credentials (the backup server's
//  read-only token is never widened for this):
//    restoreNew   a new guest: new ID (and, for a container, address) from the naming rule, a node and storage chosen
//                 by the person, and by default its network disconnected (link_down) before it ever starts;
//    restoreOver  over the original (over.ts);
//    files        browse the backup and download chosen files (Proxmox's file-restore).
//  Each restore is a tracked job (jobstore.ts) with live output, and every step is read back.
// =============================================================================

import { waitPveTask, type TaskState } from '../../pve-task'
import { BackupRefusal, form, NODE_OK, seg, type Loaded, type Pve } from './context'
import { type JobCtx } from './jobstore'
import { containerNameserver, dnsList, dnsProblem, ipv6Only, isLoopback } from '../../guest-dns'

export const TEST_TAG = 'hpx-restore-test'
export const RESTORE_TAG = 'hpx-restored'

export interface Env {
  pve: Pve; sleep?: (ms: number) => Promise<void>; pollMs?: number; now?: () => number
  /** The cluster this is about (lib/guest-lock.ts). */
  cluster?: string
  /** A critical notice, for a guest that may be damaged. */
  alert?: (vmid: number, title: string, lines: string[]) => Promise<void>
}
export const nowOf = (e: Env): number => (e.now ? e.now() : Date.now())
export const sleepOf = (e: Env) => e.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))

// ── pure helpers ────────────────────────────────────────────────────────────

export const iso = (t: number): string => new Date(t * 1000).toISOString().replace('.000Z', 'Z')
/** The volume id Proxmox uses for a snapshot on a PBS storage. */
export const volidOf = (storage: string, type: 'vm' | 'ct', id: number | string, time: number): string => `${storage}:backup/${type}/${id}/${iso(time)}`

/** Every netN of a config with link_down=1 (the guest has a NIC but no link). */
export function linkDownNets(config: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(config)) if (/^net\d+$/.test(k) && typeof v === 'string') out[k] = /(?:^|,)link_down=/.test(v) ? v.replace(/link_down=\d/, 'link_down=1') : `${v},link_down=1`
  return out
}
export const allLinkDown = (config: Record<string, unknown>): boolean => {
  const nets = Object.entries(config).filter(([k, v]) => /^net\d+$/.test(k) && typeof v === 'string')
  return nets.every(([, v]) => /(?:^|,)link_down=1/.test(String(v)))
}
/** A container's net0 with a new static address (the prefix is kept); DHCP and "manual" are left alone. Null when nothing was changed. */
export function withContainerIp(net: string, cidr: string): string | null {
  const m = /(?:^|,)ip=([^,]+)/.exec(net)
  if (!m || m[1] === 'dhcp' || m[1] === 'manual' || m[1] === 'dhcp6') return null
  return net.replace(/(^|,)ip=[^,]+/, `$1ip=${cidr}`)
}
export const withTag = (tags: unknown, tag: string): string => [...new Set(String(tags ?? '').split(/[;,\s]+/).filter(Boolean).concat(tag))].join(';')
export const hasTag = (tags: unknown, tag: string): boolean => String(tags ?? '').split(/[;,\s]+/).includes(tag)
export const rootStorage = (config: Record<string, unknown>): string | null => /^([A-Za-z0-9][A-Za-z0-9_.-]*):/.exec(String(config.rootfs ?? ''))?.[1] ?? null
export const nameOf = (config: Record<string, unknown> | null, vmid: number): string => String(config?.hostname ?? config?.name ?? vmid)

// ── tasks ───────────────────────────────────────────────────────────────────

/** Proxmox says this task ended, and that it failed (as opposed to not knowing how it ended). */
export class TaskFailed extends Error {}

/** Says it once when Proxmox has given no answer for three minutes: in the job, and to `tell`. */
export function silence(c: JobCtx, node: string, what: string, tell?: (words: string) => Promise<unknown> | undefined): (ms: number) => Promise<void> {
  let said = false
  return async ms => {
    if (said || ms < 180_000) return
    said = true
    const words = `${node} has not answered for ${Math.round(ms / 60_000)} minutes, so HyperProx cannot see how ${what} is doing. The node may be down: look at it. HyperProx keeps asking.`
    c.log(words); await c.flush(); await tell?.(words)
  }
}
/**
 * Waits for one task, its log copied into the job. Without `timeoutMs`: as long as Proxmox says it runs. Returns what Proxmox
 * warned about, or null. When Proxmox stops answering, the job says so within minutes and goes on asking for `blindMs`.
 */
export async function waitTask(env: Env, c: JobCtx, node: string, upid: unknown, o: { timeoutMs?: number; blindMs?: number; onSilent?: (words: string) => Promise<unknown> | undefined; what: string }): Promise<string | null> {
  if (typeof upid !== 'string' || !upid.startsWith('UPID:') || !NODE_OK.test(node)) throw new Error(`Proxmox did not start the task for ${o.what}.`)
  let from = 0, blind = 0
  const quiet = silence(c, node, `${o.what[0].toLowerCase()}${o.what.slice(1)}`, o.onSilent)
  const warned = await waitPveTask(() => env.pve.fetchStrict<TaskState>(`/nodes/${seg(node)}/tasks/${seg(upid)}/status`), {
    timeoutMs: o.timeoutMs, blindMs: o.blindMs, now: env.now, sleep: sleepOf(env), pollMs: env.pollMs ?? 2000,
    async onPoll() {
      if (blind) { blind = 0; return }   // the log can wait until the node answers
      const log = await env.pve.fetchStrict<Array<{ n: number; t: string }>>(`/nodes/${seg(node)}/tasks/${seg(upid)}/log?start=${from}&limit=200`).catch(() => [])
      for (const l of Array.isArray(log) ? log : []) { c.log(l.t); from = Math.max(from, l.n) }
      await c.flush(false)
    },
    onBlind(ms) { blind = ms; return quiet(ms) },
    failed: exit => new TaskFailed(`${o.what} failed: ${exit.slice(0, 200)}`),
    late: () => new Error(`${o.what} did not finish in time (the task is still on Proxmox: ${upid}).`),
  })
  if (warned) c.log(`${o.what} is done; Proxmox noted ${warned.toLowerCase()} in the lines above.`)
  return warned
}

export async function statusOf(env: Env, node: string, type: string, vmid: number): Promise<any> {
  return env.pve.fetchStrict<any>(`/nodes/${seg(node)}/${type}/${vmid}/status/current`)
}

export async function waitStatus(env: Env, node: string, type: string, vmid: number, want: 'running' | 'stopped', ms: number): Promise<boolean> {
  const sleep = sleepOf(env), end = nowOf(env) + ms
  for (;;) {
    const s = await statusOf(env, node, type, vmid).catch(() => null)
    if (s?.status === want) return true
    if (nowOf(env) > end) return false
    await sleep(env.pollMs ?? 2000)
  }
}

// ── the snapshot to restore ─────────────────────────────────────────────────

export interface Source { storage: string; type: 'vm' | 'ct'; id: number; time: number
  /** The volume ID exactly as the storage lists it. A backup server's is built from the time; a file storage's is not, so the cluster-wide Backups page names it. */
  volid?: string }
export const volidFor = (s: Source): string => s.volid ?? volidOf(s.storage, s.type, s.id, s.time)

/** The snapshot must be listed on the cluster's storage right now (a read-back before anything is touched). */
export async function checkSource(env: Env, l: Loaded, s: Source, node: string): Promise<string> {
  if (!l.mine.some(m => m.storage === s.storage)) throw new BackupRefusal('bad_storage', `${s.storage} is not a storage of this backup server.`)
  const volid = volidFor(s)
  const rows = await env.pve.fetchStrict<any[]>(`/nodes/${seg(node)}/storage/${seg(s.storage)}/content?content=backup&vmid=${s.id}`)
  if (!(Array.isArray(rows) ? rows : []).some(r => r?.volid === volid)) throw new BackupRefusal('no_snapshot', `That backup (${volid}) is not listed on ${s.storage}. It may have been pruned; reload the timeline.`, 404)
  return volid
}

// ── restore as a new guest ──────────────────────────────────────────────────

export interface NewParams {
  source: Source; node: string; storage: string; vmid: number
  /** Static address (CIDR) for a container, from the naming rule; null leaves the network as it was. */
  ip?: string | null
  /** Default true: every NIC gets link_down=1 before the guest first starts. */
  disconnected: boolean
  start: boolean
  /** Added to the guest's tags, and the guard that lets a throwaway be destroyed again. */
  tag?: string
  note?: string
}

export function validateNew(l: Loaded, p: NewParams): void {
  if (!NODE_OK.test(p.node)) throw new BackupRefusal('bad_node', 'Choose a node.')
  if (!Number.isInteger(p.vmid) || p.vmid < 100 || p.vmid > 999_999_999) throw new BackupRefusal('bad_id', 'Give the new guest a number of 100 or more.')
  if (l.guests.some(g => g.vmid === p.vmid)) throw new BackupRefusal('id_taken', `${p.vmid} is already a guest in this cluster. Choose another number.`, 409)
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(p.storage)) throw new BackupRefusal('bad_storage', 'Choose a storage for the disks.')
  if (p.ip && !/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(p.ip)) throw new BackupRefusal('bad_ip', 'The address looks wrong (use 192.0.2.10/24).')
  if (!p.disconnected && !p.ip && p.source.type === 'ct') { /* allowed: the person was warned on the page */ }
}

export async function restoreNew(env: Env, c: JobCtx, l: Loaded, p: NewParams): Promise<Record<string, unknown>> {
  const type = p.source.type === 'ct' ? 'lxc' : 'qemu'
  await c.step('Check the backup')
  validateNew(l, p)
  const volid = await checkSource(env, l, p.source, p.node)
  await c.done('Check the backup', `${volid} is listed; ${p.vmid} is free.`)

  await c.step('Restore')
  const upid = await env.pve.fetchStrict<string>(`/nodes/${seg(p.node)}/${type}`, 'POST',
    type === 'lxc' ? form({ vmid: p.vmid, ostemplate: volid, restore: true, storage: p.storage, unique: true, start: false })
      : form({ vmid: p.vmid, archive: volid, storage: p.storage, unique: true, start: false }))
  await waitTask(env, c, p.node, upid, { what: 'The restore' })
  await c.done('Restore', `${p.vmid} was restored from ${iso(p.source.time)}.`)

  await c.step('Set it up as a copy')
  const base = `/nodes/${seg(p.node)}/${type}/${p.vmid}/config`
  let conf = await env.pve.fetchStrict<Record<string, unknown>>(base)
  const set: Record<string, string | number> = { onboot: 0, tags: withTag(conf.tags, p.tag ?? RESTORE_TAG) }
  if (p.note) set.description = `${String(conf.description ?? '').trim()}\n${p.note}`.trim().slice(0, 4000)
  const notes: string[] = []
  if (type === 'lxc' && p.ip && typeof conf.net0 === 'string') {
    const n = withContainerIp(conf.net0, p.ip)
    if (n) { set.net0 = n; notes.push(`net0 address ${p.ip}`) }
  }
  // A backup of a container that named no DNS server, or one only its old node could reach, would come back without lookups.
  // A loopback address was set by hand for a resolver inside the container: it came back with it, so it stays.
  if (type === 'lxc' && !dnsList(conf.nameserver).some(a => !dnsProblem(a) || isLoopback(a))) {
    set.nameserver = await containerNameserver(q => env.pve.fetchStrict(q), p.node, undefined, { v6: ipv6Only(conf) })
    notes.push(`DNS server ${set.nameserver}`)
  }
  if (p.disconnected) { Object.assign(set, linkDownNets({ ...conf, ...(set.net0 ? { net0: set.net0 } : {}) })); notes.push('every network link down') }
  await env.pve.fetchStrict(base, 'PUT', form(set))
  conf = await env.pve.fetchStrict<Record<string, unknown>>(base)
  if (p.disconnected && !allLinkDown(conf)) throw new Error(`${p.vmid} was restored, but its network is NOT disconnected after the change, so it was not started. Disconnect it by hand before starting it.`)
  if (String(conf.onboot ?? 0) !== '0') throw new Error(`${p.vmid} still starts at boot after the change; it was not started.`)
  await c.done('Set it up as a copy', `Read back: ${notes.join(', ') || 'no network change'}, does not start at boot.`)

  let running = false
  if (p.start) {
    await c.step('Start it')
    const up = await env.pve.fetchStrict<string>(`/nodes/${seg(p.node)}/${type}/${p.vmid}/status/start`, 'POST')
    await waitTask(env, c, p.node, up, { what: 'The start', timeoutMs: 300_000 }).catch(async e => { throw e })
    running = await waitStatus(env, p.node, type, p.vmid, 'running', 60_000)
    if (!running) throw new Error(`${p.vmid} did not reach running.`)
    await c.done('Start it', p.disconnected ? 'It is running with its network disconnected.' : 'It is running.')
  } else await c.log('Left stopped.')
  return { vmid: p.vmid, node: p.node, type, running, disconnected: p.disconnected, ip: p.ip ?? null }
}

// ── single files ────────────────────────────────────────────────────────────

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64')
export interface FileRow { name: string; path: string; type: 'dir' | 'file' | 'link' | 'other'; size: number | null; mtime: number | null }

/** The base64 file path Proxmox returned, decoded; never trusted beyond display and being passed back. */
export function fileRows(raw: unknown): FileRow[] {
  return (Array.isArray(raw) ? raw : []).slice(0, 2000).map((r: any) => {
    let path = ''
    // Proxmox answers inner paths without the leading slash ("root.pxar.didx/etc"): put it back.
    try { path = Buffer.from(String(r?.filepath ?? ''), 'base64').toString('utf8') } catch { path = '' }
    if (path && !path.startsWith('/')) path = `/${path}`
    const t = String(r?.type ?? '')
    return { name: String(r?.text ?? path.split('/').pop() ?? '').slice(0, 300), path, type: t === 'd' ? 'dir' : t === 'f' ? 'file' : t === 'l' ? 'link' : 'other', size: Number.isFinite(Number(r?.size)) ? Number(r.size) : null, mtime: Number.isFinite(Number(r?.mtime)) ? Number(r.mtime) : null } as FileRow
  }).filter(r => r.path.startsWith('/') || r.path === '')
}

export const cleanFilePath = (p: unknown): string => {
  const s = String(p ?? '/')
  if (s.length > 4096 || /[\u0000]/.test(s)) throw new BackupRefusal('bad_path', 'That is not a path.')
  return s.startsWith('/') || s === '' ? s || '/' : `/${s}`
}

export async function listFiles(env: Env, l: Loaded, s: Source, node: string, path: string): Promise<FileRow[]> {
  if (!NODE_OK.test(node)) throw new BackupRefusal('bad_node', 'Choose a node.')
  const volid = volidFor(s)
  if (!l.mine.some(m => m.storage === s.storage)) throw new BackupRefusal('bad_storage', `${s.storage} is not a storage of this backup server.`)
  const raw = await env.pve.fetchStrict<any[]>(`/nodes/${seg(node)}/storage/${seg(s.storage)}/file-restore/list?volume=${seg(volid)}&filepath=${seg(b64(cleanFilePath(path)))}`, 'GET', undefined, 120_000)
  return fileRows(raw)
}

/** The path Proxmox's download takes for a file: the Proxmox path of the volume and the base64 file path. */
export function downloadPath(s: Source, node: string, path: string, asTar: boolean): string {
  return `/nodes/${seg(node)}/storage/${seg(s.storage)}/file-restore/download?volume=${seg(volidFor(s))}&filepath=${seg(b64(cleanFilePath(path)))}${asTar ? '&tar=1' : ''}`
}
