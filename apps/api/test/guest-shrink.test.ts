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
type Opt = { status?: string; gib?: number; usedGiB?: number; ha?: boolean; extra?: Record<string, string>; snaps?: string[]; fail?: Partial<Record<'backup' | 'shutdown' | 'restore1' | 'restore2' | 'start' | 'content' | 'delete', boolean>>; backupStores?: Array<[string, string, number]>; badSizeAfter?: boolean }

function world(o: Opt = {}) {
  const w = { status: o.status ?? 'running', gib: o.gib ?? 8, calls: [] as string[], restores: [] as any[], backups: [] as any[], tasks: {} as Record<string, string>, restoreN: 0, ha: o.ha ?? false, deleted: [] as string[] }
  let n = 0
  const task = (what: string, ok = true) => { const id = `UPID:node-a:${(++n).toString(16)}:0:0:${what}:123:u@pam:`; w.tasks[id] = ok ? 'OK' : 'job errors'; return id }
  const f = o.fail ?? {}
  const stores = o.backupStores ?? [['dir-a', 'dir', 500 * GIB], ['pbs-a', 'pbs', 500 * GIB]]
  const pve: any = {
    async get(p: string) {
      w.calls.push('GET ' + p)
      if (p.endsWith('/config')) return { rootfs: `ceph-a:vm-123-disk-0,size=${w.gib}G`, ...(o.extra ?? {}) }
      if (p.endsWith('/status/current')) return { status: w.status, disk: (o.usedGiB ?? 2) * GIB }
      if (p.endsWith('/snapshot')) return [{ name: 'current' }, ...(o.snaps ?? []).map(name => ({ name }))]
      if (p.startsWith('/cluster/ha/resources/')) { if (w.ha) return {}; throw new Error('HTTP 500') }
      if (p === '/storage?content=backup') return stores.map(([storage, type]) => ({ storage, type }))
      if (/\/storage\/[^/]+\/status$/.test(p)) { const s = stores.find(x => p.includes(`/storage/${x[0]}/`))!; return { avail: s[2], active: 1 } }
      if (p.includes('/content?content=backup')) { if (f.content) return []; return w.backups }
      const t = /\/tasks\/([^/]+)\/status$/.exec(p); if (t) { const u = decodeURIComponent(t[1]); return { status: 'stopped', exitstatus: w.tasks[u] } }
      throw new Error('unexpected GET ' + p)
    },
    async put(p: string, params: any) { w.calls.push('PUT ' + p + ' ' + JSON.stringify(params)); if (p.includes('/ha/')) { w.status = params.state === 'stopped' ? 'stopped' : 'running'; return null } throw new Error('unexpected PUT ' + p) },
    async post(p: string, params: any = {}) {
      w.calls.push('POST ' + p)
      if (p.endsWith('/vzdump')) { if (!f.backup) w.backups.push({ volid: `${params.storage}:backup/vzdump-lxc-123-x.tar.zst`, ctime: Math.floor(Date.now() / 1000), size: 3 * GIB }); return task('vzdump', !f.backup) }
      if (p.endsWith('/status/shutdown')) { if (!f.shutdown) w.status = 'stopped'; return task('vzshutdown', !f.shutdown) }
      if (p.endsWith('/status/start')) { const bad = f.start && w.restoreN === 1; if (!bad) w.status = 'running'; return task('vzstart', !bad) }
      if (p === '/nodes/node-a/lxc') {
        w.restoreN++; w.restores.push(params)
        const bad = (w.restoreN === 1 && f.restore1) || (w.restoreN === 2 && f.restore2)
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
  assert.match(j.backup!.volid, /^pbs-a:/)
  assert.deepEqual([x.w.restores[0].vmid, x.w.restores[0].rootfs, x.w.restores[0].force, x.w.restores[0].restore], ['123', 'ceph-a:4', '1', '1'])
  assert.equal(x.w.gib, 4); assert.equal(x.w.status, 'running'); assert.deepEqual(x.audits, ['start', 'backup', 'done'])
  assert.equal(x.w.calls.some(c => c.startsWith('DELETE')), false, 'the backup is kept')
})

test('an HA container is stopped and started through its HA state, never directly', async () => {
  resetJobs(); const x = world({ ha: true })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'done', j.message)
  assert.equal(x.w.calls.filter(c => /status\/(shutdown|start)/.test(c)).length, 0)
  assert.deepEqual(x.w.calls.filter(c => c.startsWith('PUT')).map(c => JSON.parse(c.split(' ').slice(2).join(' ')).state), ['stopped', 'started'])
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
  assert.equal(j.state, 'failed'); assert.equal(steps(j), 'check:done backup:done stop:failed restore:pending start:pending'); assert.equal(x.w.restores.length, 0)
})

test('failure: the restore fails -> restored again at the old size and started', async () => {
  resetJobs(); const x = world({ fail: { restore1: true } })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'rolled_back', j.message); assert.match(j.message, /put back as it was \(8 GB\)/)
  assert.deepEqual(x.w.restores.map(r => r.rootfs), ['ceph-a:4', 'ceph-a:8']); assert.equal(x.w.gib, 8); assert.equal(x.w.status, 'running')
  assert.ok(x.audits.includes('rolled_back'))
})

