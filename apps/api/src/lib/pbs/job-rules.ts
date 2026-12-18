// =============================================================================
//  HyperProx — Proxmox Backup Server: judging a backup group by its cluster's backup jobs
//
//  A group is not "stale" just because its newest snapshot is older than a day. When a cluster HyperProx manages
//  writes to this server, its backup jobs (/cluster/backup) and its guest list decide what a group is:
//
//    deleted          the guest is gone from the cluster; its old backups are simply kept (grey, never stale);
//    deleted-listed   the guest is gone but a job still lists its number, which fails that job (red, stale);
//    unscheduled      the guest exists but no enabled job writing here covers it (amber, never stale);
//    scheduled        a job covers it: stale only once the newest snapshot is older than that job's interval plus a
//                     grace (the shortest interval when several jobs cover it). "Daily", "Weekly" on the tile.
//
//  With no matching cluster (no information), a group keeps the plain staleHours rule ('unknown'). Pure, except
//  loadJobContexts, which only reads (GET) through each cluster's own API.
// =============================================================================

import { matchingStorages, type CoverageDeps } from './coverage'
import { coverageOf, deadIds, type PveJob } from './guest-backups/plan'
import { healthOf, type PbsGroup, type PbsReading } from './parse'

export interface JobContext {
  clusterId: string
  cluster:   string
  /** The cluster's PBS storages that point at this server, with the datastore and namespace each writes to. */
  places:    Array<{ storage: string; store: string; ns: string; username: string }>
  guests:    Array<{ vmid: number; kind: 'vm' | 'ct'; node: string; name: string }>
  jobs:      PveJob[]
  pools:     Record<string, number[]>
  /** Pools whose members could not be read: a guest they might hold is never called "not scheduled". */
  poolsFailed?: string[]
  /** The cluster could not be read: no guest may then be called deleted (it may live there). */
  failed?: boolean
}

// ── schedules ────────────────────────────────────────────────────────────────

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const KEYWORDS: Record<string, number> = { minutely: 1, hourly: 1, daily: 24, weekly: 168, monthly: 744, quarterly: 2208, semiannually: 4392, yearly: 8784, annually: 8784 }

function weekdays(tok: string): number[] | null {
  const out = new Set<number>()
  for (const part of tok.split(',')) {
    const [a, b] = part.split('..')
    const i = DAYS.indexOf(a.slice(0, 3)), j = b === undefined ? i : DAYS.indexOf(b.slice(0, 3))
    if (i < 0 || j < 0) return null
    for (let k = i; ; k = (k + 1) % 7) { out.add(k); if (k === j) break }
  }
  return [...out].sort((x, y) => x - y)
}

/** Hours between runs inside one day, from the hour part of a time ("02", "*", "0/6", "2,14"); 24 for one run a day. */
function hourGap(h: string): number | null {
  if (h === '*') return 1
  const step = /^(\d{1,2}|\*)?\/(\d{1,2})$/.exec(h)
  if (step) { const n = Number(step[2]); return n >= 1 && n < 24 ? n : 24 }
  const list = h.split(',').map(x => Number(x)).filter(n => Number.isInteger(n) && n >= 0 && n < 24)
  if (!list.length || list.length !== h.split(',').length) return null
  if (list.length === 1) return 24
  const s = [...new Set(list)].sort((a, b) => a - b)
  let gap = 24 - s[s.length - 1] + s[0]
  for (let i = 1; i < s.length; i++) gap = Math.max(gap, s[i] - s[i - 1])
  return gap
}

/**
 * The longest time between two runs of a Proxmox (systemd calendar) schedule, in hours: "02:00" → 24,
 * "sun 01:00" → 168, "mon..fri 21:30" → 72, "*:0/15" → 1, "0/6:00" → 6, "monthly" → 744. Null when it cannot tell.
 */
