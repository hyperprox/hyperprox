// =============================================================================
//  HyperProx — Backups and restores page: the logic with no screen in it
//
//  Types of what /api/backups answers, the words a person reads (schedule, age, size), grouping and searching a
//  storage's backups, the job form and what it sends, which button a problem gets, and what a restore needs.
// =============================================================================

export type Selection = { kind: 'listed'; vmids: number[] } | { kind: 'all'; exclude: number[] } | { kind: 'pool'; pool: string }
export interface Keep { [k: string]: number }
export interface JobView {
  id: string; enabled: boolean; schedule: string; storage: string; mode: string; compress: string; comment: string
  selection: Selection; byNumber: boolean; keep: Keep; notificationMode: string; mailto: string; node: string; notesTemplate: string
  nextRun: number | null; guests: number[]; dead: number[]
}
export interface StorageView { storage: string; type: string; pbs: boolean; serverVmid: number | null; shared: boolean }
export interface GuestView { type: 'vm' | 'ct'; vmid: number; name: string; node: string; running: boolean; template: boolean; ha: boolean; bindMounts: boolean; isPbsServer: boolean; jobs: Array<{ id: string; how: string; storage: string }>; backedUp: boolean; lastTask: { ok: boolean; at: number | null; status: string } | null }
export interface Candidate { id: string; storage: string; mode: string; schedule: string; comment: string; allowed: boolean; why: string | null }
export interface MissingView { type: 'vm' | 'ct'; vmid: number; name: string; node: string; running: boolean; isPbsServer: boolean; candidates: Candidate[]; storages: Array<{ storage: string; pbs: boolean }>; note: string | null }
export interface Problem { code: string; words: string; fix?: string; jobId?: string; vmid?: number }
export interface Overview {
  nodes: Array<{ node: string; online: boolean }>; storages: StorageView[]; jobs: JobView[]; guests: GuestView[]; notBackedUp: MissingView[]
  problems: Problem[]; dead: Array<{ jobId: string; vmid: number }>; pools: string[]; unreadable: string | null
}
export interface BackupRow {
  volid: string; storage: string; vmid: number | null; type: 'vm' | 'ct' | 'other'; time: number; size: number | null; format: string; notes: string
  protected: boolean; encrypted: boolean; verify: 'ok' | 'failed' | 'none' | null; guest: { name: string | null; exists: boolean } | null
}
export interface Run { id: string; title: string; state: 'running' | 'done' | 'failed'; steps: Array<{ name: string; state: string; detail?: string }>; log: string[]; error?: string; startedAt: string; action: string }

// ── words ───────────────────────────────────────────────────────────────────

