// Create a container on a remote cluster: a fake remote Proxmox, no network. Permission-missing (watch-only), the
// 25% RAM headroom refusal, template/storage taken from the remote's lists, the role gate, limits and rollback.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  createContainer, createOptions, validateSpec, headroom, checkCreatePermission, allowCommands, rollback,
  takeCreateSlot, resetCreateLimits, CreateRefusal, LIMITS, type CreateContainerSpec,
} from '../src/lib/clusters/create-container'
import { requiredRole, needsConfirm } from '../src/lib/roles'
import { setAuditSink } from '../src/lib/audit'

setAuditSink({ write: async () => {} })
beforeEach(() => resetCreateLimits())

const GB = 1024 ** 3
const ALL = ['VM.Allocate', 'VM.Audit', 'VM.PowerMgmt', 'VM.Config.Disk', 'VM.Config.CPU', 'VM.Config.Memory', 'VM.Config.Network', 'VM.Config.Options', 'Datastore.AllocateSpace', 'Datastore.Audit', 'SDN.Use']
const TPL = 'tpl:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst'

interface Fake {
  privs: string[]; failCreateTask?: boolean; failStart?: boolean; hostnameDrift?: boolean
  nodes: Array<{ node: string; status: string; maxmem: number; mem: number }>
  guests: Array<{ vmid: number; node: string; status: string; maxmem: number; description?: string }>
  templates?: string[]; calls: string[]
}

/** A pretend remote Proxmox that remembers what was created, so a rollback can be read back. */
function fakeRemote(o: Partial<Fake> = {}) {
  const f: Fake = {
    privs: ALL, nodes: [{ node: 'a', status: 'online', maxmem: 16 * GB, mem: 4 * GB }], guests: [], templates: [TPL], calls: [], ...o,
  }
  const made = new Map<number, { hostname: string; description: string; status: string }>()
  const pve: any = {
    f, made,
    async fetchStrict(path: string, method = 'GET', body?: string) {
      f.calls.push(`${method} ${path}`)
      const q = new URLSearchParams(body ?? '')
      if (path.startsWith('/access/permissions')) return { [path.split('path=')[1]]: Object.fromEntries(f.privs.map(p => [p, 1])) }
      if (path === '/nodes') return f.nodes
      if (path === '/cluster/resources?type=vm') return [...f.guests, ...[...made].map(([vmid]) => ({ vmid, node: 'a', status: made.get(vmid)!.status, maxmem: 0 }))]
      if (path === '/cluster/nextid') return '200'
      if (/\/storage\?content=vztmpl/.test(path)) return [{ storage: 'tpl', active: 1 }]
      if (/\/storage\/tpl\/content/.test(path)) return (f.templates ?? []).map(volid => ({ volid, size: 100 }))
      if (/\/storage\?content=rootdir/.test(path)) return [{ storage: 'ssd', type: 'rbd', active: 1, avail: 100 * GB, shared: 1 }, { storage: 'smb', type: 'cifs', active: 1, avail: 900 * GB }, { storage: 'loc', type: 'dir', active: 1, avail: 50 * GB }]
      if (/\/network\?type=any_bridge/.test(path)) return [{ iface: 'vmbr0' }]
      const m = /\/lxc\/(\d+)/.exec(path); const id = m ? Number(m[1]) : 0
      if (path.endsWith('/lxc') && method === 'POST') {
        if (made.has(Number(q.get('vmid'))) || f.guests.some(g => g.vmid === Number(q.get('vmid')))) throw new Error('Proxmox POST: HTTP 500 — CT already exists')
        made.set(Number(q.get('vmid')), { hostname: f.hostnameDrift ? 'other' : q.get('hostname')!, description: q.get('description')!, status: 'stopped' })
        return f.failCreateTask ? 'UPID:fail' : 'UPID:ok'
      }
      if (m && path.endsWith('/config')) {
        const c = made.get(id); if (c) return { hostname: c.hostname, description: c.description }
        const g = f.guests.find(x => x.vmid === id); if (g) return { hostname: 'not-ours', description: g.description ?? 'someone else' }
        throw new Error('HTTP 500 — Configuration file does not exist')
      }
      if (m && path.endsWith('/status/current')) return made.has(id) ? { status: made.get(id)!.status } : null
      if (m && path.endsWith('/status/start')) { if (f.failStart) throw new Error('HTTP 500 — start failed'); made.get(id)!.status = 'running'; return 'UPID:start' }
      if (m && path.endsWith('/status/stop')) { made.get(id)!.status = 'stopped'; return 'UPID:stop' }
      if (m && method === 'DELETE') { made.delete(id); return 'UPID:del' }
      throw new Error(`unexpected ${method} ${path}`)
    },
    async waitForTask(_n: string, upid: string) { f.calls.push(`wait ${upid}`); if (upid === 'UPID:fail') throw new Error('Proxmox task failed (extract error)') },
  }
  return pve
}

