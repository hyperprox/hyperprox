// Backups and restores for the whole cluster (lib/backups): which guests a job selects, the safety rules (a backup
// server is never put into a job that writes to itself, found from the storage's address and never a name), the job
// form, run now, backing a guest up now, the backups on a storage (notes, protection, removal with the number typed),
// restoring to a new or (switched on only) the same number onto a chosen storage, the guests no job covers with a fix, stale numbers,
// and the role / confirm / token gates. A fake cluster answers; nothing real is contacted and every name is made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  backupRows, backupStorages, candidateJobs, cleanJobInput, guestVerdicts, jobParams, keepOfJob, problemsOf, propString, runParams, runPlan, safeVolid,
  selectedGuests, selectionOf, type CoverGuest, type PveJob, type StorageInfo,
} from '../src/lib/backups/model'
import { BackupsArea } from '../src/lib/backups/service'
import { MemoryJobStore } from '../src/lib/pbs/guest-backups/jobstore'
import type { Pve } from '../src/lib/pbs/guest-backups/context'
import { FakeProxmox } from './fakes/pve-restore'
import Fastify from 'fastify'
import { setBackupsArea } from '../src/lib/backups'
import { backupsRoutes } from '../src/routes/backups'
import { clusterContext } from '../src/lib/clusters/context'
import { needsConfirm, requiredRole } from '../src/lib/roles'
import { describeAction } from '../src/lib/confirm-text'

const g = (o: Partial<CoverGuest> = {}): CoverGuest => ({ type: 'lxc', vmid: 101, name: 'web', node: 'n1', running: true, template: false, bindMounts: false, isPbsServer: false, ha: false, ...o })
const store = (o: Partial<StorageInfo> = {}): StorageInfo => ({ storage: 'pbs-a', type: 'pbs', pbs: true, serverVmid: 105, shared: true, ...o })

// ── the pure rules ───────────────────────────────────────────────────────────

test('a job selects by number, by all-but-excluded, or by pool, and never a template', () => {
  const guests = [g(), g({ vmid: 102 }), g({ vmid: 103, template: true }), g({ vmid: 104, node: 'n2' })]
  assert.deepEqual(selectedGuests({ kind: 'listed', vmids: [101, 103, 999] }, guests, {}).map(x => x.vmid), [101])
  assert.deepEqual(selectedGuests({ kind: 'all', exclude: [102] }, guests, {}).map(x => x.vmid), [101, 104])
  assert.deepEqual(selectedGuests({ kind: 'pool', pool: 'p' }, guests, { p: [102, 104] }).map(x => x.vmid), [102, 104])
  assert.deepEqual(selectionOf({ id: 'a', all: 1, exclude: '5' }), { kind: 'all', exclude: [5] })
  assert.deepEqual(selectionOf({ id: 'a', pool: 'x' }), { kind: 'pool', pool: 'x' })
  assert.deepEqual(selectionOf({ id: 'a', vmid: '101,102' }), { kind: 'listed', vmids: [101, 102] })
})

test('the job form is checked, and only the fields it owns are written', () => {
  assert.ok(cleanJobInput({}).errors.length >= 3)
  assert.ok(cleanJobInput({ schedule: '02:00;x', storage: 's', selection: { kind: 'listed', vmids: [100] } }).errors.length)
  assert.ok(cleanJobInput({ schedule: '02:00', storage: 's', selection: { kind: 'pool', pool: '../x' } }).errors.length)
  assert.ok(cleanJobInput({ schedule: '02:00', storage: 's', notificationMode: 'legacy-sendmail', selection: { kind: 'all' } }).errors.some(e => /address/.test(e)))
  const ok = cleanJobInput({ schedule: 'sun 01:00', storage: 's', mode: 'stop', keep: { 'keep-last': 3, 'keep-bad': 9 }, selection: { kind: 'all', exclude: [105, 105, 'x'] }, comment: 'hi', enabled: false })
  assert.deepEqual(ok.job?.selection, { kind: 'all', exclude: [105] })
  assert.equal(ok.job?.enabled, false)
  const p = jobParams(ok.job!, true)
  assert.deepEqual([p.set.all, p.set.exclude, p.set['prune-backups'], p.set.enabled, p.set.comment], [1, '105', 'keep-last=3', 0, 'hi'])
  assert.ok(p.clear.includes('vmid') && p.clear.includes('pool') && p.clear.includes('mailto') && !p.clear.includes('all'), 'a change clears what the other selection modes left behind')
  assert.deepEqual(jobParams(ok.job!, false).clear, [], 'a new job clears nothing')
  assert.ok(!('fleecing' in p.set) && !('bwlimit' in p.set), 'settings the form does not own are never written')
  const l = cleanJobInput({ schedule: '02:00', storage: 's', selection: { kind: 'listed', vmids: [100, 101] } })
  assert.deepEqual(jobParams(l.job!, true).clear.sort(), ['all', 'comment', 'exclude', 'mailto', 'node', 'notes-template', 'pool', 'prune-backups'])
})