export const gib = (b: number | null): string => (b === null ? '—' : b >= 1024 ** 4 ? `${(b / 1024 ** 4).toFixed(2)} TiB` : b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GiB` : `${Math.max(1, Math.round(b / 1024 ** 2))} MiB`)
export function ago(t: number, now = Date.now() / 1000): string {
  const h = (now - t) / 3600
  return h < 1 ? 'under an hour ago' : h < 48 ? `${Math.round(h)} h ago` : `${Math.round(h / 24)} days ago`
}
export const when = (t: number): string => new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 16)

const DAYS: Record<string, string> = { mon: 'Mondays', tue: 'Tuesdays', wed: 'Wednesdays', thu: 'Thursdays', fri: 'Fridays', sat: 'Saturdays', sun: 'Sundays' }
/** "02:00" as "Every day at 02:00" and "sun 01:00" as "Sundays at 01:00"; anything else as it was typed. */
export function scheduleWords(s: string): string {
  const t = s.trim().toLowerCase()
  let m = /^(\d{1,2}):(\d{2})$/.exec(t)
  if (m) return `Every day at ${m[1].padStart(2, '0')}:${m[2]}`
  m = /^(mon|tue|wed|thu|fri|sat|sun) (\d{1,2}):(\d{2})$/.exec(t)
  if (m) return `${DAYS[m[1]]} at ${m[2].padStart(2, '0')}:${m[3]}`
  return s
}

export function selectionWords(s: Selection, count: number): string {
  if (s.kind === 'all') return `All guests${s.exclude.length ? ` except ${s.exclude.join(', ')}` : ''} (${count} now)`
  if (s.kind === 'pool') return `Pool ${s.pool} (${count} now)`
  return `${count} guest${count === 1 ? '' : 's'}: ${s.vmids.slice(0, 8).join(', ')}${s.vmids.length > 8 ? '…' : ''}`
}

export const keepWords = (k: Keep): string => { const e = Object.entries(k); return e.length ? e.map(([n, v]) => `${n.replace('keep-', '')} ${v}`).join(', ') : 'keep everything' }

// ── a storage's backups ─────────────────────────────────────────────────────

export interface Group { key: string; vmid: number | null; name: string | null; exists: boolean; type: string; rows: BackupRow[]; size: number; newest: number }

export function groupBackups(rows: BackupRow[]): Group[] {
  const by = new Map<string, Group>()
  for (const r of rows) {
    const key = r.vmid === null ? `file:${r.volid}` : `${r.type}:${r.vmid}`
    const g = by.get(key) ?? { key, vmid: r.vmid, name: r.guest?.name ?? null, exists: !!r.guest?.exists, type: r.type, rows: [], size: 0, newest: 0 }
    g.rows.push(r); g.size += r.size ?? 0; g.newest = Math.max(g.newest, r.time)
    by.set(key, g)
  }
  return [...by.values()].sort((a, b) => b.newest - a.newest)
}

export function filterBackups(rows: BackupRow[], o: { q?: string; only?: 'all' | 'gone' | 'protected' | 'failed' }): BackupRow[] {
  const q = (o.q ?? '').trim().toLowerCase()
  return rows.filter(r => {
    if (o.only === 'gone' && !(r.vmid !== null && r.guest && !r.guest.exists)) return false
    if (o.only === 'protected' && !r.protected) return false
    if (o.only === 'failed' && r.verify !== 'failed') return false
    if (!q) return true
    return `${r.vmid ?? ''} ${r.guest?.name ?? ''} ${r.notes} ${r.volid} ${when(r.time)}`.toLowerCase().includes(q)
  })
}

/** What typing is asked for before a backup is removed or restored over a guest: its number. */
export const typedId = (r: Pick<BackupRow, 'vmid'>): string => (r.vmid !== null ? String(r.vmid) : 'delete')
export const canRestore = (r: Pick<BackupRow, 'vmid' | 'type'>): boolean => r.vmid !== null && r.type !== 'other'

// ── the job form ────────────────────────────────────────────────────────────

export interface JobForm {
  id: string | null; comment: string; schedule: string; storage: string; mode: 'snapshot' | 'suspend' | 'stop'; compress: string; enabled: boolean
  kind: 'listed' | 'all' | 'pool'; vmids: number[]; exclude: number[]; pool: string; keep: Record<string, string>; notificationMode: string; mailto: string; node: string; notesTemplate: string
}
export const KEEPS = ['keep-last', 'keep-hourly', 'keep-daily', 'keep-weekly', 'keep-monthly', 'keep-yearly'] as const

export function newForm(o: { storage?: string; vmids?: number[] } = {}): JobForm {
  return { id: null, comment: '', schedule: '02:00', storage: o.storage ?? '', mode: 'snapshot', compress: 'zstd', enabled: true, kind: 'listed', vmids: o.vmids ?? [], exclude: [], pool: '', keep: {}, notificationMode: 'auto', mailto: '', node: '', notesTemplate: '' }
}

export function formFromJob(j: JobView): JobForm {
  const s = j.selection
  return {
    id: j.id, comment: j.comment, schedule: j.schedule, storage: j.storage, mode: (['snapshot', 'suspend', 'stop'].includes(j.mode) ? j.mode : 'snapshot') as JobForm['mode'], compress: j.compress || 'zstd', enabled: j.enabled,
    kind: s.kind, vmids: s.kind === 'listed' ? s.vmids : [], exclude: s.kind === 'all' ? s.exclude : [], pool: s.kind === 'pool' ? s.pool : '',
    keep: Object.fromEntries(Object.entries(j.keep).map(([k, v]) => [k, String(v)])), notificationMode: j.notificationMode || 'auto', mailto: j.mailto, node: j.node, notesTemplate: j.notesTemplate,
  }
}

export function formBody(f: JobForm): Record<string, unknown> {
  const keep: Record<string, number> = {}
  for (const k of KEEPS) { const n = Number(f.keep[k]); if (Number.isInteger(n) && n > 0) keep[k] = n }
  return {
    enabled: f.enabled, schedule: f.schedule.trim(), storage: f.storage, mode: f.mode, compress: f.compress, comment: f.comment, keep, notificationMode: f.notificationMode, mailto: f.mailto, node: f.node, notesTemplate: f.notesTemplate,
    selection: f.kind === 'all' ? { kind: 'all', exclude: f.exclude } : f.kind === 'pool' ? { kind: 'pool', pool: f.pool } : { kind: 'listed', vmids: f.vmids },
  }
}

/** The form is complete enough to ask the server about (so a half-typed form does not flash errors). */
export const formReady = (f: JobForm): boolean => f.schedule.trim() !== '' && f.storage !== '' && (f.kind === 'all' || (f.kind === 'pool' ? f.pool !== '' : f.vmids.length > 0))

// ── problems: the button each one gets ──────────────────────────────────────

export interface FixButton { label: string; action: 'dead_ids' | 'remove_guest' | 'edit_job' | 'backup_now' | 'not_backed_up' }
export function fixFor(p: Problem): FixButton | null {
  switch (p.fix) {
    case 'dead_ids': return { label: 'Remove the stale numbers', action: 'dead_ids' }
    case 'remove_guest': return { label: `Take ${p.vmid ?? 'it'} out of job ${p.jobId ?? ''}`.trim(), action: 'remove_guest' }
    case 'edit_job': return { label: `Edit job ${p.jobId ?? ''}`.trim(), action: 'edit_job' }
    case 'backup_now': return { label: 'Back up now', action: 'backup_now' }
    case 'not_backed_up': return { label: 'Choose a job', action: 'not_backed_up' }
    default: return null
  }
}

/** A refusal or warning from the server, as sentences. */
export function warningsOf(extra: any): Array<{ code: string; words: string }> {
  return Array.isArray(extra?.warnings) ? extra.warnings.filter((w: any) => typeof w?.code === 'string' && typeof w?.words === 'string') : []
}

/** Why no page offers a restore over a guest (the API refuses it with the same words). */
export const OVER_PAUSED = 'Restoring over an existing guest is paused until it has been proved on real servers. Restoring a backup as a new guest works.'
