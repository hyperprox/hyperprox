// A runner's headline figures come from its own guest's config, never from the Proxmox node it sits on. Invented guests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { guestFacts } from '../src/lib/gitlab/cluster'

test('a container reads cores and memory from its own config; a GPU shows only when passed through', () => {
  assert.deepEqual(guestFacts({ type: 'lxc', config: { cores: 16, memory: 24576 } }), { cores: 16, memMb: 24576, gpu: false })
  assert.equal(guestFacts({ type: 'lxc', config: { cores: 4, memory: 2048, dev0: '/dev/dri/renderD128,gid=104' } }).gpu, true)
  assert.equal(guestFacts({ type: 'lxc', config: { cores: 4, memory: 2048, net0: 'name=eth0' } }).gpu, false)
})

test('a VM is sockets x cores, hostpci counts as a GPU, and a guest with no config has no figures (not the node\'s)', () => {
  assert.deepEqual(guestFacts({ type: 'qemu', config: { cores: 4, sockets: 2, memory: 8192, hostpci0: '0000:01:00' } }), { cores: 8, memMb: 8192, gpu: true })
  assert.deepEqual(guestFacts({ type: 'lxc', config: null }), { cores: null, memMb: null, gpu: false })
})
