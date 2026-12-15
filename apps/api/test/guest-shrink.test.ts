// Shrinking a container's disk: every refusal, and for each step of the job what happens when it fails (and that
// the container is put back). A stateful fake Proxmox; node names, IDs and storages are invented.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { planShrink, startShrink, undoShrink, acceptShrink, minGiB, resetJobs, jobById, type ShrinkJob } from '../src/lib/guest-shrink'
import { buildGuestDiskRoutes } from '../src/routes/guest-disk'
import { needsConfirm, needsPassword, requiredRole } from '../src/lib/roles'
import { tokenForbidden } from '../src/lib/api-tokens'

const GIB = 1024 ** 3
const G = { node: 'node-a', type: 'lxc' as const, vmid: 123 }
type Opt = { status?: string; gib?: number; usedGiB?: number; ha?: boolean; extra?: Record<string, string>; snaps?: string[]; fail?: Partial<Record<'backup' | 'shutdown' | 'shutdownDown' | 'restore1' | 'restore2' | 'start' | 'content' | 'delete' | 'protect' | 'snapread' | 'nolog', boolean>>; backupStores?: Array<[string, string, number]>; badSizeAfter?: boolean }

function world(o: Opt = {}) {
  const w = { status: o.status ?? 'running', gib: o.gib ?? 8, gone: false, calls: [] as string[], restores: [] as any[], backups: [{ volid: 'pbs-a:backup/ct/123/decoy', ctime: 4102444800, size: 9 * GIB }] as any[], tasks: {} as Record<string, string>, logs: {} as Record<string, string>, running: {} as Record<string, number>, prot: {} as Record<string, boolean>, restoreN: 0, ha: o.ha ?? false, deleted: [] as string[] }
  let n = 0
  const task = (what: string, ok = true, log = '') => { const id = `UPID:node-a:${(++n).toString(16)}:0:0:${what}:123:u@pam:`; w.tasks[id] = ok ? 'OK' : 'job errors'; w.logs[id] = log; return id }
  const f = o.fail ?? {}
  const stores = o.backupStores ?? [['dir-a', 'dir', 500 * GIB], ['pbs-a', 'pbs', 500 * GIB]]
  const pve: any = {
    async get(p: string) {
      w.calls.push('GET ' + p)
      if (p.endsWith('/config')) return { rootfs: `ceph-a:vm-123-disk-0,size=${w.gib}G`, ...(o.extra ?? {}) }
      if (p.endsWith('/status/current')) { if (w.gone) throw new Error('Configuration file \'nodes/node-a/lxc/123.conf\' does not exist'); return { status: w.status, disk: (o.usedGiB ?? 2) * GIB } }
      if (p.endsWith('/snapshot')) { if (f.snapread) throw new Error('HTTP 500'); return [{ name: 'current' }, ...(o.snaps ?? []).map(name => ({ name }))] }
      if (p.startsWith('/cluster/ha/resources/')) { if (w.ha) return {}; throw new Error('HTTP 500') }
      if (p === '/storage?content=backup') return stores.map(([storage, type]) => ({ storage, type }))
      if (/\/storage\/[^/]+\/status$/.test(p)) { const s = stores.find(x => p.includes(`/storage/${x[0]}/`))!; return { avail: s[2], active: 1 } }
      if (p.includes('/content?content=backup')) { if (f.content) return []; return w.backups }
      const lg = /\/tasks\/([^/]+)\/log/.exec(p); if (lg) return [{ n: 1, t: w.logs[decodeURIComponent(lg[1])] ?? '' }]
      const t = /\/tasks\/([^/]+)\/status$/.exec(p); if (t) { const u = decodeURIComponent(t[1]); if (w.running[u] > 0) { w.running[u]--; return { status: 'running' } } return { status: 'stopped', exitstatus: w.tasks[u] } }
      throw new Error('unexpected GET ' + p)
    },
    async put(p: string, params: any) {
      w.calls.push('PUT ' + p + ' ' + JSON.stringify(params))
      if (p.includes('/ha/')) { w.status = params.state === 'stopped' ? 'stopped' : 'running'; return null }
      if (p.includes('/content/')) { if (f.protect && params.protected === '1') throw new Error('HTTP 500'); w.prot[decodeURIComponent(p.split('/content/')[1])] = params.protected === '1'; return null }
      throw new Error('unexpected PUT ' + p)
    },
    async post(p: string, params: any = {}) {
      w.calls.push('POST ' + p)
      if (p.endsWith('/vzdump')) {
        const pbs = params.storage.startsWith('pbs'), name = pbs ? `ct/123/2026-12-14T0${n}:00:00Z` : `vzdump-lxc-123-${n}.tar.zst`
        const volid = `${params.storage}:backup/${name}`
        if (!f.backup) w.backups.push({ volid, ctime: Math.floor(Date.now() / 1000), size: 3 * GIB })
        const log = f.nolog ? 'nothing useful' : pbs ? `creating Proxmox Backup Server archive '${name}'` : `creating vzdump archive '/var/lib/vz/dump/${name}'`
        return task('vzdump', !f.backup, log)
      }
      if (p.endsWith('/status/shutdown')) { if (!f.shutdown && !f.shutdownDown) w.status = 'stopped'; if (f.shutdownDown) w.status = 'stopped'; return task('vzshutdown', !f.shutdown && !f.shutdownDown) }
      if (p.endsWith('/status/start')) { const bad = f.start && w.restoreN === 1; if (!bad) w.status = 'running'; return task('vzstart', !bad) }
      if (p === '/nodes/node-a/lxc') {
        w.restoreN++; w.restores.push(params)
        const bad = (w.restoreN === 1 && f.restore1) || (w.restoreN === 2 && f.restore2)
        w.gone = false
        if (!bad) w.gib = o.badSizeAfter && w.restoreN === 1 ? w.gib : Number(String(params.rootfs).split(':')[1])
        return task('vzrestore', !bad)
      }
      throw new Error('unexpected POST ' + p)
    },
    async del(p: string) { w.calls.push('DELETE ' + p); if (f.delete) throw new Error('HTTP 500'); w.deleted.push(p); return null },
  }
  const audits: string[] = []
  const deps = { pve, audit: async (_a: string, _r: string, d: any) => { audits.push(d.step) }, sleep: async () => {} }
  return { w, pve, deps, audits }
}
async function done(j: ShrinkJob) { for (let i = 0; i < 500 && j.state === 'running'; i++) await new Promise(r => setImmediate(r)); return j }
const steps = (j: ShrinkJob) => j.steps.map(s => `${s.id}:${s.state}`).join(' ')
const refused = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: any) => re.test(e.message))