test('the backup server is never put into a job that writes to itself: found from the storage, not a name', () => {
  const server = g({ vmid: 105, name: 'anything', isPbsServer: true })
  const v = guestVerdicts([server, g()], store(), 'snapshot', undefined)
  assert.equal(v[0].verdict.allowed, false)
  assert.equal(v[0].verdict.refusal?.code, 'self_backup')
  assert.equal(v[1].verdict.allowed, true)
  // another storage, or another server's storage, is fine
  assert.equal(guestVerdicts([server], store({ storage: 'share', type: 'cifs', pbs: false, serverVmid: null }), 'snapshot', undefined)[0].verdict.allowed, true)
  assert.equal(guestVerdicts([server], store({ serverVmid: 999 }), 'snapshot', undefined)[0].verdict.allowed, true)
  // an edit keeps what was accepted before, except this rule, which is checked for everyone, always
  const bind = g({ vmid: 106, bindMounts: true })
  assert.equal(guestVerdicts([bind], store(), 'snapshot', undefined)[0].verdict.allowed, false)
  assert.equal(guestVerdicts([bind], store(), 'snapshot', undefined, new Set([106]))[0].verdict.allowed, true)
  assert.equal(guestVerdicts([server], store(), 'snapshot', undefined, new Set([105]))[0].verdict.refusal?.code, 'self_backup')
})

test('a guest in no job is offered only the jobs it may join; the backup server never one that writes to itself', () => {
  const storages = [store(), store({ storage: 'share', type: 'cifs', pbs: false, serverVmid: null })]
  const jobs: PveJob[] = [{ id: 'a', storage: 'pbs-a', vmid: '101', schedule: '02:00' }, { id: 'b', storage: 'share', vmid: '101', schedule: 'sun 01:00' }, { id: 'c', storage: 'pbs-a', all: 1 }, { id: 'd', storage: 'pbs-a', vmid: '101', enabled: 0 }]
  const server = candidateJobs(g({ vmid: 105, isPbsServer: true }), jobs, storages)
  assert.deepEqual(server.map(c => [c.id, c.allowed]), [['a', false], ['b', true]])
  assert.match(server[0].why!, /different storage/)
  assert.deepEqual(candidateJobs(g(), jobs, storages).map(c => [c.id, c.allowed]), [['a', true], ['b', true]])
})

test('problems: stale numbers, a job to a storage that is gone, the server in its own job, a failed last run', () => {
  const guests = [g(), g({ vmid: 105, isPbsServer: true, name: 'bk' }), g({ vmid: 106, bindMounts: true, name: 'bm' })]
  const jobs: PveJob[] = [{ id: 'a', storage: 'pbs-a', vmid: '101,105,999', mode: 'snapshot' }, { id: 'b', storage: 'gone', vmid: '101' }, { id: 'c', storage: 'share', all: 1, mode: 'snapshot' }]
  const out = problemsOf({ jobs, guests, storages: [store(), store({ storage: 'share', type: 'cifs', pbs: false, serverVmid: null })], pools: {}, notBackedUp: 2, failed: [{ vmid: 101, name: 'web', status: 'job errors' }] })
  const codes = out.map(p => `${p.code}:${p.jobId ?? p.vmid ?? ''}`)
  assert.ok(codes.includes('dead_ids:'))
  assert.ok(codes.includes('storage_gone:b'))
  assert.ok(codes.includes('self_backup:a'))
  assert.ok(codes.includes('bind_snapshot:c'))
  assert.ok(codes.includes('last_failed:101'))
  assert.equal(out.find(p => p.code === 'self_backup')!.fix, 'remove_guest')
  assert.equal(out.find(p => p.code === 'dead_ids')!.fix, 'dead_ids')
})

test('run now: one run per node for exactly the covered guests, the job\'s own settings, objects as property strings', () => {
  const guests = [g(), g({ vmid: 102, node: 'n2' }), g({ vmid: 103, node: 'n2' })]
  assert.deepEqual([...runPlan({ id: 'a', vmid: '101,102,103' }, guests, {})], [['n1', [101]], ['n2', [102, 103]]])
  assert.deepEqual([...runPlan({ id: 'a', vmid: '101,102', node: 'n2' }, guests, {})], [['n2', [102]]])
  const p = runParams({ id: 'a', storage: 's', mode: 'stop', fleecing: { enabled: 1, storage: 'x' }, 'prune-backups': { 'keep-last': 3 }, bwlimit: 100, 'notes-template': '{{guestname}}', schedule: '02:00' } as any)
  assert.deepEqual(p, { storage: 's', mode: 'stop', 'prune-backups': 'keep-last=3', 'notes-template': '{{guestname}}', bwlimit: 100, fleecing: 'enabled=1,storage=x' })
  assert.equal(propString({ a: 1, b: true, c: '' }), 'a=1,b=1')
  assert.deepEqual(keepOfJob({ id: 'x', 'prune-backups': 'keep-last=2,keep-daily=7' } as any), { 'keep-last': 2, 'keep-daily': 7 })
  assert.deepEqual(keepOfJob({ id: 'x', 'prune-backups': { 'keep-weekly': 4, 'keep-all': 1 } } as any), { 'keep-weekly': 4 })
})

test('a storage listing: backup server and file storage rows, verify state, protection, unsafe volumes dropped', () => {
  const rows = backupRows('pbs-a', [
    { content: 'backup', ctime: 100, size: 5, subtype: 'lxc', vmid: 101, volid: 'pbs-a:backup/ct/101/2026-01-01T00:00:00Z', verification: { state: 'ok' }, notes: 'n', protected: 1 },
    { content: 'backup', ctime: 200, subtype: 'qemu', vmid: 202, volid: 'pbs-a:backup/vm/202/2026-01-02T00:00:00Z', verification: { state: 'failed' } },
    { content: 'backup', ctime: 300, vmid: 303, volid: 'pbs-a:backup/vm/303/2026-01-03T00:00:00Z' },
    { content: 'backup', volid: 'pbs-a:backup/../../etc/passwd' }, { content: 'iso', volid: 'pbs-a:iso/x.iso' }, null,
  ])
  assert.deepEqual(rows.map(r => [r.vmid, r.type, r.verify, r.protected]), [[303, 'vm', null, false], [202, 'vm', 'failed', false], [101, 'ct', 'ok', true]])
  assert.equal(safeVolid('s:backup/vzdump-lxc-101-2026_01_01-00_00_00.tar.zst'), 's:backup/vzdump-lxc-101-2026_01_01-00_00_00.tar.zst')
  for (const bad of ['s:backup/../x', 's:iso/x', '../s:backup/x', 's:backup/', 5, 's:backup/a b']) assert.equal(safeVolid(bad), null)
  assert.equal(backupRows('QNAP', [{ content: 'backup', volid: 'QNAP:backup/vzdump-lxc-9-2026_01_01-00_00_00.tar.zst', ctime: 1 }])[0].type, 'ct')
})

