// =============================================================================
//  HyperProx — Backups and restores (cluster-wide): the rules, with no I/O
//
//  What a backup job selects, whether a guest may go into it, what the page must warn about, which jobs a guest that
//  is in no job could join, and how a storage's backup listing is read. Nothing here reads or changes a cluster:
//  service.ts does that, and every rule below is tested without one.
//
//  One rule is generic and never depends on a name or number: a guest that hosts a Proxmox Backup Server is found from
//  the address the cluster's own `pbs` storage points at, and it is never put (by a default, a suggestion, a job
//  edit or "Back up now") into a job that writes to that same server. Backing a server up into itself stalls its own
//  backup and every guest queued behind it.
// =============================================================================

import { addVerdict, coverageOf, deadIds, jobEnabled, jobIds, keepOf, keepString, listsByNumber, SCHEDULE_RE, type CoverGuest, type PveJob, type Verdict } from '../pbs/guest-backups/plan'

export type { CoverGuest, PveJob, Verdict }
export { jobEnabled, jobIds, keepString, listsByNumber }

const on = (v: unknown, d = false): boolean => (v === undefined || v === null ? d : v === true || v === 1 || v === '1')
export const STORAGE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
export const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,63}$/
/** A volume ID as a backup listing gives it: storage, then backup/..., with no way to climb out of that folder. */
export const VOLID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}:backup\/[A-Za-z0-9_.:+\/-]{1,300}$/
export const safeVolid = (v: unknown): string | null => (typeof v === 'string' && VOLID_RE.test(v) && !v.split('/').some(p => p === '..' || p === '.') ? v : null)

// ── storages ────────────────────────────────────────────────────────────────

export interface StorageInfo {
  storage: string; type: string; pbs: boolean
  /** The guest that hosts the backup server this storage writes to (found from its address), or null. */
  serverVmid: number | null
  shared: boolean
}

/** Every storage that takes backups, with the guest behind it when it is a backup server. `serverOf` maps a pbs storage to its guest. */
export function backupStorages(raw: unknown, serverOf: Map<string, number | null>): StorageInfo[] {
  return (Array.isArray(raw) ? raw : [])
    .filter((s: any) => s && typeof s.storage === 'string' && STORAGE_RE.test(s.storage) && !on(s.disable) && String(s.content ?? '').split(',').includes('backup'))
    .map((s: any) => ({ storage: s.storage, type: String(s.type ?? ''), pbs: s.type === 'pbs', serverVmid: s.type === 'pbs' ? serverOf.get(s.storage) ?? null : null, shared: on(s.shared) }))
    .sort((a, b) => a.storage.localeCompare(b.storage))
}

// ── what a job selects ──────────────────────────────────────────────────────

export type Selection = { kind: 'listed'; vmids: number[] } | { kind: 'all'; exclude: number[] } | { kind: 'pool'; pool: string }

export function selectionOf(j: PveJob): Selection {
  if (on(j.all) || (j.exclude && !j.vmid && !j.pool)) return { kind: 'all', exclude: jobIds(j.exclude) }
  if (j.pool) return { kind: 'pool', pool: String(j.pool) }
  return { kind: 'listed', vmids: jobIds(j.vmid) }
}

/** The guests a selection covers right now (templates are never backed up by a job). */
export function selectedGuests(sel: Selection, guests: CoverGuest[], pools: Record<string, number[]>): CoverGuest[] {
  const live = guests.filter(g => !g.template)
  if (sel.kind === 'listed') return live.filter(g => sel.vmids.includes(g.vmid))
  if (sel.kind === 'all') return live.filter(g => !sel.exclude.includes(g.vmid))
  return live.filter(g => (pools[sel.pool] ?? []).includes(g.vmid))
}

// ── the form ────────────────────────────────────────────────────────────────

export interface CleanJob {
  enabled: boolean; schedule: string; storage: string; mode: 'snapshot' | 'suspend' | 'stop'; compress: string
  selection: Selection; comment: string; keep: Record<string, number>; notificationMode: string; mailto: string; node: string; notesTemplate: string
}