test('the smallest size is the used space plus 15%, rounded up', () => {
  assert.equal(minGiB(2 * GIB), 3); assert.equal(minGiB(10 * GIB), 12); assert.equal(minGiB(1), 1)
})

test('refusals: VM, bind mount, mount point left out of backups, snapshots, stopped, too small, not smaller, not rootfs', async () => {
  resetJobs()
  await refused(planShrink(world().pve, { ...G, type: 'qemu' } as any, 'scsi0', 4), /VM cannot be shrunk.*operating system/)
  await refused(planShrink(world({ extra: { mp0: '/srv/x,mp=/x' } }).pve, G, 'rootfs', 4), /mount point \(mp0\) that a backup cannot carry/)
  await refused(planShrink(world({ extra: { mp0: 'ceph-a:vm-123-disk-1,mp=/x,size=1G,backup=0' } }).pve, G, 'rootfs', 4), /left out of backups/)
  await refused(planShrink(world({ snaps: ['before'] }).pve, G, 'rootfs', 4), /snapshots/)
  await refused(planShrink(world({ status: 'stopped' }).pve, G, 'rootfs', 4), /Start the container once/)
  await refused(planShrink(world({ usedGiB: 5 }).pve, G, 'rootfs', 5), /smallest size that works is 6 GB/)
  await refused(planShrink(world().pve, G, 'rootfs', 8), /not smaller/)
  await refused(planShrink(world({ extra: { mp0: 'ceph-a:vm-123-disk-1,mp=/x,size=5G' } }).pve, G, 'mp0', 2), /Only the root disk/)
  const p = await planShrink(world().pve, G, 'rootfs', 4); assert.deepEqual([p.fromGiB, p.toGiB, p.storage, p.ha], [8, 4, 'ceph-a', false])
})

test('the job: back up (PBS preferred), shut down, restore smaller over the same ID, start, check', async () => {
  resetJobs(); const x = world()
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'done', j.message); assert.equal(steps(j), 'check:done backup:done stop:done restore:done start:done')
  assert.match(j.backup!.volid, /^pbs-a:backup\/ct\/123\/2026/); assert.notEqual(j.backup!.volid, 'pbs-a:backup/ct/123/decoy', 'named by the task log, not the newest'); assert.equal(x.w.prot[j.backup!.volid], true, 'protected while kept')
  assert.deepEqual([x.w.restores[0].vmid, x.w.restores[0].rootfs, x.w.restores[0].force, x.w.restores[0].restore], ['123', 'ceph-a:4', '1', '1'])
  assert.equal(x.w.gib, 4); assert.equal(x.w.status, 'running'); assert.deepEqual(x.audits, ['start', 'backup', 'done'])
  assert.equal(x.w.calls.some(c => c.startsWith('DELETE')), false, 'the backup is kept')
})

test('an HA container is stopped and started through its HA state, never directly', async () => {
  resetJobs(); const x = world({ ha: true })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'done', j.message)
  assert.equal(x.w.calls.filter(c => /status\/(shutdown|start)/.test(c)).length, 0)
  assert.deepEqual(x.w.calls.filter(c => c.startsWith('PUT') && c.includes('/ha/')).map(c => JSON.parse(c.split(' ').slice(2).join(' ')).state), ['stopped', 'started'])
})

test('failure: the backup fails -> nothing touched, never stopped', async () => {
  resetJobs(); const x = world({ fail: { backup: true } })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'failed'); assert.match(j.message, /Nothing was changed/); assert.equal(steps(j), 'check:done backup:failed stop:pending restore:pending start:pending')
  assert.equal(x.w.restores.length, 0); assert.equal(x.w.calls.some(c => c.includes('shutdown')), false); assert.equal(x.w.status, 'running')
})