test('backup storages: only those that take backups and are on; a pbs storage carries its server guest', () => {
  const s = backupStorages([{ storage: 'a', type: 'pbs', content: 'backup' }, { storage: 'b', type: 'dir', content: 'iso' }, { storage: 'c', type: 'dir', content: 'backup,iso', disable: 1 }, { storage: 'd', type: 'cifs', content: 'backup,iso', shared: 1 }], new Map([['a', 105]]))
  assert.deepEqual(s.map(x => [x.storage, x.serverVmid, x.shared]), [['a', 105, false], ['d', null, true]])
})

// ── a fake cluster ───────────────────────────────────────────────────────────

const actor = (o: Partial<{ role: any; token: string | null }> = {}) => ({ sid: 's1', email: 'admin@example.test', role: 'admin' as const, token: null as string | null, ...o })
const T = '2026-01-01T00:00:00Z'

function fakeCluster(o: { jobs?: PveJob[]; vzdumpRunning?: boolean; nbuFails?: boolean } = {}) {
  const guests = [
    { type: 'lxc', vmid: 101, node: 'n1', name: 'web', status: 'running', config: { hostname: 'web', rootfs: 'fast:vm-101-disk-0', net0: 'name=eth0,bridge=vmbr0,ip=192.0.2.101/24', onboot: 1 } },
    { type: 'qemu', vmid: 202, node: 'n2', name: 'db', status: 'stopped', config: { name: 'db', net0: 'virtio=AA:BB:CC:00:00:02,bridge=vmbr0' } },
    { type: 'lxc', vmid: 105, node: 'n1', name: 'whatever', status: 'running', config: { hostname: 'whatever', net0: 'name=eth0,bridge=vmbr0,ip=192.0.2.50/24' } },
    { type: 'lxc', vmid: 110, node: 'n1', name: 'media', status: 'running', config: { hostname: 'media', mp0: '/srv/m,mp=/m,backup=1' } },
  ] as any[]
  const jobs: any[] = o.jobs ?? [
    { id: 'daily', enabled: 1, schedule: '02:00', storage: 'pbs-a', mode: 'snapshot', vmid: '101,999', fleecing: { enabled: 1, storage: 'fast' }, bwlimit: 100 },
    { id: 'weekly', enabled: 1, schedule: 'sun 01:00', storage: 'share', mode: 'stop', vmid: '202,105', 'prune-backups': { 'keep-last': 4 } },
  ]
  const content: Record<string, any[]> = {
    'pbs-a': [
      { content: 'backup', ctime: 1767225600, size: 100, subtype: 'lxc', vmid: 101, volid: `pbs-a:backup/ct/101/${T}`, verification: { state: 'ok' } },
      { content: 'backup', ctime: 1767225700, size: 200, subtype: 'qemu', vmid: 202, volid: `pbs-a:backup/vm/202/${T}`, protected: 1 },
    ],
    share: [{ content: 'backup', ctime: 1767225800, size: 300, subtype: 'qemu', vmid: 202, volid: 'share:backup/vzdump-qemu-202-2026_01_01-00_00_00.vma.zst' }],
  }
  const calls: string[] = []
  const audits: Array<{ action: string; resource: string; d: any }> = []
  const tasks = new Set<string>()
  let n = 1
  const mk = (node: string) => { const id = `UPID:${node}:0000${n++}:0001:0001:00000001:x:1:u@pam:`; tasks.add(id); return id }
  const pve: Pve & { calls: string[]; jobs: any[]; guests: any[]; content: typeof content } = {
    calls, jobs, guests, content,
    async fetchStrict<T>(path: string, method = 'GET', body?: string): Promise<T> {
      const q = new URLSearchParams(body ?? '')
      calls.push(`${method} ${path}${body ? ` ${body}` : ''}`)
      let m: RegExpExecArray | null
      if (path === '/cluster/resources?type=vm') return guests.map(x => ({ type: x.type, vmid: x.vmid, node: x.node, name: x.name, status: x.status, template: 0 })) as any
      if (path === '/cluster/resources?type=storage') return ['n1', 'n2'].flatMap(node => ['pbs-a', 'share'].map(storage => ({ storage, node, status: 'available' }))) as any
      if (path === '/cluster/backup' && method === 'GET') return jobs.map(j => ({ ...j })) as any
      if (path === '/cluster/backup' && method === 'POST') { const j: any = { id: `backup-${jobs.length + 1}` }; for (const [k, v] of q) j[k] = k === 'enabled' || k === 'all' ? Number(v) : v; jobs.push(j); return null as any }
      if ((m = /^\/cluster\/backup\/([^/]+)$/.exec(path))) {
        const j = jobs.find(x => x.id === decodeURIComponent(m![1]))
        if (method === 'GET') { if (!j) throw new Error('HTTP 404'); return { ...j } as any }
        if (method === 'PUT') { for (const [k, v] of q) { if (k === 'delete') for (const d of v.split(',')) delete j[d]; else j[k] = k === 'enabled' || k === 'all' ? Number(v) : v } return null as any }
        if (method === 'DELETE') { jobs.splice(jobs.indexOf(j), 1); return null as any }
      }
      if (path === '/storage') return [{ storage: 'pbs-a', type: 'pbs', server: '192.0.2.50', port: 8007, datastore: 'ds', content: 'backup', shared: 1 }, { storage: 'share', type: 'cifs', content: 'backup,iso', shared: 1 }, { storage: 'fast', type: 'rbd', content: 'rootdir,images' }] as any
      if (path === '/cluster/ha/resources') return [] as any
      if (path === '/nodes') return [{ node: 'n1', status: 'online' }, { node: 'n2', status: 'online' }] as any
      if (path === '/pools') return [{ poolid: 'prod' }] as any
      if (path === '/cluster/nextid') return 300 as any
      if (path === '/cluster/tasks') return [{ type: 'vzdump', id: '101', endtime: 5, status: 'job errors' }, ...(o.vzdumpRunning ? [{ type: 'vzdump', id: '', starttime: 1 }] : [])] as any
      if (path === '/cluster/backup-info/not-backed-up') { if (o.nbuFails) throw new Error('HTTP 500'); const covered = new Set(jobs.flatMap(j => String(j.vmid ?? '').split(','))); return guests.filter(x => !covered.has(String(x.vmid))).map(x => ({ vmid: x.vmid, name: x.name, type: x.type })) as any }
      if ((m = /^\/nodes\/[^/]+\/(lxc|qemu)\/(\d+)\/config$/.exec(path))) { const x = guests.find(y => y.vmid === Number(m![2])); if (!x) throw new Error('HTTP 500 no such guest'); if (method === 'PUT') { for (const [k, v] of q) x.config[k] = v; return null as any } return { ...x.config } as any }
      if ((m = /^\/nodes\/[^/]+\/storage\?enabled=1$/.exec(path))) return [{ storage: 'fast', content: 'rootdir,images', active: 1 }, { storage: 'share', content: 'backup', active: 1 }] as any
      if ((m = /^\/nodes\/[^/]+\/storage\/([^/]+)\/content\?content=backup(?:&vmid=(\d+))?$/.exec(path))) return (content[m[1]] ?? []).filter(r => !m![2] || String(r.vmid) === m![2]) as any
      if ((m = /^\/nodes\/([^/]+)\/storage\/([^/]+)\/content\/(.+)$/.exec(path))) {
        const volid = decodeURIComponent(m[3]); const row = content[m[2]].find(r => r.volid === volid)!
        if (method === 'PUT') { if (q.has('notes')) row.notes = q.get('notes'); if (q.has('protected')) row.protected = Number(q.get('protected')); return null as any }
        if (method === 'DELETE') { content[m[2]].splice(content[m[2]].indexOf(row), 1); return mk(m[1]) as any }
      }
      if (/^\/nodes\/[^/]+\/(lxc|qemu)\/\d+\/pending$/.test(path) || /^\/nodes\/[^/]+\/tasks\?/.test(path)) return [] as any
      if (/^\/nodes\/[^/]+\/vzdump\/extractconfig\?/.test(path)) return 'name: db\n#qmdump#map:scsi0:drive-scsi0:fast:raw:\n' as any
      if (/^\/nodes\/[^/]+\/storage\/[^/]+\/status$/.test(path)) return { active: 1, avail: 1e12 } as any
      if ((m = /^\/nodes\/([^/]+)\/vzdump$/.exec(path)) && method === 'POST') return mk(m[1]) as any
      if ((m = /^\/nodes\/([^/]+)\/(lxc|qemu)$/.exec(path)) && method === 'POST') {
        const vmid = Number(q.get('vmid'))
        const base = { type: m[2], vmid, node: m[1], name: vmid === 202 ? 'db' : 'web', status: 'stopped', config: m[2] === 'lxc' ? { hostname: 'web', net0: 'name=eth0,bridge=vmbr0,ip=192.0.2.101/24', rootfs: 'fast:vm-x-disk-0', onboot: 1 } : { name: 'db', net0: 'virtio=AA:BB:CC:00:00:02,bridge=vmbr0', onboot: 1 } }
        const i = guests.findIndex(x => x.vmid === vmid); if (i >= 0) guests[i] = base; else guests.push(base)
        return mk(m[1]) as any
      }
      if ((m = /^\/nodes\/([^/]+)\/(lxc|qemu)\/(\d+)\/status\/current$/.exec(path))) { const x = guests.find(y => y.vmid === Number(m![3])); if (!x) throw new Error('HTTP 500'); return { status: x.status } as any }
      if ((m = /^\/nodes\/[^/]+\/tasks\/([^/]+)\/status$/.exec(path))) return (tasks.has(decodeURIComponent(m[1])) ? { status: 'stopped', exitstatus: 'OK' } : null) as any
      if (/\/tasks\/.+\/log/.test(path)) return [] as any
      throw new Error(`fake: unhandled ${method} ${path}`)
    },
  }
  const area = new BackupsArea({ pve, jobs: new MemoryJobStore(), audit: async (action, resource, d) => { audits.push({ action, resource, d }) }, env: { pollMs: 0, sleep: async () => undefined } })
  return { pve, area, audits }
}

