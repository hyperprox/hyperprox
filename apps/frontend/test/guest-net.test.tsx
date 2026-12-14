// The NET column on the guest list: wording, stopped guests, busiest-first order, the sortable header and the chart path.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/guest-net.test.tsx
import { test } from 'node:test'
import assert from 'node:assert/strict'
import "./css-stub"
import { renderToStaticMarkup } from 'react-dom/server'
import { formatRate, byBusiest, netTotal } from '../components/guest-config/net'
import { GuestTable, NetCell } from '../components/guest-config/GuestList'
import { seriesPath } from '../components/guest-config/NetChart'
import type { GuestRow } from '../components/guest-config/types'

const hist = (v: number) => Array.from({ length: 30 }, (_, i) => (i % 3 ? v : 0))
const g = (vmid: number, status: string, net: GuestRow['net']): GuestRow => ({
  vmid, type: 'lxc', node: 'node-a', name: `guest-${vmid}`, status, template: false, lock: null, cpu: 0.1, maxcpu: 2, mem: 1e9, maxmem: 2e9, disk: 1e9, maxdisk: 8e9, uptime: status === 'running' ? 5000 : 0,
  tags: [], ip: null, ha: { managed: false }, gpu: { vendors: [], via: [], toggle: 'none' }, vpn: { state: 'not-available' }, net,
})
const busy = g(201, 'running', { in: 1_200_000, out: 80_000, histIn: hist(1e6), histOut: hist(8e4) })
const quiet = g(202, 'running', { in: 1200, out: 300, histIn: hist(1200), histOut: hist(300) })
const off = g(203, 'stopped', null)

test('rates read in decimal units', () => {
  assert.equal(formatRate(1_200_000), '1.2 MB/s'); assert.equal(formatRate(80_000), '80 KB/s'); assert.equal(formatRate(0), '0 B/s'); assert.equal(formatRate(950), '950 B/s'); assert.equal(formatRate(250_000_000), '250 MB/s')
})

test('the cell shows in and out with a sparkline; a stopped guest shows a dash', () => {
  const html = renderToStaticMarkup(<NetCell row={busy} />)
  assert.match(html, /↓<\/span> 1\.2 MB\/s/); assert.match(html, /↑<\/span> 80 KB\/s/); assert.match(html, /net-spark/)
  const none = renderToStaticMarkup(<NetCell row={off} />)
  assert.match(none, />—</); assert.doesNotMatch(none, /net-spark/)
  assert.match(renderToStaticMarkup(<NetCell row={g(204, 'running', { in: null, out: null, histIn: [], histOut: [] })} />), />—</, 'not measured yet')
})

test('busiest first; stopped and unmeasured guests come last in ID order', () => {
  assert.equal(netTotal(off), -1)
  assert.deepEqual(byBusiest([off, quiet, busy]).map(r => r.vmid), [201, 202, 203])
})

test('the table has a NET header between Disk and Uptime, and the header sorts', () => {
  const props = { rows: [busy, off], canOperate: false, canAdmin: false, onOpen() {}, onPower() {}, onRefresh() {} }
  const html = renderToStaticMarkup(<GuestTable {...props} sort={{ key: 'net', dir: 'desc' }} onSort={() => {}} />)
  assert.match(html, /Disk[^>]*>.*?<\/th><th aria-sort="descending"><button[^>]*>Net ▼<\/button><\/th><th aria-sort="none"><button[^>]*>Uptime/)
  assert.match(renderToStaticMarkup(<GuestTable {...props} />), /<th aria-sort="none">Net<\/th>/)
})

test('the chart path scales to the peak and is empty for one point', () => {
  const d = seriesPath([0, 50, 100], 100, 600, 90)
  assert.match(d, /^M0\.0,89\.0 L300\.0,/); assert.ok(d.endsWith('L600.0,1.0'))
  assert.equal(seriesPath([5], 10, 600, 90), '')
})