test('failure: the backup is not found afterwards -> nothing touched', async () => {
  resetJobs(); const x = world({ fail: { content: true } })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'failed'); assert.match(j.message, /not on the storage/); assert.equal(x.w.restores.length, 0)
})

test('failure: no storage has room for a backup -> nothing touched', async () => {
  resetJobs(); const x = world({ backupStores: [['dir-a', 'dir', 1 * GIB]] })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'failed'); assert.match(j.message, /No backup storage has room/)
})

test('failure: the shut-down fails -> backup kept, no restore, nothing changed', async () => {
  resetJobs(); const x = world({ fail: { shutdown: true } })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'failed'); assert.match(j.message, /running at its original size/); assert.equal(steps(j), 'check:done backup:done stop:failed restore:pending start:pending'); assert.equal(x.w.restores.length, 0)
})

test('failure: the restore fails -> restored again at the old size and started', async () => {
  resetJobs(); const x = world({ fail: { restore1: true } })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'rolled_back', j.message); assert.match(j.message, /restored from its backup at the original size \(8 GB\)/)
  assert.deepEqual(x.w.restores.map(r => r.rootfs), ['ceph-a:4', 'ceph-a:8']); assert.equal(x.w.gib, 8); assert.equal(x.w.status, 'running')
  assert.ok(x.audits.includes('rolled_back'))
})

test('failure: the restore fails and so does putting it back -> says so and names the backup to restore by hand', async () => {
  resetJobs(); const x = world({ fail: { restore1: true, restore2: true } })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'failed'); assert.match(j.message, /Putting the container back also failed/); assert.ok(j.message.includes(j.backup!.volid)); assert.ok(x.audits.includes('rollback_failed'))
})

test('failure: it will not start after the restore -> rolled back to the old size', async () => {
  resetJobs(); const x = world({ fail: { start: true } })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'rolled_back', j.message); assert.equal(x.w.gib, 8); assert.equal(x.w.status, 'running'); assert.equal(steps(j).includes('start:failed'), true)
})

test('failure: it runs but the disk is not the new size -> rolled back', async () => {
  resetJobs(); const x = world({ badSizeAfter: true })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'failed'); assert.match(j.message, /not the new size.*original size/)
})

