// The dashboard's at-a-glance logic and the bell's merged list (lib/dashboard-glance.ts, lib/bell-items.ts).
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { storageRows, levelOf, clusterHealth, liveEvents, ageWords } from '../lib/dashboard-glance'
import { mergeBellItems, bellSummary, clusterAttentionLink, withoutAcceptedCephAlert } from '../lib/bell-items'
import { mergeAlerts } from '../lib/shell-alerts'
import { buildAttention } from '../components/dashboard/attention'
import { attentionInputOf, type FastData, type SlowData } from '../components/dashboard/GlanceView'

const GiB = 1024 ** 3
const st = (storage: string, node: string, used: number, total: number, extra: object = {}) => ({ storage, node, used: used * GiB, total: total * GiB, shared: 0, active: 1, enabled: 1, type: 'dir', ...extra })

test('storage: empty and 0% storages are listed too (a fresh cluster shows its storages), the fullest comes first', () => {
  const rows = storageRows([st('a', 'n1', 50, 100, { shared: 1 }), st('local-lvm', 'n1', 0, 100), st('b', 'n1', 90, 100, { shared: 1 }), st('tiny', 'n1', 0.1, 1000)])
  assert.deepEqual(rows.map(r => [r.name, r.pct]), [['b', 90], ['a', 50], ['local-lvm', 0], ['tiny', 0]])
})

test('storage: a node-local storage on five nodes is one row, the fullest node', () => {
  const rows = storageRows(['n1', 'n2', 'n3', 'n4', 'n5'].map((n, i) => st('local', n, 10 + i * 10, 100)))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].pct, 50)
  assert.match(rows[0].note ?? '', /fullest of 5 nodes/)
})

test('storage: a shared storage listed by every node counts once, and two names for one network device count once', () => {
  const shared = ['n1', 'n2', 'n3'].map(n => st('ceph', n, 40, 100, { shared: 1, type: 'rbd' }))
  const twins = [st('pbs-backup', 'n1', 20, 100, { shared: 1, type: 'pbs' }), st('QNAP', 'n1', 20, 100, { shared: 1, type: 'cifs' })]
  const rows = storageRows([...shared, ...twins])
  assert.deepEqual(rows.map(r => r.name).sort(), ['ceph', 'pbs-backup'])
  assert.equal(storageRows(null).length, 0)
  assert.equal(storageRows([st('x', 'n', 5, 100, { active: 0 })]).length, 0)
})

test('thresholds: teal, amber from 80, red from 90', () => {
  assert.deepEqual([0, 79, 80, 89, 90, 100].map(levelOf), ['good', 'good', 'warn', 'warn', 'bad', 'bad'])
})

test('health: offline node or no quorum is bad, busy or filling is a warning, otherwise healthy', () => {
  const ok = { nodesOnline: 5, nodesTotal: 5, quorate: true, cpuPct: 20, memPct: 40, storagePct: 50, events: [] }
  assert.equal(clusterHealth(ok).level, 'good')
  assert.equal(clusterHealth({ ...ok, nodesOnline: 4 }).level, 'bad')
  assert.equal(clusterHealth({ ...ok, quorate: false }).level, 'bad')
  assert.equal(clusterHealth({ ...ok, storagePct: 85 }).level, 'warn')
  assert.equal(clusterHealth({ ...ok, storagePct: 91 }).level, 'bad')
  assert.equal(clusterHealth({ ...ok, events: [{ tone: 'warn' }] }).level, 'warn')
  assert.equal(clusterHealth({ ...ok, events: [{ tone: 'warn' }, { tone: 'bad' }] }).level, 'bad')
  assert.ok(clusterHealth({ ...ok, nodesOnline: 4 }).reasons.includes('1 node offline'))
})

