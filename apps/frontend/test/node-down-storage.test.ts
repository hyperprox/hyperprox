import { test } from 'node:test'
import assert from 'node:assert/strict'
import { storageRows, clusterHealth, liveEvents, liveNotices } from '../lib/dashboard-glance'
import { buildAttention } from '../components/dashboard/attention'
import { countedStorages } from '../components/dashboard/summaries'
import { gpuKinds, powerChips } from '../lib/node-chips'

const GiB = 1024 ** 3
// A fresh two-node cluster: local and local-lvm on each node, one Backup Server storage every node lists.
const STORAGE = [
  { node: 'alpha', storage: 'local', type: 'dir', shared: 0, active: 1, enabled: 1, total: 20 * GiB, used: 11 * GiB },
  { node: 'alpha', storage: 'local-lvm', type: 'lvmthin', shared: 0, active: 1, enabled: 1, total: 60 * GiB, used: 0 },
  { node: 'alpha', storage: 'backups', type: 'pbs', shared: 1, active: 1, enabled: 1, total: 500 * GiB, used: 40 * GiB },
  { node: 'bravo', storage: 'local', type: 'dir', shared: 0, active: 1, enabled: 1, total: 20 * GiB, used: 12 * GiB },
  { node: 'bravo', storage: 'local-lvm', type: 'lvmthin', shared: 0, active: 1, enabled: 1, total: 60 * GiB, used: 3 * GiB },
  { node: 'bravo', storage: 'backups', type: 'pbs', shared: 1, active: 1, enabled: 1, total: 500 * GiB, used: 40 * GiB },
]

test('the storage card lists node-local and Backup Server storage, shared ones once, empty ones too', () => {
  const rows = storageRows(STORAGE)
  assert.deepEqual(rows.map(r => r.name).sort(), ['backups', 'local', 'local-lvm'])
  const local = rows.find(r => r.name === 'local')!
  assert.equal(local.used, 12 * GiB); assert.equal(local.total, 20 * GiB); assert.equal(local.nodes, 2)
  const pbs = rows.find(r => r.name === 'backups')!
  assert.equal(pbs.nodes, 1, 'a shared storage every node lists is one row')
  assert.equal(pbs.used, 40 * GiB)
})

test('the storage card reads the cluster resource list shape too (disk / maxdisk)', () => {
  const rows = storageRows([
    { node: 'alpha', storage: 'local', plugintype: 'dir', shared: 0, status: 'available', disk: 4 * GiB, maxdisk: 20 * GiB },
    { node: 'alpha', storage: 'gone', plugintype: 'nfs', shared: 1, status: 'unknown', disk: 0, maxdisk: 10 * GiB },
  ])
  assert.deepEqual(rows.map(r => [r.name, r.used, r.total]), [['local', 4 * GiB, 20 * GiB]])
})

const base = { nodes: [{ node: 'alpha', status: 'online' }, { node: 'bravo', status: 'online' }], quorate: true, ceph: null, storagePct: 50, ha: [], unreachable: [] }
const A = (name: string, severity: string, node: string, summary: string) => ({ name, severity, state: 'firing', node, summary, description: '', firedAt: '2026-01-01T00:00:00Z' })

test('a node whose live stats cannot be read is a notice, never a problem', () => {
  const items = buildAttention({ ...base, alerts: [A('NodeStatsUnreadable', 'info', 'bravo', "HyperProx can't read live stats from bravo")] } as any)
  const events = liveEvents(items)
  assert.equal(events.length, 0)
  const notices = liveNotices(items)
  assert.deepEqual(notices.map(n => [n.node, n.title]), [['bravo', "HyperProx can't read live stats from bravo"]])
  const h = clusterHealth({ nodesOnline: 2, nodesTotal: 2, quorate: true, cpuPct: 5, memPct: 30, storagePct: 50, events })
  assert.equal(h.level, 'good')
  assert.ok(!h.reasons.some(r => /problem/.test(r)))
})

test('a node Proxmox reports offline is still a problem', () => {
  const items = buildAttention({ ...base, nodes: [{ node: 'alpha', status: 'online' }, { node: 'bravo', status: 'offline' }], alerts: [A('NodeDown', 'critical', 'bravo', 'Node bravo is down')] } as any)
  const events = liveEvents(items)
  assert.ok(events.every(e => e.tone === 'bad'))
  const h = clusterHealth({ nodesOnline: 1, nodesTotal: 2, quorate: true, cpuPct: 5, memPct: 30, storagePct: 50, events })
  assert.equal(h.word, 'Needs you')
})

test('GPU chip says iGPU only when every GPU on the node is built in', () => {
  const k = gpuKinds([
    { node: 'alpha', gpus: [{ dedicated: false }] },
    { node: 'bravo', gpus: [{ dedicated: false }, { dedicated: true }] },
    { node: 'charlie', gpus: [] },
  ])
  assert.equal(k.get('alpha'), 'iGPU'); assert.equal(k.get('bravo'), 'GPU'); assert.equal(k.has('charlie'), false)
})

test('power chips are per node, say what they measure, and are hidden without a reading', () => {
  const c = powerChips([
    { node: 'alpha', total: 9.2, cpu: 9.2, gpu: null, source: 'rapl' },
    { node: 'bravo', total: 9.4, cpu: 9.4, gpu: null, source: 'intel-gpu-exporter' },
    { node: 'charlie', total: null, source: 'none' },
  ])
  assert.equal(c.alpha.watts, 9.2); assert.equal(c.bravo.watts, 9.4)
  assert.match(c.alpha.title, /CPU package power \(RAPL/)
  assert.match(c.bravo.title, /intel_gpu_top/)
  assert.equal(c.charlie, undefined)
})

test('a storage with no usable size is skipped, never a NaN% row', () => {
  const odd = [
    { node: 'alpha', storage: 'zero', type: 'dir', shared: 0, active: 1, enabled: 1, total: 0, used: 0 },
    { node: 'alpha', storage: 'negative', type: 'dir', shared: 0, active: 1, enabled: 1, total: -5, used: 1 },
    { node: 'alpha', storage: 'missing', type: 'dir', shared: 0, active: 1, enabled: 1, used: 1 },
    { node: 'alpha', storage: 'text', type: 'dir', shared: 0, active: 1, enabled: 1, total: 'n/a', used: 1 },
    { node: 'alpha', storage: 'infinite', type: 'dir', shared: 0, active: 1, enabled: 1, total: Infinity, used: 1 },
    { node: 'alpha', storage: 'badused', type: 'dir', shared: 0, active: 1, enabled: 1, total: 10 * GiB, used: NaN },
    { node: 'alpha', storage: 'empty', type: 'dir', shared: 0, active: 1, enabled: 1, total: 10 * GiB, used: 0 },
  ]
  const rows = storageRows(odd)
  assert.deepEqual(rows.map(r => r.name).sort(), ['badused', 'empty'])
  for (const r of rows) assert.ok(Number.isFinite(r.pct), `${r.name} has a real percentage`)
  assert.equal(rows.find(r => r.name === 'badused')!.pct, 0)
  assert.deepEqual(countedStorages(odd).map(c => c.s.storage).sort(), ['badused', 'empty'])
})
