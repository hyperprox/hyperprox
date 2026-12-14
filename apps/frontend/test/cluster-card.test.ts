// What a cluster's card says (lib/cluster-card.ts): the ring, the gauges, the counts and the one "needs you" line.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cardSummary, cardHref, orderedPanels } from '../lib/cluster-card'
import type { ClusterPanel } from '../lib/clusters'

const panel = (o: Partial<ClusterPanel> = {}): ClusterPanel => ({
  id: 'c0123456789', name: 'Lab', kind: 'remote', reachable: true, latencyMs: 12, nodes: { online: 3, total: 3 }, quorum: 'ok',
  guests: { running: 9, total: 12 }, cpuPct: 20, memPct: 40, storagePct: 50, gpus: [], gpuNote: null, lastBackup: null, attention: [], monitoring: true, ...o,
})
const attn = (severity: 'warn' | 'crit' | 'info', title: string) => ({ clusterId: 'x', clusterName: 'Lab', kind: 'remote' as const, severity, title, detail: '' })

test('a quiet cluster is healthy and needs nothing', () => {
  const s = cardSummary(panel())
  assert.equal(s.level, 'good'); assert.equal(s.word, 'Healthy'); assert.equal(s.needsAction, false)
  assert.equal(s.needsYou, 'Nothing needs you.')
  assert.equal(s.nodesLine, '3 of 3 nodes online'); assert.equal(s.guestsLine, '9 guests running')
  assert.deepEqual(s.gauges.map(g => [g.label, g.pct]), [['CPU', 20], ['Memory', 40], ['Storage', 50]])
})

test('the gauges use the dashboard scale: amber from 80, red from 90, unread stays blank', () => {
  const s = cardSummary(panel({ cpuPct: 85, memPct: 95, storagePct: null }))
  assert.deepEqual(s.gauges.map(g => g.level), ['warn', 'bad', 'good'])
  assert.equal(s.gauges[2].pct, null)
  assert.equal(cardSummary(panel({ cpuPct: 150 })).gauges[0].pct, 100)
})

test('an unreachable cluster says so, in words, and does not invent counts', () => {
  const s = cardSummary(panel({ reachable: false, error: 'Not answering right now.', nodes: { online: 0, total: 0 } }))
  assert.equal(s.level, 'bad'); assert.equal(s.needsAction, true)
  assert.match(s.needsYou, /Not answering/); assert.equal(s.nodesLine, 'nodes unknown')
})

test('the most serious item leads, and the rest are counted', () => {
  const s = cardSummary(panel({ attention: [attn('warn', 'Backup is late'), attn('crit', 'Node lab2 is down'), attn('warn', 'Disk is filling')] }))
  assert.equal(s.needsYou, 'Node lab2 is down and 2 other items')
  assert.equal(s.level, 'bad'); assert.equal(s.needsAction, true)
  assert.equal(cardSummary(panel({ attention: [attn('warn', 'Backup is late'), attn('warn', 'Disk is filling')] })).needsYou, 'Backup is late and 1 other item')
  assert.equal(cardSummary(panel({ attention: [attn('info', 'FYI')] })).needsAction, false)
})

test('with no listed item, the health reason or waiting security updates speak', () => {
  assert.equal(cardSummary(panel({ nodes: { online: 2, total: 3 } })).needsYou, '1 node offline')
  assert.equal(cardSummary(panel({ quorum: 'lost' })).level, 'bad')
  const u = cardSummary(panel({ updates: { available: 2, packages: 10, security: 3, checkedAt: new Date().toISOString(), result: 'ok' } }))
  assert.equal(u.needsYou, '3 security updates waiting')
  assert.equal(cardSummary(panel({ updates: { available: 1, packages: 1, security: 1, checkedAt: '', result: 'ok' } })).needsYou, '1 security update waiting')
})

test('home opens its dashboard, a remote opens its own; home is drawn first', () => {
  assert.equal(cardHref({ id: 'home', kind: 'home' }), '/dashboard')
  assert.equal(cardHref({ id: 'c0123456789', kind: 'remote' }), '/clusters/c0123456789')
  assert.deepEqual(orderedPanels([{ kind: 'remote', n: 1 }, { kind: 'home', n: 2 }, { kind: 'remote', n: 3 }]).map(p => p.n), [2, 1, 3])
})

test('an unreachable cluster does not say "Not answering" twice', () => {
  assert.equal(cardSummary(panel({ reachable: false, error: 'Not answering right now.' })).needsYou, 'Not answering right now.')
  assert.equal(cardSummary(panel({ reachable: false, error: 'Its certificate changed.' })).needsYou, 'Not answering: Its certificate changed.')
})
