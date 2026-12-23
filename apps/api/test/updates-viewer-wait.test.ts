// A restart waits for people watching Plex only when it would interrupt them. All against the pretend cluster.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UpdatesRunner } from '../src/lib/updates/runner'
import { MemoryStore, jobView } from '../src/lib/updates/store'
import { FakeCluster, node, guest, policyLoad, FAST } from './updates-fake'

const MIN = 60_000
const POLICY = `
nodes:
  default: { upgrade: upgrade, reboot: auto }
guests:
  default: { reboot: auto }
batch_size: 1
`
const PLEX = 200, TUNER = 300, OTHER = 400
const ROOT = '/dev/mapper/pve-root / ext4 rw 0 0\n'
const lxc = (n: number, over: Record<string, unknown> = {}) => ({ net0: `name=eth0,ip=10.0.0.${n}/24`, rootfs: 'fast:vol-1,size=8G', unprivileged: 1, ...over })
/** Three copies on three nodes for `fast`; the media pool keeps one copy, on node-c. */
const LAYOUT = {
  osdsByNode: { 'node-a': [0, 1], 'node-b': [2, 3], 'node-c': [4, 5] },
  pools: [
    { id: 1, name: 'fast-pool', size: 3, minSize: 2, pgNum: 8, storedBytes: 1e9 },
    { id: 2, name: 'media-data', size: 1, minSize: 1, pgNum: 8, storedBytes: 9e12, hosts: ['node-c'] },
  ],
}

type Any = FakeCluster & Record<string, any>
/** Plex in container 200 on node-b, its live TV in 300 on node-a, and 400 with no part in it on node-a. */
function cluster(over: { plexCfg?: Record<string, unknown>; mounts?: string; storages?: any[] } = {}): Any {
  const f = new FakeCluster({
    nodes: ['node-a', 'node-b', 'node-c', 'node-d'].map(n => node(n, { pending: [] })),
    guests: [guest(PLEX, 'node-b', { pending: [], config: lxc(200, over.plexCfg) }), guest(TUNER, 'node-a', { pending: [], config: lxc(30) }), guest(OTHER, 'node-d', { pending: [], config: lxc(40) })],
  }) as Any
  f.cephLayout = LAYOUT as any
  f.playbackSource = async () => ({ url: 'http://10.0.0.200:32400', liveTv: ['10.0.0.30'] })
  f.storageRows = async () => over.storages ?? [{ storage: 'fast', type: 'rbd', pool: 'fast-pool' }]
  f.guestAddresses = async () => []
  f.inject = (w, c) => c === 'cat /proc/mounts' ? { code: 0, output: over.mounts ?? ROOT, timedOut: false }
    : c === 'guest:other' && /^\d+$/.test(w) ? { code: 0, output: 'HP_REBOOT_REQUIRED', timedOut: false } : undefined
  f.plex = [2]
  return f
}
function setup(fake: FakeCluster) {
  const store = new MemoryStore()
  return { store, runner: new UpdatesRunner({ store, exec: fake, loadPolicy: policyLoad(POLICY), timing: FAST, hostname: 'not-a-guest' }) }
}
const settle = async (r: UpdatesRunner) => { await r.idle(); await r.idle() }
async function run(fake: FakeCluster, o: { nodes?: string[]; guests?: number[]; kind?: 'now' | 'window'; each?: (view: any, runner: UpdatesRunner) => Promise<void> | void } = {}) {
  const { runner, store } = setup(fake)
  const sleep = fake.sleep.bind(fake)
  const waits: any[] = []
  fake.sleep = async ms => {
    const j = await store.activeJob()
    const v = j && jobView(j)
    if (v?.viewerWait) { waits.push({ ...v.viewerWait, text: v.waiting }); await o.each?.(v, runner) }
    return sleep(ms)
  }
  const job = await runner.startRebootRun({ kind: o.kind ?? 'now', windowEnd: fake.t + 120 * MIN, quiet: true, nodes: o.nodes ?? [], guests: o.guests ?? [], forceNodes: true, actor: 'admin@example.com' })
  await settle(runner)
  const steps = (await store.getSteps(job.id)).filter(s => s.action !== 'preflight')
  return { store, runner, job: (await store.getJob(job.id))!, steps, waits, of: (t: number | string) => steps.find(s => s.target === String(t))! }
}
const reboots = (f: FakeCluster) => f.calls.filter(c => /systemctl reboot/.test(c.cmd)).map(c => c.where)

