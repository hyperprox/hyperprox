// Restoring over a guest, against a stand-in that deletes what Proxmox deletes (fakes/pve-restore.ts). The question in every
// test is the same: is the data still somewhere, did anything happen to the guest, and does the person hear the truth?
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadCluster, NEEDED_PRIVS } from '../src/lib/pbs/guest-backups/context'
import { JobCtx, MemoryJobStore, failOrphans, overPaused, resumeOver, startJob, tidyJobs, type JobRec } from '../src/lib/pbs/guest-backups/jobstore'
import { confKey, restoreOver, resumeOverJob, OVER_STEPS, type OverState } from '../src/lib/pbs/guest-backups/over'
import { parseBackupConf, sameGuest, validateOver, type OverParams } from '../src/lib/pbs/guest-backups/over-checks'
import { lockGuest, withGuestLock } from '../src/lib/guest-lock'
import type { Env } from '../src/lib/pbs/guest-backups/restore'
import { FakeProxmox, type Conf } from './fakes/pve-restore'

const CT: Conf = { hostname: 'web', rootfs: 'fast:vm-101-disk-0,size=8G', net0: 'name=eth0,hwaddr=BC:24:11:00:01:01,ip=192.0.2.101/24' }
const VM: Conf = { name: 'db', scsi0: 'fast:vm-202-disk-0,size=8G', ide2: 'none,media=cdrom', net0: 'virtio=BC:24:11:00:02:02,bridge=vmbr0', meta: 'creation-qemu=9.0,ctime=1700000000' }
const TIME = 1_800_000_000, MIN = 60_000
const src = (type: 'ct' | 'vm', id: number) => ({ storage: 'pbs-a', type, id, time: TIME })
const overCt: OverParams = { source: src('ct', 101), node: 'n1', vmid: 101, confirmName: 'web' }
const overVm: OverParams = { source: src('vm', 202), node: 'n1', vmid: 202, confirmName: 'db' }

const ct = (now: Conf = {}, old: Conf = {}, extra = '', status = 'stopped') => { const f = new FakeProxmox().add(101, 'lxc', { ...CT, ...now }, status); f.addBackup(101, 'lxc', { ...CT, ...old }, extra); return f }
const vm = (now: Conf = {}, old: Conf = {}, status = 'stopped') => { const f = new FakeProxmox().add(202, 'qemu', { ...VM, ...now }, status); f.addBackup(202, 'qemu', { ...VM, ...old }); return f }
const both = () => [[ct(), overCt, 'rootfs'], [vm(), overVm, 'scsi0']] as const

const alerts: string[] = []
/** Time passes only while something waits. */
const envOf = (f: FakeProxmox, o: Partial<Env> = {}, until = f.ms + 40 * 86400_000): Env => ({ pve: f, now: () => f.ms, sleep: async ms => { f.ms += ms; if (f.ms > until) throw new Error('waited 40 days') }, cluster: 'home', alert: async (_v, t, l) => { alerts.push(`${t}: ${l.join(' ')}`) }, ...o })
const newRec = (o: Partial<JobRec> = {}): JobRec => ({ id: 'j', instanceId: 'i', action: 'restore.over', title: 't', state: 'running', startedAt: '', endedAt: null, by: 'x', steps: OVER_STEPS.map(name => ({ name, state: 'pending' })), log: [], ...o })
const load = (f: FakeProxmox) => loadCluster(f, { url: 'https://192.0.2.50:8007', fingerprint: null })
const outcome = (r: Promise<Record<string, unknown>>) => r.then(r => ({ ok: true, r, m: '' }), (e: Error) => ({ ok: false, r: {} as Record<string, unknown>, m: e.message }))
async function run(f: FakeProxmox, p: OverParams, o: Partial<Env> = {}) {
  alerts.length = 0
  const c = new JobCtx(newRec(), new MemoryJobStore()), l = await load(f)
  f.calls.length = 0
  return { c, ...(await outcome(restoreOver(envOf(f, o), c, l, p))) }
}
const restores = (f: FakeProxmox) => f.calls.filter(x => /^POST \/nodes\/n1\/(lxc|qemu) /.test(x)).length
/** Refused, with nothing asked of Proxmox but questions. */
async function refused(f: FakeProxmox, p: OverParams, why: RegExp) {
  const before = f.dataOf(p.vmid), r = await run(f, p)
  assert.equal(r.ok, false, 'it must be refused'); assert.match(r.m, why); assert.match(r.m, /Nothing was changed/)
  assert.deepEqual(f.touched(), [], r.m); assert.deepEqual(f.dataOf(p.vmid), before)
}

test('a restore over: the current state is backed up, protected and named; the guest is off; the source backup is not touched', async () => {
  for (const [f, p, disk] of both()) for (const prot of [0, 1]) {
    if (prot) { const g = f.guests.get(p.vmid)!; f.volumes.set(String(g.conf[disk]).split(',')[0], `${disk} now`) }
    f.backups.splice(1); f.backups[0].protected = prot
    const r = await run(f, p)
    assert.ok(r.ok, r.m)
    const safety = f.backups[1]
    assert.equal(f.guests.get(p.vmid)!.status, 'stopped'); assert.equal(f.dataOf(p.vmid)![disk], `${disk} old`)
    assert.equal(safety.data[disk], `${disk} now`); assert.equal(safety.protected, 1)
    assert.ok(String(r.r.kept).includes(safety.volid)); assert.match(r.c.rec.log.join('\n'), /is off\. Look at it, then start it/)
    assert.equal(f.backups[0].protected, prot, 'the person decides about the source')
    const dump = f.calls.find(c => /POST .*\/vzdump/.test(c))!
    for (const w of ['mode=stop', 'remove=0', 'protected=1', 'stdexcludes=0']) assert.ok(dump.includes(w), w)
    assert.ok(!f.touched().some(c => /\/status\/|\/ha\/|^PUT/.test(c)), 'nothing is stopped, started or set')
  }
})