const spec = (o: Partial<CreateContainerSpec> = {}): CreateContainerSpec => ({ hostname: 'runner-1', template: TPL, storage: 'ssd', diskGb: 20, memoryMb: 2048, cores: 2, ...o })
const deps = (pve: any) => ({ pve, sleep: async () => {}, nonce: () => 'abc123' })

test('creates, reads the config back, starts it and reports what it read', async () => {
  const pve = fakeRemote()
  const r = await createContainer(deps(pve), spec(), 'Site B')
  assert.equal(r.ok, true); assert.equal(r.vmid, 200); assert.equal(r.node, 'a'); assert.equal(r.started, true)
  assert.match(r.words, /runner-1 \(200\) was created on a of Site B and is running \(read back/)
  const post = pve.f.calls.find((c: string) => c === 'POST /nodes/a/lxc')
  assert.ok(post)
  assert.equal(pve.made.get(200).status, 'running')
  assert.match(pve.made.get(200).description, /\[hpx-cc:abc123\]/)
})

test('watch-only remote: refused with the missing privileges and no create call is made', async () => {
  const pve = fakeRemote({ privs: ['VM.Audit', 'Sys.Audit', 'Datastore.Audit'] })
  await assert.rejects(createContainer(deps(pve), spec(), 'Site B'), (e: any) => {
    assert.ok(e instanceof CreateRefusal); assert.equal(e.code, 'permission')
    assert.match(e.message, /watch-only/); assert.match(e.message, /Everything else still works/)
    assert.ok((e.extra.missing as string[]).includes('VM.Allocate'))
    return true
  })
  assert.ok(!pve.f.calls.some((c: string) => c.startsWith('POST /nodes')), 'nothing was sent')
  assert.equal(pve.made.size, 0)
})

test('options for a watch-only remote say canCreate false (a page, not an error) and the commands to allow it', async () => {
  const pve = fakeRemote({ privs: ['VM.Audit'] })
  const o = await createOptions({ pve })
  assert.equal(o.permission.canCreate, false)
  assert.ok(o.permission.missing.includes('Datastore.AllocateSpace'))
  const help = allowCommands('hyperprox@pve!main')
  assert.deepEqual(help.commands.map(c => c.split(' -role ')[1]), ['PVEVMAdmin', 'PVEDatastoreUser', 'PVESDNUser'])
  assert.ok(help.commands.every(c => c.includes('-user hyperprox@pve')))
  assert.match(help.note, /-token 'hyperprox@pve!main'/)
  assert.ok(!JSON.stringify(help).includes('secret'))
})

test('options come from the remote: templates, root storages (CIFS never), bridges, room, next ID', async () => {
  const pve = fakeRemote({ templates: [TPL, 'tpl:vztmpl/ubuntu-24.04-standard_24.04-2_amd64.tar.zst'] })
  const o = await createOptions({ pve })
  const n = o.nodes[0]
  assert.equal(o.permission.canCreate, true); assert.equal(o.nextId, 200)
  assert.deepEqual(n.templates.map(t => t.volid), [TPL, 'tpl:vztmpl/ubuntu-24.04-standard_24.04-2_amd64.tar.zst'])
  assert.deepEqual(n.storages.map(s => s.storage), ['ssd', 'loc'])
  assert.equal(n.suggestedTemplate, TPL); assert.equal(n.suggestedStorage, 'ssd'); assert.deepEqual(n.bridges, ['vmbr0'])
  assert.equal(n.maxNewMb, 16384 - 4096 - 4096)
})

test('a template or storage the remote does not list is refused, with what it does list', async () => {
  const pve = fakeRemote()
  await assert.rejects(createContainer(deps(pve), spec({ template: 'tpl:vztmpl/other.tar.zst' })), /not a container template/)
  await assert.rejects(createContainer(deps(pve), spec({ storage: 'smb' })), /does not hold container disks.*ssd, loc/)
  const none = fakeRemote({ templates: [] })
  await assert.rejects(createContainer(deps(none), spec()), /download one in Proxmox/)
  assert.equal(pve.made.size, 0)
})

test('25% RAM headroom: refused with the numbers, and with the nodes that would fit', async () => {
  const nodes = [{ node: 'a', status: 'online', maxmem: 16 * GB, mem: 10 * GB }, { node: 'b', status: 'online', maxmem: 16 * GB, mem: 2 * GB }]
  const pve = fakeRemote({ nodes })
  await assert.rejects(createContainer(deps(pve), spec({ node: 'a', memoryMb: 4096 })), (e: any) => {
    assert.equal(e.code, 'headroom'); assert.match(e.message, /keep 4096 MB \(25% of 16384 MB\)/); assert.match(e.message, /These nodes have room: b/)
    return true
  })
  assert.equal(pve.made.size, 0)
  // Left to choose, it picks the node with room, and the exact boundary is allowed.
  assert.equal(headroom({ memTotalMb: 16384, memUsedMb: 4096, committedMb: 0 }, 8192).ok, true)
  assert.equal(headroom({ memTotalMb: 16384, memUsedMb: 4096, committedMb: 0 }, 8193).ok, false)
  const r = await createContainer(deps(pve), spec({ memoryMb: 4096 }))
  assert.equal(r.node, 'b')
})

test('headroom counts memory promised to running guests, not only live use', async () => {
  const pve = fakeRemote({ guests: [{ vmid: 100, node: 'a', status: 'running', maxmem: 11 * GB }] })   // live use 4 GB, promised 11 GB
  await assert.rejects(createContainer(deps(pve), spec({ node: 'a', memoryMb: 2048 })), (e: any) => e.code === 'headroom' && /counting 11264 MB/.test(e.message))
  const stopped = fakeRemote({ guests: [{ vmid: 100, node: 'a', status: 'stopped', maxmem: 11 * GB }] })
  assert.equal((await createContainer(deps(stopped), spec({ memoryMb: 2048 }))).ok, true)
})

test('rollback: a failed create task removes the container this request made, by ID, and reads it gone', async () => {
  const pve = fakeRemote({ failCreateTask: true })
  const r = await createContainer(deps(pve), spec())
  assert.equal(r.ok, false); assert.equal(r.rolledBack, true); assert.equal(pve.made.size, 0)
  assert.match(r.words, /extract error/); assert.match(r.words, /removed \(read back/)
  assert.ok(pve.f.calls.includes('DELETE /nodes/a/lxc/200?purge=1'))
  assert.ok(!pve.f.calls.some((c: string) => c.includes('destroy-unreferenced-disks')))
})

test('rollback: a container that will not start is removed (stopped first if it came up)', async () => {
  const pve = fakeRemote({ failStart: true })
  const r = await createContainer(deps(pve), spec())
  assert.equal(r.ok, false); assert.equal(r.rolledBack, true); assert.equal(r.started, false); assert.equal(pve.made.size, 0)
  assert.match(r.words, /did not start/)
})

test('rollback: a read-back that does not match is removed', async () => {
  const pve = fakeRemote({ hostnameDrift: true })
  const r = await createContainer(deps(pve), spec())
  assert.equal(r.ok, false); assert.equal(r.rolledBack, true); assert.equal(pve.made.size, 0)
})

test('rollback never touches a container this request did not make', async () => {
  const pve = fakeRemote({ guests: [{ vmid: 300, node: 'a', status: 'running', maxmem: GB, description: 'my production thing' }] })
  const r = await rollback(deps(pve), 'a', 300, 'abc123')
  assert.equal(r.done, false); assert.match(r.words, /did not make it, so it was left alone/)
  assert.ok(!pve.f.calls.some((c: string) => c.startsWith('DELETE')) && !pve.f.calls.some((c: string) => c.includes('status/stop')))
  const gone = await rollback(deps(pve), 'a', 999, 'abc123')
  assert.equal(gone.done, false); assert.match(gone.words, /nothing to remove/)
})

test('an ID already in use is refused before anything is sent, so a clash can never cause a removal', async () => {
  const pve = fakeRemote({ guests: [{ vmid: 200, node: 'a', status: 'running', maxmem: GB }] })
  await assert.rejects(createContainer(deps(pve), spec()), /ID 200 is already used/)
  await assert.rejects(createContainer(deps(pve), spec({ vmid: 200 })), /already used/)
  assert.ok(!pve.f.calls.some((c: string) => c.startsWith('POST /nodes') || c.startsWith('DELETE')))
})

test('input is validated: names, sizes, address, key, ID', () => {
  const bad = (o: Partial<CreateContainerSpec>, re: RegExp) => assert.throws(() => validateSpec(spec(o)), (e: any) => e instanceof CreateRefusal && re.test(e.message))
  bad({ hostname: 'Bad_Name' }, /lowercase/)
  bad({ hostname: '-x' }, /lowercase/)
  bad({ cores: 0 }, /Cores/); bad({ cores: LIMITS.cores[1] + 1 }, /Cores/)
  bad({ memoryMb: 64 }, /Memory/); bad({ diskGb: 5000 }, /disk/)
  bad({ bridge: 'vmbr0;x' }, /bridge/)
  bad({ ip: { cidr: '999.1.1.1/24' } }, /fixed address/)
  bad({ ip: { cidr: '10.0.0.5/24', gateway: 'nope' } }, /gateway/)
  bad({ sshPublicKey: 'ssh-ed25519 short\nrm -rf /' }, /SSH public key/)
  bad({ vmid: 5 }, /container ID/)
  bad({ template: 'local:iso/x.iso' }, /template/)
  const ok = validateSpec(spec({ ip: { cidr: '10.0.0.5/24', gateway: '10.0.0.1' }, nesting: true, unprivileged: true }))
  assert.equal(ok.net0, 'name=eth0,bridge=vmbr0,ip=10.0.0.5/24,gw=10.0.0.1'); assert.equal(ok.features, 'nesting=1,keyctl=1')
  assert.equal(validateSpec(spec()).net0, 'name=eth0,bridge=vmbr0,ip=dhcp'); assert.equal(validateSpec(spec()).unprivileged, true)
})

test('no password or secret is accepted, sent or returned: only an optional public key', async () => {
  const pve = fakeRemote()
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0q0q0q0q0q0q0q0q0q0q0q0q0q0q0q0q0q0q0q0q0 runner'
  const r = await createContainer(deps(pve), { ...spec({ sshPublicKey: key }), password: 'hunter2', rootPassword: 'x' } as any)
  assert.equal(r.ok, true)
  assert.ok(!JSON.stringify(r).includes('hunter2'))
  assert.ok(!pve.f.calls.some((c: string) => /password/i.test(c)))
})

test('limits: one create at a time per cluster, and five an hour', () => {
  const release = takeCreateSlot('c1', 1000)
  assert.throws(() => takeCreateSlot('c1', 1001), (e: any) => e.code === 'busy')
  assert.doesNotThrow(() => takeCreateSlot('c2', 1001))
  release()
  for (let i = 0; i < 4; i++) takeCreateSlot('c1', 2000 + i)() // the 1st above counts; four more make five
  assert.throws(() => takeCreateSlot('c1', 3000), (e: any) => e.code === 'limit')
  assert.doesNotThrow(() => takeCreateSlot('c1', 1000 + 3_600_001 + 2003)())   // the hour has passed
})

test('permission is asked of the remote at the exact paths a create touches', async () => {
  const pve = fakeRemote()
  const p = await checkCreatePermission(pve, { storage: 'ssd', templateStorage: 'tpl', bridge: 'vmbr1' })
  assert.equal(p.canCreate, true)
  const asked = pve.f.calls.filter((c: string) => c.includes('/access/permissions'))
  assert.deepEqual(asked.map((c: string) => c.split('path=')[1]), ['/vms', '/storage/ssd', '/storage/tpl', '/sdn/zones/localnetwork/vmbr1'])
  const down: any = { fetchStrict: async () => { throw new Error('nope') } }
  const u = await checkCreatePermission(down)
  assert.equal(u.canCreate, false); assert.equal(u.unreadable, true)
})

test('gates: admin only (viewer and operator refused), confirmed in the page; reads are admin too', () => {
  assert.equal(requiredRole('POST', '/api/clusters/abc/containers'), 'admin')
  assert.equal(requiredRole('GET', '/api/clusters/abc/container-options'), 'admin')
  assert.equal(needsConfirm('POST', '/api/clusters/abc/containers'), true)
})

import { createContainerOnCluster, containerOptionsForCluster } from '../src/lib/clusters/create-container-cluster'
import { setClusterStore, loadClusters } from '../src/lib/clusters/registry'
import { MemoryClusterStore } from '../src/lib/clusters/store'

const actor = (role: any) => ({ email: 'a@b.c', role, sid: 's', token: null })

test('the function plug-ins call: role gate, remote only, one at a time, with a fake client and a seeded remote', async () => {
  const store = new MemoryClusterStore()
  await store.upsert({ id: 'c0123456789', name: 'Site B', kind: 'remote', address: 'pve1.example', port: 8006, note: '', certFingerprint: 'AA', certConfirmedAt: null, certConfirmedBy: null, nodeAddresses: {}, allowedRoots: [], monitoring: {}, plexUrl: null, createdBy: 'x' })
  setClusterStore(store); await loadClusters()
  for (const role of ['viewer', 'operator']) await assert.rejects(createContainerOnCluster('c0123456789', spec(), actor(role)), (e: any) => e.code === 'role')
  await assert.rejects(createContainerOnCluster('c0000000000', spec(), actor('admin')), (e: any) => e.code === 'not-found')
  await assert.rejects(createContainerOnCluster('home', spec(), actor('owner')), (e: any) => e.code === 'invalid')
  for (const role of ['admin', 'owner']) {
    resetCreateLimits()
    const r = await createContainerOnCluster('c0123456789', spec(), actor(role), { pve: fakeRemote(), sleep: async () => {} })
    assert.equal(r.ok, true); assert.match(r.words, /of Site B/)
  }
  // A watch-only remote through the function: the refusal carries the commands to allow creating.
  await assert.rejects(createContainerOnCluster('c0123456789', spec(), actor('admin'), { pve: fakeRemote({ privs: ['VM.Audit'] }) }), (e: any) => e.code === 'permission' && Array.isArray(e.extra.commands) && e.extra.commands.length === 3)
  const o = await containerOptionsForCluster('c0123456789', actor('admin'), { pve: fakeRemote({ privs: ['VM.Audit'] }) })
  assert.equal(o.permission.canCreate, false); assert.match(o.watchOnly!, /watch-only/); assert.equal(o.help!.commands.length, 3)
  await assert.rejects(containerOptionsForCluster('c0123456789', actor('operator')), (e: any) => e.code === 'role')
  setClusterStore(new MemoryClusterStore()); await loadClusters()
})

test('the attempt is on record before anything is sent, and the closing row follows', async () => {
  const rows: string[] = []
  setAuditSink({ write: async r => { rows.push(r.action) } })
  const store = new MemoryClusterStore()
  await store.upsert({ id: 'c0123456789', name: 'Site B', kind: 'remote', address: 'pve1.example', port: 8006, note: '', certFingerprint: 'AA', certConfirmedAt: null, certConfirmedBy: null, nodeAddresses: {}, allowedRoots: [], monitoring: {}, plexUrl: null, createdBy: 'x' })
  setClusterStore(store); await loadClusters()
  const pve = fakeRemote()
  const orig = pve.fetchStrict.bind(pve)
  pve.fetchStrict = async (p: string, m?: string, b?: string) => { if (m === 'POST' && p.endsWith('/lxc')) rows.push('POST-create'); return orig(p, m, b) }
  await createContainerOnCluster('c0123456789', spec(), actor('admin'), { pve, sleep: async () => {} })
  assert.deepEqual(rows, ['cluster.container.create.attempt', 'POST-create', 'cluster.container.create'])
  setAuditSink({ write: async () => {} })
  setClusterStore(new MemoryClusterStore()); await loadClusters()
})

test('the rate slot is taken only after validation and the permission check pass', async () => {
  resetCreateLimits()
  const store = new MemoryClusterStore()
  await store.upsert({ id: 'c0123456789', name: 'Site B', kind: 'remote', address: 'pve1.example', port: 8006, note: '', certFingerprint: 'AA', certConfirmedAt: null, certConfirmedBy: null, nodeAddresses: {}, allowedRoots: [], monitoring: {}, plexUrl: null, createdBy: 'x' })
  setClusterStore(store); await loadClusters()
  for (let i = 0; i < 8; i++) await assert.rejects(createContainerOnCluster('c0123456789', spec({ hostname: 'BAD' }), actor('admin'), { pve: fakeRemote() }), (e: any) => e.code === 'invalid')
  for (let i = 0; i < 8; i++) await assert.rejects(createContainerOnCluster('c0123456789', spec(), actor('admin'), { pve: fakeRemote({ privs: ['VM.Audit'] }) }), (e: any) => e.code === 'permission')
  // Eight invalid and eight watch-only tries used none of the five an hour: five real creates still go through.
  for (let i = 0; i < 5; i++) assert.equal((await createContainerOnCluster('c0123456789', spec(), actor('admin'), { pve: fakeRemote(), sleep: async () => {} })).ok, true)
  await assert.rejects(createContainerOnCluster('c0123456789', spec(), actor('admin'), { pve: fakeRemote() }), (e: any) => e.code === 'limit')
  setClusterStore(new MemoryClusterStore()); await loadClusters()
})