test('a node playback does not depend on is restarted at once, by hand and in the window, and says so in one line', async () => {
  for (const kind of ['now', 'window'] as const) {
    const fake = cluster()
    const r = await run(fake, { nodes: ['node-d'], kind })
    assert.equal(r.of('node-d').status, 'ok', r.of('node-d').reason ?? '')
    assert.equal(r.waits.length, 0)
    assert.equal((r.of('node-d').output!.match(/^2 Plex streams active, but playback does not depend on node-d, so it does not wait for them$/gm) ?? []).length, 1, r.of('node-d').output!)
  }
})

test('the node Plex runs on waits, says how many are watching and why, and is left pending', async () => {
  const fake = cluster()
  const r = await run(fake, { nodes: ['node-b'] })
  assert.equal(r.of('node-b').status, 'skipped')
  assert.deepEqual([r.waits[0].target, r.waits[0].viewers, r.waits[0].canSkip], ['node-b', 2, true])
  assert.match(r.waits[0].text, /^2 Plex streams active, so node-b is not restarted yet \(Plex runs on it\)\. Next check/)
  assert.equal(r.job.plan.viewerWait, null, 'nothing is left behind')
  assert.deepEqual(reboots(fake), [])
})

test('so does the node the live-TV source runs on, and one whose Ceph pool is short of a copy without it', async () => {
  const a = await run(cluster(), { nodes: ['node-a'] })
  assert.match(a.waits[0].why, /live-TV source runs on it/)
  // Plex's own disk: a pool with three copies is no reason, a pool with one copy on node-c is.
  assert.equal((await run(cluster(), { nodes: ['node-c'] })).waits.length, 0)
  const c = await run(cluster({ storages: [{ storage: 'fast', type: 'rbd', pool: 'media-data' }] }), { nodes: ['node-c'] })
  assert.match(c.waits[0].why, /Ceph pool media-data/)
  assert.equal((await run(cluster({ storages: [{ storage: 'fast', type: 'rbd', pool: 'media-data' }] }), { nodes: ['node-d'] })).waits.length, 0)
})

test('Plex moved by HA: its node is looked up again, before and during the wait', async () => {
  const moved = cluster(); moved.guests.find(g => g.vmid === PLEX)!.node = 'node-d'
  assert.equal((await run(moved, { nodes: ['node-b'] })).of('node-b').status, 'ok')
  // It leaves node-b while node-b waits: the next look lets node-b go, with people still watching.
  const fake = cluster()
  const r = await run(fake, { nodes: ['node-b'], each: () => { fake.guests.find(g => g.vmid === PLEX)!.node = 'node-d' } })
  assert.ok(r.waits.length > 0)
  assert.equal(r.of('node-b').status, 'ok', r.of('node-b').reason ?? '')
})