export function cleanJobInput(i: any): { job?: CleanJob; errors: string[] } {
  const errors: string[] = []
  const schedule = String(i?.schedule ?? '').trim()
  if (!SCHEDULE_RE.test(schedule)) errors.push('Give a schedule such as "02:00", "sun 01:00" or "mon..fri 21:30".')
  const storage = String(i?.storage ?? '').trim()
  if (!STORAGE_RE.test(storage)) errors.push('Choose where the backups are written.')
  const mode = String(i?.mode ?? 'snapshot')
  if (!['snapshot', 'suspend', 'stop'].includes(mode)) errors.push('Mode is snapshot, suspend or stop.')
  const compress = String(i?.compress ?? 'zstd')
  if (!['0', '1', 'gzip', 'lzo', 'zstd'].includes(compress)) errors.push('Compression is none, gzip, lzo or zstd.')
  const nm = String(i?.notificationMode ?? 'auto')
  if (!['auto', 'notification-system', 'legacy-sendmail'].includes(nm)) errors.push('Notifications are automatic, the notification system or mail.')
  const mailto = String(i?.mailto ?? '').trim()
  if (mailto && !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+(,[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+)*$/.test(mailto)) errors.push('The mail address looks wrong.')
  if (nm === 'legacy-sendmail' && !mailto) errors.push('Mail notifications need an address.')
  const node = String(i?.node ?? '').trim()
  if (node && !/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(node)) errors.push('That node name looks wrong.')
  const s = i?.selection ?? {}
  const nums = (v: unknown) => [...new Set((Array.isArray(v) ? v : []).map(Number))].filter(n => Number.isInteger(n) && n >= 100 && n <= 999_999_999)
  let selection: Selection = { kind: 'listed', vmids: [] }
  if (s.kind === 'all') selection = { kind: 'all', exclude: nums(s.exclude) }
  else if (s.kind === 'pool') {
    const pool = String(s.pool ?? '').trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(pool)) errors.push('Choose a pool.')
    selection = { kind: 'pool', pool }
  } else {
    selection = { kind: 'listed', vmids: nums(s.vmids) }
    if (!selection.vmids.length) errors.push('Choose at least one guest.')
  }
  const comment = String(i?.comment ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 100)
  const notesTemplate = String(i?.notesTemplate ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200)
  if (errors.length) return { errors }
  return { errors, job: { enabled: i?.enabled !== false, schedule, storage, mode: mode as CleanJob['mode'], compress, selection, comment, keep: keepOf(i?.keep), notificationMode: nm, mailto, node, notesTemplate } }
}

/**
 * The parameters Proxmox takes, and (for a change) the ones to clear. Only what the form owns is written: fleecing,
 * bandwidth limits and every other setting the job already has are left exactly as they are.
 */
export function jobParams(j: CleanJob, change: boolean): { set: Record<string, string | number>; clear: string[] } {
  const set: Record<string, string | number> = { enabled: j.enabled ? 1 : 0, schedule: j.schedule, storage: j.storage, mode: j.mode, compress: j.compress }
  const clear: string[] = []
  const opt = (k: string, v: string) => { if (v) set[k] = v; else clear.push(k) }
  opt('comment', j.comment); opt('prune-backups', keepString(j.keep)); opt('mailto', j.mailto); opt('node', j.node); opt('notes-template', j.notesTemplate)
  set['notification-mode'] = j.notificationMode
  const s = j.selection
  if (s.kind === 'listed') { set.vmid = s.vmids.join(','); clear.push('all', 'exclude', 'pool') }
  else if (s.kind === 'all') { set.all = 1; if (s.exclude.length) set.exclude = s.exclude.join(','); else clear.push('exclude'); clear.push('vmid', 'pool') }
  else { set.pool = s.pool; clear.push('vmid', 'all', 'exclude') }
  return { set, clear: change ? [...new Set(clear)] : [] }
}

// ── safety verdicts ─────────────────────────────────────────────────────────

export interface GuestVerdict { vmid: number; name: string; verdict: Verdict }

/**
 * Whether each guest may be backed up by a job writing to `target`. `skip`: guests already in the job before an edit,
 * whose bind-mount, stopped and HA notes were accepted when they went in; the self-backup rule is checked for
 * everyone, always.
 */
export function guestVerdicts(guests: CoverGuest[], target: StorageInfo, mode: string, pbsName: string | undefined, skip: Set<number> = new Set()): GuestVerdict[] {
  return guests.map(g => {
    const v = addVerdict(g, { storage: target.storage, mode }, { targetsThisPbs: target.serverVmid === g.vmid, targetIsPbs: target.pbs, pbsName })
    if (skip.has(g.vmid) && v.refusal?.code !== 'self_backup') return { vmid: g.vmid, name: g.name, verdict: { allowed: true, warnings: [] } }
    return { vmid: g.vmid, name: g.name, verdict: v }
  })
}

