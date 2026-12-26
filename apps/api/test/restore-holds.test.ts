// While a guest is restored over, and while HyperProx does not know whether Proxmox will begin that restore, nothing else
// may start, change or update the guest, and no node restarts. Nothing here touches a real cluster.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { BackupsArea } from '../src/lib/backups/service'
import { alertReason } from '../src/lib/updates/alert-words'
import { classifyFailure } from '../src/lib/failure'
import { GuestBusy } from '../src/lib/guest-lock'
import { busyInGuest, busyJobs } from '../src/lib/long-jobs'
import { BackupsService } from '../src/lib/pbs/guest-backups/service'
import { guestsChangedBy, MemoryJobStore, useJobStore, type JobRec } from '../src/lib/pbs/guest-backups/jobstore'
import { prepareScript as arrScript } from '../src/lib/arr/storage'
import { prepareScript as k3sScript } from '../src/lib/k3s/catalogue'
import { applyScript } from '../src/lib/media-folders/scripts'
import { execOnNode } from '../src/lib/node-exec'
import { mountScript, unmountScript } from '../src/lib/pbs/nfs'
import { prepareNoLibraryScript } from '../src/lib/transcode/media'
import { ProxmoxClient } from '../src/lib/proxmox-client'
import { describeAction } from '../src/lib/confirm-text'
import { needsConfirm, requiredRole } from '../src/lib/roles'
import { UpdatesRunner } from '../src/lib/updates/runner'
import { MemoryStore } from '../src/lib/updates/store'
import { FakeProxmox } from './fakes/pve-restore'
import { FakeCluster, node, guest, policyLoad, FAST } from './updates-fake'

const MIN = 60_000, CONF = { hostname: 'web', rootfs: 'fast:vm-101-disk-0,size=8G', net0: 'name=eth0,hwaddr=BC:24:11:00:01:01' }
const row = (o: Partial<JobRec> = {}, cluster = 'home'): JobRec => ({ id: 'r', instanceId: 'cluster', action: 'restore.over', title: 't', state: 'running', startedAt: new Date().toISOString(), endedAt: null, by: 'x', steps: [], log: [], guest: { cluster, node: 'node-c', kind: 'lxc', vmid: 101 }, ...o })
let store = new MemoryJobStore()
beforeEach(() => { store = new MemoryJobStore(); useJobStore(store) })

async function updates(targets?: string[], id = 'home') {
  const fake = new FakeCluster({ nodes: [node('node-a', { pending: [] }), node('node-b', { pending: [], kernelPkgs: ['proxmox-kernel-7.0.1-1-pve-signed', 'proxmox-kernel-7.0.2-1-pve-signed'] }), node('node-c', { pending: [] })], guests: [guest(101, 'node-a')] })
  for (const j of store.rows.values()) await store.save({ ...j, startedAt: new Date(fake.t - 30 * MIN).toISOString() })
  const s = new MemoryStore(), runner = new UpdatesRunner({ store: s, exec: fake, loadPolicy: policyLoad('nodes:\n  default: { upgrade: upgrade, reboot: auto }\nguests:\n  default: { reboot: auto }\nself: { vmid: 150 }\n'), timing: FAST, hostname: 'not-a-guest', ...(id === 'home' ? {} : { cluster: { id, name: id, kind: 'remote' as const } }) })
  const job = targets ? await runner.start('run', 'schedule') : await runner.startRebootRun({ kind: 'window', windowEnd: fake.t + 60 * MIN, quiet: true, nodes: ['node-b'], guests: [] })
  await runner.idle(); await runner.idle()
  return { fake, steps: await s.getSteps(job.id) }
}