test('undo restores the kept backup at the old size; accept removes the backup; a second job is not started meanwhile', async () => {
  resetJobs(); const x = world()
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  await undoShrink(x.deps, j)
  assert.equal(j.state, 'undone'); assert.equal(x.w.gib, 8); assert.equal(x.w.status, 'running')
  await refused(undoShrink(x.deps, j), /nothing to undo/)
  const y = world(); const k = await done(startShrink(y.deps, G, await planShrink(y.pve, G, 'rootfs', 4), 'a@x'))
  await acceptShrink(y.deps, k)
  assert.equal(k.state, 'accepted'); assert.equal(y.w.deleted.length, 1); assert.match(decodeURIComponent(y.w.deleted[0]), /pbs-a:backup\//)
  await refused(undoShrink(y.deps, k), /nothing to undo/)
})

test('undo that fails keeps the backup and says where it is; accept that fails keeps the job as done', async () => {
  resetJobs(); const x = world()
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  x.w.restoreN = 1; x.pve.post = ((orig: any) => async (p: string, a: any) => { if (p === '/nodes/node-a/lxc') throw new Error('boom'); return orig(p, a) })(x.pve.post)
  await refused(undoShrink(x.deps, j), /Undo failed: boom.*still there/); assert.equal(j.state, 'done')
  const y = world({ fail: { delete: true } }); const k = await done(startShrink(y.deps, G, await planShrink(y.pve, G, 'rootfs', 4), 'a@x'))
  await assert.rejects(acceptShrink(y.deps, k)); assert.equal(k.state, 'done')
})

async function app(session: any, token = false) {
  const x = world(); const server = Fastify()
  server.addHook('preHandler', async (req: any) => { req.session = session; if (token) req.apiToken = { id: 't' } })
  await server.register(buildGuestDiskRoutes(() => ({ pve: () => x.pve, audit: x.deps.audit })), { prefix: '/api/infra/guest-disk' })
  return { server, x }
}
const U = '/api/infra/guest-disk/node-a/lxc/123'
test('the route: admin only, never a token, container only, a size to shrink to; progress is read from the job', async () => {
  resetJobs()
  for (const [s, tok] of [[{ role: 'operator', email: 'o@x' }, false], [{ role: 'admin', email: 'a@x' }, true]] as const) {
    const { server, x } = await app(s, tok)
    assert.equal((await server.inject({ method: 'POST', url: `${U}/shrink`, payload: { disk: 'rootfs', size: '4G' } })).statusCode, 403)
    assert.equal(x.w.calls.length, 0)
  }
  const { server, x } = await app({ role: 'admin', email: 'a@x' })
  assert.equal((await server.inject({ method: 'POST', url: '/api/infra/guest-disk/node-a/qemu/123/shrink', payload: { disk: 'scsi0', size: '4G' } })).statusCode, 422)
  assert.equal((await server.inject({ method: 'POST', url: `${U}/shrink`, payload: { disk: 'rootfs', size: '+4G' } })).statusCode, 400)
  assert.equal((await server.inject({ method: 'POST', url: `${U}/shrink`, payload: { disk: 'rootfs', size: '1G' } })).statusCode, 422)
  assert.equal(x.w.restores.length, 0)
  const r = (await server.inject({ method: 'POST', url: `${U}/shrink`, payload: { disk: 'rootfs', size: '4G' } })).json()
  assert.equal(r.success, true); await done(jobById(r.data.id)!)
  const g = (await server.inject({ method: 'GET', url: `/api/infra/guest-disk/jobs/${r.data.id}` })).json()
  assert.equal(g.data.state, 'done'); assert.equal(g.data.hasBackup, true)
  assert.equal((await server.inject({ method: 'GET', url: '/api/infra/guest-disk/jobs/nope' })).statusCode, 404)
  assert.equal((await server.inject({ method: 'POST', url: `/api/infra/guest-disk/jobs/${r.data.id}/accept` })).json().data.state, 'accepted')
})

test('roles: shrink, undo and accept are admin, confirmed on the page, refused to tokens, no master password', () => {
  for (const p of [`${U}/shrink`, '/api/infra/guest-disk/jobs/0b1c2d3e-0000-4000-8000-000000000000/undo', '/api/infra/guest-disk/jobs/0b1c2d3e-0000-4000-8000-000000000000/accept']) {
    assert.equal(requiredRole('POST', p), 'admin'); assert.equal(needsConfirm('POST', p), true); assert.equal(needsPassword('POST', p), false); assert.equal(tokenForbidden('POST', p), true)
  }
})

// ── a restart mid-shrink, and the 7-day clean-up ─────────────────────────────────────────────────────────────────
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'
import { setStoreDir, recoverJobs, sweepKept, keepLonger, keptJobFor, KEEP_MS } from '../src/lib/guest-shrink'

/** A job file as left by an API that stopped mid-job. */
function leftBehind(dir: string, over: Record<string, unknown> = {}) {
  const job = { id: '0b1c2d3e-0000-4000-8000-000000000001', guest: G, disk: 'rootfs', fromGiB: 8, toGiB: 4, by: 'a@x', steps: [], state: 'running', message: '', note: null, storage: 'ceph-a', ha: false, wasRunning: true, stopRequested: true, restoreStarted: true,
    startedAt: Date.now(), finishedAt: null, expiresAt: null, noticed: false, backup: { storage: 'pbs-a', volid: 'pbs-a:backup/vzdump-lxc-123-x.tar.zst' }, ...over }
  fs.writeFileSync(path.join(dir, 'guest-shrink-jobs.json'), JSON.stringify([job]))
  return job
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-shrink-'))
const withBackup = (x: ReturnType<typeof world>) => x.w.backups.push({ volid: 'pbs-a:backup/vzdump-lxc-123-x.tar.zst', ctime: 1, size: 3 * GIB })

test('a job is written to disk as it goes and a new process sees it', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world()
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'guest-shrink-jobs.json'), 'utf8'))
  assert.equal(saved[0].state, 'done'); assert.equal(saved[0].stopRequested, true); assert.ok(saved[0].expiresAt > Date.now() + KEEP_MS - 5000)
  resetJobs(); setStoreDir(dir); assert.equal(jobById(j.id), null); assert.equal(await recoverJobs(x.deps), true); assert.equal(jobById(j.id)!.state, 'done')
})

test('restart with the container left stopped and a verified backup: restored at the old size and started, never left down', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped' }); withBackup(x); const j0 = leftBehind(dir)
  assert.equal(await recoverJobs(x.deps), true)
  const j = jobById(j0.id)!
  assert.equal(j.state, 'rolled_back'); assert.match(j.message, /restored from its backup at 8 GB and started/)
  assert.deepEqual(x.w.restores.map(r => r.rootfs), ['ceph-a:8']); assert.equal(x.w.status, 'running'); assert.ok(x.audits.includes('recovered'))
})

test('restart, container stopped, backup missing: the original is just started, nothing restored', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped' }); const j0 = leftBehind(dir)
  await recoverJobs(x.deps); const j = jobById(j0.id)!
  assert.equal(j.state, 'failed'); assert.match(j.message, /backup could not be found.*started as it was/); assert.equal(x.w.restores.length, 0); assert.equal(x.w.status, 'running')
  resetJobs(); setStoreDir(dir); const y = world({ status: 'stopped' }); leftBehind(dir, { backup: null })
  await recoverJobs(y.deps); assert.equal(y.w.status, 'running'); assert.equal(y.w.restores.length, 0)
})

test('restart, high-availability container: started through its HA state', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped', ha: true }); leftBehind(dir, { backup: null, ha: true })
  await recoverJobs(x.deps); assert.equal(x.w.status, 'running'); assert.equal(x.w.calls.some(c => /status\/start/.test(c)), false)
})

