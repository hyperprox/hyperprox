import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { scrapeReason, orderAddresses, scrapeIssues, reconcileNodeAlerts, retargetNode, useAnsweringAddress, STATS_ALERT } from '../src/lib/node-scrape'
import { storageFromResources } from '../src/lib/proxmox-client'

const NODES = [{ node: 'alpha', status: 'online' }, { node: 'bravo', status: 'online' }, { node: 'charlie', status: 'offline' }]
const alert = (name: string, node: string, description: string, severity = 'critical') => ({ name, severity, state: 'firing', node, summary: `Node ${node} is down`, description, firedAt: '2026-01-01T00:00:00Z' })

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
  const out = reconcileNodeAlerts([legacy, real, stalePve, alert('DiskFull', 'alpha', 'x', 'warning')], NODES)
  const by = Object.fromEntries(out.map(a => [`${a.name}:${a.node}`, a]))
  assert.equal(by[`${STATS_ALERT}:bravo`].severity, 'info')
  assert.equal(by[`${STATS_ALERT}:bravo`].summary, "HyperProx can't read live stats from bravo")
  assert.equal(by['NodeDown:charlie'].severity, 'critical')
  assert.equal(by[`${STATS_ALERT}:alpha`].severity, 'info', 'Proxmox says alpha is online')
  assert.ok(by['DiskFull:alpha'])
  assert.equal(out.filter(a => a.name === 'NodeDown').length, 1)
})

test('an existing install with the old scrape-only alert clears it even when Proxmox cannot be read', () => {
  const out = reconcileNodeAlerts([alert('NodeDown', 'bravo', 'node_exporter on y has been unreachable for more than 1 minute.')], null)
  assert.equal(out[0].name, STATS_ALERT)
  // and a rule notice plus a softened old alert for the same node are one row
  const both = reconcileNodeAlerts([alert('NodeDown', 'bravo', 'node_exporter on y'), { ...alert(STATS_ALERT, 'bravo', 'z', 'info') }], NODES)
  assert.equal(both.length, 1)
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