test('failure: the restore fails and so does putting it back -> says so and names the backup to restore by hand', async () => {
  resetJobs(); const x = world({ fail: { restore1: true, restore2: true } })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'failed'); assert.match(j.message, /Putting it back also failed/); assert.ok(j.message.includes(j.backup!.volid)); assert.ok(x.audits.includes('rollback_failed'))
})

test('failure: it will not start after the restore -> rolled back to the old size', async () => {
  resetJobs(); const x = world({ fail: { start: true } })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'rolled_back', j.message); assert.equal(x.w.gib, 8); assert.equal(x.w.status, 'running'); assert.equal(steps(j).includes('start:failed'), true)
})

test('failure: it runs but the disk is not the new size -> rolled back', async () => {
  resetJobs(); const x = world({ badSizeAfter: true })
  const j = await done(startShrink(x.deps, G, await planShrink(x.pve, G, 'rootfs', 4), 'a@x'))
  assert.equal(j.state, 'rolled_back'); assert.match(j.message, /not the new size/)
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
  const job = { id: '0b1c2d3e-0000-4000-8000-000000000001', guest: G, disk: 'rootfs', fromGiB: 8, toGiB: 4, by: 'a@x', steps: [], state: 'running', message: '', note: null, storage: 'ceph-a', ha: false, wasRunning: true, stopped: true,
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
  assert.equal(saved[0].state, 'done'); assert.equal(saved[0].stopped, true); assert.ok(saved[0].expiresAt > Date.now() + KEEP_MS - 5000)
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
  assert.equal(j.state, 'rolled_back'); assert.match(j.message, /no usable backup.*started as it was/); assert.equal(x.w.restores.length, 0); assert.equal(x.w.status, 'running')
  resetJobs(); setStoreDir(dir); const y = world({ status: 'stopped' }); leftBehind(dir, { backup: null })
  await recoverJobs(y.deps); assert.equal(y.w.status, 'running'); assert.equal(y.w.restores.length, 0)
})

test('restart, high-availability container: started through its HA state', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped', ha: true }); leftBehind(dir, { backup: null, ha: true })
  await recoverJobs(x.deps); assert.equal(x.w.status, 'running'); assert.equal(x.w.calls.some(c => /status\/start/.test(c)), false)
})

test('restart: a container already running is left alone; one that already has the new size is marked done', async () => {
  resetJobs(); let dir = tmp(); setStoreDir(dir); let x = world(); leftBehind(dir)
  await recoverJobs(x.deps); assert.equal(jobById('0b1c2d3e-0000-4000-8000-000000000001')!.state, 'rolled_back'); assert.equal(x.w.restores.length, 0)
  resetJobs(); dir = tmp(); setStoreDir(dir); x = world({ gib: 4 }); leftBehind(dir)
  await recoverJobs(x.deps); assert.equal(jobById('0b1c2d3e-0000-4000-8000-000000000001')!.state, 'done')
})

test('restart: the container is gone mid-restore -> restored from the backup; no backup -> says so, plainly failed', async () => {
  resetJobs(); const dir = tmp(); setStoreDir(dir); const x = world({ status: 'stopped' }); withBackup(x); leftBehind(dir)
  const get = x.pve.get; x.pve.get = async (p: string) => { if (p.endsWith('/config') && x.w.restores.length === 0) return {}; return get(p) }
  await recoverJobs(x.deps); assert.equal(x.w.restores.length, 1)
  resetJobs(); setStoreDir(dir); const y = world({ status: 'stopped' }); leftBehind(dir, { backup: null }); y.pve.get = async (p: string) => { if (p.endsWith('/config')) return {}; return get.call(y.pve, p) }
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
  await sweepKept(x.deps, async () => {}, j.finishedAt! + 8 * 24 * 3600_000); assert.equal(j.state, 'done'); assert.ok(x.audits.includes('expire_failed'))
})