test('restart: a container already running is left alone; one that already has the new size is marked done', async () => {
  resetJobs(); let dir = tmp(); setStoreDir(dir); let x = world(); leftBehind(dir)
  await recoverJobs(x.deps); assert.equal(jobById('0b1c2d3e-0000-4000-8000-000000000001')!.state, 'failed'); assert.equal(x.w.restores.length, 0)
  resetJobs(); dir = tmp(); setStoreDir(dir); x = world({ gib: 4 }); leftBehind(dir)
  await recoverJobs(x.deps); assert.equal(jobById('0b1c2d3e-0000-4000-8000-000000000001')!.state, 'done')
})

test('restart: the container is gone mid-restore -> restored from the backup; no backup -> says so, plainly failed', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped' }); withBackup(x); leftBehind(dir)
  x.w.gone = true; const get = x.pve.get
  await recoverJobs(x.deps); assert.equal(x.w.restores.length, 1); assert.equal(x.w.status, 'running')
  resetJobs(); setStoreDir(dir); const y = world({ status: 'stopped' }); leftBehind(dir, { backup: null }); y.w.gone = true
  await recoverJobs(y.deps); assert.equal(jobById('0b1c2d3e-0000-4000-8000-000000000001')!.state, 'failed')
})

test('restart while Proxmox cannot be asked yet: nothing is decided, and it is tried again', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped' }); leftBehind(dir)
  const ok = x.pve.get; x.pve.get = async () => { throw new Error('locked') }
  assert.equal(await recoverJobs(x.deps), false); assert.equal(jobById('0b1c2d3e-0000-4000-8000-000000000001')!.state, 'running')
  x.pve.get = ok; assert.equal(await recoverJobs(x.deps), true); assert.equal(x.w.status, 'running')
})

test('the kept backup: a notice a day before, removal at 7 days, "keep longer" pushes it out and asks again', async () => {
  resetJobs(); const x = world()
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  const told: number[] = []; const tell = async (_j: ShrinkJob, d: number) => { told.push(d) }
  const t0 = j.finishedAt!
  await sweepKept(x.deps, tell, t0 + 3 * 24 * 3600_000); assert.deepEqual(told, []); assert.equal(x.w.deleted.length, 0)
  await sweepKept(x.deps, tell, t0 + 6.5 * 24 * 3600_000); await sweepKept(x.deps, tell, t0 + 6.6 * 24 * 3600_000); assert.deepEqual(told, [1], 'told once'); assert.equal(x.w.deleted.length, 0)
  keepLonger(j, t0 + 6.7 * 24 * 3600_000); assert.equal(j.noticed, false)
  await sweepKept(x.deps, tell, t0 + 8 * 24 * 3600_000); assert.equal(x.w.deleted.length, 0, 'extended: not removed at day 8')
  await sweepKept(x.deps, tell, t0 + 13.5 * 24 * 3600_000); assert.deepEqual(told, [1, 1])
  await sweepKept(x.deps, tell, t0 + 15 * 24 * 3600_000); assert.equal(x.w.deleted.length, 1); assert.equal(j.state, 'accepted'); assert.ok(x.audits.includes('expired'))
  assert.equal(keptJobFor(G), null)
})

test('the kept backup: a failed removal leaves the job as it was and is audited', async () => {
  resetJobs(); const x = world({ fail: { delete: true } })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  await sweepKept(x.deps, async () => {}, j.finishedAt! + 8 * 24 * 3600_000); assert.equal(j.state, 'done'); assert.ok(x.audits.includes('expired_failed'))
})

// ── the review's items ─────────────────────────────────────────────────────────────────────────────────────────────
import { withGuestLock, takeLock } from '../src/lib/guest-shrink'
const JID = '0b1c2d3e-0000-4000-8000-000000000001'

test('recovery: a container that is gone is restored from the backup; a transient error is retried, then settles', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped' }); withBackup(x); leftBehind(dir); x.w.gone = true
  const ok = x.pve.get; let boom = 2; x.pve.get = async (p: string) => { if (p.endsWith('/status/current') && boom-- > 0) throw new Error('HTTP 503 cluster not ready'); return ok(p) }
  assert.equal(await recoverJobs(x.deps), false); assert.equal(await recoverJobs(x.deps), false); assert.equal(jobById(JID)!.state, 'running', 'transient: left for the next pass')
  assert.equal(await recoverJobs(x.deps), true); assert.equal(x.w.restores.length, 1); assert.equal(x.w.status, 'running')
})

test('recovery: a job that can never reach Proxmox says so after many tries instead of staying stuck', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped' }); leftBehind(dir)
  x.pve.get = async () => { throw new Error('HTTP 503') }
  let settled = false; for (let i = 0; i < 40 && !settled; i++) settled = await recoverJobs(x.deps)
  assert.equal(settled, true); assert.equal(jobById(JID)!.state, 'failed'); assert.match(jobById(JID)!.message, /could not put the container back/)
})

test('recovery: stopped before the restore ever began -> just started; no second restore', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped' }); withBackup(x); leftBehind(dir, { restoreStarted: false })
  await recoverJobs(x.deps); assert.equal(x.w.restores.length, 0); assert.equal(x.w.status, 'running')
})

