// The Deck's Desktop for Proxmox guests: which screens a host offers, and the channel noVNC attaches to.
import test from 'node:test'
import assert from 'node:assert/strict'
import { desktopChoices, isProxmoxGuestId, vncChannel } from '../lib/deck/console'
import type { MeshDevice } from '../lib/deck/desktop'

const dev = (online: boolean): MeshDevice => ({ id: 'node//Web1AbCdEfGh1234', name: 'web-1', os: 'Debian', osFamily: 'linux', online, group: 'Lab', lastSeen: null })

test('isProxmoxGuestId: home and remote containers and VMs, nothing else', () => {
  for (const id of ['lxc-238', 'qemu-340', 'rc-c0123456789-lxc-101', 'rc-c0123456789-qemu-7']) assert.equal(isProxmoxGuestId(id), true, id)
  for (const id of ['ssh-router', 'node-pve1', 'rc-c0123456789-node-pve1', 'plugin-mikrotik', 'mesh:node//x', '', null]) assert.equal(isProxmoxGuestId(id as any), false, String(id))
})

test('desktopChoices: MeshCentral first when the guest has an online agent, the console always for a guest', () => {
  assert.deepEqual(desktopChoices('lxc-238', { device: dev(true), by: 'mac' }), { options: ['mesh', 'console'], preferred: 'mesh' })
  assert.deepEqual(desktopChoices('lxc-238', { device: dev(false), by: 'name' } as any), { options: ['console'], preferred: 'console' })
  assert.deepEqual(desktopChoices('lxc-238', { device: null, by: 'none' }), { options: ['console'], preferred: 'console' })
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
