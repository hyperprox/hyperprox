// The one look at "which guest does HyperProx run in" (lib/guest-resolve.ts), for everything that must not stop or change that guest.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askOwn, ownGuest, ownGuestHere, OwnGuestUnknown } from '../src/lib/guest-resolve'
import { ProxmoxClient } from '../src/lib/proxmox-client'
import { localIdentity } from '../src/lib/remote/self'
import { runInCluster } from '../src/lib/clusters/context'
import { HOME_ID, setClusterStore } from '../src/lib/clusters/registry'
import { MemoryClusterStore } from '../src/lib/clusters/store'

const ME = { macs: ['bc:24:11:00:00:09'], ips: ['192.0.2.9'] }
const CARD = { net0: 'name=eth0,hwaddr=BC:24:11:00:00:09' }, OTHER = { net0: 'name=eth0,hwaddr=BC:24:11:00:00:55' }, ADDRESS = { net0: 'name=eth0,hwaddr=BC:24:11:00:00:55,ip=192.0.2.9/24' }
const row = (vmid: number, o: object = {}) => ({ type: 'lxc' as const, vmid, node: 'n1', name: `g${vmid}`, running: true, tags: [], template: false, raw: { status: 'running' }, ...o })
const odd = (vmid: number, o: object = {}) => row(vmid, { running: false, raw: { status: 'unknown' }, ...o })
const stopped = (vmid: number, o: object = {}) => row(vmid, { running: false, raw: { status: 'stopped' }, ...o })
/** What each guest's config says; null: it cannot be read. */
const at = (rows: ReturnType<typeof row>[], cfg: Record<number, object | null>, more: object = {}) => ({ guests: async () => rows, config: async (g: { vmid: number }) => (g.vmid in cfg ? cfg[g.vmid] : OTHER) as any, ...more })
const could = (...ids: number[]) => (e: OwnGuestUnknown) => { assert.ok(e instanceof OwnGuestUnknown, String(e)); assert.deepEqual([1, 2, 3].filter(v => e.could(v)), ids); return true }

test('who it could be is part of "could not tell"; "none of them" is an answer', async () => {
  const three = [row(1), row(2), row(3)]
  await assert.rejects(ownGuest(at(three, { 2: null }), ME), could(2))
  await assert.rejects(ownGuest(at(three, { 1: CARD, 2: CARD }), ME), could(1, 2)); await assert.rejects(ownGuest(at(three, { 1: ADDRESS, 2: ADDRESS }), ME), could(1, 2))
  await assert.rejects(ownGuest({ guests: async () => { throw new Error('595') }, config: async () => ({}) }, ME), could(1, 2, 3))
  await assert.rejects(ownGuest(at(three, {}), { macs: [], ips: [] }), could(1, 2, 3))
  assert.equal(await ownGuest(at(three, {}), ME), null, 'a machine of its own, or another cluster')
  assert.equal(await ownGuest(at(three, { 1: null, 2: CARD, 3: null }), ME), 2, 'found by its card: the others do not matter')
})

test('a guest Proxmox gives no state for may be it, unless its node is off', async () => {
  const off = { offline: async () => ['off'] }
  await assert.rejects(ownGuest(at([row(1), odd(2)], { 2: null }, off), ME), could(2)); assert.equal(await ownGuest(at([row(1), odd(2)], { 2: CARD }, off), ME), 2)
  assert.equal(await ownGuest(at([row(1), odd(2, { node: 'off' })], { 2: null }, off), ME), null)
  await assert.rejects(ownGuest(at([row(1), odd(2, { node: 'off' })], { 2: null }, { offline: async () => { throw new Error('595') } }), ME), could(2)); await assert.rejects(ownGuest(at([row(1), odd(2)], { 2: null }), ME), could(2))
  assert.equal(await ownGuest(at([row(1), stopped(2), odd(3, { template: true })], { 2: CARD, 3: CARD }, off), ME), null, 'stopped, and a template: not running, so not HyperProx')
  // "None" is only worth keeping when every state was known.
  assert.deepEqual(await askOwn(at([row(1), odd(2)], {}, off), ME), { vmid: null, keep: false }); assert.deepEqual(await askOwn(at([row(1), odd(2, { node: 'off' })], {}, off), ME), { vmid: null, keep: true })
  assert.deepEqual(await askOwn(at([row(1), odd(2)], { 1: CARD }, off), ME), { vmid: 1, keep: true })
})

test('by its address only: not while another guest is unread, and never in another cluster', async () => {
  assert.equal(await ownGuest(at([row(1), row(2)], { 1: ADDRESS }), ME), 1); await assert.rejects(ownGuest(at([row(1), row(2), row(3)], { 1: ADDRESS, 2: null }), ME), could(1, 2))
  const remote = { id: 'c0123456789' }
  assert.equal(await ownGuest(at([row(1), row(2)], { 1: ADDRESS }, remote), ME), null, 'two networks can use one address'); assert.equal(await ownGuest(at([row(1), row(2)], { 1: CARD }, remote), ME), 1)
})

test('none has the card, but a running container has the name of this machine: not certain', async () => {
  const named = (o: object = {}) => row(2, { name: 'HyperProx', ...o })
  await assert.rejects(ownGuest(at([row(1), named()], {}), ME, 'hyperprox'), (e: OwnGuestUnknown) => /guest 2 has the name of this machine/.test(e.message) && could(2)(e))
  assert.equal(await ownGuest(at([row(1), named()], { 1: CARD }), ME, 'hyperprox'), 1)
  for (const g of [named({ type: 'qemu' }), stopped(2, { name: 'hyperprox' })]) assert.equal(await ownGuest(at([row(1), g], {}), ME, 'hyperprox'), null)
  assert.equal(await ownGuest(at([row(1), named()], {}, { id: 'c0123456789' }), ME, 'hyperprox'), null, 'another cluster can have its own HyperProx')
})

test('from Proxmox itself: a guest without a state is asked about again, and a node that is off rules its guests out', async () => {
  const p = ProxmoxClient.prototype as any, was = { list: p.fetchStrict, config: p.getVMConfig }, env = { ...process.env }; setClusterStore(new MemoryClusterStore())
  process.env.PROXMOX_HOST = '192.0.2.1'; process.env.PROXMOX_TOKEN_SECRET = 'x'
  let status = 'unknown', online = 0, read: object | null = OTHER
  p.fetchStrict = async (path: string) => (path.startsWith('/cluster/status') ? [{ type: 'cluster', name: 'c' }, { type: 'node', name: 'n1', online: 1 }, { type: 'node', name: 'n2', online }] : [{ type: 'lxc', vmid: 77, node: 'n2', name: 'x', status }])
  p.getVMConfig = async () => { if (!read) throw new Error('HTTP 595'); return read }
  const real = Date.now, ask = () => runInCluster(HOME_ID, ownGuestHere)
  try {
    online = 1; assert.equal(await ask(), null, 'its config was read: not this one')
    read = null; await assert.rejects(ask(), /guest 77 could not be read/, 'that answer was not kept')
    read = { net0: `name=eth0,hwaddr=${localIdentity().macs[0]}` }; status = 'running'; assert.equal(await ask(), 77)
    // Later, with its node off: nothing on it runs, whatever cannot be read.
    Date.now = () => real() + 11 * 60_000; online = 0; status = 'unknown'; read = null; assert.equal(await ask(), null)
  } finally { Date.now = real; p.fetchStrict = was.list; p.getVMConfig = was.config; for (const k of ['PROXMOX_HOST', 'PROXMOX_TOKEN_SECRET']) if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k] }
})
