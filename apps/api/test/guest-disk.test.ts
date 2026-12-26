// Growing a guest's disk: the size parsing, grow-only, room on the storage, the disks that cannot grow, the route's
// role and token guards, and what is sent to Proxmox. Node names, IDs and storages are invented.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { parseSize, sizeBytes, describeDisk, disksOf, planGrow, growDisk, DiskRefusal, MAX_GIB } from '../src/lib/guest-disk'
import type { Leftover } from '../src/lib/shrink-leftovers'
import { buildGuestDiskRoutes } from '../src/routes/guest-disk'
import { requiredRole, needsConfirm, needsPassword } from '../src/lib/roles'
import { tokenForbidden } from '../src/lib/api-tokens'
import { describeAction } from '../src/lib/confirm-text'

const GIB = 1024 ** 3

test('sizes: "+10", "+10G", "60G", "1T" parse; anything loose is refused', () => {
  assert.deepEqual(parseSize('+10'), { add: true, gib: 10 })
  assert.deepEqual(parseSize('+10G'), { add: true, gib: 10 })
  assert.deepEqual(parseSize('+10 GB'), { add: true, gib: 10 })
  assert.deepEqual(parseSize('60GiB'), { add: false, gib: 60 })
  assert.deepEqual(parseSize('1T'), { add: false, gib: 1024 })
  assert.deepEqual(parseSize('+1.5T'), { add: true, gib: 1536 })
  for (const bad of ['', ' ', '-5G', '+-5', '10.5G', '0', '+0', '1e3', '+10G;rm', '10 M', '+10\nG', '+99999999', `${MAX_GIB + 1}`, '+1.0005T', null, 12, {}, ['+5']])
    assert.throws(() => parseSize(bad), (e: any) => e instanceof DiskRefusal && e.code === 'bad_request', String(bad))
  assert.equal(sizeBytes('32G'), 32 * GIB); assert.equal(sizeBytes('512M'), 512 * 1024 ** 2); assert.equal(sizeBytes('x'), null)
})

test('disks: a plain volume is listed with its size; bind mounts, CD drives and passed-through devices cannot be grown', () => {
  const ok = describeDisk('rootfs', 'ceph-a:vm-123-disk-0,size=8G')
  assert.deepEqual([ok.storage, ok.bytes, ok.blocked], ['ceph-a', 8 * GIB, null])
  assert.match(describeDisk('mp0', '/srv/data,mp=/data').blocked!, /bind mount/)
  assert.match(describeDisk('mp1', '/dev/sdb,mp=/x,size=10G').blocked!, /bind mount|passed-through/)
  assert.match(describeDisk('ide2', 'local:iso/a.iso,media=cdrom,size=100M').blocked!, /CD/)
  assert.match(describeDisk('scsi1', 'none,media=cdrom').blocked!, /CD/)
  assert.match(describeDisk('scsi2', 'ceph-a:vm-9-disk-1').blocked!, /size is not in the config/)
  const list = disksOf('qemu', { name: 'x', scsi10: 'a:v,size=1G', scsi2: 'a:w,size=2G', net0: 'virtio', efidisk0: 'a:e,size=1M', unused0: 'a:u' })
  assert.deepEqual(list.map(d => d.key), ['scsi2', 'scsi10'], 'natural order; efidisk and unused are not listed')
  assert.deepEqual(disksOf('lxc', { rootfs: 'a:r,size=2G', mp1: 'a:m,size=1G,mp=/m', mp0: '/x,mp=/y', scsi0: 'a:z,size=1G' }).map(d => d.key), ['mp0', 'mp1', 'rootfs'])
})

test('planning: grow only, "make it N" becomes the GiB to add, and the storage must have the room', () => {
  const d = describeDisk('rootfs', 'ceph-a:vm-123-disk-0,size=8G')
  assert.deepEqual(planGrow(d, parseSize('+4G'), 100 * GIB), { disk: 'rootfs', fromBytes: 8 * GIB, addGiB: 4, toBytes: 12 * GIB, storage: 'ceph-a', availBytes: 100 * GIB })
  assert.equal(planGrow(d, parseSize('20G'), 100 * GIB).addGiB, 12)
  for (const s of ['8G', '4G', '1G']) assert.throws(() => planGrow(d, parseSize(s), 100 * GIB), /only be made bigger/, `shrink or same: ${s}`)
  assert.throws(() => planGrow(d, parseSize('+50G'), 49 * GIB), (e: any) => e.code === 'no_room' && /no room/.test(e.message))
  assert.equal(planGrow(d, parseSize('+50G'), 50 * GIB).addGiB, 50, 'exactly the free space is allowed')
  assert.throws(() => planGrow(d, parseSize('+1G'), null), (e: any) => e.code === 'no_room')
  assert.throws(() => planGrow(describeDisk('mp0', '/srv,mp=/d'), parseSize('+1G'), 100 * GIB), /bind mount/)
})