const attn = (accepted: Record<string, { by: string }>) => buildAttention({
  nodes: [{ node: 'n1', status: 'online' }], quorate: true, storagePct: 50, ha: [], unreachable: [], accepted,
  ceph: { status: 'HEALTH_WARN', checks: { POOL_NO_REDUNDANCY: { summary: { message: 'one pool has no replicas' } }, OSD_SLOW: { summary: { message: 'slow ops' } } } },
  alerts: [{ name: 'CephPoolHighUsage', severity: 'warning', state: 'firing', node: 'n2', summary: 'CEPH pool 13 is 82.1% full', firedAt: '2026-12-14T04:00:00Z' }],
})

test('what is happening: an accepted warning is not listed, and an alert carries its start time', () => {
  const ev = liveEvents(attn({ POOL_NO_REDUNDANCY: { by: 'someone' } }))
  assert.deepEqual(ev.map(e => e.title).sort(), ['CEPH pool 13 is 82.1% full', 'Ceph: slow ops'])
  assert.equal(ev.find(e => e.title.startsWith('CEPH'))!.at, Date.parse('2026-12-14T04:00:00Z'))
  assert.equal(liveEvents(attn({ POOL_NO_REDUNDANCY: { by: 'x' }, OSD_SLOW: { by: 'x' } })).length, 1)
  assert.equal(liveEvents([]).length, 0)
})

test('ages are in words, and no start time means now', () => {
  const t = 1_000_000_000_000
  assert.equal(ageWords(null, t), 'now')
  assert.equal(ageWords(t - 20_000, t), 'just now')
  assert.equal(ageWords(t - 5 * 60_000, t), '5 min ago')
  assert.equal(ageWords(t - 3 * 3600_000, t), '3 h ago')
  assert.equal(ageWords(t - 2 * 86_400_000, t), '2 d ago')
})

const A = (name: string, severity: string, extra: object = {}) => ({ name, severity, state: 'firing', node: null, summary: `${name} summary`, firedAt: '2026-12-14T00:00:00Z', ...extra })

test('bell: security updates, plug-in problems and alerts all appear, worst first, each with a link', () => {
  const items = mergeBellItems({
    alerts: [A('DiskFull', 'warning', { node: 'n1' }), A('NodeDown', 'critical', { node: 'n2' }), A('Pending', 'critical', { state: 'pending' })],
    attention: [{ clusterId: 'home', clusterName: 'Home', kind: 'home', severity: 'warn', title: 'Security updates on 10 machines', detail: '200 packages' },
      { clusterId: 'c1', clusterName: 'Away', kind: 'remote', severity: 'warn', title: 'Security updates on 2 machines', detail: '36 packages' }],
    plugins: [{ id: 'pbs', name: 'PBS', tone: 'bad', headline: '5 guests not backed up', hasDetail: true }, { id: 'plex', name: 'Plex', tone: 'good', headline: 'ok' }, { id: 'qnap', name: 'QNAP', error: 'down' }, { id: 'k3s', name: 'k3s', off: true }],
    multi: true,
  })
  assert.equal(items.length, 6)
  assert.equal(items[0].tone, 'crit')
  assert.ok(items.every(i => i.href.startsWith('/') && i.hrefLabel))
  assert.ok(items.some(i => i.title === 'Security updates on 2 machines (Away)' && i.href === '/clusters/c1/updates'))
  assert.ok(items.some(i => i.title === 'Security updates on 10 machines (Home)' && i.href === '/updates'))
  assert.ok(items.some(i => i.title === 'PBS: 5 guests not backed up' && i.href === '/plugins/pbs'))
  assert.ok(items.some(i => i.title === 'QNAP is not reachable'))
  assert.ok(!items.some(i => /Plex|k3s|Pending/.test(i.title)))
  assert.equal(bellSummary(items).count, 6)
  assert.equal(bellSummary(items).tone, 'crit')
})