test("a restore HyperProx still looks for holds a node's restart, by name; one that ended, or is on another cluster, does not", async () => {
  await store.save(row({ looking: true }))
  const held = await updates()
  assert.equal(held.fake.ran(/systemctl reboot/), false)
  assert.match(held.steps.find(s => /reboot/.test(s.action))!.reason!, /a restore by HyperProx is running \(on node-c, guest 101, for 90 minutes\)/)
  await store.save(row({ state: 'failed' })); assert.equal((await updates()).fake.ran(/systemctl reboot/), true)
  await store.save(row({}, 'other')); assert.equal((await updates()).fake.ran(/systemctl reboot/), true)
  assert.equal((await updates(undefined, 'other')).fake.ran(/systemctl reboot/), false, 'and it holds that cluster')
})

test('when the jobs cannot be read, a node does not restart', async () => {
  store.running = async () => { throw new Error('no database') }
  const u = await updates(), why = u.steps.find(s => /reboot/.test(s.action))!.reason!
  assert.equal(u.fake.ran(/systemctl reboot/), false)
  assert.match(why, /^HyperProx could not read its own list of restores \(no database\).*reboot pending/); assert.doesNotMatch(why, /Proxmox may be busy/)
  assert.equal(alertReason(why), 'HyperProx could not read its own list of restores')
})

test('the guest is not updated meanwhile', async () => {
  await store.save(row())
  const s = (await updates(['all'])).steps.find(x => x.target === '101' && x.action === 'apt')!
  assert.equal(s.status, 'skipped'); assert.match(s.reason!, /a restore by HyperProx is running/)
})

test('nothing HyperProx sends to Proxmox starts or changes the guest, also after a restart of HyperProx; reading and other guests go on', async () => {
  await store.save(row())
  const sent: string[] = []
  const client = (cluster?: string) => { const c = new ProxmoxClient('192.0.2.1', 8006, 'a@pve!b', 'x', { cluster }); (c as any).send = async (p: string, m: string) => { sent.push(`${m} ${p}`); return { status: 200, data: null } }; return c }
  const home = client()
  const G = '/nodes/n1/lxc/101'
  for (const [path, method, body] of [[`${G}/status/start`, 'POST'], [`${G}/config`, 'PUT', 'memory=1'], [G, 'DELETE'], [`${G}?purge=1`, 'DELETE'], ['/nodes/n2/qemu/101/migrate', 'POST'], ['/cluster/ha/resources/ct:101', 'PUT', 'state=started'], ['/cluster/ha/resources/ct%3A101', 'PUT', 'state=started'], ['/cluster/ha/resources', 'POST', 'state=started&sid=ct%3A101'], ['/cluster/ha/resources', 'POST', 'sid=ct:101'], ['/cluster/ha/resources/ct:101/migrate', 'POST', 'node=n2'], ['/cluster/ha/resources/ct%3A101/relocate', 'POST', 'node=n2']] as const) {
    await assert.rejects(home.fetchStrict(path, method, body), (e: any) => e instanceof GuestBusy && /A restore is running for this guest/.test(e.message), `${method} ${path}`)
  }
  await assert.rejects(home.vmAction('n1', 101, 'lxc', 'start'), GuestBusy)
  assert.deepEqual(sent, [])
  for (const [path, method] of [[`${G}/config`, 'GET'], ['/nodes/n1/lxc/1010/status/start', 'POST'], ['/nodes/n1/lxc/10/status/start', 'POST'], ['/nodes/n1/lxc', 'POST'], ['/cluster/ha/resources/ct:102', 'PUT'], ['/cluster/ha/resources/ct:102/migrate', 'POST']]) await home.fetchStrict(path, method)
  await client('other').fetchStrict(`${G}/status/start`, 'POST')
  assert.equal(sent.length, 7)
  await store.save(row({ state: 'done' })); await home.fetchStrict(`${G}/status/start`, 'POST')
  const f = classifyFailure(new GuestBusy('a restore'))
  assert.equal(f.status, 409); assert.equal(f.body.code, 'busy'); assert.match(f.body.error, /A restore is running/)
})

