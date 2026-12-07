import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseMemory, usedOf, MEM_SCRIPT } from '../src/lib/guest-config/memory'
import { GuestConfigService, type GuestPve, type NodeShell } from '../src/lib/guest-config/service'
import { MemoryHistoryStore } from '../src/lib/guest-config/history/store'

const GiB = 1024 ** 3

test('parts: shared is counted as used, and taken out of the cache', () => {
  const m = parseMemory(`HPXMEM 501 ${18 * GiB} ${20 * GiB} ${21 * GiB}\nnoise\nHPXMEM 502 ${GiB} 0 ${2 * GiB}\n`)
  assert.deepEqual(m.get(501), { apps: 18 * GiB, shared: 20 * GiB, cache: GiB })
  assert.equal(usedOf(m.get(501)!), 38 * GiB)
  assert.equal(usedOf(m.get(502)!), GiB)
  assert.equal(m.get(502)!.cache, 2 * GiB)
})

test('parts: a file figure below shmem never gives negative cache; junk is skipped', () => {
  const m = parseMemory('HPXMEM 9 10 20 5\nHPXMEM x 1 2 3\nHPXMEM 8 1 2\n')
  assert.equal(m.get(9)!.cache, 0)
  assert.equal(m.size, 1)
})

test('probe script only reads', () => {
  assert.ok(!/\b(rm|tee|mv|>\s*\/)/.test(MEM_SCRIPT.replace(/"\$d\/memory\.stat"/g, '')))
})

function service(ctMem: number, shell: NodeShell) {
  const rows = [
    { type: 'lxc', vmid: 501, node: 'node-a', name: 'models', status: 'running', mem: ctMem, maxmem: 48 * GiB, maxcpu: 4 },
    { type: 'lxc', vmid: 502, node: 'node-a', name: 'idle', status: 'stopped', mem: 0, maxmem: 2 * GiB, maxcpu: 1 },
    { type: 'qemu', vmid: 601, node: 'node-a', name: 'vm', status: 'running', mem: 3 * GiB, maxmem: 4 * GiB, maxcpu: 2 },
  ]
  const pve: GuestPve = {
    get: async (p: string) => (p.startsWith('/cluster/resources') ? rows : p.endsWith('/config') ? {} : []) as any,
    put: async () => ({}) as any, post: async () => ({}) as any,
  }
  let t = 1_000_000
  const svc = new GuestConfigService({ pve, shell, history: new MemoryHistoryStore(), audit: async () => {}, now: () => t, hmacKey: async () => Buffer.alloc(32) } as any)
  return { svc, tick: (ms: number) => { t += ms } }
}

test('overview: a running container shows apps + shared, with the parts; VMs and stopped ones are untouched', async () => {
  const calls: string[] = []
  const shell: NodeShell = { run: async (node, cmd) => { calls.push(node); return { code: 0, output: `HPXMEM 501 ${18 * GiB} ${20 * GiB} ${21 * GiB}\n` } } }
  const { svc, tick } = service(18 * GiB, shell)
  const out = await svc.overview()
  const ct = out.find(r => r.vmid === 501)!
  assert.equal(ct.mem, 38 * GiB)
  assert.deepEqual(ct.memParts, { apps: 18 * GiB, shared: 20 * GiB, cache: GiB })
  assert.equal(out.find(r => r.vmid === 502)!.memParts, null)
  assert.equal(out.find(r => r.vmid === 601)!.mem, 3 * GiB)
  assert.equal(out.find(r => r.vmid === 601)!.memParts, null)
  await svc.overview()
  assert.equal(calls.length, 1, 'one read per node, cached')
  tick(60_000)
  await svc.overview()
  assert.equal(calls.length, 2)
})

test('overview: no node login or a failed read keeps Proxmox\'s own number', async () => {
  for (const shell of [{ run: async () => null }, { run: async () => { throw new Error('boom') } }, { run: async () => ({ code: 1, output: '' }) }] as NodeShell[]) {
    const { svc } = service(18 * GiB, shell)
    const ct = (await svc.overview()).find(r => r.vmid === 501)!
    assert.equal(ct.mem, 18 * GiB)
    assert.equal(ct.memParts, null)
  }
})
