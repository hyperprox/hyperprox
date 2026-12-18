// The Deck's remote desktop: which MeshCentral machine a host is, and the desktop protocol messages the pane sends
// and reads. Invented names and 10.20.0.x only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { BUTTON, DCMD, DesktopStream, compressionMsg, keyMsg, matchDesktop, mouseMsg, nameKey, screenPoint, unicodeMsg, type MeshDevice } from '../lib/deck/desktop'

const dev = (id: string, name: string, extra: Partial<MeshDevice> = {}): MeshDevice => ({ id: `node//${id}AbCdEfGh1234`, name, os: 'Windows 11', osFamily: 'windows', online: true, group: 'Office', lastSeen: null, ...extra })
const devices = [
  dev('A', 'Front Desk', { hostname: 'FRONTDESK-01', macs: ['AA:BB:CC:00:00:01'] }),
  dev('B', 'build-runner', { macs: ['AA:BB:CC:00:00:02'] }),
  dev('C', 'kiosk'), dev('D', 'Kiosk'),
]

test('matchDesktop: a saved link wins, and none turns matching off', () => {
  assert.equal(matchDesktop({ id: 'lxc-101', name: 'build-runner' }, devices, devices[0].id).device?.name, 'Front Desk')
  assert.equal(matchDesktop({ id: 'lxc-101', name: 'build-runner' }, devices, 'none').by, 'off')
  assert.equal(matchDesktop({ id: 'lxc-101', name: 'x' }, devices, 'node//GoneAbCdEfGh1234').by, 'missing')
})

test('matchDesktop: MAC before name, then the name or the reported hostname', () => {
  const m = matchDesktop({ id: 'qemu-120', name: 'something-else', macs: ['aa:bb:cc:00:00:02'] }, devices)
  assert.deepEqual([m.device?.name, m.by], ['build-runner', 'mac'])
  assert.deepEqual(matchDesktop({ id: 'manual-x', name: 'frontdesk-01.office.example' }, devices).by, 'name')
  assert.equal(matchDesktop({ id: 'manual-y', name: 'front_desk' }, devices).device?.name, 'Front Desk')
  assert.equal(matchDesktop({ id: 'manual-z', name: 'nas' }, devices).by, 'none')
})

test('matchDesktop: two equally good machines match nothing; the person picks', () => {
  const m = matchDesktop({ id: 'manual-k', name: 'KIOSK' }, devices)
  assert.equal(m.device, null)
  assert.equal(m.by, 'ambiguous')
  assert.equal(m.device === null && m.candidates?.length, 2)
  assert.equal(nameKey('Web-01.lan'), 'web01')
})

test('DesktopStream: screen size, a tile, and a jumbo tile split over messages', () => {
  const s = new DesktopStream()
  const [screen] = s.push(new Uint8Array([0, DCMD.SCREEN, 0, 8, 0x07, 0x80, 0x04, 0x38]))
  assert.deepEqual(screen, { cmd: DCMD.SCREEN, width: 1920, height: 1080 })
  const [tile] = s.push(new Uint8Array([0, DCMD.TILE, 0, 11, 0, 16, 0, 32, 0xff, 0xd8, 0xff]))
  assert.equal(tile.cmd, DCMD.TILE)
  assert.deepEqual([(tile as any).x, (tile as any).y, [...(tile as any).image]], [16, 32, [0xff, 0xd8, 0xff]])
  // jumbo: header says command 3, 70,000 bytes; arrives in two pieces
  const size = 70_000
  const head = new Uint8Array([0, DCMD.JUMBO, 0, 8, 0, (size >> 16) & 255, (size >> 8) & 255, size & 255, 0, DCMD.TILE, (size >> 8) & 255, size & 255, 0, 1, 0, 2])
  const rest = new Uint8Array(size - 8)
  const first = new Uint8Array(head.length + 30_000); first.set(head);
  assert.deepEqual(s.push(first), [])
  const out = s.push(rest.subarray(0, size - 8 - (first.length - 8 - 8)))
  assert.equal(out.length, 1)
  assert.equal(out[0].cmd, DCMD.TILE)
  assert.deepEqual([(out[0] as any).x, (out[0] as any).y, (out[0] as any).image.length], [1, 2, size - 8])
})

test('messages: mouse, keys, picture settings', () => {
  assert.deepEqual([...mouseMsg('move', 300, 513)], [0, 2, 0, 10, 0, 0, 1, 44, 2, 1])
  assert.deepEqual([...mouseMsg('down', 1, 2, 'left')].slice(4, 6), [0, BUTTON.left])
  assert.deepEqual([...mouseMsg('up', 1, 2, 'right')].slice(4, 6), [0, BUTTON.right * 2])
  assert.deepEqual([...mouseMsg('wheel', 0, 0, 'left', -120)].slice(10), [0xff, 0x88])
  assert.deepEqual([...keyMsg(true, 13)], [0, 1, 0, 6, 1, 13])
  assert.deepEqual([...unicodeMsg(false, 0x20ac)], [0, 85, 0, 7, 0, 0x20, 0xac])
  assert.deepEqual([...compressionMsg(60, 100)], [0, 5, 0, 10, 1, 60, 4, 0, 0, 100])
})

test('screenPoint: letterboxed canvas maps back to remote pixels; outside is null', () => {
  // 1920x1080 drawn into 960x720: scale 0.5, 90 px bars top and bottom
  const rect = { left: 100, top: 50, width: 960, height: 720 }
  assert.deepEqual(screenPoint(100 + 480, 50 + 90 + 270, rect, 1920, 1080), { x: 960, y: 540 })
  assert.equal(screenPoint(100 + 10, 50 + 10, rect, 1920, 1080), null)
  assert.equal(screenPoint(0, 0, rect, 0, 0), null)
})