test('media behind a bind mount: a CephFS on one node, an NFS share from a node, a NAS outside, and an unknown mount', async () => {
  const mp = { plexCfg: { mp0: '/mnt/media,mp=/media' } }
  const cephfs = '10.0.0.1:6789,10.0.0.2:6789:/ /mnt/media ceph rw,name=admin 0 0\n'
  const withFs = (f: Any, mdsOk = true) => {
    const inner = f.inject
    f.inject = (w, c) => {
      if (/^echo HP_POOLS/.test(c)) {
        f.inject = inner; const out = (f as any).layoutOutput(); f.inject = with_
        return { code: 0, timedOut: false, output: out.replace('"pool_name":"media-data"', '"pool_name":"media-data","application_metadata":{"cephfs":{"data":"media"}}') }
      }
      if (/ceph-mds@/.test(c)) return { code: 0, timedOut: false, output: w === 'node-d' ? 'ceph-mds@node-d.service loaded active running x\nHP_RC 0' : 'HP_RC 0' }
      if (/mds ok-to-stop/.test(c)) return mdsOk ? { code: 0, timedOut: false, output: 'should be safe to stop mds.node-d\nHP_RC 0' } : { code: 16, timedOut: false, output: 'Error EBUSY: one or more filesystems is currently degraded\nHP_RC 16' }
      return inner(w, c)
    }
    const with_ = f.inject
    return f
  }
  const c = await run(withFs(cluster({ ...mp, mounts: ROOT + cephfs })), { nodes: ['node-c'] })
  assert.match(c.waits[0].why, /Ceph pool media-data/)
  const lastMds = await run(withFs(cluster({ ...mp, mounts: ROOT + cephfs }), false), { nodes: ['node-d'] })
  assert.match(lastMds.waits[0].why, /metadata server/)

  // A container that may mount by itself is looked into; what its node bound into it is judged as the node's mount.
  const priv = cluster({ plexCfg: { mp0: '/mnt/pve/cfs,mp=/media', unprivileged: 0 }, storages: [{ storage: 'fast', type: 'rbd', pool: 'fast-pool' }, { storage: 'cfs', type: 'cephfs' }] })
  const ask = priv.inject
  priv.inject = (w, c) => c === 'cat /proc/mounts' || (c === 'guest:other' && w === '200') ? { code: 0, timedOut: false, output: `${ROOT}10.9.0.1:6789:/ ${w === '200' ? '/media' : '/mnt/pve/cfs'} ceph rw 0 0\n` } : ask(w, c)
  assert.match((await run(withFs(priv), { nodes: ['node-c'] })).waits[0].why, /Ceph pool media-data/)
  assert.deepEqual((await run(priv, { nodes: ['node-d'] })).waits.slice(0, 1).map(x => x.why), [], 'a standby metadata server is no reason, and nothing is unknown')
  const own = cluster({ plexCfg: { unprivileged: 0 } }), ask2 = own.inject
  own.inject = (w, c) => c === 'guest:other' && w === '200' ? { code: 0, timedOut: false, output: `${ROOT}10.0.0.4:/films /films nfs4 rw 0 0\n` } : ask2(w, c)
  assert.match((await run(own, { nodes: ['node-d'] })).waits[0].why, /served on it/)

  const nfs = (host: string) => cluster({ ...mp, mounts: `${ROOT}${host}:/export /mnt/media nfs4 rw 0 0\n` })
  assert.match((await run(nfs('10.0.0.4'), { nodes: ['node-d'] })).waits[0].why, /files 200 \(guest-200\) uses are served on it/)
  assert.equal((await run(nfs('10.0.0.99'), { nodes: ['node-d'] })).waits.length, 0, 'a NAS outside the cluster')
  // The NAS might be a guest that does not say its address.
  const silent = nfs('10.0.0.99'); silent.guests.push(guest(500, 'node-d', { pending: [], type: 'qemu', config: { net0: 'virtio=AA' } }))
  assert.match((await run(silent, { nodes: ['node-d'] })).waits[0].why, /cannot tell .*could not be read \(500\)/)
  assert.match((await run(cluster({ ...mp, mounts: `${ROOT}pool /mnt/media fuse.mergerfs rw 0 0\n` }), { nodes: ['node-d'] })).waits[0].why, /cannot tell .*fuse\.mergerfs/)
})

test('what cannot be told waits, and says why', async () => {
  const cases: [string, (f: Any) => void, RegExp][] = [
    ['no source', f => { f.playbackSource = undefined }, /where Plex runs is not known/],
    ['source down', f => { f.playbackSource = async () => { throw new Error('Plex did not answer') } }, /Plex did not answer/],
    ['behind a web proxy', f => { f.playbackSource = async () => ({ url: 'https://plex.example.com', liveTv: [] }) }, /may be a web proxy/],
    ['outside', f => { f.playbackSource = async () => ({ url: 'http://10.0.0.99:32400', liveTv: [] }) }, /not on a machine of this cluster/],
    ['no storage list', f => { f.storageRows = async () => { throw new Error('HTTP 500') } }, /HTTP 500/],
    ['Ceph unreadable', f => { f.pgReady = false }, /Ceph layout could not be read/],
  ]
  for (const [name, change, why] of cases) {
    const fake = cluster(); change(fake)
    const r = await run(fake, { nodes: ['node-d'] })
    assert.ok(r.waits.length, name)
    assert.match(r.waits[0].why, /^HyperProx cannot tell whether playback depends on it: /, name)
    assert.match(r.waits[0].why, why, name)
    assert.equal(r.of('node-d').status, 'skipped', name)
  }
})