// ── what is sent to Proxmox ────────────────────────────────────────────────────────────────────────────────────────
function fakePve(cfg: Record<string, any>, avail: number | null = 100 * GIB) {
  const calls: Array<[string, string, any?]> = []
  return {
    calls,
    pve: {
      async get(path: string) {
        calls.push(['GET', path])
        if (path.endsWith('/config')) return cfg
        if (path.includes('/storage/')) { if (avail === null) throw new Error('nope'); return { avail } }
        if (path.endsWith('/status/current')) return { disk: 3 * GIB }
        throw new Error('unexpected ' + path)
      },
      async put(path: string, params: any) { calls.push(['PUT', path, params]); return 'UPID:node-a:0001:0002:0003:resize:100:u@pam:' },
      async post() { throw new Error('no post') },
    } as any,
  }
}
const noAudit = async () => {}

test('growing: one resize call with +NG, and the VM is told its partition needs growing too', async () => {
  const f = fakePve({ rootfs: 'ceph-a:vm-123-disk-0,size=8G' })
  const r = await growDisk(f.pve, { node: 'node-a', type: 'lxc', vmid: 123 }, { disk: 'rootfs', size: '+4G' }, noAudit, {})
  assert.deepEqual(f.calls.filter(c => c[0] === 'PUT'), [['PUT', '/nodes/node-a/lxc/123/resize', { disk: 'rootfs', size: '+4G' }]])
  assert.match(r.task!, /^UPID:/); assert.match(r.after, /nothing more to do/)
  const v = fakePve({ scsi0: 'ceph-a:vm-124-disk-0,size=32G', ide2: 'none,media=cdrom' })
  const w = await growDisk(v.pve, { node: 'node-a', type: 'qemu', vmid: 124 }, { disk: 'scsi0', size: '40G' }, noAudit, {})
  assert.deepEqual(v.calls.find(c => c[0] === 'PUT'), ['PUT', '/nodes/node-a/qemu/124/resize', { disk: 'scsi0', size: '+8G' }])
  assert.match(w.after, /partition/)
})

test('growing: refusals reach Proxmox with nothing sent (shrink, no room, bind mount, unknown or malformed disk, template)', async () => {
  const g = { node: 'node-a', type: 'lxc' as const, vmid: 123 }
  const cfg = { rootfs: 'ceph-a:vm-123-disk-0,size=8G', mp0: '/srv/data,mp=/data' }
  const sent = async (c: any, body: any, avail?: number | null, gg: any = g) => { const f = fakePve(c, avail); try { await growDisk(f.pve, gg, body, noAudit, {}) } catch (e) { return { e, puts: f.calls.filter(x => x[0] === 'PUT').length } } throw new Error('not refused') }
  let r = await sent(cfg, { disk: 'rootfs', size: '4G' }); assert.match((r.e as Error).message, /only be made bigger/); assert.equal(r.puts, 0)
  r = await sent(cfg, { disk: 'rootfs', size: '+200G' }); assert.equal((r.e as DiskRefusal).code, 'no_room'); assert.equal(r.puts, 0)
  r = await sent(cfg, { disk: 'rootfs', size: '+1G' }, null); assert.equal((r.e as DiskRefusal).code, 'no_room')
  r = await sent(cfg, { disk: 'mp0', size: '+1G' }); assert.match((r.e as Error).message, /bind mount/); assert.equal(r.puts, 0)
  r = await sent(cfg, { disk: 'mp5', size: '+1G' }); assert.equal((r.e as DiskRefusal).code, 'not_found')
  for (const disk of ['scsi0', '../x', 'rootfs,x', 'mp0;', undefined, 5]) { r = await sent(cfg, { disk, size: '+1G' }); assert.equal((r.e as DiskRefusal).code, 'bad_request', String(disk)); assert.equal(r.puts, 0) }
  r = await sent(cfg, { disk: 'rootfs', size: '-1G' }); assert.equal((r.e as DiskRefusal).code, 'bad_request')
  r = await sent({ ...cfg, template: 1 }, { disk: 'rootfs', size: '+1G' }); assert.match((r.e as Error).message, /template/)
})

test('growing: audited before and after, and a Proxmox failure is audited and passed on', async () => {
  const audits: string[] = []
  const f = fakePve({ rootfs: 'ceph-a:vm-123-disk-0,size=8G' })
  await growDisk(f.pve, { node: 'node-a', type: 'lxc', vmid: 123 }, { disk: 'rootfs', size: '+1G' }, async (a, _r, d) => { audits.push(`${a}:${d.step}:${d.by}`) }, { by: 'a@x' })
  assert.deepEqual(audits, ['guest.disk.resize:start:a@x', 'guest.disk.resize:sent:a@x'])
  audits.length = 0
  f.pve.put = async () => { throw new Error('Proxmox PUT: HTTP 500') }
  await assert.rejects(() => growDisk(f.pve, { node: 'node-a', type: 'lxc', vmid: 123 }, { disk: 'rootfs', size: '+1G' }, async (_a, _r, d) => { audits.push(String(d.step)) }, {}), /HTTP 500/)
  assert.deepEqual(audits, ['start', 'failed'])
})

