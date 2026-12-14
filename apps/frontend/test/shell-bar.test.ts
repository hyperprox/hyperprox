// The top bar's other pure parts: the alerts bell's count and tone (lib/shell-alerts.ts, fed by
// /api/prometheus/alerts) and which plug-ins the menu and the palette list (lib/menu-plugins-pure.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { alertSummary, type BellAlert } from '../lib/shell-alerts'
import { menuPlugins } from '../lib/menu-plugins-pure'

// The same fields the API's /api/prometheus/alerts route sends (name, severity, state, node, summary, firedAt).
const A = (name: string, severity: string, state = 'firing', firedAt = '2026-01-01T00:00:00Z', node: string | null = null): BellAlert => ({ name, severity, state, node, summary: `${name} summary`, firedAt })

test('the bell counts only firing alerts and takes the worst tone', () => {
  const s = alertSummary([A('DiskFull', 'warning'), A('NodeDown', 'critical'), A('Pending', 'critical', 'pending')])
  assert.equal(s.count, 2)
  assert.equal(s.tone, 'crit')
  assert.equal(s.label, 'Alerts: 2 firing')
  assert.equal(alertSummary([A('x', 'warning')]).tone, 'warn')
  assert.equal(alertSummary([A('x', 'info')]).tone, 'info')
})

test('nothing firing, and alerts that could not be read, are told apart', () => {
  const none = alertSummary([])
  assert.deepEqual([none.count, none.tone, none.label], [0, 'none', 'Alerts: none firing'])
  assert.equal(alertSummary(null).label, 'Alerts')
  assert.equal(alertSummary(undefined).count, 0)
})

test('the dropdown lists the newest first, up to the limit', () => {
  const s = alertSummary([A('old', 'warning', 'firing', '2026-01-01T00:00:00Z'), A('new', 'warning', 'firing', '2026-03-01T00:00:00Z'), A('mid', 'warning', 'firing', '2026-02-01T00:00:00Z')], 2)
  assert.deepEqual(s.recent.map(a => a.name), ['new', 'mid'])
})

test('built-in plug-ins come first by name, then local ones; only set-up ones are in the menu', () => {
  const list = menuPlugins(
    [{ id: 'zeta', name: 'Zeta', configured: true }, { id: 'alpha', name: 'Alpha', configured: false }, { id: '', name: 'broken' }, { id: 'beta', name: '' }],
    [{ id: 'mine', name: 'Mine' }],
  )
  assert.deepEqual(list.map(p => [p.label, p.href, p.inMenu, p.local]), [
    ['Alpha', '/plugins/alpha', false, false],
    ['beta', '/plugins/beta', true, false],
    ['Zeta', '/plugins/zeta', true, false],
    ['Mine', '/plugins/local/mine', true, true],
  ])
})