test('ten restores in a row over a VM and a container, with a picture of the cluster that is up to ten seconds old', async () => {
  for (const [f, p, disk] of both()) {
    f.allocate = true
    for (let i = 0; i < 10; i++) { const r = await run(f, p); assert.ok(r.ok, `${i}: ${r.m}`); assert.equal(f.dataOf(p.vmid)![disk], `${disk} old`); assert.match(String(f.guests.get(p.vmid)!.conf.meta), /uid=/) }
  }
})

test('what decides is the guest itself, not the picture of the cluster: started a moment ago is running', async () => {
  for (const [f, p] of both()) {
    const l = await load(f); f.guests.get(p.vmid)!.status = 'running'; f.calls.length = 0
    const r = await outcome(restoreOver(envOf(f), new JobCtx(newRec(), new MemoryJobStore()), l, p))
    assert.match(r.m, /is running\. Shut it down first/); assert.deepEqual(f.touched(), []); assert.ok(!f.calls.some(c => /cluster\/resources/.test(c)))
  }
  const pre = vm(); Object.assign(pre.guests.get(202)!, { status: 'running', qmpstatus: 'prelaunch' })
  await refused(pre, overVm, /is running/)
})

test('a uid and an rtime that Proxmox writes by itself are not a change by someone', async () => {
  assert.equal(confKey({ a: 1, meta: 'ctime=1' }), confKey({ meta: 'ctime=1,uid=x,rtime=2', digest: 'd', a: 1, lock: 'backup' }))
  assert.notEqual(confKey({ a: 1 }), confKey({ a: 2 }))
  for (const [f, p] of both()) { f.restoreEnds = 'refused'; assert.match((await run(f, p)).m, /is as it was before, and still off/); assert.match(String(f.guests.get(p.vmid)!.conf.meta), /rtime=/); assert.deepEqual(alerts, []) }
  const f = ct(); f.guests.get(101)!.pending = [{ key: 'meta', pending: 'uid=abcdefghijklmnopqrst' }]
  assert.ok((await run(f, overCt)).ok, 'the id a failed restore leaves waiting is not a change that waits')
})

test('a keep rule of one: neither the source backup nor the safety backup is pruned, and the backup is not refused', async () => {
  const f = ct(); f.keepLast = 1
  const r = await run(f, overCt)
  assert.ok(r.ok, r.m); assert.equal(f.backups.length, 2); assert.equal(f.dataOf(101)!.rootfs, 'rootfs old')
})

test('a restore that ends with warnings is a success', async () => {
  const f = ct(); f.restoreEnds = 'warnings'
  const r = await run(f, overCt)
  assert.ok(r.ok, r.m)
})

test('a safety backup that ends with warnings may lack something: it stops there, shows them, and says which backup is kept', async () => {
  for (const [f, p, disk] of both()) {
    f.vzdumpEnds = 'WARNINGS: 1'
    const r = await run(f, p)
    assert.match(r.m, /ended with warnings.*WARN: unable to add notes - denied.*Nothing was restored and \w+ was not changed/)
    assert.ok(r.m.includes(f.backups[1].volid)); assert.ok(!/INFO:/.test(r.m)); assert.equal(restores(f), 0); assert.equal(f.dataOf(p.vmid)![disk], `${disk} now`)
  }
})

// ── where the disks go ───────────────────────────────────────────────────────

test('the disks go where they were: a container is given its one storage, a VM none; a chosen storage is passed on', async () => {
  const to = (f: FakeProxmox) => new URLSearchParams(f.calls.find(x => /^POST \/nodes\/n1\/(lxc|qemu) /.test(x))!.split(' ')[2]).get('storage')
  for (const [f, p, , was] of [[ct(), overCt, '', 'fast'], [vm(), overVm, '', null]] as const) { assert.ok((await run(f, p)).ok); assert.equal(to(f), was) }
  for (const [f, p] of both()) { assert.ok((await run(f, { ...p, storage: 'slow' })).ok); assert.equal(to(f), 'slow') }
})

test('a container with disks on more than one storage needs a choice, since Proxmox puts them all on one', async () => {
  const mp = 'vm-101-disk-1,mp=/d,backup=1,size=8G'
  await refused(ct({ mp0: `slow:${mp}` }, { mp0: `slow:${mp}` }), overCt, /disks on more than one storage \(fast, slow\).*Choose that storage on the Backups page/)
  await refused(ct({}, { mp0: `slow:${mp}` }), overCt, /more than one storage/)   // the backup brings one back from another storage
  const f = ct({ mp0: `slow:${mp}` }, { mp0: `slow:${mp}` }); assert.ok((await run(f, { ...overCt, storage: 'fast' })).ok, 'with a choice it works')
  assert.ok((await run(ct({ mp0: `fast:${mp}` }, { mp0: `slow:${mp}` }), overCt)).ok, 'what counts is where a disk is now')
  assert.ok((await run(ct({}, { mp1: '/srv/x,mp=/x' }), overCt)).m.includes('mounted into'), 'a folder of the node is not a storage')
  assert.ok((await run(vm({ scsi1: 'slow:vm-202-disk-1,size=8G' }, { scsi1: 'slow:vm-202-disk-1,size=8G' }), overVm)).ok, "a VM's disks each go back to their own")
})

// ── what would be deleted ────────────────────────────────────────────────────

test('VM: a disk left out of backups today is deleted when the old backup has that slot, so it is refused by name', async () => {
  await refused(vm({ scsi1: 'fast:vm-202-disk-1,backup=0,size=8G' }, { scsi1: 'fast:vm-202-disk-1,size=8G' }), overVm, /scsi1 \(fast:vm-202-disk-1\)/)
})

