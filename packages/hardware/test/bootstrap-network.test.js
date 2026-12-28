'use strict'
// The installer when the network lets it down: downloads that fail once or every time, and an address that a Proxmox server
// has already.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const { spawnSync } = require('child_process')
const { cluster, BOOTSTRAP, T13_AMD } = require('./bootstrap-cluster')

const plain = s => s.replace(/\x1b\[[0-9;]*m/g, '')

test('a download that fails once is tried again, and the install goes on by itself', () => {
  for (const [what, call] of [['download', /^pveam download /gm], ['prepare', /^pct exec 900 -- bash -c .*install -y -qq curl/gm],
    ['installer', /^pct exec 900 -- bash -c .*-o \/run\/hpx-install\.sh/gm]]) {
    const c = cluster({ 'node-a': 'server-no-gpu' }, { have: [] })
    try {
      const r = c.run(['-y', '--no-pve-metrics'], '', { FAKE_FLAKY: `${what} once` })
      assert.equal(r.status, 0, plain(r.stdout + r.stderr))
      assert.equal(c.calls().match(call).length, 2, what)
      assert.match(plain(r.stdout), /\[warn\] That did not work\. Trying again in 5 seconds: try 2 of 3\./, 'said on screen')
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
    assert.match(plain(r.stdout), /try 2 of 3\.[^]*try 3 of 3\./)
    for (const l of fs.readFileSync(BOOTSTRAP, 'utf8').split('\n').filter(l => /curl -f.* -o /.test(l))) assert.match(l, /^\s*#|\/dev\/null/, 'a download uses NET_CURL')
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
      assert.match(out, /What was made is removed again\. Reserve [^\n]*\n +curl -fsSL \S+ \| bash -s -- -y --no-pve-metrics --ip 192\.0\.2\.249\/24 --gateway 192\.0\.2\.1\n/)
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

test('the ready-made command repeats every option given, quoted, without the address, a password or a key', () => {
  const c = cluster({ 'node-a': 'server-no-gpu' }, { have: [T13_AMD] })
  try {
    const go = (args, env = {}) => plain(c.run(args, '', { FAKE_OWN: '192.0.2.7', FAKE_CT_IP: '900=192.0.2.7', ...env }).stdout)
    const out = go(['-y', '--bridge', 'vmbr7', '--password', 'p w$1-long', '--hostname', 'hp.example', '--dns', '192.0.2.53,192.0.2.54', '--no-pve-metrics', '--keep-on-failure'])
    assert.match(out, /\| bash -s -- -y --bridge vmbr7 --hostname hp\.example --dns 192\.0\.2\.53,192\.0\.2\.54 --no-pve-metrics --keep-on-failure --ip \S+ --gateway 192\.0\.2\.1\n$/)
    assert.match(out.replace(/\s+/g, ' '), /\(give --password again as you did before: passwords, keys and variables are not repeated\)/)
    assert.doesNotMatch(out, /p w\$1|p\\ w|What was made is removed/)
    // Whatever was typed comes back as the same words, and runs nothing.
    const src = fs.readFileSync(BOOTSTRAP, 'utf8'), at = src.indexOf('for_shell() {'), odd = ['--storage', "a b'$(touch x);`id`", '--dns', '', '-y']
    const lift = `TS_KEY=""; GIVEN=""; GIVEN_AGAIN=""\n${src.slice(at, src.indexOf('\n}\n', at) + 3)}\nkeep_options "$@"; eval "printf '%s\\n' $GIVEN"`
    assert.equal(spawnSync('/bin/bash', ['-c', lift, '_', ...odd], { encoding: 'utf8' }).stdout, odd.join('\n') + '\n')
  } finally { c.cleanup() }
})

test('the ready-made command names the variables to set again, and never shows a key', () => {
  const c = cluster({ 'node-a': 'server-no-gpu' }, { have: [T13_AMD] })
  try {
    const out = plain(c.run(['-y', '--no-pve-metrics', '--vpn', 'tailscale'], '', { FAKE_OWN: '192.0.2.7', FAKE_CT_IP: '900=192.0.2.7',
      TS_AUTHKEY: 'tskey-auth-abcdefgh', HPX_REPO_URL: 'https://git.example.com/me/hyperprox' }).stdout)
    assert.match(out.replace(/[\s│]+/g, ' '), /\(give TS_AUTHKEY, HPX_REPO_URL again as you did before[^]*bash -s -- -y --no-pve-metrics --vpn tailscale --ip/)
    assert.doesNotMatch(out, /tskey/)
  } finally { c.cleanup() }
})
