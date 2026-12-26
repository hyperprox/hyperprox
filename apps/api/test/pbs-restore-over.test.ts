// Restoring over a guest, against a stand-in that deletes what Proxmox deletes (fakes/pve-restore.ts). The question in every
// test is the same: is the data still somewhere, is the guest running again, and does the person hear the truth?
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadCluster } from '../src/lib/pbs/guest-backups/context'
import { JobCtx, MemoryJobStore, failOrphans, resumeOver, startJob, type JobRec } from '../src/lib/pbs/guest-backups/jobstore'
import { restoreOver, resumeOverJob, OVER_STEPS } from '../src/lib/pbs/guest-backups/over'
import { overSafety, parseBackupConf, validateOver, type OverParams } from '../src/lib/pbs/guest-backups/over-checks'
import { withGuestLock } from '../src/lib/guest-lock'
import type { Env } from '../src/lib/pbs/guest-backups/restore'
import { FakeProxmox, type Conf } from './fakes/pve-restore'

const CT: Conf = { hostname: 'web', rootfs: 'fast:vm-101-disk-0,size=8G', net0: 'name=eth0,ip=192.0.2.101/24' }
const VM: Conf = { name: 'db', scsi0: 'fast:vm-202-disk-0,size=8G', ide2: 'none,media=cdrom' }
const TIME = 1_800_000_000
const src = (type: 'ct' | 'vm', id: number) => ({ storage: 'pbs-a', type, id, time: TIME })
const overCt: OverParams = { source: src('ct', 101), node: 'n1', vmid: 101, confirmName: 'web', safety: 'backup', startAfter: true }
const overVm: OverParams = { source: src('vm', 202), node: 'n1', vmid: 202, confirmName: 'db', safety: 'backup', startAfter: true }

const ct = (now: Conf = {}, old: Conf = {}, extra = '', status = 'running') => { const f = new FakeProxmox().add(101, 'lxc', { ...CT, ...now }, status); f.addBackup(101, 'lxc', { ...CT, ...old }, extra); return f }
const vm = (now: Conf = {}, old: Conf = {}, status = 'running') => { const f = new FakeProxmox().add(202, 'qemu', { ...VM, ...now }, status); f.addBackup(202, 'qemu', { ...VM, ...old }); return f }

const alerts: string[] = []
const envOf = (f: FakeProxmox, o: Partial<Env> = {}): Env => ({ pve: f, pollMs: 0, sleep: async () => {}, cluster: 'home', own: async () => 900, alert: async (_v, t, l) => { alerts.push(`${t}: ${l.join(' ')}`) }, ...o })
const newRec = (): JobRec => ({ id: 'j', instanceId: 'i', action: 'restore.over', title: 't', state: 'running', startedAt: '', endedAt: null, by: 'x', steps: OVER_STEPS.map(name => ({ name, state: 'pending' })), log: [] })
async function run(f: FakeProxmox, p: OverParams, o: Partial<Env> = {}) {
  alerts.length = 0
  const c = new JobCtx(newRec(), new MemoryJobStore())
  const l = await loadCluster(f, { url: 'https://192.0.2.50:8007', fingerprint: null })
  f.calls.length = 0
  return { c, result: await restoreOver(envOf(f, o), c, l, p).then(r => ({ ok: true as const, r, m: '' }), (e: Error) => ({ ok: false as const, r: null, m: e.message })) }
}
/** Refused, with nothing changed and the guest still running. */
async function refused(f: FakeProxmox, p: OverParams, why: RegExp, o: Partial<Env> = {}) {
  const status = f.guests.get(p.vmid)!.status, { result } = await run(f, p, o)
  assert.equal(result.ok, false, 'it must be refused'); assert.match(result.m, why); assert.match(result.m, /Nothing was changed/)
  assert.deepEqual(f.touched(), [], result.m); assert.equal(f.guests.get(p.vmid)!.status, status)
}