test('recovery: a restore task still running is waited for, never restored over; then the job is finished forward', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped', gib: 4 }); withBackup(x)
  const upid = 'UPID:node-a:0099:0:0:vzrestore:123:u@pam:'; x.w.tasks[upid] = 'OK'; x.w.running[upid] = 3
  leftBehind(dir, { tasks: [{ what: 'restore', upid }] })
  assert.equal(await recoverJobs(x.deps), true)
  assert.equal(x.w.restores.length, 0, 'no second --force restore'); assert.equal(jobById(JID)!.state, 'done'); assert.equal(x.w.status, 'running')
})

test('recovery: a restore task that failed -> restored again at the old size', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped', gib: 8 }); withBackup(x)
  const upid = 'UPID:node-a:0098:0:0:vzrestore:123:u@pam:'; x.w.tasks[upid] = 'job errors'
  leftBehind(dir, { tasks: [{ what: 'restore', upid }] }); await recoverJobs(x.deps)
  assert.deepEqual(x.w.restores.map(r => r.rootfs), ['ceph-a:8']); assert.equal(jobById(JID)!.state, 'rolled_back')
})

test('recovery: a running container at the old size is reported as running, not as "rolled back"', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world(); leftBehind(dir); await recoverJobs(x.deps)
  const j = jobById(JID)!; assert.equal(j.state, 'failed'); assert.match(j.message, /running at 8 GB, its original size; nothing was changed/)
})

test('one change per guest: a second shrink, a grow, an undo and an accept are all refused while a job runs; the lock is released after', async () => {
  resetJobs(); const x = world(); const p = await planShrink(x.pve, G, 'rootfs', 4)
  const j = startShrink(x.deps, G, p, 'a@x')
  assert.throws(() => startShrink(x.deps, G, p, 'b@x'), /already running/)
  await assert.rejects(withGuestLock(G, async () => 1), /already running/)
  await refused(undoShrink(x.deps, j), /nothing to undo/); await refused(acceptShrink(x.deps, j), /nothing to confirm/)
  await done(j); assert.equal(await withGuestLock(G, async () => 'ok'), 'ok')
  const rel = takeLock(G); await refused(acceptShrink(x.deps, j), /already running/); await refused(undoShrink(x.deps, j), /already running/); assert.throws(() => keepLonger(j), /already running/); rel()
})

test('a failed job file stops the job before the container is stopped', async () => {
  resetJobs(); const dir = tmp(); const bad = path.join(dir, 'file'); fs.writeFileSync(bad, 'x'); setStoreDir(path.join(bad, 'sub'))
  const x = world(); const p = await planShrink(x.pve, G, 'rootfs', 4)
  assert.throws(() => startShrink(x.deps, G, p, 'a@x'), /job file could not be written.*Nothing was changed/)
  assert.equal(x.w.calls.some(c => c.startsWith('POST')), false); assert.equal(jobById('x'), null); assert.doesNotThrow(() => takeLock(G)())
})

test('a shut-down that fails after the container went down brings it back and does not claim nothing changed', async () => {
  resetJobs(); const x = world({ fail: { shutdownDown: true } })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'failed'); assert.doesNotMatch(j.message, /Nothing was changed/); assert.match(j.message, /started again at its original size/)
  assert.equal(x.w.status, 'running'); assert.equal(x.w.restores.length, 0)
})

test('refusals: protected container, locked container, unused disks, snapshots that cannot be read', async () => {
  resetJobs()
  await refused(planShrink(world({ extra: { protection: '1' } }).pve, G, 'rootfs', 4), /protected against removal/)
  await refused(planShrink(world({ extra: { lock: 'backup' } }).pve, G, 'rootfs', 4), /locked \(backup\)/)
  await refused(planShrink(world({ extra: { unused0: 'ceph-a:vm-123-disk-5' } }).pve, G, 'rootfs', 4), /unused disks/)
  await refused(planShrink(world({ fail: { snapread: true } }).pve, G, 'rootfs', 4), /snapshots could not be read/)
})

test('the backup is protected while kept, unprotected and removed on accept, and the state is written before it is removed', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world()
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x')); const volid = j.backup!.volid
  assert.equal(x.w.prot[volid], true)
  const del = x.pve.del; let seen = ''; x.pve.del = async (p: string) => { seen = JSON.parse(fs.readFileSync(path.join(dir, 'guest-shrink-jobs.json'), 'utf8'))[0].state; return del(p) }
  await acceptShrink(x.deps, j); assert.equal(x.w.prot[volid], false); assert.equal(seen, 'accepted'); assert.equal(x.w.deleted.length, 1)
})

test('a backup that cannot be protected is removed and the job stops before touching the container', async () => {
  resetJobs(); const x = world({ fail: { protect: true } })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'failed'); assert.match(j.message, /Nothing was changed/); assert.equal(x.w.deleted.length, 1); assert.equal(x.w.calls.some(c => c.includes('shutdown')), false)
})

test('a backup whose log does not name the archive is refused; a backup task that failed has its leftover removed', async () => {
  resetJobs(); let x = world({ fail: { nolog: true } })
  let j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x')); assert.match(j.message, /cannot be identified.*Nothing was changed/); assert.equal(x.w.calls.some(c => c.includes('shutdown')), false)
  resetJobs(); x = world({ fail: { backup: true } })
  j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x')); assert.equal(j.state, 'failed'); assert.equal(j.backup, null)
})

