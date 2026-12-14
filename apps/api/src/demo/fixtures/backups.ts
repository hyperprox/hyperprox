// Demo fixtures: the Backups page. Three storages (the invented backup server, a NAS share and the local disk), three
// jobs, every backup on each of them, the one guest in no job, a finished run and a restore form. Every figure is
// drawn from the same invented guests the rest of the demo shows; nothing here is a real backup.
import type { FixtureRoute } from './types'
import { GUESTS, GiB, HOUR, DAY, seeded, type DemoGuest } from './data'

const ok = (data: unknown) => ({ success: true, data })
const kind = (g: DemoGuest) => (g.type === 'lxc' ? 'ct' as const : 'vm' as const)
const nowS = () => Math.floor(Date.now() / 1000)
const PBS_VMID = 106

const STORAGES = [
  { storage: 'pbs', type: 'pbs', pbs: true, serverVmid: PBS_VMID, shared: true },
  { storage: 'nas-media', type: 'nfs', pbs: false, serverVmid: null, shared: true },
  { storage: 'local', type: 'dir', pbs: false, serverVmid: null, shared: false },
]

interface DemoJob { id: string; enabled: boolean; schedule: string; storage: string; mode: string; compress: string; comment: string; selection: any; keep: Record<string, number>; hour: number; days?: number[] }
const JOBS: DemoJob[] = [
  { id: 'backup-nightly', enabled: true, schedule: '02:00', storage: 'pbs', mode: 'snapshot', compress: 'zstd', comment: 'Nightly, to the backup server',
    selection: { kind: 'all', exclude: [106, 206, 304, 307] }, keep: { 'keep-last': 3, 'keep-daily': 14, 'keep-weekly': 6, 'keep-monthly': 12 }, hour: 2 },
  { id: 'backup-weekly-idle', enabled: true, schedule: 'sat 03:00', storage: 'pbs', mode: 'snapshot', compress: 'zstd', comment: 'Weekly, for the guests that are usually stopped',
    selection: { kind: 'listed', vmids: [304, 307] }, keep: { 'keep-last': 2, 'keep-weekly': 8 }, hour: 3, days: [6] },
  { id: 'backup-server-to-nas', enabled: true, schedule: 'sun 04:00', storage: 'nas-media', mode: 'snapshot', compress: 'zstd', comment: 'The backup server itself, to the NAS (never to itself)',
    selection: { kind: 'listed', vmids: [106] }, keep: { 'keep-last': 4 }, hour: 4, days: [0] },
]

function selected(sel: any): number[] {
  if (sel.kind === 'listed') return sel.vmids
  return GUESTS.filter(g => !sel.exclude.includes(g.vmid)).map(g => g.vmid)
}
const jobsOf = (vmid: number) => JOBS.filter(j => j.enabled && selected(j.selection).includes(vmid))

function nextRun(j: DemoJob): number {
  const d = new Date()
  for (let i = 0; i < 8; i++) {
    const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + i, j.hour, 0, 0))
    if (t.getTime() > Date.now() && (!j.days || j.days.includes(t.getUTCDay()))) return Math.floor(t.getTime() / 1000)
  }
  return nowS() + DAY / 1000
}

const jobView = (j: DemoJob) => ({
  id: j.id, enabled: j.enabled, schedule: j.schedule, storage: j.storage, mode: j.mode, compress: j.compress, comment: j.comment, selection: j.selection, byNumber: j.selection.kind === 'listed',
  keep: j.keep, notificationMode: 'auto', mailto: '', node: '', notesTemplate: '{{guestname}}', nextRun: nextRun(j), guests: selected(j.selection), dead: [] as number[],
})

/** The start of the most recent nightly run (02:00 UTC). */
function lastNightly(): number {
  const t = Math.floor(new Date().setUTCHours(2, 0, 0, 0) / 1000)
  return t > nowS() - 900 ? t - 86400 : t
}