test('guests: only the ones playback depends on wait', async () => {
  const fake = cluster()
  const r = await run(fake, { guests: [PLEX, TUNER, OTHER] })
  assert.equal(r.of(OTHER).status, 'ok', r.of(OTHER).reason ?? '')
  assert.equal(r.of(PLEX).status, 'skipped'); assert.equal(r.of(TUNER).status, 'skipped')
  assert.ok(r.waits.every(w => w.target !== String(OTHER)))
})

test('machines that need not wait go first, whatever their place in the plan', async () => {
  const fake = cluster()
  const r = await run(fake, { nodes: ['node-a', 'node-b', 'node-d'], guests: [OTHER], each: (_v, runner) => { fake.plex = [0]; void runner } })
  assert.equal(r.job.status, 'done', r.job.pauseReason ?? '')
  assert.deepEqual(reboots(fake), ['node-d', 'node-a', 'node-b'])
  assert.ok(r.of(OTHER).endedAt! <= r.of('node-a').startedAt!, 'the guest that need not wait is not held up either')
})

test('the same order while nobody is watching yet, and the plan order when viewers do not count', async () => {
  const quiet = cluster(); quiet.plex = [0]
  await run(quiet, { nodes: ['node-a', 'node-d'] })
  assert.deepEqual(reboots(quiet), ['node-d', 'node-a'])
  const none = cluster(); none.plex = [null]
  await run(none, { nodes: ['node-a', 'node-d'] })
  assert.deepEqual(reboots(none), ['node-a', 'node-d'])
})

test('Restart now anyway: only the wait for viewers ends, and it is audited', async () => {
  const fake = cluster()
  let pressed = 0
  const r = await run(fake, { nodes: ['node-a', 'node-b'], each: async (v, runner) => {
    if (v.viewerWait.target !== 'node-a' || pressed++) return
    await assert.rejects(runner.restartAnyway(v.id, 'node-b', 'admin@example.com'), /not waiting for viewers/)
    await runner.restartAnyway(v.id, 'node-a', 'admin@example.com')
  } })
  assert.equal(r.of('node-a').status, 'ok', r.of('node-a').reason ?? '')
  assert.match(r.of('node-a').output!, /an admin chose to restart node-a anyway/)
  assert.equal(r.of('node-b').status, 'skipped', 'the next machine waits for itself')
  const row = r.store.audits.find(a => a.action === 'updates.job.restart-anyway')
  assert.ok(row, 'audited'); assert.match(JSON.stringify(row), /admin@example\.com/)
})

test('Restart now anyway does not pass a running backup', async () => {
  const fake = cluster()
  let busy = false
  fake.backupTasks = async () => busy ? [{ node: 'node-b', at: fake.t, ok: null, vmid: null }] as any : []
  const r = await run(fake, { nodes: ['node-b'], each: async (v, runner) => { if (!busy) { busy = true; await runner.restartAnyway(v.id, 'node-b', 'a@example.com') } } })
  assert.equal(r.of('node-b').status, 'skipped')
  assert.match(r.of('node-b').reason!, /backup/)
  assert.deepEqual(reboots(fake), [])
})

test('a run that started on its own offers no button and refuses the request', async () => {
  const fake = cluster()
  let refused = 0
  const r = await run(fake, { nodes: ['node-b'], kind: 'window', each: async (v, runner) => {
    assert.equal(v.viewerWait.canSkip, false)
    if (!refused++) await assert.rejects(runner.restartAnyway(v.id, 'node-b', 'admin@example.com'), /started on its own/)
  } })
  assert.ok(refused)
  assert.equal(r.of('node-b').status, 'skipped')
})