test('paused and no database: guests start and stop; a restore left from when it was on still holds its guest', async () => {
  const sent: string[] = [], c = new ProxmoxClient('192.0.2.1', 8006, 'a@pve!b', 'x'); (c as any).send = async (p: string, m: string) => { sent.push(`${m} ${p}`); return { status: 200, data: null } }
  const read = store.running.bind(store)
  store.running = async () => { throw new Error('no database') }
  await c.vmAction('n1', 101, 'lxc', 'start'); await c.vmAction('n1', 101, 'lxc', 'stop')
  assert.deepEqual(sent, ['POST /nodes/n1/lxc/101/status/start', 'POST /nodes/n1/lxc/101/status/stop'])
  process.env.HYPERPROX_RESTORE_OVER = '1'
  try { await assert.rejects(c.vmAction('n1', 101, 'lxc', 'start'), /no database/, 'on: a restore may be running, so not knowing is no') } finally { delete process.env.HYPERPROX_RESTORE_OVER }
  store.running = read; await store.save(row())
  await assert.rejects(c.vmAction('n1', 101, 'lxc', 'start'), GuestBusy)
  assert.equal(sent.length, 2)
})

test('scripts HyperProx runs on a node: those that start or change a guest are found in the text, whichever feature wrote them', () => {
  const layout = { media: 'path', hostPath: '/mnt/media', downloads: 'together' } as any
  for (const [name, script] of Object.entries({
    arr: arrScript({ vmid: 101, layout, storage: 'fast', tun: false }), transcode: prepareNoLibraryScript({ vmid: 101, extra: [] }), media: applyScript({ vmid: 101, mounts: [], maps: [] }),
    nfs: mountScript({ source: '192.0.2.9:/x' }, 101, 'main'), 'nfs away': unmountScript(101), kubernetes: k3sScript(101), restart: 'pct shutdown 101 --timeout 60', ha: "ha-manager set 'ct:101' --state started", braces: 'V=101\nqm start "${V}"',
  })) assert.deepEqual(guestsChangedBy(script), [101], name)
  for (const only of ['pct exec 101 -- bash -s', 'pct config 101; pct status 101', 'qm guest exec 101 --timeout 5 -- true', 'qm list', 'echo 101', 'ha-manager status']) assert.deepEqual(guestsChangedBy(only), [], only)
})

test('such a script does not reach the node while the guest is being restored over', async () => {
  await store.save(row())
  const run = (command: string, input?: string) => execOnNode({ host: '192.0.2.1', cred: { username: 'root', port: 22, password: 'x' } as any, command, input, timeoutMs: 1 })
  await assert.rejects(run('bash -s', prepareNoLibraryScript({ vmid: 101, extra: [] })), GuestBusy)
  await assert.rejects(run('pct start 101'), GuestBusy)
  assert.ok(!(await run('pct start 102').catch(e => e) instanceof GuestBusy), 'another guest: it goes on, to a node that is not there')
})

const admin = { sid: 's', email: 'admin@example.test', role: 'admin' as const, token: null }
const until = async (ok: () => boolean | Promise<boolean>) => { for (let i = 0; i < 2000; i++) { if (await ok()) return; await new Promise(r => setTimeout(r, 2)) } throw new Error('it never came') }
/** A restore whose request Proxmox never answers. */
function lost(hung = false) {
  const pve = new FakeProxmox().add(101, 'lxc', { ...CONF }, 'stopped'), volid = pve.addBackup(101, 'lxc', CONF), alerts: string[] = [], audits: any[] = []
  pve.late = 1e12
  // It is looked for in small steps of real time, so a test can press the button.
  const env = { pollMs: 0, now: () => pve.ms, sleep: async (ms: number) => { pve.ms += Math.min(ms, 1000); await new Promise(r => setTimeout(r, 1)) }, alert: async (_v: number, t: string, l: string[]) => { alerts.push(`${t}: ${l.join(' ')}`) } }
  if (hung) pve.before = c => { if (/^POST \/nodes\/n1\/lxc /.test(c)) pve.down.add('n1') }
  const audit = async (_a: string, _r: string, d: any) => { audits.push(d) }
  return { pve, volid, env, alerts, audits, audit }
}

