// The Deck's Desktop for Proxmox guests: which screens a host offers, and the channel noVNC attaches to.
import test from 'node:test'
import assert from 'node:assert/strict'
import { NO_DESKTOP, desktopChoices, deviceDesktop, hostDesktop, isContainerId, isProxmoxGuestId, vncChannel } from '../lib/deck/console'
import type { MeshDevice } from '../lib/deck/desktop'

const dev = (online: boolean): MeshDevice => ({ id: 'node//Web1AbCdEfGh1234', name: 'web-1', os: 'Debian', osFamily: 'linux', online, group: 'Lab', lastSeen: null })

test('isProxmoxGuestId: home and remote containers and VMs, nothing else', () => {
  for (const id of ['lxc-238', 'qemu-340', 'rc-c0123456789-lxc-101', 'rc-c0123456789-qemu-7']) assert.equal(isProxmoxGuestId(id), true, id)
  for (const id of ['ssh-router', 'node-pve1', 'rc-c0123456789-node-pve1', 'plugin-mikrotik', 'mesh:node//x', '', null]) assert.equal(isProxmoxGuestId(id as any), false, String(id))
})

test('desktopChoices: MeshCentral first when the VM has an online agent, the console for a VM with a display', () => {
  assert.deepEqual(desktopChoices('qemu-238', { device: dev(true), by: 'mac' }), { options: ['mesh', 'console'], preferred: 'mesh' })
  assert.deepEqual(desktopChoices('qemu-238', { device: dev(false), by: 'name' } as any), { options: ['console'], preferred: 'console' })
  assert.deepEqual(desktopChoices('qemu-238', { device: null, by: 'none' }), { options: ['console'], preferred: 'console' })
  assert.deepEqual(desktopChoices('ssh-laptop', { device: dev(true), by: 'link' }), { options: ['mesh'], preferred: 'mesh' })
  assert.deepEqual(desktopChoices('ssh-laptop', { device: null, by: 'none' }), { options: [], preferred: null })
})

test('vncChannel: shaped like a WebSocket for noVNC; binary in, close once', () => {
  const sent: any[] = []
  let closedSock = 0
  const v = vncChannel(d => sent.push(d), () => { closedSock++ })
  for (const p of ['send', 'close', 'binaryType', 'onerror', 'onmessage', 'onopen', 'protocol', 'readyState']) assert.ok(p in v.channel, p)
  assert.equal(v.channel.readyState, 1)
  const got: ArrayBuffer[] = []
  v.channel.onmessage = e => got.push(e.data)
  v.deliver(new Uint8Array([1, 2]).buffer)
  assert.equal(got.length, 1)
  v.channel.send(new Uint8Array([3]))
  assert.equal(sent.length, 1)
  let closes = 0
  v.channel.onclose = () => { closes++ }
  v.closed(); v.closed()
  assert.equal(closes, 1)
  assert.equal(v.channel.readyState, 3)
  v.channel.close()
  assert.equal(closedSock, 1)
})

const headless = (online = true): MeshDevice => ({ ...dev(online), desktop: 'no', terminal: true, files: true })
const screen = (): MeshDevice => ({ ...dev(true), desktop: 'yes' })

test('desktopChoices: no desktop where none exists (container, headless agent, VM display off)', () => {
  // A container: its Proxmox console is a text terminal, not a desktop.
  assert.deepEqual(desktopChoices('lxc-238', { device: null, by: 'none' }), { options: [], preferred: null })
  assert.deepEqual(desktopChoices('rc-c0123456789-lxc-5', { device: null, by: 'none' }), { options: [], preferred: null })
  // A headless server's agent clears its desktop bit: never offered MeshCentral's desktop.
  assert.deepEqual(desktopChoices('ssh-server', { device: headless(), by: 'link' }), { options: [], preferred: null })
  assert.deepEqual(desktopChoices('qemu-238', { device: headless(), by: 'mac' }), { options: ['console'], preferred: 'console' })
  // A VM with vga none or serial: the API says no display, so no console either.
  assert.deepEqual(desktopChoices('qemu-238', { device: headless(), by: 'mac' }, false), { options: [], preferred: null })
  // A container that really runs a desktop with an agent: MeshCentral only.
  assert.deepEqual(desktopChoices('lxc-238', { device: screen(), by: 'mac' }), { options: ['mesh'], preferred: 'mesh' })
})

test('hostDesktop / deviceDesktop: what the Deck offers before opening anything', () => {
  assert.equal(isContainerId('lxc-1'), true); assert.equal(isContainerId('qemu-1'), false); assert.equal(isContainerId('rc-c0123456789-lxc-9'), true)
  assert.equal(hostDesktop('lxc-238', { device: null, by: 'none' }), 'no')
  assert.equal(hostDesktop('lxc-238', { device: screen(), by: 'mac' }), 'yes')
  assert.equal(hostDesktop('ssh-server', { device: headless(), by: 'name' }), 'no')
  assert.equal(hostDesktop('qemu-238', { device: headless(), by: 'mac' }), 'unknown', 'a VM may still have its console')
  assert.equal(hostDesktop('ssh-laptop', { device: null, by: 'none' }), 'unknown')
  assert.equal(deviceDesktop({}), 'unknown')
  assert.match(NO_DESKTOP, /^No desktop on this machine — open its terminal\.$/)
})