const settle = async (area: BackupsArea, id: string) => { for (let i = 0; i < 100; i++) { const j = await area.job(id); if (j && j.state !== 'running') return j; await new Promise(r => setTimeout(r, 5)) } throw new Error('job did not finish') }

test('overview: the guest that hosts the backup server is found from the storage address, never offered its own server, and every problem has a fix', async () => {
  const { area } = fakeCluster()
  const ov = await area.overview()
  assert.deepEqual(ov.storages.map(s => [s.storage, s.serverVmid]), [['pbs-a', 105], ['share', null]])
  assert.equal(ov.guests.find(x => x.vmid === 105)!.isPbsServer, true)
  const nb = ov.notBackedUp.find(x => x.vmid === 110)!
  assert.equal(nb.candidates.length, 2)
  assert.ok(ov.notBackedUp.every(x => x.vmid !== 105), 'in a job to a file storage, so covered')
  const codes = ov.problems.map(p => p.code)
  assert.ok(codes.includes('dead_ids') && codes.includes('not_backed_up') && codes.includes('last_failed'))
  assert.ok(ov.problems.every(p => p.fix), 'a problem without a fix button is a dead end')
  assert.deepEqual(ov.jobs.find(j => j.id === 'weekly')!.keep, { 'keep-last': 4 })
  assert.deepEqual(ov.jobs.find(j => j.id === 'daily')!.dead, [999])
})