for (const page of ['backups', 'plug-in'] as const) for (const hung of [false, true]) {
  test(`${page}: a restore without an answer${hung ? ', on a node that is silent,' : ''} can be stopped looking for; the marker names the guest until then`, async () => {
    process.env.HYPERPROX_RESTORE_OVER = '1'
    try {
      const x = lost(hung)
      const area = new BackupsArea({ pve: x.pve, jobs: store, audit: x.audit, env: { ...x.env, cluster: 'home' } })
      const svc = new BackupsService({ clusters: () => [{ id: 'c1', name: 'main' }], pve: () => x.pve, jobs: store, audit: x.audit, env: x.env, overEnv: c => ({ pve: x.pve, cluster: c }), server: async () => ({ name: 'bk', identity: { url: 'https://192.0.2.50:8007', fingerprint: null }, reading: async () => ({}) as any }) } as any)
      const rec = page === 'backups' ? await area.restoreOverOriginal(admin, { storage: 'pbs-a', volid: x.volid, node: 'n1', confirmId: '101' })
        : await svc.restoreOverOriginal('i1', admin, { clusterId: 'c1', storage: 'pbs-a', type: 'ct', id: 101, time: 1_800_000_000, node: 'n1', confirmName: 'web' })
      const stop = (a = admin as any, id = rec.id) => (page === 'backups' ? area.stopLooking(a, id) : svc.stopLooking('i1', a, id))
      const mark = busyJobs('pbs').find(j => j.id === `pbs-${rec.id}`)!
      assert.deepEqual(mark.guest, { kind: 'lxc', vmid: 101, ...(page === 'backups' ? {} : { cluster: 'c1' }) })
      assert.equal(busyInGuest([mark], 101).length, page === 'backups' ? 1 : 0, 'a guest of another cluster is another guest')
      await assert.rejects(stop(), (e: any) => e.code === 'not_looking', 'a restore that is not looked for cannot be stopped like this')
      await until(async () => !!(await store.get(rec.id))!.looking)
      if (hung) { const from = x.pve.calls.length; await until(() => x.pve.calls.length > from + 3); assert.ok(x.pve.down.has('n1')) }
      await assert.rejects(stop({ ...admin, role: 'operator' }), (e: any) => e.code === 'forbidden'); await assert.rejects(stop({ ...admin, token: 't' }), (e: any) => e.code === 'token_forbidden')
      await assert.rejects(stop(admin, 'nope'), (e: any) => e.code === 'not_looking')
      await assert.rejects(page === 'backups' ? svc.stopLooking('i1', admin, rec.id) : area.stopLooking(admin, rec.id), (e: any) => e.code === 'not_looking')
      assert.equal((await store.get(rec.id))!.state, 'running')
      assert.match((await stop()).words, /stops within a few seconds.*may still begin in Proxmox/)
      await until(async () => (await store.get(rec.id))!.state !== 'running')
      const end = (await store.get(rec.id))!
      assert.equal(end.state, 'failed'); assert.equal(end.looking, undefined)
      assert.match(end.error!, /had not seen it when it was told to stop looking\. HyperProx does not know how the restore ended, or whether it began\..*When no restore runs and 101 has no lock, check that all its disks are there \(fast:vm-101-disk-0\), then start it/)
      assert.ok(x.audits.some(a => a.action === 'restore.stop_looking' && a.result === 'done'))
      assert.equal(busyJobs('pbs').some(j => j.id === mark.id), false)
      await assert.rejects(stop(), (e: any) => e.code === 'not_looking')
    } finally { delete process.env.HYPERPROX_RESTORE_OVER }
  })
}

test('stopping to look is for an admin, and is confirmed with what it means', () => {
  for (const p of ['/api/backups/runs/ab12/stop-looking', '/api/plugins/pbs/instances/i1/backups/jobs-run/ab12/stop-looking']) {
    assert.equal(requiredRole('POST', p), 'admin'); assert.equal(needsConfirm('POST', p), true)
    assert.match(describeAction('POST', p, p, {}, {}), /It stops nothing in Proxmox: the restore may still begin, and it deletes the guest's disks/)
  }
})