export function scheduleIntervalHours(schedule: string | null | undefined): number | null {
  const s = String(schedule ?? '').trim().toLowerCase()
  if (!s) return null
  if (KEYWORDS[s]) return KEYWORDS[s]
  let days: number[] = [0, 1, 2, 3, 4, 5, 6], hours = 24, dated = false
  for (const tok of s.split(/\s+/)) {
    if (/^[a-z]/.test(tok)) {
      if (KEYWORDS[tok]) return KEYWORDS[tok]
      const d = weekdays(tok); if (!d) return null; days = d
    } else if (/^[\d*]+-[\d*,./]+(-[\d*,./~]+)?$/.test(tok)) {
      const parts = tok.split('-')
      // A day of the month (or a month) pinned: about a month between runs, a year when the month is pinned too.
      const month = parts.length === 3 ? parts[1] : parts[0]
      if (parts[parts.length - 1] !== '*') { if (month !== '*') return KEYWORDS.yearly; dated = true }
    } else if (/^[\d*,/]+(:[\d*,/]+){0,2}$/.test(tok)) {
      const g = hourGap(tok.includes(':') ? tok.split(':')[0] : tok); if (g === null) return null; hours = g
    } else return null
  }
  if (dated) return KEYWORDS.monthly
  if (days.length === 7) return hours
  let gap = 7 - days[days.length - 1] + days[0]
  for (let i = 1; i < days.length; i++) gap = Math.max(gap, days[i] - days[i - 1])
  return gap * 24
}

/** How old the newest snapshot may get before the group is stale: the interval plus a grace (2 h a day or less, else a day). */
export const allowedHours = (interval: number): number => interval + (interval <= 24 ? 2 : 24)

/** The word on the tile: "Daily", "Weekly", "Monthly", "Every 6 h", "Every 3 d". */
export function cadenceWord(interval: number): string {
  if (interval === 24) return 'Daily'
  if (interval === 168) return 'Weekly'
  if (interval === 744) return 'Monthly'
  if (interval === 1) return 'Hourly'
  if (interval < 24 || interval % 24) return `Every ${interval} h`
  return `Every ${interval / 24} d`
}

// ── the rules ────────────────────────────────────────────────────────────────

const numericId = (g: PbsGroup) => (g.type === 'vm' || g.type === 'ct') && /^\d{1,9}$/.test(g.id)
const covers = (c: JobContext, store: string, ns: string) => c.failed ? [] : c.places.filter(p => p.store === store && p.ns === ns)
/** Did a cluster writing here own this group (the PBS storage's username is the group's owner)? */
const ownedHere = (mine: JobContext[], g: PbsGroup) => !!g.owner && mine.some(c => covers(c, g.store, g.ns).some(p => p.username === g.owner))

/** One group, judged by the contexts that write to its datastore and namespace. */
export function judgeGroup(g: PbsGroup, contexts: JobContext[], staleHours: number): PbsGroup {
  const base: PbsGroup = { ...g, status: 'unknown', cadence: null, staleAfterHours: staleHours, jobs: [], name: g.name ?? null }
  if (!numericId(g)) return base
  const mine = contexts.filter(c => covers(c, g.store, g.ns).length)
  if (!mine.length) return base
  const vmid = Number(g.id)
  const home = mine.find(c => c.guests.some(x => x.vmid === vmid && x.kind === g.type))
  if (!home) {
    // A cluster that could not be read may hold it: not known to be deleted.
    if (contexts.some(c => c.failed)) return base
    // Gone. Still listed by number in a job of a cluster that writes here (any job: the dead number fails the whole job).
    const listed = mine.flatMap(c => deadIds(c.jobs, c.guests.map(x => x.vmid)).filter(d => d.vmid === vmid).map(d => d.jobId))
    if (listed.length) return { ...base, status: 'deleted-listed', stale: true, jobs: [...new Set(listed)] }
    // Only a group this cluster's storage wrote is its deleted guest; another owner (another cluster, a client) is not.
    if (!ownedHere(mine, g)) return { ...base, status: 'unknown-owner', stale: false }
    return { ...base, status: 'deleted', stale: false }
  }
  const guest = home.guests.find(x => x.vmid === vmid && x.kind === g.type)!
  const storages = new Set(covers(home, g.store, g.ns).map(p => p.storage))
  const jobs = home.jobs.filter(j => storages.has(String(j.storage ?? '')))
  const { covered } = coverageOf({ vmid, node: guest.node }, jobs, home.pools)
  if (!covered.length) {
    // A job by pool whose members could not be read might cover it: unknown, never "not scheduled".
    if (jobs.some(j => j.pool && (home.poolsFailed ?? []).includes(j.pool))) return { ...base, name: guest.name || null }
    return { ...base, name: guest.name || null, status: 'unscheduled', stale: false }
  }
  const intervals = covered.map(c => scheduleIntervalHours(jobs.find(j => j.id === c.id)?.schedule ?? '')).filter((n): n is number => n !== null)
  const interval = intervals.length ? Math.min(...intervals) : null
  const after = interval === null ? staleHours : allowedHours(interval)
  return {
    ...base, name: guest.name || null, status: 'scheduled', jobs: covered.map(c => c.id),
    cadence: interval === null ? null : cadenceWord(interval), staleAfterHours: after,
    stale: g.ageHours !== null && g.ageHours > after,
  }
}