test('overview: when Proxmox will not list the guests in no job, it is worked out from the jobs and says so', async () => {
  const { area } = fakeCluster({ nbuFails: true })
  const ov = await area.overview()
  assert.match(ov.unreadable!, /worked out/)
  assert.ok(ov.notBackedUp.some(x => x.vmid === 110))
})

test('a server guest in no job is offered the file storage, and the job that writes to itself is refused when forced', async () => {
  const { area, pve } = fakeCluster({ jobs: [{ id: 'daily', enabled: 1, schedule: '02:00', storage: 'pbs-a', mode: 'snapshot', vmid: '101' }, { id: 'weekly', enabled: 1, schedule: 'sun 01:00', storage: 'share', mode: 'stop', vmid: '202' }] })
  const nb = (await area.overview()).notBackedUp.find(x => x.vmid === 105)!
  assert.deepEqual(nb.candidates.map(c => [c.id, c.allowed]), [['daily', false], ['weekly', true]])
  assert.match(nb.note!, /never offered/)
  await assert.rejects(area.addToJob(actor(), 'daily', 105, []), (e: any) => e.code === 'self_backup')
  assert.ok(!pve.calls.some(c => c.startsWith('PUT /cluster/backup/daily')))
  const ok = await area.addToJob(actor(), 'weekly', 105, [])
  assert.equal(ok.ok, true)
  assert.equal(pve.jobs.find(j => j.id === 'weekly').vmid, '202,105')
})

test('create, change, turn off and delete a job: through the API, read back, only the form\'s fields written', async () => {
  const { area, pve, audits } = fakeCluster()
  const sel = { kind: 'listed', vmids: [101, 202] }
  const made = await area.createJob(actor(), { schedule: '03:00', storage: 'share', mode: 'stop', selection: sel, keep: { 'keep-last': 2 }, comment: 'nightly' }, [])
  assert.equal(made.ok, true, made.words)
  assert.ok(pve.calls.some(c => /^POST \/cluster\/backup .*prune-backups=keep-last%3D2/.test(c)))
  const id = made.id!
  const saved = await area.updateJob(actor(), 'daily', { schedule: '04:30', storage: 'pbs-a', mode: 'snapshot', selection: { kind: 'listed', vmids: [101, 999] }, comment: '' }, [])
  assert.equal(saved.ok, true, saved.words)
  const d = pve.jobs.find(j => j.id === 'daily')
  assert.equal(d.schedule, '04:30')
  assert.deepEqual(d.fleecing, { enabled: 1, storage: 'fast' }, 'fleecing is left as it was')
  assert.equal(d.bwlimit, 100)
  assert.equal(d.vmid, '101', 'a stale number is dropped on a save, not a dead end')
  assert.ok(saved.dropped.includes(999))
  assert.equal((await area.setEnabled(actor(), id, false)).ok, true)
  assert.equal(pve.jobs.find(j => j.id === id).enabled, 0)
  assert.equal((await area.setEnabled(actor(), id, true)).ok, true)
  assert.equal((await area.deleteJob(actor(), id)).ok, true)
  assert.ok(!pve.jobs.some(j => j.id === id))
  await assert.rejects(area.deleteJob(actor(), 'nope'), (e: any) => e.code === 'no_job')
  assert.ok(audits.filter(a => a.action === 'backups').length >= 6 && audits.every(a => a.resource === 'backups:cluster'))
})

test('a job that would back the server up into itself is refused on create, on edit, on enabling and on run now', async () => {
  const { area, pve } = fakeCluster()
  await assert.rejects(area.createJob(actor(), { schedule: '03:00', storage: 'pbs-a', selection: { kind: 'all', exclude: [110] } }, []), (e: any) => e.code === 'self_backup' && /different storage/.test(e.message))
  await assert.rejects(area.createJob(actor(), { schedule: '03:00', storage: 'pbs-a', selection: { kind: 'listed', vmids: [105] } }, []), (e: any) => e.code === 'self_backup')
  await assert.rejects(area.updateJob(actor(), 'weekly', { schedule: 'sun 01:00', storage: 'pbs-a', mode: 'snapshot', selection: { kind: 'listed', vmids: [202, 105] } }, []), (e: any) => e.code === 'self_backup')
  pve.jobs.push({ id: 'bad', enabled: 0, schedule: '01:00', storage: 'pbs-a', mode: 'snapshot', vmid: '105,101' })
  await assert.rejects(area.setEnabled(actor(), 'bad', true), (e: any) => e.code === 'self_backup')
  pve.jobs.find(j => j.id === 'bad').enabled = 1
  await assert.rejects(area.runNow(actor(), 'bad'), (e: any) => e.code === 'self_backup')
  assert.ok(!pve.calls.some(c => /vzdump/.test(c)))
})