test('bell: an accepted Ceph warning is in neither the list nor the count, and no email address leaks into any line', () => {
  const ceph = { health: { status: 'HEALTH_WARN', checks: { POOL_NO_REDUNDANCY: { severity: 'HEALTH_WARN', summary: { message: 'no replicas' } }, OSD_SLOW: { severity: 'HEALTH_WARN', summary: { message: 'slow' } } } } }
  const alerts = mergeAlerts([A('CephHealthWarning', 'warning')], [], ceph, { POOL_NO_REDUNDANCY: { by: 'owner@example.com' } }) as any[]
  const items = mergeBellItems({ alerts, attention: [], plugins: [] })
  assert.deepEqual(items.map(i => i.title), ['Ceph: OSD_SLOW'])
  assert.ok(!JSON.stringify(items).includes('example.com'))
  assert.equal(bellSummary(items).count, 1)
})

test('bell: nothing read is not "nothing needs attention"', () => {
  assert.equal(bellSummary(null).count, 0)
  assert.equal(bellSummary(null).label, 'Needs attention')
  assert.equal(bellSummary([]).label, 'Needs attention: nothing')
})

test('bell: where each all-clusters line goes', () => {
  assert.deepEqual(clusterAttentionLink({ clusterId: 'c1', kind: 'remote', title: 'Not answering' }), { href: '/clusters/c1', hrefLabel: 'Open the cluster' })
  assert.equal(clusterAttentionLink({ clusterId: 'home', kind: 'home', title: 'The last backup did not finish cleanly' }).href, '/backups')
  assert.equal(clusterAttentionLink({ clusterId: 'home', kind: 'home', title: 'Updates available on 3 machines' }).href, '/updates')
})

test('bell: Prometheus\'s whole-cluster Ceph alert goes too when every Ceph check was accepted, and stays when one is not', () => {
  const ceph = { health: { status: 'HEALTH_WARN', checks: { A: {}, B: {} } } }
  const prom = [A('CephHealthWarning', 'warning'), A('NodeDown', 'critical')]
  assert.deepEqual(withoutAcceptedCephAlert(prom, ceph, { A: {}, B: {} })!.map(a => a.name), ['NodeDown'])
  assert.equal(withoutAcceptedCephAlert(prom, ceph, { A: {} })!.length, 2)
  assert.equal(withoutAcceptedCephAlert(null, ceph, {}), null)
})

test('the verdict says which storage is filling up', () => {
  const base = { nodesOnline: 5, nodesTotal: 5, quorate: true, cpuPct: 20, memPct: 40, storagePct: 82, events: [{ tone: 'warn' as const }] }
  assert.deepEqual(clusterHealth({ ...base, fullest: { name: 'media-hdd', pct: 82 } }).reasons, ['media-hdd 82% full', '1 warning'])
  assert.deepEqual(clusterHealth(base).reasons, ['storage filling up', '1 warning'])
})