function overview() {
  const guests = GUESTS.map(g => {
    const jobs = jobsOf(g.vmid)
    return {
      type: kind(g), vmid: g.vmid, name: g.name, node: g.node, running: g.status === 'running', template: false, ha: !!g.ha, bindMounts: false, isPbsServer: g.vmid === PBS_VMID,
      jobs: jobs.map(j => ({ id: j.id, how: j.selection.kind === 'all' ? 'all guests' : 'listed by number', storage: j.storage })), skipped: [], backedUp: jobs.length > 0,
      lastTask: jobs.length ? { ok: true, at: g.status === 'stopped' ? nowS() - 3 * 86400 : lastNightly() + 120 + Math.round(seeded(g.name) * 600), status: 'OK' } : null,
    }
  })
  const missing = GUESTS.filter(g => jobsOf(g.vmid).length === 0)
  const notBackedUp = missing.map(g => ({
    type: kind(g), vmid: g.vmid, name: g.name, node: g.node, running: g.status === 'running', isPbsServer: g.vmid === PBS_VMID,
    candidates: JOBS.filter(j => j.selection.kind === 'listed' && j.storage !== 'nas-media').map(j => ({ id: j.id, storage: j.storage, mode: j.mode, schedule: j.schedule, comment: j.comment, allowed: true, why: null })),
    storages: STORAGES.map(s => ({ storage: s.storage, pbs: s.pbs })), note: null,
  }))
  return {
    nodes: [{ node: 'pve-a', online: true }, { node: 'pve-b', online: true }, { node: 'pve-c', online: true }],
    storages: STORAGES, jobs: JOBS.map(jobView), guests, notBackedUp,
    problems: missing.length ? [{ code: 'not_backed_up', fix: 'not_backed_up', words: `${missing.length} guest${missing.length === 1 ? ' is' : 's are'} in no enabled backup job.` }] : [],
    dead: [], pools: ['production', 'lab'], unreadable: null,
  }
}

// ---- what is on each storage ---------------------------------------------------------------------------------------
interface Row { volid: string; storage: string; vmid: number | null; type: 'vm' | 'ct' | 'other'; time: number; size: number | null; format: string; notes: string; protected: boolean; encrypted: boolean; verify: 'ok' | 'failed' | 'none' | null; guest: { name: string | null; exists: boolean } | null }
const stamp = (t: number) => new Date(t * 1000).toISOString().replace(/\.\d+Z$/, 'Z')
const dump = (t: number) => { const s = new Date(t * 1000).toISOString().slice(0, 19); return `${s.slice(0, 10).replace(/-/g, '_')}-${s.slice(11).replace(/:/g, '_')}` }

function pbsRows(): Row[] {
  const out: Row[] = []
  const midnight = Math.floor(new Date().setUTCHours(0, 0, 0, 0) / 1000)
  for (const g of GUESTS) {
    if (g.vmid === PBS_VMID) continue
    const idle = g.status === 'stopped'
    const times = idle ? [3, 10, 17, 24, 31].map(d => midnight - d * 86400 + 3 * 3600) : [0, 1, 2, 3, 4, 7, 14, 21, 35].map(d => midnight - d * 86400 + 2 * 3600 + Math.round(seeded(g.name + d) * 900))
    for (const [i, t] of times.entries()) {
      if (t > nowS()) continue
      const base = g.diskGiB * GiB * g.diskUse * (idle ? 0.55 : 0.4)
      const size = Math.round(base * (0.92 + seeded(g.name + 's' + i) * 0.1))
      out.push({
        volid: `pbs:backup/${kind(g) === 'ct' ? 'ct' : 'vm'}/${g.vmid}/${stamp(t)}`, storage: 'pbs', vmid: g.vmid, type: kind(g), time: t, size, format: 'pbs-' + (kind(g) === 'ct' ? 'ct' : 'vm'),
        notes: g.name, protected: g.vmid === 103 && i === 5, encrypted: false, verify: i === 0 && !idle && g.vmid % 2 === 0 ? 'none' : 'ok', guest: { name: g.name, exists: true },
      })
    }
  }
  // Backups of a guest that has since been removed.
  for (const [i, d] of [9, 16, 30].entries()) {
    out.push({ volid: `pbs:backup/ct/150/${stamp(midnight - d * 86400 + 2 * 3600)}`, storage: 'pbs', vmid: 150, type: 'ct', time: midnight - d * 86400 + 2 * 3600, size: Math.round(1.7 * GiB * (1 + i * 0.03)), format: 'pbs-ct', notes: 'old-wiki', protected: i === 2, encrypted: false, verify: 'ok', guest: { name: null, exists: false } })
  }
  return out.sort((a, b) => b.time - a.time)
}
function nasRows(): Row[] {
  const base = new Date(); base.setUTCHours(4, 0, 5, 0)
  let sunday = Math.floor(base.getTime() / 1000) - base.getUTCDay() * 86400
  if (sunday > nowS()) sunday -= 7 * 86400
  return [0, 1, 2, 3].map(i => {
    const t = sunday - i * 7 * 86400
    return { volid: `nas-media:backup/vzdump-qemu-106-${dump(t)}.vma.zst`, storage: 'nas-media', vmid: 106, type: 'vm' as const, time: t, size: Math.round((18.4 - i * 0.2) * GiB), format: 'vma.zst', notes: 'backup-server', protected: false, encrypted: false, verify: null, guest: { name: 'backup-server', exists: true } }
  })
}
function localRows(): Row[] {
  const t = nowS() - 12 * 86400
  return [{ volid: `local:backup/vzdump-lxc-204-${dump(t)}.tar.zst`, storage: 'local', vmid: 204, type: 'ct' as const, time: t, size: Math.round(2.3 * GiB), format: 'tar.zst', notes: 'before the Gitea upgrade', protected: true, encrypted: false, verify: null, guest: { name: 'gitea', exists: true } }]
}
const ROWS: Record<string, () => Row[]> = { pbs: pbsRows, 'nas-media': nasRows, local: localRows }