test('undo takes a fresh safety backup before touching the container; a failed restore starts what exists and says where the backups are', async () => {
  resetJobs(); const x = world()
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  x.w.calls.length = 0; await undoShrink(x.deps, j)
  const order = x.w.calls.filter(c => c.startsWith('POST') && /vzdump|shutdown|\/lxc$/.test(c)); assert.match(order[0], /vzdump/); assert.match(order[1], /shutdown/); assert.equal(j.safety.length, 1); assert.equal(j.state, 'undone')
  resetJobs(); const y = world(); const k = await done(startShrink(y.deps, G, await planShrink(y.pve, G, 'rootfs', 4), 'a@x'))
  const post = y.pve.post; let n = 0; y.pve.post = async (p: string, a: any) => { if (p === '/nodes/node-a/lxc' && n++ === 0) throw new Error('boom'); return post(p, a) }
  await refused(undoShrink(y.deps, k), /Undo failed: boom.*started again.*are still there/); assert.equal(y.w.status, 'running'); assert.equal(k.state, 'done'); assert.equal(y.w.restores.length, 2, 'the shrink restore, then the latest state restored from the safety backup')
})

// ── residual items from the second review ───────────────────────────────────────────────────────────────────────────
import { restoreOriginal, startIt, unresolvedFor } from '../src/lib/guest-shrink'
import { describeAction } from '../src/lib/confirm-text'

test('giving up on recovery tells the person (critical), surfaces the job, and offers Restore original / Start it', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped' }); withBackup(x); leftBehind(dir)
  const told: string[] = []; (x.deps as any).notify = async (j: ShrinkJob, k: string) => { told.push(`${k}:${j.guest.vmid}`) }
  const ok = x.pve.get; x.pve.get = async () => { throw new Error('HTTP 503') }
  let settled = false; for (let i = 0; i < 40 && !settled; i++) settled = await recoverJobs(x.deps)
  const j = jobById(JID)!; assert.deepEqual(told, ['down:123']); assert.equal(j.down, true); assert.equal(unresolvedFor(G).length, 1)
  await assert.rejects(acceptShrink(x.deps, j), /may be down/)
  x.pve.get = ok; x.w.gone = true
  await restoreOriginal(x.deps, j)
  assert.equal(j.state, 'rolled_back'); assert.equal(j.down, false); assert.equal(unresolvedFor(G).length, 0); assert.equal(x.w.status, 'running'); assert.equal(x.w.restores.at(-1).rootfs, 'ceph-a:8')
})

test('Start it starts a container left stopped (through HA when HA-managed) and resolves the job; a vanished one points at Restore original', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped', ha: true }); leftBehind(dir, { state: 'failed', down: true, ha: true, message: 'x.' })
  await recoverJobs(x.deps); const j = jobById(JID)!; assert.equal(j.state, 'failed')
  await startIt(x.deps, j); assert.equal(x.w.status, 'running'); assert.equal(x.w.calls.some(c => /status\/start/.test(c)), false); assert.equal(j.resolved, true)
})

test('the page is told about unresolved jobs: GET lists them with their state', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped' }); leftBehind(dir, { state: 'failed', down: true, message: 'It may be down.', backup: null }); await recoverJobs(x.deps)
  const server = Fastify(); server.addHook('preHandler', async (req: any) => { req.session = { role: 'admin', email: 'a@x' } })
  await server.register(buildGuestDiskRoutes(() => ({ pve: () => x.pve, audit: x.deps.audit })), { prefix: '/api/infra/guest-disk' })
  const r = (await server.inject({ method: 'GET', url: U })).json(); assert.equal(r.data.unresolved.length, 1); assert.equal(r.data.unresolved[0].down, true)
  const st = await server.inject({ method: 'POST', url: `/api/infra/guest-disk/jobs/${JID}/start` }); assert.equal(st.statusCode, 200)
  assert.equal((await server.inject({ method: 'GET', url: U })).json().data.unresolved.length, 0)
})

test('failed jobs holding a backup are swept too: notice a day before, then removed; a job whose container may be down is never auto-removed', async () => {
  resetJobs(); const x = world({ fail: { shutdown: true } })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x')); assert.equal(j.state, 'failed'); assert.ok(j.backup); assert.ok(j.expiresAt)
  const told: number[] = []; const t0 = j.finishedAt!
  await sweepKept(x.deps, async (_j, d) => { told.push(d) }, t0 + 6.5 * 24 * 3600_000); assert.deepEqual(told, [1])
  await sweepKept(x.deps, async () => {}, t0 + 8 * 24 * 3600_000); assert.equal(x.w.deleted.length, 1); assert.equal(j.backup, null)
  resetJobs(); const y = world({ fail: { restore1: true, restore2: true } })
  const k = await done(startShrink(y.deps, G, await planShrink(y.pve, G, 'rootfs', 4), 'a@x')); assert.equal(k.down, true); assert.equal(k.expiresAt, null)
  await sweepKept(y.deps, async () => {}, Date.now() + 30 * 24 * 3600_000); assert.equal(y.w.deleted.length, 0)
})

