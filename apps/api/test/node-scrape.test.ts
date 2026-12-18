import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { scrapeReason, orderAddresses, scrapeIssues, reconcileNodeAlerts, retargetNode, useAnsweringAddress, useAnsweringAddressAudited, readNodeLists, nodeDownClusters, proxmoxNodeName, STATS_ALERT, ScrapeRefusal } from '../src/lib/node-scrape'
import { storageFromResources } from '../src/lib/proxmox-client'

const NODES = [{ node: 'alpha', status: 'online' }, { node: 'bravo', status: 'online' }, { node: 'charlie', status: 'offline' }]
const alert = (name: string, node: string, description: string, severity = 'critical', extra: { cluster?: string; source?: string } = {}) => ({ name, severity, state: 'firing', node, summary: `Node ${node} is down`, description, firedAt: '2026-01-01T00:00:00Z', ...extra })

test('scrape errors are read as a reason', () => {
  assert.equal(scrapeReason('Get "http://10.20.0.12:9100/metrics": dial tcp 10.20.0.12:9100: connect: connection refused'), 'no-exporter')
  assert.equal(scrapeReason('Get "http://10.20.0.12:9100/metrics": context deadline exceeded'), 'timeout')
  assert.equal(scrapeReason('dial tcp 10.20.0.12:9100: connect: no route to host'), 'unreachable')
  assert.equal(scrapeReason(''), 'unknown')
})

test('addresses are tried LAN first, then the tailnet, then others; unusable ones are dropped', () => {
  assert.deepEqual(orderAddresses(['100.101.2.3', '203.0.113.9', '10.20.0.12/24', '127.0.0.1', '169.254.1.1', '10.20.0.12', null]),
    ['10.20.0.12', '100.101.2.3', '203.0.113.9'])
})

test('a scrape failure of a node Proxmox reports online is an issue; an offline node is not', () => {
  const targets = [
    { labels: { job: 'node', node: 'bravo', instance: '10.20.0.12:9100' }, health: 'down', lastError: 'context deadline exceeded', scrapeUrl: 'http://10.20.0.12:9100/metrics' },
    { labels: { job: 'node', node: 'alpha' }, health: 'up' },
    { labels: { job: 'node', node: 'charlie' }, health: 'down', lastError: 'no route to host' },
    { labels: { job: 'pve', node: 'bravo' }, health: 'down' },
  ]
  const issues = scrapeIssues(targets, NODES)
  assert.equal(issues.length, 1)
  assert.equal(issues[0].node, 'bravo')
  assert.equal(issues[0].address, '10.20.0.12')
  assert.equal(issues[0].reason, 'timeout')
  assert.deepEqual(issues[0].fixes, ['use-address', 'install-exporter'])
  const noExporter = scrapeIssues([{ ...targets[0], lastError: 'connection refused' }], NODES)
  assert.deepEqual(noExporter[0].fixes, ['install-exporter', 'use-address'])
})

test('NodeDown from a scrape alone becomes the softer notice; NodeDown Proxmox confirms stays', () => {
  const legacy = alert('NodeDown', 'bravo', 'node_exporter on 10.20.0.12:9100 has been unreachable for more than 1 minute.')
  const real = alert('NodeDown', 'charlie', 'Proxmox has reported charlie offline for more than 1 minute.')
  const stalePve = alert('NodeDown', 'alpha', 'Proxmox has reported alpha offline for more than 1 minute.')
  const out = reconcileNodeAlerts([legacy, real, stalePve, alert('DiskFull', 'alpha', 'x', 'warning')], { home: NODES })
  const by = Object.fromEntries(out.map(a => [`${a.name}:${a.node}`, a]))
  assert.equal(by[`${STATS_ALERT}:bravo`].severity, 'info')
  assert.equal(by[`${STATS_ALERT}:bravo`].summary, "HyperProx can't read live stats from bravo")
  assert.equal(by['NodeDown:charlie'].severity, 'critical')
  assert.equal(by[`${STATS_ALERT}:alpha`].severity, 'info', 'Proxmox says alpha is online')
  assert.ok(by['DiskFull:alpha'])
  assert.equal(out.filter(a => a.name === 'NodeDown').length, 1)
})

test('an existing install with the old scrape-only alert clears it even when Proxmox cannot be read', () => {
  const out = reconcileNodeAlerts([alert('NodeDown', 'bravo', 'node_exporter on y has been unreachable for more than 1 minute.')], { home: null })
  assert.equal(out[0].name, STATS_ALERT)
  // and a rule notice plus a softened old alert for the same node are one row
  const both = reconcileNodeAlerts([alert('NodeDown', 'bravo', 'node_exporter on y'), { ...alert(STATS_ALERT, 'bravo', 'z', 'info') }], { home: NODES })
  assert.equal(both.length, 1)
})