let leftovers: undefined | (() => Leftover[])
// ── the route ────────────────────────────────────────────────────────────────────────────────────────────────────────
async function app(session: any, token = false, cfg: any = { rootfs: 'ceph-a:vm-123-disk-0,size=8G' }) {
  const f = fakePve(cfg)
  const server = Fastify()
  server.addHook('preHandler', async (req: any) => { req.session = session; if (token) req.apiToken = { id: 't' } })
  await server.register(buildGuestDiskRoutes(() => ({ pve: () => f.pve, audit: noAudit, leftovers })), { prefix: '/api/infra/guest-disk' })
  return { server, f }
}
const URL = '/api/infra/guest-disk/node-a/lxc/123'

test('the route: admin only, never a token, strict input, and the success shape', async () => {
  for (const s of [{ role: 'viewer', email: 'v@x' }, { role: 'operator', email: 'o@x' }, null]) {
    const { server, f } = await app(s)
    assert.equal((await server.inject({ method: 'GET', url: URL })).statusCode, 403)
    assert.equal((await server.inject({ method: 'POST', url: `${URL}/resize`, payload: { disk: 'rootfs', size: '+1G' } })).statusCode, 403)
    assert.equal(f.calls.length, 0, 'nothing is asked of Proxmox for a role that may not')
  }
  const tok = await app({ role: 'admin', email: 'a@x' }, true)
  assert.equal((await tok.server.inject({ method: 'POST', url: `${URL}/resize`, payload: { disk: 'rootfs', size: '+1G' } })).statusCode, 403)
  assert.equal((await tok.server.inject({ method: 'GET', url: URL })).json().code, 'token_forbidden')
  assert.equal(tok.f.calls.length, 0)
  const { server, f } = await app({ role: 'owner', email: 'a@x' })
  const view = (await server.inject({ method: 'GET', url: URL })).json()
  assert.equal(view.data.disks[0].freeBytes, 100 * GIB); assert.equal(view.data.disks[0].usedBytes, 3 * GIB)
  assert.equal((await server.inject({ method: 'POST', url: `${URL}/resize`, payload: { disk: 'rootfs', size: '5G' } })).statusCode, 422, 'shrink')
  assert.equal((await server.inject({ method: 'POST', url: `${URL}/resize`, payload: { disk: 'rootfs', size: 'lots' } })).statusCode, 400)
  assert.equal((await server.inject({ method: 'POST', url: `${URL}/resize`, payload: [] })).statusCode, 400)
  assert.equal((await server.inject({ method: 'POST', url: '/api/infra/guest-disk/node-a/xen/123/resize', payload: {} })).statusCode, 400)
  assert.equal((await server.inject({ method: 'POST', url: '/api/infra/guest-disk/node-a/lxc/1x/resize', payload: {} })).statusCode, 400)
  assert.equal(f.calls.filter(c => c[0] === 'PUT').length, 0)
  const ok = await server.inject({ method: 'POST', url: `${URL}/resize`, payload: { disk: 'rootfs', size: '+2G' } })
  assert.equal(ok.statusCode, 200); assert.equal(ok.json().data.plan.addGiB, 2)
})

test('roles: admin, confirmed on the page, refused to tokens, no master password, with a sentence for the confirm', () => {
  const p = '/api/infra/guest-disk/node-a/lxc/123/resize'
  assert.equal(requiredRole('POST', p), 'admin')
  assert.equal(needsConfirm('POST', p), true); assert.equal(needsPassword('POST', p), false)
  assert.equal(tokenForbidden('POST', p), true); assert.equal(tokenForbidden('GET', URL), true)
  assert.match(describeAction('POST', p, p, {}, { disk: 'rootfs', size: '+4G' }), /Grow rootfs of container 123 on node-a \(\+4G\).*never smaller/)
})

test('making a disk smaller is gone: every old route is a 404 and asks Proxmox nothing; what an old one left is told', async () => {
  const { server, f } = await app({ role: 'owner', email: 'a@x' }), id = '3b241101-e2bb-4255-8caf-4136c566a962'
  for (const url of [`${URL}/shrink`, ...['undo', 'accept', 'keep', 'restore-original', 'start'].map(x => `/api/infra/guest-disk/jobs/${id}/${x}`)]) assert.equal((await server.inject({ method: 'POST', url, payload: { disk: 'rootfs', size: '4G' } })).statusCode, 404, url)
  assert.equal(f.calls.length, 0)
  try {
    leftovers = () => [{ vmid: 123, node: 'node-a', interrupted: true, backups: [], words: 'cut off' }, { vmid: 9, node: 'node-a', interrupted: false, backups: [], words: 'not this one' }]
    assert.deepEqual((await server.inject({ method: 'GET', url: URL })).json().data.leftovers, ['cut off'])
    leftovers = () => { throw new Error('the list is damaged') }
    const r = (await server.inject({ method: 'GET', url: URL })).json(); assert.deepEqual(r.data.leftovers, ['the list is damaged']); assert.equal(r.data.disks.length, 1, 'the disks are still shown')
  } finally { leftovers = undefined }
  assert.ok(f.calls.every(c => c[0] === 'GET'))
})