test('a second Undo keeps the first one’s safety backup, and accept removes every backup; a failed delete re-protects', async () => {
  resetJobs(); const x = world()
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  const post = x.pve.post; let n = 0; x.pve.post = async (p: string, a: any) => { if (p === '/nodes/node-a/lxc' && n++ === 0) throw new Error('boom'); return post(p, a) }
  await refused(undoShrink(x.deps, j), /Undo failed/); assert.equal(j.safety.length, 1); assert.equal(j.state, 'done')
  await undoShrink(x.deps, j); assert.equal(j.safety.length, 2); assert.equal(j.state, 'undone')
  const del = x.pve.del; x.pve.del = async () => { throw new Error('HTTP 500') }
  await assert.rejects(acceptShrink(x.deps, j)); assert.equal(x.w.prot[j.backup!.volid], true, 're-protected after the failed delete'); assert.equal(j.state, 'undone')
  x.pve.del = del; await acceptShrink(x.deps, j); assert.equal(x.w.deleted.length, 3); assert.equal(j.safety.length, 0); assert.equal(j.backup, null)
})

test('an Undo starts with clean restore phases of its own', async () => {
  resetJobs(); const x = world()
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x')); assert.equal(j.restoreStarted, true)
  const post = x.pve.post; let seen: any = null; x.pve.post = async (p: string, a: any) => { if (p.endsWith('/status/shutdown')) seen = { r: j.restoreStarted, op: j.op }; return post(p, a) }
  await undoShrink(x.deps, j); assert.deepEqual(seen, { r: false, op: 'undo' })
})

test('the accept confirmation says it also removes the safety backup', () => {
  assert.match(describeAction('POST', `/api/infra/guest-disk/jobs/${JID}/accept`, `/api/infra/guest-disk/jobs/${JID}/accept`, {}, {}), /safety backup/)
  assert.match(describeAction('POST', `/api/infra/guest-disk/jobs/${JID}/restore-original`, `/api/infra/guest-disk/jobs/${JID}/restore-original`, {}, {}), /Restore the original/)
  for (const w of ['restore-original', 'start']) { const p = `/api/infra/guest-disk/jobs/${JID}/${w}`; assert.equal(needsConfirm('POST', p), true); assert.equal(tokenForbidden('POST', p), true) }
})

test('the start-only recovery message is true: with a backup that cannot be found, and with none', async () => {
  resetJobs(); let dir = tmp(); setStoreDir(dir); let x = world({ status: 'stopped' }); leftBehind(dir, { restoreStarted: false }); await recoverJobs(x.deps)
  assert.match(jobById(JID)!.message, /backup could not be found on its storage/)
  resetJobs(); dir = tmp(); setStoreDir(dir); x = world({ status: 'stopped' }); leftBehind(dir, { restoreStarted: false, backup: null }); await recoverJobs(x.deps)
  assert.match(jobById(JID)!.message, /There was no backup/); assert.doesNotMatch(jobById(JID)!.message, /no usable/)
})

// ── final review ─────────────────────────────────────────────────────────────────────────────────────────────────────
test('the routes pass notify through: a shrink whose rollback also fails sends the critical notice', async () => {
  resetJobs(); const x = world({ fail: { restore1: true, restore2: true } }); const told: string[] = []
  const server = Fastify(); server.addHook('preHandler', async (req: any) => { req.session = { role: 'admin', email: 'a@x' } })
  await server.register(buildGuestDiskRoutes(() => ({ pve: () => x.pve, audit: x.deps.audit, notify: async (j, k) => { told.push(`${k}:${j.guest.vmid}`) } })), { prefix: '/api/infra/guest-disk' })
  const r = (await server.inject({ method: 'POST', url: `${U}/shrink`, payload: { disk: 'rootfs', size: '4G' } })).json()
  const j = await done(jobById(r.data.id)!); assert.equal(j.down, true); assert.deepEqual(told, ['down:123'])
})

test('a failed undo whose container cannot be started is marked down, becomes a failed job to act on, and notifies', async () => {
  resetJobs(); const x = world(); const told: string[] = []; (x.deps as any).notify = async (j: ShrinkJob, k: string) => { told.push(k) }
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  const post = x.pve.post; x.pve.post = async (p: string, a: any) => { if (p === '/nodes/node-a/lxc' || p.endsWith('/status/start')) throw new Error('boom'); return post(p, a) }
  await refused(undoShrink(x.deps, j), /could not be started/)
  assert.equal(j.down, true); assert.equal(j.state, 'failed'); assert.deepEqual(told, ['down']); assert.equal(unresolvedFor(G).length, 1); assert.equal(j.expiresAt, null)
})

test('Restore original is only for failed or rolled-back jobs; a finished shrink uses Undo', async () => {
  resetJobs(); const x = world()
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x')); assert.equal(j.state, 'done')
  await refused(restoreOriginal(x.deps, j), /use Undo/)
  await undoShrink(x.deps, j); assert.equal(j.state, 'undone'); await refused(restoreOriginal(x.deps, j), /use Undo/)
  assert.equal(x.w.restores.length, 2, 'nothing restored by the refused calls')
})
