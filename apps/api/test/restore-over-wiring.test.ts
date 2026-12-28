// What holds a restore over a guest together in the running product: the timer that takes a cut-off one up again, the
// environment both pages give it, and which guest is HyperProx's own. Each was once broken without a test noticing.
import { test, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import { backupsArea, setBackupsArea } from '../src/lib/backups'
import { overEnv, startBackupSchedule } from '../src/lib/pbs/guest-backups'
import type { JobRec } from '../src/lib/pbs/guest-backups/jobstore'
import { confKey } from '../src/lib/pbs/guest-backups/over'
import { ProxmoxClient } from '../src/lib/proxmox-client'
import { loadClusters, setClusterStore, HOME_ID } from '../src/lib/clusters/registry'
import { runInCluster } from '../src/lib/clusters/context'
import { MemoryClusterStore } from '../src/lib/clusters/store'
import { ownGuest, ownGuestHere, type ClusterAccess } from '../src/lib/guest-resolve'
import { isOwnGuest } from '../src/lib/power-confirm'
import { lockGuest } from '../src/lib/guest-lock'
import { localIdentity } from '../src/lib/remote/self'
import { setNotifyService } from '../src/lib/notify'
import { setBroker } from '../src/lib/vault/broker'
import { setCredentialTable } from '../src/lib/credentials'
import { lock, putCachedSecret, unlock } from '../src/lib/vault/state'
import { FakeBroker } from './fakes/fake-broker'
import { FakeProxmox } from './fakes/pve-restore'

const proto = ProxmoxClient.prototype as any, real = proto.fetchStrict, realConfig = proto.getVMConfig
const env = { host: process.env.PROXMOX_HOST, secret: process.env.PROXMOX_TOKEN_SECRET }
process.env.PROXMOX_HOST = '192.0.2.1'; process.env.PROXMOX_TOKEN_SECRET = 'x'
after(async () => {
  proto.fetchStrict = real; proto.getVMConfig = realConfig; setBackupsArea(null); await lock('manual')
  for (const [k, v] of [['PROXMOX_HOST', env.host], ['PROXMOX_TOKEN_SECRET', env.secret]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v
})
const turns = async (n = 200) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)) }

test('start-up: a cut-off restore over waits for the vault, is taken up by the timer once, holds the guest, and is told as done', async () => {
  setClusterStore(new MemoryClusterStore()); await loadClusters()
  const f = new FakeProxmox().add(101, 'lxc', { hostname: 'web', rootfs: 'fast:vm-101-disk-0,size=8G' }, 'stopped'), volid = f.addBackup(101, 'lxc', { hostname: 'web', rootfs: 'fast:vm-101-disk-0,size=8G' })
  proto.fetchStrict = (...a: [string, string?, string?]) => f.fetchStrict(...a)
  f.polls = 0
  const upid = f.task('n1', 'vzrestore', 101, () => 'OK', { log: volid }); f.settle()
  const rec: JobRec = { id: 'cut', instanceId: 'cluster', action: 'restore.over', title: 't', state: 'running', startedAt: new Date().toISOString(), endedAt: null, by: 'x', steps: [], log: [],
    over: { cluster: HOME_ID, node: 'n1', type: 'lxc', vmid: 101, name: 'web', before: confKey(f.guests.get(101)!.conf), disks: [], kept: [], source: { volid, time: 1_800_000_000 }, safety: 's:x', upid, user: 'hpx@pve!t', seen: [] } }
  const rows = new Map<string, any>([['cut', { id: 'cut', plugin: 'pbs', instanceId: 'cluster', state: 'running', data: rec }]])
  const db = { pluginJob: { upsert: async ({ where, create, update }: any) => { rows.set(where.id, JSON.parse(JSON.stringify(rows.has(where.id) ? { ...rows.get(where.id), ...update } : create))) }, findUnique: async ({ where }: any) => rows.get(where.id) ?? null, findMany: async ({ where }: any) => [...rows.values()].filter(r => !where.state || r.state === where.state) } }
  const broker = new FakeBroker(); broker.addUser('o@example.com', 'a long master password', 'owner'); setBroker(broker)
  setCredentialTable({ credential: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) } } as any)
  mock.timers.enable({ apis: ['setInterval'] })
  const stop = startBackupSchedule(db)
  try {
    await turns(); mock.timers.tick(20_000); await turns()
    assert.equal(rows.get('cut').state, 'running', 'start-up does not call it failed, and a locked HyperProx has no token to ask with')
    assert.deepEqual(f.calls, [])
    await unlock((await broker.signIn('o@example.com', 'a long master password', '123456')).sid)
    let held = false
    f.before = () => { try { lockGuest(101, 'x', HOME_ID)() } catch { held = true } }
    mock.timers.tick(20_000); await turns()
    assert.equal(rows.get('cut').state, 'done', rows.get('cut').data.error); assert.ok(held, 'no other change may start meanwhile')
    const asked = f.calls.length
    mock.timers.tick(60_000); await turns(); assert.equal(f.calls.length, asked, 'once')
  } finally { stop(); mock.timers.reset() }
})