function contents(storage: string) {
  const info = STORAGES.find(s => s.storage === storage)
  const rows = ROWS[storage]?.()
  if (!info || !rows) return null
  return ok({ storage: info, node: 'pve-a', rows })
}

function restoreOptions() {
  return ok({ nodes: ['pve-a', 'pve-b', 'pve-c'], node: 'pve-a', suggestion: { vmid: 410, ip: '10.0.4.20', note: 'The next free number, with an address that matches it.' }, targets: [{ storage: 'vm-pool', content: 'images,rootdir' }, { storage: 'local-lvm', content: 'images,rootdir' }], backupStorages: ['pbs', 'nas-media', 'local'] })
}

function runs() {
  const done = new Date(Date.now() - 6 * HOUR).toISOString()
  return { jobs: [
    { id: 'run-demo-nightly', title: 'Backup job backup-nightly', state: 'done', action: 'run-job', startedAt: done, error: undefined,
      steps: [{ name: 'Check the job', state: 'done' }, { name: 'Back up pve-a: 101, 102, 103, 104, 105, 107', state: 'done' }, { name: 'Back up pve-b: 201 to 208', state: 'done' }, { name: 'Back up pve-c: 301, 302, 303, 305, 306', state: 'done' }],
      log: ['INFO: starting new backup job: vzdump --all 1 --exclude 106,206,304,307 --mode snapshot --storage pbs', 'INFO: Finished Backup of VM 306 (00:02:41)', 'INFO: Backup job finished successfully'] },
  ] }
}

const FILES: Record<string, Array<{ name: string; path: string; type: 'dir' | 'file'; size: number | null }>> = {
  '': [{ name: 'etc', path: '/etc', type: 'dir', size: null }, { name: 'home', path: '/home', type: 'dir', size: null }, { name: 'opt', path: '/opt', type: 'dir', size: null }, { name: 'var', path: '/var', type: 'dir', size: null }, { name: 'README.md', path: '/README.md', type: 'file', size: 2048 }],
}


/** The chip on every guest (Infrastructure and the guest list): backed up or not, and when the newest backup was made. */
function backupStatus() {
  const rows = pbsRows()
  const guests: Record<string, unknown> = {}
  for (const g of overview().guests) {
    const mine = rows.filter(r => r.vmid === g.vmid)
    const newest = mine[0]
    guests[`home:${g.vmid}`] = {
      server: 'pbs', backedUp: g.backedUp, why: g.backedUp ? null : 'It is in no enabled backup job.', jobs: g.jobs.map(j => j.id), template: false, isPbsServer: g.isPbsServer,
      last: newest ? { time: newest.time, verify: newest.verify ?? 'none', count: mine.length, size: newest.size } : null, lastTask: g.lastTask,
    }
  }
  return ok({ servers: [{ id: 'pbs', name: 'Backup server' }], guests })
}

export const BACKUP_ROUTES: FixtureRoute[] = [
  { path: '/api/plugins/pbs/backup-status', get: () => backupStatus() },
  { path: '/api/backups/overview', get: () => ok(overview()) },
  { path: '/api/backups/storages/:storage/contents', get: p => contents(p.storage) ?? { success: false, error: 'That is not a storage that takes backups.' } },
  { path: '/api/backups/restore/options', get: () => restoreOptions() },
  { path: '/api/backups/runs', get: () => ok(runs()) },
  { path: '/api/backups/runs/:id', get: p => { const r = runs().jobs.find(j => j.id === p.id); return r ? ok(r) : { success: false, error: 'No such run.' } } },
  { path: '/api/backups/files', get: () => ok(FILES['']) },
]