test('VM: a disk that backup has no slot for is kept by Proxmox, unused, and the person is told to attach it', async () => {
  const f = vm({ scsi1: 'fast:vm-202-disk-1,backup=0,size=8G' }), r = await run(f, overVm)
  assert.ok(r.ok, r.m)
  assert.equal(f.guests.get(202)!.conf.unused0, 'fast:vm-202-disk-1'); assert.equal(f.volumes.get('fast:vm-202-disk-1'), 'scsi1 now')
  assert.match(r.c.rec.log.join('\n'), /no scsi1, so Proxmox kept that disk.*To use it again, open the VM's Hardware page in Proxmox and edit the unused disk/)
})

test('VM: an EFI or TPM disk that was kept cannot be attached on the page of Proxmox, so its command is given, with all its settings', async () => {
  const f = vm({ efidisk0: 'fast:vm-202-disk-1,efitype=4m,size=4M', scsi1: 'fast:vm-202-disk-2,size=8G' }), r = await run(f, overVm), said = r.c.rec.log.join('\n')
  assert.ok(r.ok, r.m); assert.match(said, /To use an ordinary one again, open.*To use efidisk0 again, run on n1 as root: qm set 202 --efidisk0 fast:vm-202-disk-1,efitype=4m,size=4M/)
})

test('a disk no backup has: the advice can be followed; an unused one must be attached first, as Proxmox never backs it up', async () => {
  await refused(ct({ mp0: 'fast:vm-101-disk-1,mp=/d,backup=0,size=8G', unused0: 'fast:vm-101-disk-2' }), overCt, /For mp0: switch Backup on for it in Proxmox\. For unused0: Proxmox never backs up an unused disk, so attach it to the container with Backup on, or remove it/)
  const f = ct({ mp0: 'fast:vm-101-disk-2,mp=/d,backup=1,size=8G' }), r = await run(f, overCt)
  assert.ok(r.ok, r.m); assert.equal(f.backups[1].data.mp0, 'mp0 now', 'followed, the safety backup has it')
})

test('container: every disk goes, so one in no backup is refused; one the safety backup has is not', async () => {
  for (const [conf, disk] of [[{ mp0: 'fast:vm-101-disk-1,mp=/d,backup=0,size=8G' }, 'mp0'], [{ mp1: 'fast:vm-101-disk-1,mp=/d,size=8G' }, 'mp1'], [{ unused0: 'fast:vm-101-disk-2' }, 'unused0']] as const) await refused(ct(conf), overCt, new RegExp(`${disk} \\(fast`))
  const f = ct({ mp0: 'fast:vm-101-disk-1,mp=/d,backup=1,size=8G' }); assert.ok((await run(f, overCt)).ok); assert.equal(f.backups[1].data.mp0, 'mp0 now')
})

// ── refused before anything ──────────────────────────────────────────────────

test('everything Proxmox would refuse is refused first', async () => {
  await refused(ct({ mp0: '/srv/x,mp=/x' }, { mp0: '/srv/x,mp=/x' }), overCt, /mounted into the container \(mp0\).*pct restore 101/)
  await refused(ct({}, {}, 'lxc.idmap: u 0 100000 65536'), overCt, /hand-written LXC settings \(lxc\.idmap/)
  await refused(ct({ protection: 1 }), overCt, /Protection/)
  await refused(ct({ lock: 'create' }), overCt, /cut off.*pct unlock 101/)
  await refused(vm({ lock: 'backup' }), overVm, /qm unlock 202/)
  const pend = ct(); pend.guests.get(101)!.pending = [{ key: 'memory', value: 512, pending: 1024 }]
  await refused(pend, overCt, /wait for a restart \(memory\)/)
  const locked = ct({ lock: 'snapshot' }); locked.task('n1', 'vzsnapshot', 101, () => 'OK')
  await refused(locked, overCt, /a task is working on it/)
  const unseen = ct(); unseen.volumes.clear()
  await refused(unseen, overCt, /does not list fast:vm-101-disk-0.*VM\.Config\.Disk/)
  const ex = ct(); ex.nodeExcludes = ['/srv/big']
  await refused(ex, overCt, /leaves paths out.*\/srv\/big/)
})

test('HA: a guest it is set to run is refused; stopped, disabled and ignored are fine, and stay so', async () => {
  for (const s of ['started', 'enabled']) { const f = ct(); f.ha.set('ct:101', s); await refused(f, overCt, /Set its HA state to stopped first/) }
  for (const s of ['stopped', 'disabled', 'ignored']) { const f = ct(); f.ha.set('ct:101', s); const r = await run(f, overCt); assert.ok(r.ok, r.m); assert.equal(f.ha.get('ct:101'), s) }
})

test('any backup that runs on that node is seen, also of another guest or a whole job; one on another node does not matter', async () => {
  for (const id of [101, 555, '']) { const f = ct(); f.task('n1', 'vzdump', id, () => 'OK', { user: 'root@pam' }); await refused(f, overCt, /A backup is running on n1, and a node makes one at a time/) }
  const f = ct(); f.task('n2', 'vzdump', 555, () => 'OK'); assert.ok((await run(f, overCt)).ok)
})

test('the limit on protected backups: checked first, with the old safety backups by name; the source counts when it is protected', async () => {
  const f = ct()
  for (let i = 0; i < 4; i++) { const r = await run(f, overCt); assert.ok(r.ok, r.m) }
  f.backups[0].protected = 1   // by a person: with the four safety backups that makes five
  await refused(f, overCt, /allows 5 protected backups.*there are 5 already.*pbs-a:backup\/ct\/101\/\d+, .*Each has the guest as it was at the time in its name.*On the Backups page, unprotect and remove those you no longer need/)
  assert.ok(!(await run(f, overCt)).m.includes(f.backups[0].volid), 'the backup of the person is not offered for deleting')
  f.backups[0].protected = 0; assert.ok((await run(f, overCt)).ok, 'the fifth is allowed')
  f.allocate = true; assert.ok((await run(f, overCt)).ok, 'Datastore.Allocate: no limit')
  const l = await load(f); (l.storages[0] as any)['max-protected-backups'] = 3
  assert.match((await outcome(restoreOver(envOf(f), new JobCtx(newRec(), new MemoryJobStore()), l, overCt))).m, /allows 3 protected/)
  const mute = ct(); mute.before = c => { if (/access\/permissions/.test(c)) throw new Error('HTTP 501') }
  assert.ok((await run(mute, overCt)).ok, 'unknown rights count as none')
})

test('a backup of another guest that had this number is refused; the same guest renamed is not', async () => {
  await refused(ct({}, { hostname: 'mail', net0: 'name=eth0,hwaddr=BC:24:11:00:09:09' }), overCt, /another guest that had the number 101 before: mail/)
  await refused(vm({}, { net0: 'virtio=BC:24:11:00:09:09', meta: 'ctime=1600000000' }), overVm, /another guest/)   // even with the same name
  const f = ct({}, { hostname: 'old-web' }), r = await run(f, overCt)
  assert.ok(r.ok, r.m); assert.match(r.c.rec.log.join('\n'), /called old-web/)
  assert.ok(!sameGuest({ meta: 'uid=a,ctime=1' }, { meta: 'uid=b,ctime=1' }), 'Proxmox itself refuses another uid')
  assert.ok(sameGuest({ meta: 'uid=a' }, { meta: 'uid=a,ctime=1' })); assert.ok(sameGuest({ smbios1: 'uuid=X' }, { smbios1: 'uuid=x' }))
  assert.ok(sameGuest({ name: 'x' }, { name: 'x' })); assert.ok(!sameGuest({ name: 'x' }, { name: 'y' }))
})

test('room: both sets of disks for a container, the difference for a VM', async () => {
  const full = ct(); full.avail = 1e9; await refused(full, overCt, /both must fit/)
  const thick = ct(); thick.avail = 6e9; thick.storageType = 'lvm'; await refused(thick, overCt, /both must fit/)
  const big = { scsi1: 'fast:vm-202-disk-1,size=100G' }
  const v = vm({}, big); v.avail = 50e9; v.storageType = 'lvm'; await refused(v, overVm, /room for \d+ GB and the restored guest needs about 108 GB/)
  const same = vm(); same.avail = 1e6; same.storageType = 'lvm'; assert.ok((await run(same, overVm)).ok, 'the old disks make room for the new ones')
})

test('what cannot be read is a refusal, never a guess', async () => {
  for (const [path, why] of [[/ha\/resources/, /HA settings/], [/extractconfig/, /configuration in that backup/], [/\/pending/, /wait for a restart/], [/typefilter=vzdump/, /running tasks/], [/vzdump\/defaults/, /backup settings/], [/status\/current/, /The state of/]] as const) for (const empty of [false, true]) {
    const f = ct(), l = await load(f), pve = { fetchStrict: async (...a: [string, string?, string?]) => { if (!path.test(a[0])) return f.fetchStrict(...a); if (empty) return null; throw new Error('HTTP 403 — denied') } } as FakeProxmox
    f.calls.length = 0
    const r = await outcome(restoreOver(envOf(f, { pve }), new JobCtx(newRec(), new MemoryJobStore()), l, overCt))
    if (empty && /defaults/.test(path.source)) continue   // no defaults: nothing is left out
    assert.ok(!r.ok, String(path)); if (!empty) assert.match(r.m, why, String(path)); assert.deepEqual(f.touched(), [])
  }
  assert.equal(parseBackupConf(''), null); assert.equal(parseBackupConf('# only a note'), null)
  assert.deepEqual(parseBackupConf('memory: 1\n#qmdump#map:scsi0:drive-scsi0:fast:raw:\n[snap]\nmemory: 2'), { conf: { memory: '1' }, lxc: [], slots: { scsi0: 'fast' } })
})

test('the name typed and the kind', async () => {
  const l = await load(ct())
  assert.throws(() => validateOver(l, { ...overCt, confirmName: 'x' }), (e: any) => e.code === 'confirm')
  assert.throws(() => validateOver(l, { ...overCt, confirmName: undefined }), (e: any) => e.code === 'confirm')
  assert.throws(() => validateOver(l, { ...overCt, source: src('vm', 101) }), (e: any) => e.code === 'mismatch')
})

test('one change per guest: a restore over refuses while another change runs, and holds the guest while it runs', async () => {
  const f = ct()
  await withGuestLock(101, 'a disk change', async () => { const r = await run(f, overCt); assert.match(r.m, /A disk change is running/); assert.deepEqual(f.touched(), []) })
  let tried = 0
  f.before = c => { if (/^POST/.test(c)) { tried++; assert.throws(() => lockGuest(101, 'a disk change', 'home'), /A restore is running/) } }
  const r = await run(f, overCt)
  assert.ok(r.ok, r.m); assert.equal(tried, 2); lockGuest(101, 'x', 'home')()
})

test('paused unless it is switched on; the rights it needs are all named', () => {
  assert.match(overPaused()!.message, /paused until it has been proved on real servers\. Restoring a backup as a new guest works\./)
  process.env.HYPERPROX_RESTORE_OVER = '1'; try { assert.equal(overPaused(), null) } finally { delete process.env.HYPERPROX_RESTORE_OVER }
  for (const odd of ['0', '', ' ', 'true', 'yes', 'on', 'false', '01', '11', '1 ']) {
    process.env.HYPERPROX_RESTORE_OVER = odd; try { assert.ok(overPaused(), `"${odd}" must not switch it on`) } finally { delete process.env.HYPERPROX_RESTORE_OVER }
  }
  for (const p of ['VM.Backup', 'VM.Config.Disk', 'VM.Allocate', 'Datastore.AllocateSpace', 'Datastore.Audit', 'Sys.Audit', 'SDN.Use'] as const) assert.ok(NEEDED_PRIVS.includes(p), p)
})

// ── when it goes wrong ───────────────────────────────────────────────────────

test('refused or failed before anything was deleted: said so, and nobody is told to restore', async () => {
  for (const how of ['refused', 'fails-before'] as const) for (const [f, p, disk] of both()) {
    f.restoreEnds = how
    const r = await run(f, p)
    assert.match(r.m, /is as it was before, and still off/); assert.equal(f.dataOf(p.vmid)![disk], `${disk} now`); assert.deepEqual(alerts, [])
  }
})

test('started by someone in the last moment: Proxmox refuses the restore, and it is not called off', async () => {
  for (const [f, p, disk] of both()) {
    f.before = c => { if (/^POST \/nodes\/n1\/(lxc|qemu) /.test(c)) f.guests.get(p.vmid)!.status = 'running' }
    const r = await run(f, p)
    assert.match(r.m, /is as it was before, and running now/); assert.equal(f.dataOf(p.vmid)![disk], `${disk} now`)
  }
})

test('a safety backup that fails: nothing is restored', async () => {
  const f = ct(); f.vzdumpEnds = 'job errors'
  const r = await run(f, overCt)
  assert.match(r.m, /safety backup failed.*Nothing was restored and web was not changed/); assert.equal(restores(f), 0)
})

test('a safety backup that is there but not protected, or not there at all, does not count: nothing is restored', async () => {
  for (const spoil of [(x: any[]) => x.map(b => ({ ...b, protected: 0 })), (x: any[]) => x.slice(0, 1)]) {
    const f = ct(), ask = f.fetchStrict.bind(f)
    f.fetchStrict = (async (path: string, method?: string, body?: string) => { const a = await ask(path, method, body); return /content=backup/.test(path) && f.backups.length > 1 ? spoil(a) : a }) as typeof f.fetchStrict
    const r = await run(f, overCt)
    assert.match(r.m, /no new protected backup/); assert.equal(restores(f), 0)
  }
})

test('failed after the disks went: nothing more is touched, and the exact command is given', async () => {
  for (const [f, p] of both()) {
    f.restoreEnds = 'fails-after'
    const r = await run(f, p), safety = f.backups[1], after = f.calls.slice(f.calls.findIndex(x => /^POST \/nodes\/n1\/(lxc|qemu) /.test(x)) + 1)
    assert.match(r.m, p === overCt ? /no longer there.*: pct restore 101 / : /cut off half-way.*qm unlock 202; qmrestore .* 202 --force 1/)
    assert.ok(r.m.includes(safety.volid) && r.m.includes(f.backups[0].volid)); assert.equal(safety.protected, 1); assert.equal(alerts.length, 1)
    assert.ok(after.every(c => c.startsWith('GET')))
  }
})

test('cut off by a power loss: the leftover lock is seen at once, with the way out; it is never cleared or restored again', async () => {
  const before = ct(); before.restoreEnds = 'cut-before'
  assert.match((await run(before, overCt)).m, /still has it locked \("create"\).*pct unlock 101/); assert.equal(before.dataOf(101)!.rootfs, 'rootfs now')
  const after = ct(); after.restoreEnds = 'cut-after'
  assert.match((await run(after, overCt)).m, /cut off half-way/)
  for (const f of [before, after]) assert.equal(restores(f), 1)
})

test('a disk that is gone with the config still there is not called untouched', async () => {
  const f = ct(); f.restoreEnds = 'disk-gone'
  assert.match((await run(f, overCt)).m, /its disk fast:vm-101-disk-0 is gone.*pct unlock 101; pct restore 101 /); assert.equal(alerts.length, 1)
})

test('a guest started or changed, or a source backup deleted, while the safety backup ran: not restored over', async () => {
  for (const change of [(f: FakeProxmox) => { f.guests.get(101)!.conf.memory = 4096 }, (f: FakeProxmox) => { f.guests.get(101)!.status = 'running' }, (f: FakeProxmox) => { f.backups.shift() }]) {
    const f = ct(); f.after = c => { if (/POST .*vzdump/.test(c)) change(f) }
    const r = await run(f, overCt)
    assert.match(r.m, /(Someone started or changed web|is not listed on pbs-a).*Nothing was restored\. The backup made just now is kept: pbs-a/)
    assert.equal(f.dataOf(101)!.rootfs, 'rootfs now'); assert.equal(restores(f), 0)
  }
})

test('the restore is not asked for when HyperProx cannot write that down first', async () => {
  const f = ct(), store = new MemoryJobStore(), l = await load(f)
  store.save = async j => { if (j.over && !j.over.upid) throw new Error('disk full') }
  const c = new JobCtx(newRec(), store), r = await outcome(restoreOver(envOf(f), c, l, overCt))
  assert.match(r.m, /disk full.*Nothing was restored/); assert.equal(restores(f), 0); assert.equal(c.rec.over, undefined)
})

test('lost polls, empty answers and the lost answer of the restore itself: no failure, no second restore', async () => {
  for (const mode of ['error', 'empty'] as const) {
    const f = ct(); f.polls = 3
    const lost = new Set<string>()
    const pve = { fetchStrict: async (...a: [string, string?, string?]) => {
      const r = await f.fetchStrict(...a), k = a[0].replace(/\d{8}/g, '')
      const lose = /\/tasks\//.test(k) || (mode === 'error' && a[1] === 'POST' && /\/lxc$/.test(k))
      if (lose && !lost.has(k)) { lost.add(k); if (mode === 'error') throw new Error('no answer within 15s'); return null }
      return r
    } } as FakeProxmox
    const r = await run(f, overCt, { pve })
    assert.ok(r.ok, r.m); assert.ok(lost.size >= 4, String([...lost])); assert.equal(restores(f), 1)
  }
})

test('the answer of the restore is lost and it starts late, after 20 seconds or 40 minutes: it is found, and nobody was told it is over', async () => {
  for (const late of [20_000, 90_000, 40 * MIN]) for (const [f, p, disk] of both()) {
    f.late = late
    const r = await run(f, p)
    assert.ok(r.ok, `${late}: ${r.m}`); assert.equal(f.dataOf(p.vmid)![disk], `${disk} old`); assert.equal(restores(f), 1)
    assert.equal(alerts.length, late < MIN ? 0 : 1)
    if (late > MIN) assert.match(alerts[0], /got no answer.*does not know whether it will begin.*Do not start or change/)
  }
})

test('the answer is lost and no restore is seen: unknown, for an hour, and never "as it was" or "never started"', async () => {
  for (const lock of [false, true]) for (const [f, p] of both()) {
    f.late = 400 * 60 * MIN; const from = f.ms
    if (lock) f.after = c => { if (/\/tasks\?/.test(c) && restores(f)) f.guests.get(p.vmid)!.conf.lock = 'create' }
    const r = await run(f, p)
    assert.match(r.m, /got no answer.*does not know how the restore ended, or whether it began\. First look in Proxmox at the task list of n1 for a restore of (101|202).*If they are and the guest has no lock, start it: Proxmox does not restore over a guest that runs/)
    assert.doesNotMatch(r.m, /as it was|never started/); assert.ok(r.m.includes(f.backups[1].volid)); assert.ok(f.ms - from >= 60 * MIN)
    assert.doesNotMatch(alerts.join(), /failed/)
  }
})

test('a guest that moved to another node is not called deleted, also when the list of the cluster is a moment old', async () => {
  for (const [f, p] of both()) {
    f.before = c => { if (/^POST \/nodes\/n1\/(lxc|qemu) /.test(c)) { void f.fetchStrict('/cluster/resources?type=vm'); f.guests.get(p.vmid)!.node = 'n2'; throw new Error('Proxmox POST: HTTP 500 — unable to restore: no such guest here') } }
    const r = await run(f, p)
    assert.match(r.m, /is on n2 now, not on n1: someone moved it/); assert.doesNotMatch(r.m, /deleted it|no longer there|restore 101|qmrestore|unlock/)
  }
})

test('while a task works on the guest no command is given', async () => {
  const f = ct(); f.before = c => { if (/^POST \/nodes\/n1\/lxc /.test(c)) { f.task('n1', 'vzsnapshot', 101, () => 'OK', { user: 'root@pam' }); throw new Error('Proxmox POST: HTTP 500 — CT is locked') } }
  const r = await run(f, overCt)
  assert.match(r.m, /a task is working on it\. Do not start or change it/); assert.doesNotMatch(r.m, /unlock|pct /)
})

// ── a node that goes down ────────────────────────────────────────────────────

test('a node that goes down in the middle of the restore: told within minutes, and still watched until it is back', async () => {
  const f = ct(); f.restoreEnds = 'cut-after'; let at = 0, told = -1
  f.after = c => { if (/^POST \/nodes\/n1\/lxc /.test(c)) { f.down.add('n1'); at = f.ms } }
  // Asking a node that is down takes a minute, every time: polls do not tell the time.
  const pve = { fetchStrict: async (...a: [string, string?, string?]) => { if (f.down.size) { f.ms += MIN; if (f.ms - at > 8 * 60 * MIN) f.down.clear() } return f.fetchStrict(...a) } } as FakeProxmox
  const r = await run(f, overCt, { pve, alert: async (_v, t, l) => { if (told < 0) told = f.ms - at; alerts.push(`${t}: ${l.join(' ')}`) } })
  assert.ok(told >= 3 * MIN && told <= 6 * MIN, `told after ${told / MIN} minutes`)
  assert.match(alerts[0], /n1 has not answered for \d minutes.*may be down/); assert.match(r.m, /cut off half-way/); assert.equal(alerts.length, 2)
})

test('a node that never comes back: after a day it is given up, and no word that the guest is fine', async () => {
  const f = ct()
  f.after = c => { if (/^POST \/nodes\/n1\/lxc /.test(c)) f.down.add('n1') }
  const r = await run(f, overCt)
  assert.match(r.m, /does not know how the restore ended.*First look in Proxmox at the task list of n1 for a restore of 101/); assert.doesNotMatch(r.m, /as it was/); assert.ok(f.ms >= 24 * 60 * MIN && f.ms < 25 * 60 * MIN, String(f.ms / MIN))
})

// ── HyperProx killed at every step ───────────────────────────────────────────

test('HyperProx killed at every single request, then started again: the data is never lost and what it says is true', async () => {
  for (const [make, p, disk] of [[ct, overCt, 'rootfs'], [vm, overVm, 'scsi0']] as const) for (const ends of ['ok', 'refused', 'cut-after'] as const) for (const when of ['before', 'after'] as const) for (const outage of ['long', 'short'] as const) {
    let steps = 0, resumed = 0
    for (let n = 1; ; n++) {
      const f = make(), at = `${disk} ${ends} ${when} ${outage} ${n}`, store = new MemoryJobStore(); let dead = false, count = 0
      f.restoreEnds = ends; f.polls = 2
      const l = await load(f)
      f[when] = () => { if (dead || ++count === n) { dead = true; throw new Error('killed') } }
      const rec = newRec(), c = new JobCtx(rec, { ...store, get: store.get, recent: store.recent, running: store.running, save: async j => { if (!dead) await store.save(j) } } as MemoryJobStore)
      await store.save(rec)
      let done = false
      // The killed process never gets another answer: it is left hanging, as a dead one is.
      const pve = { fetchStrict: async (...a: [string, string?, string?]) => { try { return await f.fetchStrict(...a) } catch (e) { if (dead) return new Promise(() => {}); throw e } } } as FakeProxmox
      const first = restoreOver(envOf(pve, { now: () => f.ms, sleep: async ms => { f.ms += ms }, cluster: `dead-${at}` }), c, l, p).then(() => { done = true }, () => { done = true })
      await Promise.race([first, (async () => { while (!dead && !done) await new Promise(r => setImmediate(r)) })()])
      if (!dead) { steps = n; break }
      f.before = f.after = () => {}
      if (outage === 'long') f.settle()   // else the task it asked for still runs when HyperProx is back
      let words = '', job = (await store.get('j'))!
      if (job.over) { resumed++; words = (await outcome(resumeOverJob(envOf(f), new JobCtx(job, store), job))).m || 'done' }
      else { assert.equal(await failOrphans(store), 1); job = (await store.get('j'))!; words = job.error! }
      f.settle()
      const asked = f.tasks.filter(t => /restore/.test(t.type)).length, data = f.dataOf(p.vmid)?.[disk]
      if (!job.over) { assert.equal(asked, 0, at); assert.match(words, /Nothing was restored and the guest was not changed/) }
      else if (!asked) { assert.match(words, /does not know how the restore ended, or whether it began/, at); assert.doesNotMatch(words, /as it was/) }
      else if (ends === 'refused') assert.match(words, /is as it was before/, at)
      else if (ends === 'ok') { assert.equal(words, 'done', at); assert.equal(data, `${disk} old`, at) }
      else assert.match(words, /cut off half-way/, at)
      if (asked && ends !== 'refused') assert.equal(f.backups[1].data[disk], `${disk} now`, `${at}: the state from before is in the safety backup`); else assert.equal(data, `${disk} now`, at)
      if (job.over) assert.ok(f.backups[1].protected && words.length && (words === 'done' || words.includes(f.backups[1].volid)), at)
      assert.ok(asked <= 1, `${at}: restored twice`)
    }
    assert.ok(steps > 25 && resumed > 3, `${steps} requests tried, ${resumed} taken up again`)
  }
})

const state = (f: FakeProxmox, o: Partial<OverState> = {}): OverState => ({ cluster: 'home', node: 'n1', type: 'lxc', vmid: 101, name: 'web', before: confKey(f.guests.get(101)!.conf), disks: ['fast:vm-101-disk-0'], kept: [], source: { volid: f.backups[0].volid, time: TIME }, safety: 'pbs-a:backup/ct/101/1', upid: null, user: 'hpx@pve!t', seen: [], ...o })
test('after a restart only its own restore counts: not one from before, of another person, or of another backup', async () => {
  const own = (f: FakeProxmox) => `recovering backed-up configuration from '${f.backups[0].volid}'`
  const resume = (f: FakeProxmox, o: Partial<OverState> = {}) => { const rec = newRec({ over: state(f, o) }); return outcome(resumeOverJob(envOf(f), new JobCtx(rec, new MemoryJobStore()), rec)) }
  const none = /saw no such restore for an hour.*does not know how/
  let f = ct(); f.task('n1', 'vzrestore', 101, () => 'OK', { user: 'root@pam', log: own(f) }); f.settle(); assert.match((await resume(f)).m, none)
  f = ct(); f.task('n1', 'vzrestore', 101, () => 'OK', { log: "recovering backed-up configuration from 'pbs-a:backup/ct/101/other'" }); f.settle(); assert.match((await resume(f)).m, none)
  f = ct(); const old = f.task('n1', 'vzrestore', 101, () => 'OK', { log: own(f) }); f.settle(); assert.match((await resume(f, { seen: [old] })).m, none)
  f = ct(); f.task('n1', 'vzrestore', 101, () => 'OK', { user: 'root@pam', log: own(f) }); assert.match((await resume(f)).m, none)
  f = ct(); f.task('n1', 'vzrestore', 101, () => 'OK', { log: own(f) }); assert.ok((await resume(f)).ok)
  const release = lockGuest(101, 'a disk change', 'home')
  try { assert.ok((await resume(f)).ok, 'it only looks, so another change does not stop it') } finally { release() }
})

test('a job whose end could not be written is written later, as it ended; one left by a process that is gone is ended as soon as the database answers', async () => {
  const store = new MemoryJobStore(), save = store.save.bind(store)
  let down = false, end = () => {}
  store.save = async j => { if (down) throw new Error('no database'); return save(j) }
  const done = await startJob(store, { instanceId: 'i', action: 'restore.over', title: 't', by: 'x', steps: [], guest: { cluster: 'home', node: 'n1', kind: 'lxc', vmid: 101 } }, () => new Promise(r => { end = () => r({ ok: 1 }) }))
  const works = await startJob(store, { instanceId: 'i', action: 'x', title: 't', by: 'x', steps: [] }, () => new Promise(() => {}))
  await save(newRec({ id: 'left' }))
  down = true; end(); await new Promise(r => setTimeout(r, 20))
  assert.equal((await store.get(done.id))!.state, 'running')
  await assert.rejects(tidyJobs(store, async () => {}), /no database/)
  down = false
  let resumed = 0; const said: string[] = []
  await tidyJobs(store, async () => { resumed++ }, m => { said.push(m) })
  assert.deepEqual([(await store.get(done.id))!.state, (await store.get(done.id))!.result], ['done', { ok: 1 }])
  assert.equal((await store.get('left'))!.state, 'failed'); assert.deepEqual(said, ['[pbs] 1 interrupted job(s) marked failed'])
  assert.equal((await store.get(works.id))!.state, 'running', 'a job that runs is left alone')
  assert.equal(resumed, 1)
})

test('a job that ends while the rows are being read is not marked failed after that', async () => {
  const store = new MemoryJobStore(), read = store.running.bind(store)
  let end = () => {}
  const j = await startJob(store, { instanceId: 'i', action: 'x', title: 't', by: 'x', steps: [] }, () => new Promise(r => { end = () => r({}) }))
  store.running = async () => { const rows = JSON.parse(JSON.stringify(await read())); end(); await new Promise(r => setTimeout(r, 20)); return rows }
  assert.equal(await failOrphans(store), 0); assert.equal((await store.get(j.id))!.state, 'done')
})

test('nobody knows how it ended: first whether it worked, then the disks as the guest lists them now, and the commands only when no task runs', async () => {
  for (const [f, type, id, page, back, gone] of [
    [ct(), 'lxc', 101, 'Resources', 'pct unlock 101; pct restore 101 SAFE --force 1 --storage fast', 'pct restore 101 SAFE --storage fast'],
    [vm(), 'qemu', 202, 'Hardware', 'qm unlock 202; qmrestore SAFE 202 --force 1 --storage fast', 'qmrestore SAFE 202 --storage fast'],
  ] as const) {
    const rec = newRec({ over: { cluster: 'home', node: 'n1', type, vmid: id, name: 'web', before: '', disks: ['fast:d-1', 'fast:d-2'], kept: [], source: { volid: f.backups[0].volid, time: TIME }, safety: 'SAFE', storage: 'fast', upid: null, user: 'hpx@pve!t', seen: [] } })
    const m = (await outcome(resumeOverJob(envOf(f), new JobCtx(rec, new MemoryJobStore()), rec))).m
    const at = [`a restore of ${id} that began after the backup HyperProx made just before it`, 'If it ended with OK or WARNINGS, it worked: put nothing back', `wait until no task at all runs for ${id}`, `open its ${page} page and check that every disk listed there is on its storage`, `put the state from before back, on n1 as root: ${back}. If ${id} is not there at all: ${gone}.`].map(w => { assert.ok(m.includes(w), `${w} | ${m}`); return m.indexOf(w) })
    assert.deepEqual(at, [...at].sort((a, b) => a - b), 'in this order')
    assert.doesNotMatch(m, /fast:d-1/, 'a restored guest has other disk names')
  }
})

test('Stop looking ends within seconds, in the pause between two looks and on a server that is silent; a restore seen just then is watched to its end', async () => {
  for (const how of ['pause', 'silent', 'found'] as const) {
    const f = ct(), rec = newRec({ over: state(f) }), c = new JobCtx(rec, new MemoryJobStore())
    let stuck = () => {}, hang = false
    const reached = new Promise<void>(r => { stuck = r }), never = new Promise<never>(() => {})
    // The long pause never ends, or the server never answers: only Stop looking gets out of it.
    const env = envOf({ fetchStrict: (...a: [string, string?, string?]) => (hang ? (stuck(), never) : f.fetchStrict(...a)) } as FakeProxmox, { sleep: async ms => {
      f.ms += ms
      if (ms !== 15_000) return new Promise(r => setTimeout(r, ms === 5000 ? 30 : 0))
      if (how === 'silent') { hang = true; return }
      stuck(); return never
    } })
    const end = outcome(resumeOverJob(env, c, rec))
    await reached
    assert.equal(rec.looking, true)
    if (how === 'found') f.task('n1', 'vzrestore', 101, () => 'OK', { log: `recovering backed-up configuration from '${f.backups[0].volid}'` })
    c.stop()
    const r = await Promise.race([end, new Promise<null>(r => setTimeout(() => r(null), 3000))])
    assert.ok(r, `${how}: it did not stop`)
    if (how === 'found') { assert.ok(r.ok, r.m); assert.equal(c.stopped, false, 'it goes on like any other restore') }
    else assert.match(r.m, /had not seen it when it was told to stop looking/)
    assert.equal(rec.looking, undefined)
  }
})

test('after a restart only a restore over that was asked for is taken up again, once; other jobs are marked failed', async () => {
  const store = new MemoryJobStore(), f = ct()
  await store.save(newRec({ id: 'other', action: 'restore.new' })); await store.save(newRec({ id: 'early' }))
  await store.save(newRec({ id: 'mine', over: state(f) }))
  assert.equal(await failOrphans(store), 2); assert.match((await store.get('other'))!.error!, /Check the task on Proxmox/); assert.match((await store.get('early'))!.error!, /the guest was not changed/)
  let release = () => {}, runs = 0
  const work = async () => { runs++; await new Promise<void>(r => { release = r }); return {} }
  assert.equal(await resumeOver(store, work), 1); assert.equal(await resumeOver(store, work), 0, 'it is already going on')
  assert.equal(await failOrphans(store), 0)
  release(); await new Promise(r => setTimeout(r, 20))
  assert.equal(runs, 1); assert.equal((await store.get('mine'))!.state, 'done')
  const own = await startJob(store, { instanceId: 'i', action: 'x', title: 't', by: 'x', steps: [] }, () => new Promise(() => {}))
  assert.equal(await failOrphans(store), 0, 'a job of this process is not an orphan'); assert.equal((await store.get(own.id))!.state, 'running')
})