test('an accepted storage does not raise the verdict, and is counted as accepted', async () => {
  const { storageCode, isAcceptedFullAlert } = await import('../lib/storage-accept')
  const { buildAttention } = await import('../components/dashboard/attention')
  assert.equal(storageCode('media-hdd'), 'STORAGE_FULL_MEDIA_HDD')
  const base = { nodesOnline: 5, nodesTotal: 5, quorate: true, cpuPct: 20, memPct: 40, storagePct: 82, events: [] as Array<{ tone: 'warn' | 'bad' }> }
  const open = clusterHealth({ ...base, storages: [{ name: 'media-hdd', pct: 82 }, { name: 'local', pct: 40 }] })
  assert.equal(open.level, 'warn'); assert.deepEqual(open.reasons, ['media-hdd 82% full'])
  const done = clusterHealth({ ...base, storages: [{ name: 'media-hdd', pct: 82, accepted: true }, { name: 'local', pct: 40 }] })
  assert.equal(done.level, 'good'); assert.equal(done.word, 'Healthy'); assert.equal(done.accepted, 1); assert.deepEqual(done.reasons, [])
  // another full storage still counts
  assert.equal(clusterHealth({ ...base, storages: [{ name: 'media-hdd', pct: 82, accepted: true }, { name: 'tank', pct: 91 }] }).level, 'bad')
  // the pool alert and the 85% rule are both silenced for the accepted storage only
  const acc = { STORAGE_FULL_MEDIA_HDD: { by: 'owner' } }
  const alert = { name: 'CephPoolHighUsage', severity: 'warning', state: 'firing', summary: 'media-hdd is 86% full' }
  assert.equal(isAcceptedFullAlert(alert, acc), true)
  assert.equal(isAcceptedFullAlert({ ...alert, summary: 'tank is 86% full' }, acc), false)
  const input = { nodes: [], quorate: true, ceph: null, storagePct: 86, ha: [], unreachable: [], alerts: [alert], storages: [{ name: 'media-hdd', pct: 86 }] }
  assert.equal(buildAttention(input).length, 2)
  assert.equal(buildAttention({ ...input, accepted: acc }).length, 0)
  assert.equal(storageRows([{ storage: 'media-hdd', node: 'n', total: 100, used: 82, active: 1, enabled: 1, shared: 1, type: 'cephfs' }], acc)[0].accepted, true)
})

test('every warning row can be accepted by its own code, and an accepted one leaves the list but is counted', async () => {
  const { alertCode, isAcceptedAlert } = await import('../lib/storage-accept')
  const { buildAttention } = await import('../components/dashboard/attention')
  assert.equal(alertCode('NodeHighCPU'), 'ALERT_NODE_HIGH_CPU')
  assert.equal(alertCode('CephHealthWarning'), 'ALERT_CEPH_HEALTH_WARNING')
  const ceph = { status: 'HEALTH_WARN', checks: { BLUESTORE_SLOW_OP_ALERT: { summary: { message: 'slow ops' } }, POOL_NO_REDUNDANCY: { summary: { message: 'no replicas' } } } }
  const cpu = { name: 'NodeHighCPU', severity: 'warning', state: 'firing', node: 'n1', summary: 'High CPU on n1' }
  const input = { nodes: [], quorate: true, ceph, storagePct: null, ha: [], unreachable: [], alerts: [cpu] }
  const all = buildAttention(input)
  const rows = liveEvents(all)
  assert.deepEqual(rows.map(r => r.code).sort(), ['ALERT_NODE_HIGH_CPU', 'BLUESTORE_SLOW_OP_ALERT', 'POOL_NO_REDUNDANCY'])
  const acc = { ALERT_NODE_HIGH_CPU: { by: 'o' }, BLUESTORE_SLOW_OP_ALERT: { by: 'o' }, POOL_NO_REDUNDANCY: { by: 'o' } }
  const after = buildAttention({ ...input, accepted: acc })
  assert.equal(liveEvents(after).length, 0)
  assert.equal(after.filter(x => x.accepted).length, 3)
  assert.equal(clusterHealth({ nodesOnline: 1, nodesTotal: 1, quorate: true, cpuPct: 10, memPct: 10, storagePct: null, events: liveEvents(after) }).level, 'good')
  assert.equal(isAcceptedAlert(cpu, acc), true)
  assert.equal(isAcceptedAlert(cpu, {}), false)
})

test('a Grafana that is still starting is not a problem; one that does not answer is', () => {
  const of = (state: 'starting' | 'unreachable') => attentionInputOf({ nodes: [{ node: 'n1', status: 'online' }], vms: [], storage: [] } as unknown as FastData,
    { ceph: null, osds: [], ha: [], services: { npm: { connected: false, state: 'not-configured' }, grafana: { connected: false, state } } } as SlowData, [])
  assert.deepEqual(of('starting').unreachable, [])
  assert.deepEqual(of('unreachable').unreachable.map(s => s.name), ['Grafana'])
})