test('a bind-mounted container is refused snapshot mode in a new job and accepted with suspend and an acknowledged warning', async () => {
  const { area } = fakeCluster()
  await assert.rejects(area.createJob(actor(), { schedule: '03:00', storage: 'share', mode: 'snapshot', selection: { kind: 'listed', vmids: [110] } }, []), (e: any) => e.code === 'bind_mount_snapshot' && !!e.extra.needsMode)
  await assert.rejects(area.createJob(actor(), { schedule: '03:00', storage: 'share', mode: 'suspend', selection: { kind: 'listed', vmids: [110] } }, []), (e: any) => e.code === 'warning_unacknowledged')
  assert.equal((await area.createJob(actor(), { schedule: '03:00', storage: 'share', mode: 'suspend', selection: { kind: 'listed', vmids: [110] } }, ['bind_mount'])).ok, true)
})

test('the preview says what a form would do without changing anything', async () => {
  const { area, pve } = fakeCluster()
  const p = await area.previewJob({ schedule: '03:00', storage: 'pbs-a', selection: { kind: 'listed', vmids: [105, 101] } })
  assert.equal(p.verdicts.find(v => v.vmid === 105)!.allowed, false)
  assert.ok(p.errors.some(e => /backup server itself/.test(e)))
  assert.ok(pve.calls.every(c => c.startsWith('GET')))
})

test('run now: one vzdump per node for the covered guests with the job\'s own settings; a running backup refuses', async () => {
  const { area, pve } = fakeCluster()
  const rec = await area.runNow(actor(), 'weekly')
  const done = await settle(area, rec.id)
  assert.equal(done.state, 'done', done.error)
  const runs = pve.calls.filter(c => /^POST \/nodes\/[^/]+\/vzdump/.test(c))
  assert.equal(runs.length, 2)
  assert.ok(runs.some(c => /\/n2\/vzdump .*vmid=202/.test(c)) && runs.some(c => /\/n1\/vzdump .*vmid=105/.test(c)))
  assert.ok(runs.every(c => /storage=share/.test(c) && /mode=stop/.test(c) && /prune-backups=keep-last%3D4/.test(c)))
  const busy = fakeCluster({ vzdumpRunning: true })
  await assert.rejects(busy.area.runNow(actor(), 'weekly'), (e: any) => e.code === 'busy')
})

test('back up one guest now: checked first, tracked, to a chosen storage', async () => {
  const { area, pve } = fakeCluster()
  await assert.rejects(area.backupNow(actor(), { vmid: 105, storage: 'pbs-a', mode: 'snapshot' }), (e: any) => e.code === 'self_backup')
  await assert.rejects(area.backupNow(actor(), { vmid: 110, storage: 'share', mode: 'snapshot' }), (e: any) => e.code === 'bind_mount_snapshot')
  await assert.rejects(area.backupNow(actor(), { vmid: 202, storage: 'pbs-a' }), (e: any) => e.code === 'warning_unacknowledged')
  await assert.rejects(area.backupNow(actor(), { vmid: 101, storage: 'fast' }), (e: any) => e.code === 'bad_storage')
  const rec = await area.backupNow(actor(), { vmid: 105, storage: 'share', mode: 'stop' })
  assert.equal((await settle(area, rec.id)).state, 'done')
  assert.ok(pve.calls.some(c => /^POST \/nodes\/n1\/vzdump vmid=105&storage=share&mode=stop&compress=zstd/.test(c)))
})

test('the backups on a storage, with the guest each belongs to and whether it still exists', async () => {
  const { area } = fakeCluster()
  const c = await area.contents('pbs-a')
  assert.equal(c.storage.pbs, true)
  assert.deepEqual(c.rows.map(r => [r.vmid, r.guest?.name, r.protected, r.verify]), [[202, 'db', true, null], [101, 'web', false, 'ok']])
  await assert.rejects(area.contents('fast'), (e: any) => e.code === 'bad_storage')
})

test('notes, protection and removal: read back, a protected backup is refused, the guest number must be typed', async () => {
  const { area, pve, audits } = fakeCluster()
  const v = `pbs-a:backup/ct/101/${T}`
  assert.equal((await area.setNotes(actor(), 'pbs-a', v, 'before the upgrade')).ok, true)
  assert.equal(pve.content['pbs-a'][0].notes, 'before the upgrade')
  assert.equal((await area.setProtected(actor(), 'pbs-a', v, true)).ok, true)
  await assert.rejects(area.deleteBackup(actor(), { storage: 'pbs-a', volid: v, confirmId: '101' }), (e: any) => e.code === 'protected')
  await area.setProtected(actor(), 'pbs-a', v, false)
  await assert.rejects(area.deleteBackup(actor(), { storage: 'pbs-a', volid: v, confirmId: '202' }), (e: any) => e.code === 'confirm' && /101/.test(e.message))
  assert.equal(pve.content['pbs-a'].length, 2, 'nothing removed yet')
  const rec = await area.deleteBackup(actor(), { storage: 'pbs-a', volid: v, confirmId: '101' })
  assert.equal((await settle(area, rec.id)).state, 'done')
  assert.equal(pve.content['pbs-a'].length, 1)
  await assert.rejects(area.setNotes(actor(), 'pbs-a', 'pbs-a:backup/ct/777/2026-01-01T00:00:00Z', 'x'), (e: any) => e.code === 'no_backup')
  await assert.rejects(area.setNotes(actor(), 'pbs-a', 'share:backup/x', 'x'), (e: any) => e.code === 'bad_volume')
  assert.ok(audits.some(a => a.d.action === 'content.delete' && a.d.result === 'refused:protected'))
})

