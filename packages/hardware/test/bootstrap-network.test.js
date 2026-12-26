'use strict'
// The installer when the network lets it down: downloads that fail once or every time, and an address that a Proxmox server
// has already.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const { cluster, BOOTSTRAP, T13_AMD } = require('./bootstrap-cluster')

const plain = s => s.replace(/\x1b\[[0-9;]*m/g, '')

test('a download that fails once is tried again, and the install goes on by itself', () => {
  for (const [what, call] of [['download', /^pveam download /gm], ['prepare', /^pct exec 900 -- bash -c .*install -y -qq curl/gm]]) {
    const c = cluster({ 'node-a': 'server-no-gpu' }, { have: [] })
    try {
      const r = c.run(['-y', '--no-pve-metrics'], '', { FAKE_FLAKY: `${what} once` })
      assert.equal(r.status, 0, plain(r.stdout + r.stderr))
      assert.equal(c.calls().match(call).length, 2, what)
    } finally { c.cleanup() }
  }
})

test('a download that fails every time: the reason, run it again, and nothing is left', () => {
  for (const [what, made] of [['download', false], ['prepare', true], ['installer', true], ['inside', true]]) {
    const c = cluster({ 'node-a': 'server-no-gpu' }, { have: [] })
    try {
      const r = c.run(['-y', '--no-pve-metrics'], '', { FAKE_FLAKY: `${what} always` })
      const out = plain(r.stdout + r.stderr)
      assert.equal(r.status, 1, out)
      assert.match(out, /\[fail\] [^\n]*could not resolve files\.example\.com[^\n]*[Rr]un the same command again\./, what)
      assert.equal(/^pct destroy 900 --purge$/m.test(c.calls()), made, what)
      assert.deepEqual([c.templates(), c.tokens(), c.leftovers().filter(f => !/^hyperprox-bootstrap-.*\.log$/.test(f))], [[], [], []], what)
    } finally { c.cleanup() }
  }
})

test('run through a pipe without its files: scripts it cannot fetch are named with the reason; every single fetch is retried', () => {
  const c = cluster({ 'node-a': 'server-no-gpu' }, { have: [T13_AMD] })
  try {
    const r = c.piped(['-y'], { FAKE_FLAKY: 'scripts always' })
    assert.equal(r.status, 1)
    assert.match(plain(r.stdout + r.stderr), /Could not download the node scripts from \S+: could not resolve files\.example\.com\. Run the same command again\./)
    assert.doesNotMatch(c.calls(), /^pct create/m)
    for (const l of fs.readFileSync(BOOTSTRAP, 'utf8').split('\n').filter(l => /curl -f.* -o /.test(l) && !/^\s*#|\/dev\/null|install -y|tailscale/.test(l))) assert.match(l, /--retry 3 --retry-all-errors/)
  } finally { c.cleanup() }
})

test('DHCP gives the container an address of a Proxmox server: stopped before any download, undone, with a command to paste', () => {
  for (const [ip, extra, who] of [['192.0.2.7', { FAKE_OWN: '198.51.100.4 192.0.2.7' }, 'this Proxmox server'], ['192.0.2.99', {}, 'the Proxmox server node-b']]) {
    const c = cluster({ 'node-a': 'server-no-gpu', 'node-b': 'server-no-gpu' }, { have: [T13_AMD], pingable: ['192.0.2.250'] })
    try {
      const r = c.run(['-y', '--no-pve-metrics'], '', { FAKE_CT_IP: `900=${ip}`, ...extra })
      const out = plain(r.stdout + r.stderr)
      assert.equal(r.status, 1, out)
      assert.ok(out.includes(`Your router gave HyperProx the address ${ip}, which ${who} uses already.`), out)
      assert.match(plain(r.stdout), /for example \(under this box\)\.\n[^]*\n\n +curl [^\n]* --gateway 192\.0\.2\.1\n$/)
      assert.match(out, /Nothing is left behind\. Reserve [^\n]*\n +curl -fsSL \S+ \| bash -s -- --ip 192\.0\.2\.249\/24 --gateway 192\.0\.2\.1\n/)
      assert.match(c.calls(), /^pct destroy 900 --purge$/m)
      assert.doesNotMatch(c.calls(), /apt-get|install\.sh/)
    } finally { c.cleanup() }
  }
})

test('--ip with an address of a Proxmox server is refused before anything is made; an unreadable address stops nothing', () => {
  const c = cluster({ 'node-a': 'server-no-gpu', 'node-b': 'server-no-gpu' }, { have: [T13_AMD] })
  try {
    for (const [ip, extra, who] of [['192.0.2.7', { FAKE_OWN: '192.0.2.7' }, 'this Proxmox server'], ['192.0.2.99', {}, 'the Proxmox server node-b']]) {
      const r = c.run(['-y', '--ip', `${ip}/24`, '--gateway', '192.0.2.1'], '', extra)
      assert.equal(r.status, 1)
      assert.ok(plain(r.stdout + r.stderr).includes(`${ip} is the address of ${who}. Choose another --ip.`))
    }
    assert.doesNotMatch(c.calls(), /^pct create/m)
    assert.equal(c.run(['-y', '--no-pve-metrics'], '', { FAKE_CT_IP: '900=' }).status, 0)
  } finally { c.cleanup() }
})

test('WireGuard\'s container with an address of a Proxmox server: removed again, and the install goes on without it', () => {
  const c = cluster({ 'node-a': 'server-no-gpu' }, { have: [T13_AMD] })
  try {
    const r = c.run(['-y', '--no-pve-metrics', '--vpn', 'wireguard'], '', { FAKE_OWN: '192.0.2.7', FAKE_CT_IP: '901=192.0.2.7' })
    const out = plain(r.stdout + r.stderr).replace(/\s+/g, ' ')
    assert.equal(r.status, 0, out)
    assert.match(out, /gave the WireGuard container the address 192\.0\.2\.7, which this Proxmox server uses already\. .*WireGuard was not set up/)
    assert.match(c.calls(), /^pct destroy 901 --purge$/m)
    assert.doesNotMatch(c.calls(), /^pct destroy 900/m)
  } finally { c.cleanup() }
})