/** Guests that would be in a selection but are not live (listed by number, gone from the cluster). */
export const goneIn = (sel: Selection, guests: CoverGuest[]): number[] => sel.kind === 'listed' ? sel.vmids.filter(v => !guests.some(g => g.vmid === v)) : []

// ── problems ────────────────────────────────────────────────────────────────

export interface Problem { code: string; words: string; fix?: string; jobId?: string; vmid?: number }

export function problemsOf(o: { jobs: PveJob[]; guests: CoverGuest[]; storages: StorageInfo[]; pools: Record<string, number[]>; notBackedUp: number; failed: Array<{ vmid: number; name: string; status: string }> }): Problem[] {
  const out: Problem[] = []
  const dead = deadIds(o.jobs, o.guests.map(g => g.vmid))
  if (dead.length) out.push({ code: 'dead_ids', fix: 'dead_ids', words: `${dead.length} backup job entr${dead.length === 1 ? 'y lists' : 'ies list'} a guest that no longer exists (${dead.map(d => `${d.vmid} in ${d.jobId}`).join(', ')}). Proxmox fails the whole job on every node because of one stale number, while every live guest still gets a backup attempt.` })
  const byStorage = new Map(o.storages.map(s => [s.storage, s]))
  for (const j of o.jobs) {
    const t = byStorage.get(String(j.storage))
    if (!t) { out.push({ code: 'storage_gone', jobId: j.id, fix: 'edit_job', words: `Job ${j.id} writes to ${String(j.storage || 'no storage')}, which is not a storage that takes backups (it was removed, disabled or no longer allows backups). The job fails every run.` }); continue }
    for (const g of selectedGuests(selectionOf(j), o.guests, o.pools)) {
      if (t.serverVmid === g.vmid) out.push({ code: 'self_backup', jobId: j.id, vmid: g.vmid, fix: listsByNumber(j) ? 'remove_guest' : 'edit_job', words: `${g.name} (${g.vmid}) hosts the backup server that job ${j.id} writes to. Backing a server up into itself stalls its own backup and every guest queued behind it. Take it out of this job and give it a job that writes to a different storage.` })
      else if (g.type === 'lxc' && g.bindMounts && (j.mode ?? 'snapshot') === 'snapshot' && jobEnabled(j)) out.push({ code: 'bind_snapshot', jobId: j.id, vmid: g.vmid, fix: 'edit_job', words: `${g.name} (${g.vmid}) has a bind mount marked backup=1 and is in snapshot-mode job ${j.id}: a host path cannot be backed up. Set backup=0 on it (a plain bind mount is simply left out), or use suspend or stop mode in a job of its own.` })
    }
  }
  for (const f of o.failed.slice(0, 20)) out.push({ code: 'last_failed', vmid: f.vmid, fix: 'backup_now', words: `The last backup of ${f.name} (${f.vmid}) did not finish cleanly (${f.status || 'failed'}).` })
  if (o.notBackedUp) out.push({ code: 'not_backed_up', fix: 'not_backed_up', words: `${o.notBackedUp} guest${o.notBackedUp === 1 ? ' is' : 's are'} in no enabled backup job.` })
  return out
}

// ── guests that are in no job ───────────────────────────────────────────────

export interface Candidate { id: string; storage: string; mode: string; schedule: string; comment: string; allowed: boolean; why: string | null }

/** For a guest in no job: the jobs it could join, each with whether it may and why not. A job that would back the backup server into itself is never offered as allowed. */
export function candidateJobs(g: CoverGuest, jobs: PveJob[], storages: StorageInfo[], pbsName?: string): Candidate[] {
  const byStorage = new Map(storages.map(s => [s.storage, s]))
  return jobs.filter(j => jobEnabled(j) && listsByNumber(j)).map(j => {
    const t = byStorage.get(String(j.storage))
    const base = { id: j.id, storage: String(j.storage ?? ''), mode: String(j.mode ?? 'snapshot'), schedule: String(j.schedule ?? ''), comment: String(j.comment ?? '').slice(0, 80) }
    if (!t) return { ...base, allowed: false, why: `${base.storage} no longer takes backups.` }
    const v = addVerdict(g, { storage: t.storage, mode: base.mode }, { targetsThisPbs: t.serverVmid === g.vmid, targetIsPbs: t.pbs, pbsName })
    return { ...base, allowed: v.allowed, why: v.refusal?.words ?? null }
  })
}

