// Guest list sorting: click cycle, stopped and missing values, IP order, backup order, remembered choice.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/guest-sort.test.tsx
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nextSort, sortGuests, ipNumber, loadSort, saveSort, type SortState } from '../components/guest-config/sort'
import type { GuestRow } from '../components/guest-config/types'

const g = (vmid: number, o: Partial<GuestRow> = {}): GuestRow => ({
  vmid, type: 'lxc', node: 'node-a', name: `g${vmid}`, status: 'running', template: false, lock: null, cpu: 0.1, maxcpu: 2, mem: 1e9, maxmem: 4e9, disk: 1e9, maxdisk: 8e9, uptime: 100,
  tags: [], ip: `10.0.0.${vmid}`, ha: { managed: false }, gpu: { vendors: [], via: [], toggle: 'none' }, vpn: { state: 'none' }, net: { in: 1, out: 1, histIn: [], histOut: [] }, ...o,
})
const ids = (rows: GuestRow[]) => rows.map(r => r.vmid)
const S = (key: SortState['key'], dir: SortState['dir']): SortState => ({ key, dir })

test('click cycle: metric columns desc, asc, off; text columns asc, desc, off', () => {
  let s = nextSort(null, 'cpu'); assert.deepEqual(s, S('cpu', 'desc'))
  s = nextSort(s, 'cpu'); assert.deepEqual(s, S('cpu', 'asc'))
  assert.equal(nextSort(s, 'cpu'), null)
  s = nextSort(null, 'node'); assert.deepEqual(s, S('node', 'asc'))
  s = nextSort(s, 'node'); assert.deepEqual(s, S('node', 'desc'))
  assert.equal(nextSort(s, 'node'), null)
  assert.deepEqual(nextSort(S('cpu', 'asc'), 'net'), S('net', 'desc'), 'a new column starts fresh')
})

test('CPU: highest first, stopped guests last in both directions', () => {
  const rows = [g(1, { cpu: 0.2 }), g(2, { status: 'stopped', cpu: 0 }), g(3, { cpu: 0.9 }), g(4, { cpu: 0.5 })]
  assert.deepEqual(ids(sortGuests(rows, S('cpu', 'desc'))), [3, 4, 1, 2])
  assert.deepEqual(ids(sortGuests(rows, S('cpu', 'asc'))), [1, 4, 3, 2])
})

test('RAM sorts by used amount, percent breaks a tie', () => {
  const rows = [g(1, { mem: 2e9, maxmem: 8e9 }), g(2, { mem: 2e9, maxmem: 2.5e9 }), g(3, { mem: 3e9 })]
  assert.deepEqual(ids(sortGuests(rows, S('ram', 'desc'))), [3, 2, 1])
})

test('NET: unmeasured guests go last whichever way', () => {
  const rows = [g(1, { net: null }), g(2, { net: { in: 5, out: 5, histIn: [], histOut: [] } }), g(3, { net: { in: 1, out: 0, histIn: [], histOut: [] } })]
  assert.deepEqual(ids(sortGuests(rows, S('net', 'desc'))), [2, 3, 1])
  assert.deepEqual(ids(sortGuests(rows, S('net', 'asc'))), [3, 2, 1])
})

test('Disk and uptime: no figure is last', () => {
  const rows = [g(1, { disk: 0 }), g(2, { disk: 5e9 }), g(3, { disk: 2e9 })]
  assert.deepEqual(ids(sortGuests(rows, S('disk', 'desc'))), [2, 3, 1])
  assert.deepEqual(ids(sortGuests(rows, S('disk', 'asc'))), [3, 2, 1])
})

test('IP in numeric order; dhcp and none last', () => {
  assert.equal(ipNumber('10.0.1.9')! < ipNumber('10.0.1.10')!, true); assert.equal(ipNumber('dhcp'), null)
  const rows = [g(1, { ip: '10.0.1.10' }), g(2, { ip: null }), g(3, { ip: '10.0.1.9' }), g(4, { ip: 'dhcp' })]
  assert.deepEqual(ids(sortGuests(rows, S('ip', 'asc'))), [3, 1, 2, 4])
  assert.deepEqual(ids(sortGuests(rows, S('ip', 'desc'))), [1, 3, 2, 4])
})

test('Guest A to Z ignores case; Tags and HA put the empty ones last', () => {
  const rows = [g(1, { name: 'beta' }), g(2, { name: 'Alpha' })]
  assert.deepEqual(ids(sortGuests(rows, S('guest', 'asc'))), [2, 1])
  const t = [g(1), g(2, { tags: ['web'] }), g(3, { tags: ['db'] })]
  assert.deepEqual(ids(sortGuests(t, S('tags', 'asc'))), [3, 2, 1])
  const h = [g(1), g(2, { ha: { managed: true, state: 'stopped' } }), g(3, { ha: { managed: true, state: 'started' } })]
  assert.deepEqual(ids(sortGuests(h, S('ha', 'asc'))), [3, 2, 1])
})

test('Backup ascending: never first, then oldest; guests with no backup data last', () => {
  const at: Record<number, number | null | undefined> = { 1: 300, 2: null, 3: 100, 4: undefined }
  const rows = [g(1), g(2), g(3), g(4)]
  assert.deepEqual(ids(sortGuests(rows, S('backup', 'asc'), r => at[r.vmid])), [2, 3, 1, 4])
  assert.deepEqual(ids(sortGuests(rows, S('backup', 'desc'), r => at[r.vmid])), [1, 3, 2, 4])
})

test('no sort leaves the rows as they are; the remembered choice survives bad storage', () => {
  const rows = [g(2), g(1)]; assert.equal(sortGuests(rows, null), rows)
  const store: Record<string, string> = {}
  ;(globalThis as any).localStorage = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v }, removeItem: (k: string) => { delete store[k] } }
  saveSort(S('net', 'desc')); assert.deepEqual(loadSort(), S('net', 'desc'))
  store['infra.sort'] = '{"key":"bogus","dir":"asc"}'; assert.equal(loadSort(), null)
  store['infra.sort'] = 'not json'; assert.equal(loadSort(), null)
  ;(globalThis as any).localStorage = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') }, removeItem() { throw new Error('denied') } }
  assert.equal(loadSort(), null); saveSort(S('cpu', 'asc'))
})