test('both pages give the restore a way to raise the alarm, and name the cluster it is on', async () => {
  const seen: any[] = []
  setNotifyService({ publish: async (e: any) => { seen.push(e) } } as any)
  try {
    const page = (backupsArea() as any).d.env
    for (const e of [page, overEnv(HOME_ID)]) { assert.equal(e.cluster, HOME_ID); await e.alert(101, 'web may be damaged', ['words']) }
    assert.equal(overEnv('c0123456789').cluster, 'c0123456789')
    assert.equal(seen.length, 2); assert.equal(seen[0].severity, 'critical'); assert.deepEqual(seen[0].lines, ['words'])
  } finally { setNotifyService(null) }
})

test("HyperProx's own guest is found by its network card, never by a name, and also in a cluster added as a remote one", async () => {
  const me = { macs: ['bc:24:11:00:00:01'], ips: ['192.0.2.9'] }
  const g = (vmid: number, name: string) => ({ type: 'lxc' as const, vmid, node: 'n1', name, running: true, tags: [], template: false, raw: {} })
  const at = (cfg: Record<number, object>): ClusterAccess => ({ id: 'x', guests: async () => [g(1, os.hostname()), g(2, 'other')], config: async x => cfg[x.vmid] as any ?? {}, live: async () => null })
  assert.equal(await ownGuest(at({ 2: { net0: 'name=eth0,hwaddr=BC:24:11:00:00:01' } }), me), 2)
  assert.equal(await ownGuest(at({}), me), null, 'a guest with the same name is not enough')
  // What cannot be read is not "not ours".
  const card = { net0: 'name=eth0,hwaddr=BC:24:11:00:00:01' }, some = (config: ClusterAccess['config']) => ({ ...at({}), config })
  await assert.rejects(ownGuest(some(async x => (x.vmid === 2 ? null : {})), me), /could not tell which guest it runs in: guest 2 could not be read/)
  await assert.rejects(ownGuest(some(async () => { throw new Error('595') }), me), /could not be read/)
  assert.equal(await ownGuest(some(async x => (x.vmid === 2 ? card : null)), me), 2, 'found by its card: the others do not matter')
  await assert.rejects(ownGuest(at({ 1: card, 2: card }), me), /guests 1, 2 have the same address/)
  await assert.rejects(ownGuest(at({}), { macs: [], ips: [] }), /does not know its own network card/)
  // The home cluster has no such guest; the remote one has.
  proto.fetchStrict = async function () { return this.baseUrl.includes('192.0.2.77') ? [{ type: 'lxc', vmid: 77, node: 'r1', name: 'x', status: 'running' }] : [] }
  proto.getVMConfig = async () => ({ net0: `name=eth0,hwaddr=${localIdentity().macs[0]},ip=${localIdentity().ips[0]}/24` })
  const store = new MemoryClusterStore(); setClusterStore(store)
  await store.upsert({ id: 'c0123456789', name: 'Remote', kind: 'remote', address: '192.0.2.77', port: 8006, note: '', certFingerprint: Array(32).fill('AA').join(':'), certConfirmedAt: null, certConfirmedBy: null, nodeAddresses: {}, allowedRoots: [], monitoring: {}, plexUrl: null, createdBy: 'x' }); await loadClusters()
  putCachedSecret({ id: 't', name: 'hyperprox:proxmox/c0123456789', fields: { token_id: 'a@pve!b', token_secret: 'x' } })
  const good = proto.getVMConfig, list = proto.fetchStrict
  proto.getVMConfig = async () => { throw new Error('HTTP 595') }
  await assert.rejects(runInCluster('c0123456789', ownGuestHere), /could not be read/)
  proto.getVMConfig = good; assert.equal(await runInCluster('c0123456789', ownGuestHere), 77, 'no answer is not kept for ten minutes'); proto.fetchStrict = list
  assert.equal(await runInCluster(HOME_ID, () => isOwnGuest(77)), false); assert.equal(await runInCluster('c0123456789', () => isOwnGuest(77)), true)
})
