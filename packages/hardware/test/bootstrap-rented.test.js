'use strict'
// The installer on a rented server, where only the node's own address may use the network: what it says, and the steps in
// docs/install.md that solve it.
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

// The guide's first step for a rented server, run in bash with stand-ins for the network commands and a file of its own.
// `routes`: what is on the server besides vmbr0. state/ holds what the stand-ins made: the bridge, and one line per NAT rule.
function guideStep(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-guide-'))
  const file = path.join(dir, 'net/interfaces'), before = 'auto vmbr0\niface vmbr0 inet static\n\taddress 203.0.113.9/24\n\tbridge-ports eno1\n'
  fs.mkdirSync(path.dirname(file)); fs.mkdirSync(path.join(dir, 'state')); fs.writeFileSync(file, before)
  const guide = fs.readFileSync(path.join(__dirname, '../../../docs/install.md'), 'utf8')
  const step = guide.split('### On a rented server')[1].split('```bash\n')[1].split('```')[0]
    .replaceAll('/etc/network', '@DIR@/net').replaceAll('/etc/wireguard', '@DIR@/wg').replaceAll('/root/', '@DIR@/')
  // Nothing of this machine's own network may be left in it: it is run for real.
  assert.doesNotMatch(step, /\/(etc|root)\b/)
  const stand = `cd "$DIR/state" || exit 9
ip() { case "$*" in
  "-4 route show default") [ -n "\${NO_V4:-}" ] || echo "default via 203.0.113.1 dev vmbr0 proto kernel onlink";;
  "-4 route get 10.10.10.2") echo "10.10.10.2 \${GET:-via 203.0.113.1 dev vmbr0} src 203.0.113.9 uid 0";;
  "-4 route show table all root 10.10.10.0/24") echo -n "\${INSIDE:-}";;
  "-4 addr show vmbr1") [ ! -e up ] || echo "    inet 10.10.10.1/24 scope global vmbr1";;
  "link show vmbr1") [ -e up ];;
  *) echo "ip $*" >> unknown; return 1;; esac; }
iptables() { local r="\${*:4}"; case "$3" in -C) grep -qxF -- "$r" nat 2>/dev/null;; -A) echo "$r" >> nat;; -D) sed -i 1d nat;; esac; }
ifup() { [ -z "\${UP_FAILS:-}" ] || return 1; touch up; iptables -t nat -A POSTROUTING -s 10.10.10.0/24 ! -o vmbr1 -j MASQUERADE; }
ifdown() { rm -f up; }
# A full disk: a copy or an added part that ends early, with or without an error. A pipe is no disk.
cp() { [ "\${FULL:-}" = copy ] || { command cp "$@"; return; }; : > "$2"; echo "cp: No space left on device" >&2; return 1; }
printf() { if [ -p /dev/stdout ] || [[ "\${FULL:-}" != append* ]]; then builtin printf "$@"; else builtin printf '%s' "\${2:0:30}"; [ "$FULL" = append-quiet ]; fi; }
truncate() { [ -z "\${NO_BACK:-}" ] || return 1; command truncate "$@"; }
`
  return { dir, file, before, text: () => fs.readFileSync(file, 'utf8'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
    unknown: () => fs.existsSync(path.join(dir, 'state/unknown')),
    paste: (env = opts) => spawnSync('/bin/bash', ['-c', stand + step.replaceAll('@DIR@', dir)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', DIR: dir, ...env } }).stdout }
}

test('the guide\'s first step for a rented server only adds vmbr1, and changes nothing the second time', () => {
  const g = guideStep()
  try {
    assert.equal(g.paste(), 'vmbr1 is ready. Go on with step 2.\n')
    const after = g.text()
    assert.ok(after.startsWith(g.before + '\nauto vmbr1\niface vmbr1 inet static\n    address 10.10.10.1/24\n'), after)
    assert.doesNotMatch(after.slice(g.before.length), /vmbr0|eno1|\$/)
    assert.equal(fs.readFileSync(path.join(g.dir, 'interfaces.before-vmbr1'), 'utf8'), g.before)
    // What Proxmox runs at each reload leaves one rule, and going down takes it away.
    const cmds = k => [...after.matchAll(new RegExp(`${k} +(iptables.*)`, 'g'))].map(m => m[1]).join('\n')
    assert.equal(cmds('post-up'), 'iptables -t nat -C POSTROUTING -s 10.10.10.0/24 ! -o vmbr1 -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -s 10.10.10.0/24 ! -o vmbr1 -j MASQUERADE')
    assert.equal(cmds('post-down'), 'iptables -t nat -D POSTROUTING -s 10.10.10.0/24 ! -o vmbr1 -j MASQUERADE')
    assert.equal(g.paste(), 'vmbr1 is ready already. Nothing was changed.\n')
    assert.equal(g.text(), after)
    assert.ok(!g.unknown())
  } finally { g.cleanup() }
})

test('the guide\'s first step stops, with nothing changed, where it would cut a connection or not work', () => {
  for (const [name, env, why, prepare] of [
    ['the same range on another interface', { GET: 'dev wg0', INSIDE: '10.10.10.0/24 dev wg0' }, /10\.10\.10\.x is in use on this server\. Use another network in both steps, such as 10\.10\.20/],
    ['10.0.0.0/8 through another interface', { GET: 'dev wg0' }, /10\.10\.10\.x is in use/],
    ['10.0.0.0/8 by another gateway on the same bridge', { GET: 'via 203.0.113.7 dev vmbr0' }, /10\.10\.10\.x is in use/],
    ['one address of it routed elsewhere', { INSIDE: '10.10.10.77 dev wg0' }, /10\.10\.10\.x is in use/],
    ['a VPN on it that is off now', {}, /10\.10\.10\.x is in use/, g => { fs.mkdirSync(path.join(g.dir, 'wg')); fs.writeFileSync(path.join(g.dir, 'wg/wg0.conf'), 'Address = 10.10.10.1/24\n') }],
    ['no IPv4', { NO_V4: '1' }, /no IPv4 connection/],
    ['changes waiting in Proxmox', {}, /changes waiting.*press Revert if you don't know these changes/, g => fs.writeFileSync(`${g.file}.new`, 'x')],
    ['no room for the copy', { FULL: 'copy' }, /could not save a copy of the network file\. Is the disk full\?/],
    ['another vmbr1', {}, /there is another vmbr1\. Use another name in both steps/, g => fs.writeFileSync(path.join(g.dir, 'net/sdn'), 'iface vmbr1\n')],
  ]) {
    const g = guideStep(env)
    try {
      prepare?.(g)
      const out = g.paste()
      assert.match(out, why, name)
      assert.match(out, /^STOP: .*Nothing was changed\.\n$/, name)
      assert.equal(g.text(), g.before, name)
      assert.deepEqual(fs.readdirSync(path.join(g.dir, 'state')), [], name)
      assert.ok(!fs.existsSync(path.join(g.dir, 'interfaces.before-vmbr1')), name)
    } finally { g.cleanup() }
  }
})

test('the guide\'s first step: a bridge that does not start, or a full disk, leaves the file as it was; a second paste tries again', () => {
  for (const env of [{ UP_FAILS: '1' }, { FULL: 'append' }, { FULL: 'append-quiet' }]) {
    const g = guideStep()
    try {
      assert.equal(g.paste(env), 'STOP: vmbr1 did not start. Is the disk full? The network file is as it was before.\n')
      assert.equal(g.text(), g.before)
      assert.deepEqual(fs.readdirSync(path.join(g.dir, 'state')), [])
      assert.equal(g.paste(), 'vmbr1 is ready. Go on with step 2.\n')
    } finally { g.cleanup() }
  }
})

test('the guide\'s first step: a file that cannot be put back is said so, with where the copy is', () => {
  const g = guideStep()
  try {
    assert.match(g.paste({ FULL: 'append', NO_BACK: '1' }), /could not be put back\. Do NOT restart the server before \S+\/interfaces is the same as \S+\/interfaces\.before-vmbr1 again\.\n$/)
    assert.equal(fs.readFileSync(path.join(g.dir, 'interfaces.before-vmbr1'), 'utf8'), g.before)
  } finally { g.cleanup() }
})

test('the guide\'s first step: its own bridge without its NAT rule is told how to get it back', () => {
  const g = guideStep()
  try {
    g.paste(); const after = g.text(); fs.rmSync(path.join(g.dir, 'state/nat'))
    assert.match(g.paste(), /^STOP: vmbr1 is there, but its way out is gone\. Run this, then paste again: ifreload -a\. Nothing was changed\.\n$/)
    assert.equal(g.text(), after)
  } finally { g.cleanup() }
})