/** Where a guest that hosts a backup server should be backed up instead: a storage that is not that server. */
export function otherStorages(g: CoverGuest, storages: StorageInfo[]): StorageInfo[] {
  return storages.filter(s => s.serverVmid !== g.vmid)
}

// ── a job run now ───────────────────────────────────────────────────────────

/** The guests a job covers, grouped by the node each runs on (Proxmox's vzdump runs one node at a time). A job tied to one node only runs there. */
export function runPlan(j: PveJob, guests: CoverGuest[], pools: Record<string, number[]>): Map<string, number[]> {
  const out = new Map<string, number[]>()
  for (const g of selectedGuests(selectionOf(j), guests, pools)) {
    if (j.node && j.node !== g.node) continue
    out.set(g.node, [...(out.get(g.node) ?? []), g.vmid])
  }
  return out
}

/** A setting Proxmox returns as an object but takes as "key=value,key=value" (fleecing, performance, prune-backups). */
export function propString(v: unknown): string {
  if (typeof v === 'string') return v
  if (!v || typeof v !== 'object') return ''
  return Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined && x !== null && x !== '').map(([k, x]) => `${k}=${typeof x === 'boolean' ? (x ? 1 : 0) : x}`).join(',')
}

/** A job's retention as numbers (Proxmox gives an object, older versions a string). */
export function keepOfJob(j: PveJob): Record<string, number> {
  const raw = (j as any)['prune-backups']
  const o: Record<string, unknown> = typeof raw === 'string' ? Object.fromEntries(raw.split(',').map(p => p.split('='))) : (raw && typeof raw === 'object' ? raw : {})
  return keepOf(o)
}

/** The settings of a job that "run now" passes on to vzdump unchanged. */
const RUN_PASS = ['storage', 'mode', 'compress', 'prune-backups', 'notes-template', 'notification-mode', 'mailto', 'bwlimit', 'fleecing', 'performance', 'ionice', 'zstd', 'pbs-change-detection-mode', 'tmpdir', 'lockwait', 'stopwait', 'maxfiles', 'pigz', 'script', 'stdexcludes', 'protected'] as const
export function runParams(j: PveJob): Record<string, string | number> {
  const out: Record<string, string | number> = {}
  for (const k of RUN_PASS) { const v = (j as any)[k]; if (v === undefined || v === null || v === '') continue; out[k] = typeof v === 'object' ? propString(v) : typeof v === 'boolean' ? (v ? 1 : 0) : v }
  return out
}

// ── a storage's backups ─────────────────────────────────────────────────────

export interface BackupRow {
  volid: string; storage: string; vmid: number | null; type: 'vm' | 'ct' | 'other'; time: number; size: number | null; format: string
  notes: string; protected: boolean; encrypted: boolean
  /** PBS only: ok, failed, or none (never verified); null on a storage that does not verify. */
  verify: 'ok' | 'failed' | 'none' | null
}

export function kindFromRow(r: any): 'vm' | 'ct' | 'other' {
  if (r?.subtype === 'lxc') return 'ct'
  if (r?.subtype === 'qemu') return 'vm'
  const v = String(r?.volid ?? '')
  if (/backup\/ct\/|vzdump-lxc-/.test(v)) return 'ct'
  if (/backup\/vm\/|vzdump-qemu-/.test(v)) return 'vm'
  return 'other'
}

export function backupRows(storage: string, raw: unknown): BackupRow[] {
  return (Array.isArray(raw) ? raw : []).filter((r: any) => r && safeVolid(r.volid) && r.content === 'backup').map((r: any) => {
    const vs = r.verification?.state
    return {
      volid: String(r.volid), storage, vmid: Number.isInteger(Number(r.vmid)) && Number(r.vmid) > 0 ? Number(r.vmid) : null, type: kindFromRow(r),
      time: Number(r.ctime) || 0, size: Number.isFinite(Number(r.size)) ? Number(r.size) : null, format: String(r.format ?? '').slice(0, 20),
      notes: String(r.notes ?? '').slice(0, 1000), protected: on(r.protected), encrypted: !!r.encrypted && r.encrypted !== '0',
      verify: r.verification === undefined ? null : vs === 'ok' ? 'ok' : vs === 'failed' ? 'failed' : 'none',
    } as BackupRow
  }).sort((a, b) => b.time - a.time)
}

export const sourceKind = (t: BackupRow['type']): 'vm' | 'ct' | null => (t === 'vm' || t === 'ct' ? t : null)