test('restore from a file storage as a new guest: the archive named exactly, onto the chosen storage, network disconnected', async () => {
  const { area, pve } = fakeCluster()
  const v = 'share:backup/vzdump-qemu-202-2026_01_01-00_00_00.vma.zst'
  const base = { storage: 'share', volid: v, node: 'n1', targetStorage: 'fast' }
  await assert.rejects(area.restoreAsNew(actor(), { ...base, newId: 101 }), (e: any) => e.code === 'id_taken')
  const rec = await area.restoreAsNew(actor(), { ...base, newId: 300 })
  const done = await settle(area, rec.id)
  assert.equal(done.state, 'done', done.error)
  assert.ok(pve.calls.some(c => /^POST \/nodes\/n1\/qemu vmid=300&archive=share%3Abackup%2Fvzdump-qemu-202-.*&storage=fast&unique=1/.test(c)))
  assert.match(String(pve.guests.find(x => x.vmid === 300).config.net0), /link_down=1/)
})

const DB = 'share:backup/vzdump-qemu-202-2026_01_01-00_00_00.vma.zst'
test('restoring over a guest is paused: refused on this cluster and on a remote one, before Proxmox is asked anything', async () => {
  const { area, pve, audits } = fakeCluster()
  const app = Fastify(); let cluster = 'home'
  app.addHook('preHandler', async (req: any) => { req.session = { sid: 's', email: 'admin@example.com', role: 'admin' } })
  app.addHook('onRequest', (_req, _reply, done) => { clusterContext.run({ id: cluster, kind: cluster === 'home' ? 'home' : 'remote' }, done) })
  setBackupsArea(area); await app.register(backupsRoutes, { prefix: '/api/backups' })
  try {
    for (cluster of ['home', 'c2']) {
      const r = await app.inject({ method: 'POST', url: '/api/backups/restore/over', payload: { storage: 'share', volid: DB, node: 'n2', confirmId: '202' } })
      assert.equal(r.statusCode, 409); assert.equal(r.json().code, 'paused')
      assert.match(r.json().error, /paused until it has been proved on real servers.*as a new guest works/)
    }
    assert.deepEqual(pve.calls, []); assert.equal(audits.filter(a => a.d.result === 'refused:paused').length, 2)
    assert.match(String((await area.restoreOptions('n1')).overPaused), /paused until/, 'the page is told')
  } finally { setBackupsArea(null); await app.close() }
})

/** With the switch on, as the real tests set it. */
const switchedOn = (name: string, fn: () => Promise<void>) => test(name, async () => { process.env.HYPERPROX_RESTORE_OVER = '1'; try { await fn() } finally { delete process.env.HYPERPROX_RESTORE_OVER } })

switchedOn('restore over the same number: the number typed, nothing touched when it is wrong, the other kind refused', async () => {
  const { area, pve } = fakeCluster()
  assert.equal((await area.restoreOptions('n1')).overPaused, null)
  const before = pve.calls.length
  await assert.rejects(area.restoreOverOriginal(actor(), { storage: 'share', volid: DB, node: 'n2', confirmId: 'db' }), (e: any) => e.code === 'confirm' && /202/.test(e.message))
  assert.ok(pve.calls.slice(before).every(c => c.startsWith('GET')), 'a refused restore changes nothing')
  pve.guests.find(x => x.vmid === 202).status = 'stopped'
  const rec = await area.restoreOverOriginal(actor(), { storage: 'share', volid: DB, node: 'n2', confirmId: '202', targetStorage: 'fast', safetyStorage: 'share' })
  const done = await settle(area, rec.id)
  assert.match(String(done.error), /no new protected backup on share\. Nothing was restored/, 'this stand-in makes no backups; the whole way is in pbs-restore-over.test.ts')
  assert.ok(pve.calls.some(c => /^POST \/nodes\/n2\/vzdump vmid=202&storage=share&mode=stop&remove=0&protected=1/.test(c))); assert.ok(!pve.calls.some(c => /^POST \/nodes\/n2\/qemu /.test(c)))
})

switchedOn('the storage chosen on the page is where the disks go; "where they were", or a name that is no storage, sends the one they are on', async () => {
  for (const [chosen, sent] of [['slow', 'slow'], ['', 'fast'], [undefined, 'fast'], ['../x', 'fast']] as const) {
    const conf = { hostname: 'web', rootfs: 'fast:vm-101-disk-0,size=8G', net0: 'name=eth0,hwaddr=BC:24:11:00:01:01' }
    const pve = new FakeProxmox().add(101, 'lxc', { ...conf }, 'stopped'), volid = pve.addBackup(101, 'lxc', conf)
    const area = new BackupsArea({ pve, jobs: new MemoryJobStore(), audit: async () => {}, env: { pollMs: 0, sleep: async () => undefined } })
    const rec = await area.restoreOverOriginal(actor(), { storage: 'pbs-a', volid, node: 'n1', confirmId: '101', targetStorage: chosen })
    const done = await settle(area, rec.id); assert.equal(done.state, 'done', done.error)
    assert.equal(new URLSearchParams(pve.calls.find(c => /^POST \/nodes\/n1\/lxc /.test(c))!.split(' ')[2]).get('storage'), sent)
  }
})