test('a restore over: the current state is backed up, protected and named; the guest runs again; the source backup is as it was', async () => {
  for (const [f, p] of [[ct(), overCt], [vm(), overVm]] as const) {
    const { result } = await run(f, p)
    assert.ok(result.ok, result.m)
    const g = f.guests.get(p.vmid)!, disk = p === overCt ? 'rootfs' : 'scsi0', safety = f.backups[1]
    assert.equal(g.status, 'running'); assert.equal(f.dataOf(p.vmid)![disk], `${disk} old`)
    assert.equal(safety.data[disk], `${disk} now`); assert.equal(safety.protected, 1)
    assert.ok(String(result.r.kept).includes(safety.volid))
    assert.equal(f.backups[0].protected, 0, 'only protected while it ran')
    const dump = f.calls.find(c => /POST .*\/vzdump/.test(c))!
    for (const w of ['mode=stop', 'remove=0', 'protected=1', 'stdexcludes=0']) assert.ok(dump.includes(w), w)
  }
})

test('a keep rule of one: neither the source backup nor the safety backup is pruned, and the backup is not refused', async () => {
  const f = ct(); f.keepLast = 1
  const { result } = await run(f, overCt)
  assert.ok(result.ok, result.m); assert.equal(f.backups.length, 2); assert.equal(f.dataOf(101)!.rootfs, 'rootfs old')
})

test('a source backup that was protected before stays protected', async () => {
  const f = ct(); f.backups[0].protected = 1
  assert.ok((await run(f, overCt)).result.ok); assert.equal(f.backups[0].protected, 1)
})

test('a task that ends with warnings is a success', async () => {
  const f = ct(); f.restoreEnds = 'warnings'; f.vzdumpEnds = 'WARNINGS: 2'
  const { result } = await run(f, overCt)
  assert.ok(result.ok, result.m); assert.equal(f.guests.get(101)!.status, 'running')
})

// ── what would be deleted ────────────────────────────────────────────────────

test('VM: a disk left out of backups today is deleted when the old backup has that slot, so it is refused by name', async () => {
  await refused(vm({ scsi1: 'fast:vm-202-disk-1,backup=0,size=8G' }, { scsi1: 'fast:vm-202-disk-1,size=8G' }), overVm, /scsi1 \(fast:vm-202-disk-1\)/)
  await refused(vm({ scsi1: 'fast:vm-202-disk-1,backup=0,size=8G' }, { scsi1: 'fast:vm-202-disk-1,size=8G' }), { ...overVm, safety: 'none' }, /scsi1/)
})

test('VM: a disk that backup has no slot for is kept by Proxmox, unused, and the person is told to attach it', async () => {
  const f = vm({ scsi1: 'fast:vm-202-disk-1,backup=0,size=8G' }), { c, result } = await run(f, overVm)
  assert.ok(result.ok, result.m)
  assert.equal(f.guests.get(202)!.conf.unused0, 'fast:vm-202-disk-1')
  assert.equal(f.volumes.get('fast:vm-202-disk-1'), 'scsi1 now')
  assert.match(c.rec.log.join('\n'), /no scsi1, so Proxmox kept that disk.*attach it again/)
})

test('container: every disk goes, so one in no backup is refused; with no safety backup, also one the source does not have', async () => {
  for (const [conf, disk] of [[{ mp0: 'fast:vm-101-disk-1,mp=/d,backup=0,size=8G' }, 'mp0'], [{ mp1: 'fast:vm-101-disk-1,mp=/d,size=8G' }, 'mp1'], [{ unused0: 'fast:vm-101-disk-2' }, 'unused0']] as const) await refused(ct(conf), overCt, new RegExp(`${disk} \\(fast`))
  const mp = { mp0: 'fast:vm-101-disk-1,mp=/d,backup=1,size=8G' }
  await refused(ct(mp), { ...overCt, safety: 'none' }, /mp0/)
  const f = ct(mp); assert.ok((await run(f, overCt)).result.ok); assert.equal(f.backups[1].data.mp0, 'mp0 now')
  assert.ok((await run(ct(mp, mp), { ...overCt, safety: 'none' })).result.ok)
})