/** The reading with every group judged by the cluster jobs, and its health worked out again from that. */
export function applyJobRules(r: PbsReading, contexts: JobContext[]): PbsReading {
  if (!contexts.length) return r
  const groups = r.groups.map(g => judgeGroup(g, contexts, r.staleHours))
  return { ...r, groups, health: healthOf({ ...r, groups }) }
}

/**
 * May the old backups of group `type/id` be deleted as a deleted guest's? 'deleted' only when every managed cluster
 * was read, one writing here owns the group (`owner` is its storage's username) and no cluster has that number.
 */
export type DeletionState = 'deleted' | 'exists' | 'unknown' | 'other-owner'
export function deletionState(contexts: JobContext[], store: string, ns: string, type: string, id: string, owner: string | null): DeletionState {
  if (contexts.some(c => c.failed)) return 'unknown'
  const mine = contexts.filter(c => covers(c, store, ns).length)
  if (!mine.length) return 'unknown'
  if ((type !== 'vm' && type !== 'ct') || !/^\d{1,9}$/.test(id)) return 'exists'
  // Any guest with that number counts as existing (whatever its kind): refusing is the safe side.
  if (mine.some(c => c.guests.some(x => String(x.vmid) === id))) return 'exists'
  return ownedHere(mine, { store, ns, owner } as PbsGroup) ? 'deleted' : 'other-owner'
}

const kindOf = (t: unknown): 'vm' | 'ct' | null => (t === 'qemu' ? 'vm' : t === 'lxc' ? 'ct' : null)

/** A pool id, nested ones included ("lab/web"). */
const POOL_ID = /^[A-Za-z0-9_.-]{1,64}(\/[A-Za-z0-9_.-]{1,64}){0,7}$/

/**
 * Read each managed cluster: its storages, guests, backup jobs and the pools those jobs name. A cluster whose storage
 * list cannot be read, or that writes here but cannot be read in full, is returned as `failed`, so no guest is then
 * called deleted. A pool that cannot be read (or has an id it does not accept) lands in `poolsFailed`.
 */
export async function loadJobContexts(url: string, fingerprint: string | null, d: CoverageDeps): Promise<JobContext[]> {
  const out: JobContext[] = []
  for (const c of d.clusters()) {
    const failed: JobContext = { clusterId: c.id, cluster: c.name, places: [], guests: [], jobs: [], pools: {}, failed: true }
    try {
      const storages = matchingStorages(await d.pve(c.id, '/storage'), url, fingerprint)
      if (!storages.length) continue
      const [res, jobsRaw] = await Promise.all([d.pve(c.id, '/cluster/resources?type=vm'), d.pve(c.id, '/cluster/backup')])
      if (!Array.isArray(res) || !Array.isArray(jobsRaw)) { out.push(failed); continue }
      const guests = res.filter((x: any) => kindOf(x?.type) && Number.isInteger(Number(x?.vmid)))
        .map((x: any) => ({ vmid: Number(x.vmid), kind: kindOf(x.type)!, node: String(x.node ?? ''), name: String(x.name ?? '').slice(0, 64) }))
      const jobs: PveJob[] = jobsRaw.filter((j: any) => j && typeof j.id === 'string')
      const pools: Record<string, number[]> = {}
      const poolsFailed: string[] = []
      for (const p of new Set(jobs.map(j => j.pool).filter((x): x is string => !!x))) {
        if (!POOL_ID.test(p)) { poolsFailed.push(p); continue }
        try {
          // The query form reads nested pools too (PVE 8.1+); the answer is a list with the one pool.
          const m = await d.pve(c.id, `/pools?poolid=${encodeURIComponent(p)}`)
          const row = Array.isArray(m) ? m.find((x: any) => x?.poolid === p) : m
          if (!row || !Array.isArray(row.members)) { poolsFailed.push(p); continue }
          pools[p] = row.members.map((x: any) => Number(x?.vmid)).filter(Number.isInteger)
        } catch { poolsFailed.push(p) }
      }
      out.push({ clusterId: c.id, cluster: c.name, places: storages.map(s => ({ storage: s.storage, store: s.datastore!, ns: s.namespace ?? '', username: String((s as any).username ?? '') })), guests, jobs, pools, ...(poolsFailed.length ? { poolsFailed } : {}) })
    } catch { out.push(failed) }
  }
  return out
}