switchedOn('restoring over the guest that hosts the backup server is refused', async () => {
  const { area, pve } = fakeCluster()
  pve.content.share.push({ content: 'backup', ctime: 1, subtype: 'lxc', vmid: 105, volid: 'share:backup/vzdump-lxc-105-2026_01_01-00_00_00.tar.zst' })
  await assert.rejects(area.restoreOverOriginal(actor(), { storage: 'share', volid: 'share:backup/vzdump-lxc-105-2026_01_01-00_00_00.tar.zst', node: 'n1', confirmId: '105' }), (e: any) => e.code === 'self_restore')
})

test('single files are for a backup server snapshot only, and say so for a file storage', async () => {
  const { area } = fakeCluster()
  await assert.rejects(area.files('share', 'share:backup/vzdump-qemu-202-2026_01_01-00_00_00.vma.zst', 'n1', '/'), (e: any) => e.code === 'no_file_restore')
})

test('stale numbers are taken out of every job with one fix', async () => {
  const { area, pve } = fakeCluster()
  const r = await area.fixDead(actor())
  assert.equal(r.ok, true, r.words)
  assert.equal(pve.jobs.find(j => j.id === 'daily').vmid, '101')
})

// ── gates ────────────────────────────────────────────────────────────────────

test('an API token and a viewer can never change backups, and the refusal is audited by name', async () => {
  const { area, pve, audits } = fakeCluster()
  await assert.rejects(area.deleteJob(actor({ token: 'ci' }), 'daily'), (e: any) => e.code === 'token_forbidden')
  await assert.rejects(area.createJob(actor({ role: 'viewer' }), {}, []), (e: any) => e.code === 'forbidden')
  await assert.rejects(area.runNow(actor({ role: 'operator' }), 'daily'), (e: any) => e.code === 'forbidden')
  await assert.rejects(area.restoreAsNew(actor({ token: 'ci' }), {}), (e: any) => e.code === 'token_forbidden')
  await assert.rejects(area.backupNow(actor({ role: 'viewer' }), { vmid: 101, storage: 'share' }), (e: any) => e.code === 'forbidden')
  assert.ok(pve.calls.every(c => c.startsWith('GET')))
  assert.ok(audits.some(a => a.d.result === 'refused:token_forbidden' && a.d.via === 'api:ci'))
})

test('changes are rate limited per person', async () => {
  const { area } = fakeCluster()
  for (let i = 0; i < 20; i++) await area.deleteJob(actor(), 'nope').catch(() => undefined)
  await assert.rejects(area.deleteJob(actor(), 'nope'), (e: any) => e.code === 'rate_limited')
})

test('roles: reads need operator (files and runs admin), every change is admin and confirmed, the preview is not', () => {
  for (const p of ['/api/backups/overview', '/api/backups/storages/pbs-a/contents', '/api/backups/restore/options']) assert.equal(requiredRole('GET', p), 'operator', p)
  for (const p of ['/api/backups/files', '/api/backups/runs', '/api/backups/runs/abc', '/api/backups/download/abcdef']) assert.equal(requiredRole('GET', p), 'admin', p)
  const writes: Array<[string, string]> = [['POST', '/api/backups/jobs'], ['PUT', '/api/backups/jobs/daily'], ['DELETE', '/api/backups/jobs/daily'], ['POST', '/api/backups/jobs/daily/enable'], ['POST', '/api/backups/jobs/daily/disable'], ['POST', '/api/backups/jobs/daily/run'], ['POST', '/api/backups/jobs/add-guest'], ['POST', '/api/backups/jobs/remove-guest'], ['POST', '/api/backups/jobs/fix-dead'], ['POST', '/api/backups/backup-now'], ['POST', '/api/backups/contents/notes'], ['POST', '/api/backups/contents/protect'], ['POST', '/api/backups/contents/delete'], ['POST', '/api/backups/restore/new'], ['POST', '/api/backups/restore/over'], ['POST', '/api/backups/files/download']]
  for (const [m, p] of writes) { assert.equal(requiredRole(m, p), 'admin', `${m} ${p}`); assert.equal(needsConfirm(m, p), true, `${m} ${p} is confirmed`) }
  assert.equal(requiredRole('POST', '/api/backups/jobs/preview'), 'admin')
  assert.equal(needsConfirm('POST', '/api/backups/jobs/preview'), false)
})

test('confirmations name the number or job they act on', () => {
  const s = (m: string, p: string, b: any) => describeAction(m, p, p, {}, b)
  const v = `pbs-a:backup/ct/101/${T}`
  assert.match(s('POST', '/api/backups/backup-now', { vmid: 101, storage: 'share', mode: 'stop' }), /guest 101.*share.*stop/)
  assert.match(s('POST', '/api/backups/contents/delete', { volid: v }), /guest 101 from 2026-01-01 00:00 for good/)
  assert.match(s('POST', '/api/backups/restore/over', { volid: v }), /OVER the existing guest 101.*made first.*stays off/)
  assert.match(s('POST', '/api/backups/restore/new', { volid: v, newId: 300, node: 'n1', targetStorage: 'fast' }), /NEW guest 300 on n1, disks on fast/)
  assert.match(s('POST', '/api/backups/restore/new', { volid: 'share:backup/vzdump-qemu-202-2026_01_01-00_00_00.vma.zst' }), /guest 202 from 2026-01-01 00:00/)
  assert.match(s('DELETE', '/api/backups/jobs/daily', {}), /backup job daily/)
  assert.match(s('POST', '/api/backups/jobs/daily/run', {}), /job daily now/)
  assert.match(s('POST', '/api/backups/jobs/add-guest', { job: 'daily', vmid: 105 }), /guest 105 to backup job daily/)
  assert.match(s('PUT', '/api/backups/jobs/daily', { job: { schedule: '04:00', mode: 'stop', storage: 'share' } }), /04:00, stop mode, to share/)
})
