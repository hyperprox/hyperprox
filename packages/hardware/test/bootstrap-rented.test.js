'use strict'
// The installer on a rented server, where only the node's own address may use the network: what it says (the steps
// in docs/install.md: guide-rented-server.test.js).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { cluster, T13_AMD } = require('./bootstrap-cluster')

const plain = s => s.replace(/\x1b\[[0-9;]*m/g, '')

test('no connection in the container: says which half is broken, and on a rented server where the two steps are', () => {
  for (const [what, why] of [['dns', /its DNS server \(192\.0\.2\.53\) does not answer it\. Re-run with another one, for example: --dns 1\.1\.1\.1/],
                             ['all', /has an address but does not reach the internet\. Check its gateway and bridge \(vmbr0\)[^]*rented server[^]*\n +https:\S+#on-a-rented-server\n/],
                             ['noip', /got no address on bridge vmbr0[^]*--ip ADDRESS\/24 --gateway GATEWAY[^]*rented server[^]*\n +https:\S+#on-a-rented-server\n/]]) {
    const c = cluster({ 'node-a': 'server-no-gpu' }, { have: [T13_AMD] })
    try {
      const r = c.run(['-y', '--no-pve-metrics'], '', { FAKE_NO_DNS: what, HPX_RETRY_PAUSE: '0' })
      assert.equal(r.status, 1)
      assert.match(plain(r.stdout + r.stderr), why)
      assert.equal(/\n\n +https:\S+#on-a-rented-server\n$/.test(plain(r.stdout)), what !== 'dns', 'the link comes last, whole')
      assert.match(c.calls(), /^pct destroy 900 --purge$/m)
    } finally { c.cleanup() }
  }
})

test('a public address on the bridge: said before anything is made, and it goes on by itself', () => {
  for (const [ips, args, said] of [['192.168.7.5 203.0.113.9', [], true], ['192.168.7.5 100.100.1.1', [], false], ['', [], false],
                                   ['203.0.113.9', ['--ip', '203.0.113.10/24', '--gateway', '203.0.113.1'], false]]) {
    const c = cluster({ 'node-a': 'server-no-gpu' }, { have: [T13_AMD] })
    try {
      const r = c.run(['-y', '--no-pve-metrics', ...args], '', { FAKE_BRIDGE_IPS: ips })
      const out = plain(r.stdout + r.stderr)
      assert.equal(r.status, 0, out)
      assert.equal(/vmbr0 has a public address \(203\.0\.113\.9\)[^]*go on[^]*\n +https:\S+#on-a-rented-server\n[^]*Container 900 created/.test(out), said, out)
      assert.equal(out.includes('has a public address'), said)
    } finally { c.cleanup() }
  }
})

test('a bridge without a network card: the setup link comes with the way to open it from your own computer', () => {
  for (const [bridge, inside] of [['vmbr0', false], ['vmbr1', true], ['vmbr2', false]]) {
    const c = cluster({ 'node-a': 'server-no-gpu' }, { have: [T13_AMD] })
    try {
      for (const p of ['vmbr0/brif/eno1', 'vmbr0/brif/veth7i0', 'vmbr1/brif/veth8i0']) fs.mkdirSync(path.join(c.root, 'sys/class/net', p), { recursive: true })
      const r = c.run(['-y', '--no-pve-metrics', '--bridge', bridge], '')
      const out = plain(r.stdout + r.stderr)
      assert.equal(r.status, 0, out)
      assert.equal(/ssh -N -L 8443:10\.9\.9\.50:443 root@\S[^]*https:\/\/localhost:8443\/setup#k=0123456789abcdef/.test(out), inside, out)
      assert.equal(out.includes('localhost:8443'), inside)
    } finally { c.cleanup() }
  }
})