const REMOTE = 'c0123456789'
const SCRAPE_DOWN = (node: string) => `${node} has not answered for 2 minutes and no Proxmox status for it is available.`

test('a NodeDown from the scrape-only rule is never softened unless that cluster\'s own node list shows it online', () => {
  const down = alert('NodeDown', 'delta', SCRAPE_DOWN('delta'), 'critical', { cluster: 'home', source: 'scrape' })
  // Proxmox unreadable: stays critical (its description must not trip the old-rule check either).
  assert.equal(reconcileNodeAlerts([down], { home: null })[0].name, 'NodeDown')
  assert.equal(reconcileNodeAlerts([down], {})[0].severity, 'critical')
  // Proxmox reads, but does not name it online: stays.
  assert.equal(reconcileNodeAlerts([down], { home: [{ node: 'delta', status: 'offline' }] })[0].name, 'NodeDown')
  assert.equal(reconcileNodeAlerts([down], { home: [{ node: 'alpha', status: 'online' }] })[0].name, 'NodeDown')
  // HyperProx's own list says online: the notice.
  const soft = reconcileNodeAlerts([down], { home: [{ node: 'delta', status: 'online' }] })
  assert.deepEqual([soft[0].name, soft[0].severity], [STATS_ALERT, 'info'])
  // A new-rule alert whose text happens to name node_exporter is not the old rule.
  const named = alert('NodeDown', 'delta', 'node_exporter gone', 'critical', { cluster: 'home', source: 'scrape' })
  assert.equal(reconcileNodeAlerts([named], { home: null })[0].name, 'NodeDown')
})

test('only an alert\'s own cluster softens it: a remote by its list, never by home\'s', () => {
  const remoteDown = alert('NodeDown', `alpha@${REMOTE}`, SCRAPE_DOWN(`alpha@${REMOTE}`), 'critical', { cluster: REMOTE, source: 'scrape' })
  const homeDown = alert('NodeDown', 'alpha', 'Proxmox has reported alpha offline for more than 1 minute.', 'critical', { cluster: 'home', source: 'proxmox' })
  // Home says alpha is online; the remote's alpha is another machine, and the remote's list cannot be read.
  let out = reconcileNodeAlerts([remoteDown, homeDown], { home: [{ node: 'alpha', status: 'online' }], [REMOTE]: null })
  assert.deepEqual(out.map(a => [a.cluster, a.name]), [[REMOTE, 'NodeDown'], ['home', STATS_ALERT]])
  // The remote's own list says its alpha is online: softened; home's list, unread, softens nothing there.
  out = reconcileNodeAlerts([remoteDown, homeDown], { home: null, [REMOTE]: [{ node: 'alpha', status: 'online' }] })
  assert.deepEqual(out.map(a => [a.cluster, a.name, a.severity]), [[REMOTE, STATS_ALERT, 'info'], ['home', 'NodeDown', 'critical']])
  // The old scrape-only text softens on home only, never for a remote whose list is unread.
  const oldRemote = alert('NodeDown', `bravo@${REMOTE}`, 'node_exporter on y has been unreachable for more than 1 minute.', 'critical', { cluster: REMOTE })
  assert.equal(reconcileNodeAlerts([oldRemote], { [REMOTE]: null })[0].name, 'NodeDown')
  // One notice per (cluster, node), not per node name.
  const twin = reconcileNodeAlerts([alert(STATS_ALERT, 'alpha', 'z', 'info', { cluster: 'home' }), alert(STATS_ALERT, 'alpha', 'z', 'info', { cluster: REMOTE })], {})
  assert.equal(twin.length, 2)
})

test('node lists are read per cluster; one that fails is null, and only NodeDown clusters are read', async () => {
  assert.equal(proxmoxNodeName(`alpha@${REMOTE}`, REMOTE), 'alpha')
  assert.equal(proxmoxNodeName('alpha@x', 'home'), 'alpha@x')
  const alerts = [alert('NodeDown', 'a', 'x', 'critical', { cluster: 'home' }), alert('NodeDown', 'b', 'x', 'critical', { cluster: REMOTE }), alert('DiskFull', 'c', 'x', 'warning', { cluster: 'other' })]
  assert.deepEqual(nodeDownClusters(alerts).sort(), [REMOTE, 'home'].sort())
  const lists = await readNodeLists(['home', REMOTE], async c => { if (c === REMOTE) throw new Error('not answering'); return [{ node: 'a', status: 'online' }] })
  assert.deepEqual(lists, { home: [{ node: 'a', status: 'online' }], [REMOTE]: null })
})