// ── refused before the stop ──────────────────────────────────────────────────

test('everything Proxmox would refuse is refused while the guest still runs', async () => {
  await refused(ct({ mp0: '/srv/x,mp=/x' }, { mp0: '/srv/x,mp=/x' }), overCt, /mounted into the container \(mp0\).*pct restore 101/)
  await refused(ct({}, {}, 'lxc.idmap: u 0 100000 65536'), overCt, /hand-written LXC settings \(lxc\.idmap/)
  await refused(ct({ protection: 1 }), overCt, /Protection/)
  await refused(ct({ lock: 'create' }), overCt, /cut off.*pct unlock 101/)
  await refused(vm({ lock: 'backup' }), overVm, /qm unlock 202/)
  const pend = ct(); pend.guests.get(101)!.pending = [{ key: 'memory', value: 512, pending: 1024 }]
  await refused(pend, overCt, /wait for a restart \(memory\)/)
  const busy = ct(); (busy as any).task('n1', 'vzdump', 101, () => 'OK')
  await refused(busy, overCt, /A backup is running/)
  const locked = ct({ lock: 'snapshot' }); (locked as any).task('n1', 'vzsnapshot', 101, () => 'OK')
  await refused(locked, overCt, /a task is working on it/)
  const full = ct(); full.avail = 1e9
  await refused(full, overCt, /both must fit/)
  const thick = ct(); thick.avail = 6e9; thick.storageType = 'lvm'
  await refused(thick, overCt, /both must fit/)
  const unseen = ct(); unseen.volumes.clear()
  await refused(unseen, overCt, /does not list fast:vm-101-disk-0.*VM\.Config\.Disk/)
  const ex = ct(); ex.nodeExcludes = ['/srv/big']
  await refused(ex, overCt, /leaves paths out.*\/srv\/big/)
})

test('what cannot be read is a refusal, never a guess', async () => {
  for (const [path, why] of [[/ha\/resources/, /HA settings/], [/extractconfig/, /configuration in that backup/], [/\/pending/, /wait for a restart/], [/cluster\/tasks/, /task list/], [/vzdump\/defaults/, /backup settings/], [/status\/current/, /The state of/]] as const) {
    const f = ct(); f.before = c => { if (f.calls.length && path.test(c) && armed) throw new Error('HTTP 403 — denied') }
    let armed = false; const l = await loadCluster(f, { url: 'https://192.0.2.50:8007', fingerprint: null }); armed = true; f.calls.length = 0
    await assert.rejects(restoreOver(envOf(f), new JobCtx(newRec(), new MemoryJobStore()), l, overCt), why, String(path))
    assert.deepEqual(f.touched(), []); assert.equal(f.guests.get(101)!.status, 'running')
  }
  assert.equal(parseBackupConf(''), null); assert.equal(parseBackupConf('# only a note'), null)
  assert.deepEqual(parseBackupConf('memory: 1\n#qmdump#map:scsi0:drive-scsi0:fast:raw:\n[snap]\nmemory: 2'), { conf: { memory: '1' }, lxc: [], slots: ['scsi0'] })
})

test('HyperProx never restores over the guest it runs in, nor over a running one it cannot rule out', async () => {
  await refused(ct(), overCt, /HyperProx itself runs in web/, { own: async () => 101 })
  for (const own of [async () => null, async () => { throw new Error('x') }, undefined]) await refused(ct(), overCt, /cannot tell which guest it runs in.*shut web down/, { own })
  assert.ok((await run(ct({}, {}, '', 'stopped'), overCt, { own: async () => null })).result.ok, 'a stopped guest cannot be the one HyperProx runs in')
  assert.ok((await run(ct(), overCt, { own: 'elsewhere' })).result.ok)
})

test('the name typed, the kind, and the safety choice', async () => {
  const l = await loadCluster(ct(), { url: 'https://192.0.2.50:8007', fingerprint: null })
  assert.throws(() => validateOver(l, { ...overCt, confirmName: 'x' }), (e: any) => e.code === 'confirm')
  assert.throws(() => validateOver(l, { ...overCt, source: src('vm', 101) }), (e: any) => e.code === 'mismatch')
  assert.throws(() => overSafety('snapshot'), (e: any) => e.code === 'snapshot_not_kept')
  assert.deepEqual([overSafety(undefined), overSafety('backup'), overSafety('none')], ['backup', 'backup', 'none'])
})

test('one change per guest: a restore over waits for nothing and refuses while another change runs', async () => {
  const f = ct()
  await withGuestLock(101, 'a disk change', async () => { const { result } = await run(f, overCt); assert.match(result.m, /A disk change is running/); assert.deepEqual(f.touched(), []) })
  assert.ok((await run(f, overCt)).result.ok, 'and the lock is free again')
})

// ── after the stop ───────────────────────────────────────────────────────────

test('refused or failed before anything was deleted: the same guest is started again, and nobody is told to restore', async () => {
  for (const how of ['refused', 'fails-before'] as const) for (const [f, p] of [[ct(), overCt], [vm(), overVm]] as const) {
    f.restoreEnds = how
    const { result } = await run(f, p), disk = p === overCt ? 'rootfs' : 'scsi0'
    assert.match(result.m, /Nothing was restored and \w+ is as it was before, running again/)
    assert.equal(f.guests.get(p.vmid)!.status, 'running'); assert.equal(f.dataOf(p.vmid)![disk], `${disk} now`)
    assert.deepEqual(alerts, []); assert.equal(f.backups[0].protected, 0)
  }
})

test('a safety backup that fails: nothing is restored and the guest runs again', async () => {
  const f = ct(); f.vzdumpEnds = 'job errors'
  const { result } = await run(f, overCt)
  assert.match(result.m, /safety backup failed.*running again/)
  assert.ok(!f.calls.some(c => /^POST \/nodes\/n1\/lxc /.test(c))); assert.equal(f.guests.get(101)!.status, 'running')
})

test('failed after the disks went: nothing is started, both backups stay protected, and the exact command is given', async () => {
  for (const [f, p] of [[ct(), overCt], [vm(), overVm]] as const) {
    f.restoreEnds = 'fails-after'
    const { result } = await run(f, p), safety = f.backups[1]
    assert.match(result.m, p === overCt ? /no longer in the cluster.*pct restore 101 / : /cut off half-way.*qm unlock 202; qmrestore /)
    assert.ok(result.m.includes(safety.volid) && result.m.includes(f.backups[0].volid))
    assert.deepEqual([f.backups[0].protected, safety.protected], [1, 1]); assert.equal(alerts.length, 1)
    assert.ok(!f.calls.some(c => /status\/start/.test(c)))
  }
})

test('cut off by a power loss: the leftover lock is seen at once, with the way out; it is never cleared or restored again', async () => {
  const before = ct(); before.restoreEnds = 'cut-before'
  const a = (await run(before, overCt)).result
  assert.match(a.m, /still has it locked \("create"\).*pct unlock 101/); assert.equal(before.dataOf(101)!.rootfs, 'rootfs now')
  const after = ct(); after.restoreEnds = 'cut-after'
  assert.match((await run(after, overCt)).result.m, /cut off half-way/)
  for (const f of [before, after]) assert.equal(f.calls.filter(c => /^POST \/nodes\/n1\/lxc /.test(c)).length, 1)
})

test('HA: put back in exactly the state it had, on whichever node it starts; "ignored" is not HA', async () => {
  const ok = ct(); ok.ha.set('ct:101', 'started'); ok.haStartsOn = 'n2'
  const r = (await run(ok, overCt)).result
  assert.ok(r.ok, r.m); assert.equal(ok.ha.get('ct:101'), 'started'); assert.equal(ok.guests.get(101)!.node, 'n2')
  const bad = ct(); bad.ha.set('ct:101', 'started'); bad.restoreEnds = 'refused'
  assert.match((await run(bad, overCt)).result.m, /running again/); assert.equal(bad.ha.get('ct:101'), 'started')
  for (const state of ['disabled', 'stopped', 'ignored']) for (const how of ['ok', 'refused'] as const) {
    const f = ct({}, {}, '', state === 'ignored' ? 'running' : 'stopped'); f.ha.set('ct:101', state); f.restoreEnds = how
    await run(f, overCt)
    assert.equal(f.ha.get('ct:101'), state); assert.ok(!f.calls.some(c => /^PUT \/cluster\/ha/.test(c)), state)
    assert.equal(f.guests.get(101)!.status, state === 'ignored' ? 'running' : 'stopped', `${state} ${how}`)
  }
})

test('a guest renamed since the backup is started again, and the person is told its name', async () => {
  const f = ct({}, { hostname: 'old-web' }), { c, result } = await run(f, overCt)
  assert.ok(result.ok, result.m); assert.equal(f.guests.get(101)!.status, 'running'); assert.match(c.rec.log.join('\n'), /called old-web/)
})

test('restored but not starting: said as that, never "restore it again"', async () => {
  const f = ct(); f.startEnds = 'exit code 1'
  const { result } = await run(f, overCt)
  assert.match(result.m, /The restore of web worked, but it is not running.*Do not restore it again/); assert.equal(alerts.length, 1)
})

test('lost polls and lost answers do not fail the job or start a second restore', async () => {
  const f = ct(); f.polls = 3
  const lost = new Set<string>()
  f.after = call => { const k = call.replace(/\d{8}/g, ''); if (f.touched().length && !/PUT|notes|\/shutdown|status\/start/.test(call) && !lost.has(k)) { lost.add(k); throw new Error('no answer within 15s') } }
  const { result } = await run(f, overCt)
  assert.ok(result.ok, result.m); assert.ok(lost.size > 5)
  assert.equal(f.calls.filter(c => /^POST \/nodes\/n1\/(lxc|vzdump) /.test(c)).length, 2)
})

test('a guest started or changed while it was backed up is not restored over', async () => {
  const f = ct(); f.after = call => { if (/POST .*vzdump/.test(call)) f.guests.get(101)!.conf.memory = 4096 }
  const { result } = await run(f, overCt)
  assert.match(result.m, /Someone started or changed web.*configuration is not what it was before/); assert.equal(f.dataOf(101)!.rootfs, 'rootfs now')
  assert.ok(!f.calls.some(c => /status\/start/.test(c)), 'someone else is working on it'); assert.equal(alerts.length, 1)
})

test('a disk that is gone with the config still there is not called untouched, and nothing is started on it', async () => {
  const f = ct(); f.restoreEnds = 'disk-gone'
  const { result } = await run(f, overCt)
  assert.match(result.m, /its disk fast:vm-101-disk-0 is gone.*pct unlock 101; pct restore 101 /); assert.ok(!f.calls.some(c => /status\/start/.test(c)))
})

// ── HyperProx killed at every step ───────────────────────────────────────────

test('HyperProx killed at every single request, then started again: the data is never lost and the guest runs again', async () => {
  for (const [make, p, disk] of [[ct, overCt, 'rootfs'], [vm, overVm, 'scsi0']] as const) for (const ha of [false, true]) for (const when of ['before', 'after'] as const) for (const outage of ['long', 'short'] as const) {
    let steps = 0
    for (let n = 1; ; n++) {
      const f = make(), at = `${disk} ${ha ? 'HA ' : ''}${when} ${outage} ${n}`, store = new MemoryJobStore(); let dead = false, count = 0
      if (ha) f.ha.set(p === overCt ? 'ct:101' : 'vm:202', 'started')
      const l = await loadCluster(f, { url: 'https://192.0.2.50:8007', fingerprint: null })
      f[when] = () => { if (dead || ++count === n) { dead = true; throw new Error('killed') } }
      const rec = newRec(), c = new JobCtx(rec, { ...store, get: store.get, recent: store.recent, running: store.running, save: async j => { if (!dead) await store.save(j) } } as MemoryJobStore)
      await store.save(rec)
      let done = false
      // The killed process never gets another answer: it is left hanging, as a dead one is.
      const pve = { fetchStrict: async (...a: [string, string?, string?]) => { try { return await f.fetchStrict(...a) } catch (e) { if (dead) return new Promise(() => {}); throw e } } } as FakeProxmox
      const first = restoreOver(envOf(pve, { cluster: `dead-${at}` }), c, l, p).then(() => { done = true }, () => { done = true })
      await Promise.race([first, (async () => { while (!dead && !done) await new Promise(r => setImmediate(r)) })()])
      if (!dead) { steps = n; break }
      f.before = f.after = () => {}
      if (outage === 'long') f.settle()   // else the task it asked for still runs when HyperProx is back
      const saved = (await store.get('j'))!
      if (!saved.over) { assert.equal(f.guests.get(p.vmid)!.status, 'running', at); assert.equal(f.dataOf(p.vmid)![disk], `${disk} now`, at); continue }
      const words = await resumeOverJob(envOf(f), new JobCtx(saved, store), saved).then(() => 'done', (e: Error) => e.message)
      f.settle()
      assert.equal(f.guests.get(p.vmid)?.status, 'running', `${at}: ${words}`)
      const data = f.dataOf(p.vmid)![disk], restored = data === `${disk} old`
      assert.ok(restored || data === `${disk} now`, `${at}: ${data}`)
      assert.equal(words === 'done', restored, `${at}: it says "${words}" with ${data}`)
      for (const b of f.backups.slice(1)) assert.equal(b.protected, 1, at)
      if (f.backups[1] && !restored) assert.ok(words.includes(f.backups[1].volid), `${at}: the safety backup is named`)
      if (restored) assert.equal(f.backups[1].data[disk], `${disk} now`, at)
      assert.ok(f.calls.filter(x => /^POST \/nodes\/n1\/(lxc|qemu) /.test(x)).length <= 1, `${at}: restored twice`)
      if (ha) assert.equal([...f.ha.values()][0], 'started', at)
    }
    assert.ok(steps > 30, `${steps} requests tried`)
  }
})

test('after a restart only a restore over is taken up again, once; other jobs are marked failed', async () => {
  const store = new MemoryJobStore(), f = ct()
  await store.save({ ...newRec(), id: 'other' })
  await store.save({ ...newRec(), id: 'mine', over: { cluster: 'home', node: 'n1', type: 'lxc', vmid: 101, name: 'web', phase: 'stop', upid: null, seenTasks: [], keptDisks: [], wasRunning: true, startAfter: true, ha: null, before: '', disks: [], source: { storage: 'pbs-a', volid: 'v', time: TIME, wasProtected: true }, safety: null } })
  assert.equal(await failOrphans(store), 1); assert.equal((await store.get('other'))!.state, 'failed')
  let release = () => {}, runs = 0
  const work = async () => { runs++; await new Promise<void>(r => { release = r }); return {} }
  assert.equal(await resumeOver(store, work), 1); assert.equal(await resumeOver(store, work), 0, 'it is already going on')
  assert.equal(await failOrphans(store), 0)
  release(); await new Promise(r => setTimeout(r, 20))
  assert.equal(runs, 1); assert.equal((await store.get('mine'))!.state, 'done')
  const own = await startJob(store, { instanceId: 'i', action: 'x', title: 't', by: 'x', steps: [] }, () => new Promise(() => {}))
  assert.equal(await failOrphans(store), 0, 'a job of this process is not an orphan'); assert.equal((await store.get(own.id))!.state, 'running')
  assert.equal(f.calls.length, 0)
})