test('use-address: audited before the write and after, and one at a time', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-scrape-'))
  try {
    const file = path.join(dir, 'nodes.json')
    fs.writeFileSync(file, JSON.stringify([{ targets: ['10.20.0.99:9100'], labels: { node: 'bravo' } }]))
    const log: string[] = []
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const deps = {
      dir, addresses: async () => ['10.20.0.12'],
      answers: async () => { await gate; return true },
      reload: async () => { log.push('reload') },
    }
    const audit = async (action: string, d: Record<string, unknown>) => {
      log.push(`${action}:${d.ok ?? ''}:${JSON.parse(fs.readFileSync(file, 'utf8'))[0].targets[0]}`)
    }
    const first = useAnsweringAddressAudited('bravo', deps, audit, 'admin@example.test')
    await assert.rejects(useAnsweringAddressAudited('bravo', deps, audit), (e: any) => e instanceof ScrapeRefusal && e.status === 409)
    release()
    const r = await first
    assert.equal(r.address, '10.20.0.12')
    assert.deepEqual(log, ['monitoring.node_address.attempt::10.20.0.99:9100', 'reload', 'monitoring.node_address.result:true:10.20.0.12:9100'],
      'the attempt is on record before the file changes')
    // A failure is recorded as one, and the lock is free again afterwards.
    log.length = 0
    await assert.rejects(useAnsweringAddressAudited('bravo', { ...deps, answers: async () => false }, audit), /answers on port 9100/)
    assert.deepEqual(log.map(l => l.split(':').slice(0, 2).join(':')), ['monitoring.node_address.attempt:', 'monitoring.node_address.result:false'])
    // An attempt that cannot be recorded changes nothing.
    await assert.rejects(useAnsweringAddressAudited('bravo', { ...deps, addresses: async () => ['10.20.0.13'], answers: async () => true }, async () => { throw new Error('audit down') }), /audit down/)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].targets[0], '10.20.0.12:9100')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('retargeting changes only that node\'s entry', () => {
  const before = [{ targets: ['10.20.0.11:9100'], labels: { node: 'alpha' } }, { targets: ['192.0.2.1:9100'], labels: { node: 'bravo', extra: 'k' } }]
  const after = retargetNode(before, 'bravo', '100.101.2.3')
  assert.deepEqual(after[0], before[0])
  assert.deepEqual(after[1], { targets: ['100.101.2.3:9100'], labels: { node: 'bravo', extra: 'k' } })
  assert.equal(retargetNode(before, 'delta', '10.20.0.14').length, 3)
})

test('use-address picks the first answering address in order, and refuses when none answers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-scrape-'))
  try {
    fs.writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify([{ targets: ['10.20.0.99:9100'], labels: { node: 'bravo' } }]))
    const asked: string[] = []
    let reloaded = 0
    const r = await useAnsweringAddress('bravo', {
      dir, addresses: async () => ['100.101.2.3', '10.20.0.12'],
      answers: async a => { asked.push(a); return a === '100.101.2.3' },
      reload: async () => { reloaded++ },
    })
    assert.equal(r.address, '100.101.2.3')
    assert.deepEqual(asked, ['10.20.0.12', '10.20.0.99', '100.101.2.3'], 'LAN addresses first, then the tailnet')
    assert.equal(reloaded, 1)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'nodes.json'), 'utf8'))[0].targets, ['100.101.2.3:9100'])
    await assert.rejects(useAnsweringAddress('bravo', { dir, addresses: async () => ['10.20.0.12'], answers: async () => false, reload: async () => {} }), /answers on port 9100/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('storage from the cluster resource list fills a node whose own list did not come back', () => {
  const rows = [
    { type: 'storage', node: 'bravo', storage: 'local', plugintype: 'dir', disk: 5e9, maxdisk: 20e9, status: 'available', shared: 0 },
    { type: 'storage', node: 'bravo', storage: 'backups', plugintype: 'pbs', disk: 1e9, maxdisk: 100e9, status: 'available', shared: 1 },
    { type: 'storage', node: 'alpha', storage: 'local', plugintype: 'dir', disk: 1, maxdisk: 2, status: 'available', shared: 0 },
    { type: 'storage', node: 'bravo', storage: 'gone', plugintype: 'nfs', disk: 0, maxdisk: 0, status: 'unknown', shared: 1 },
  ]
  const out = storageFromResources(rows, ['bravo'])
  assert.deepEqual(out.map(s => s.storage), ['local', 'backups', 'gone'])
  assert.equal(out[0].total, 20e9); assert.equal(out[0].used, 5e9); assert.equal((out[0] as any).active, 1)
  assert.equal((out[2] as any).active, 0)
})
