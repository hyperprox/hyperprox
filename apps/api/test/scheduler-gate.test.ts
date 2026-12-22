// The node-side gate for the scheduler's SSH key: it runs only scheduled-maintenance commands, only as the node's own policy
// allows, and refuses the rest. The shipped gate has no overrides; tests build a copy pointing at a temp folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { GATE_SOURCE, GUEST_SCRIPTS, allowedCommandPatterns, authorizedKeyLine, gateDocument, gateSource, installGateCommand, type NodeMaintPolicy } from '../src/lib/scheduler-credential/gate'
import { NODE_APT_REFRESH_COMMAND, NODE_FACTS_COMMAND, NODE_REBOOT_COMMAND, NODE_SERVICES_COMMAND, CEPH_PRESENT_COMMAND, guestStartCommand, haMaintenance, haSetState, installedVersionsCommand, nodeSimulateCommand, nodeUpgradeCommand, cephOsdOkToStopCommand } from '../src/lib/updates/commands'
import { BOOT_ID } from '../src/lib/updates/runner'
import { readHandoffCommand, readHandoffFlagsCommand } from '../src/lib/updates/handoff'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-gate-'))
const P = { doc: path.join(dir, 'doc.json'), pol: path.join(dir, 'policy.json'), state: path.join(dir, 'state'), reboot: path.join(dir, 'reboot-required'), corosync: path.join(dir, 'corosync.conf'), lock: path.join(dir, 'reboot.lock') }
const gate = path.join(dir, 'gate.py')
fs.writeFileSync(gate, gateSource({ ...P, host: 'node-a', checkOwner: false })); fs.writeFileSync(P.doc, JSON.stringify(gateDocument()))
const stubs = path.join(dir, 'bin'); fs.mkdirSync(stubs)
const stub = (n: string, body = 'echo stub-$(basename $0)') => { fs.writeFileSync(path.join(stubs, n), `#!/bin/sh\n${body}\n`); fs.chmodSync(path.join(stubs, n), 0o755) }
for (const n of ['systemctl', 'ha-manager', 'apt-get']) stub(n)
const confs: Record<string, string> = {}   // guest id -> config text
stub('pct', 'if [ "$1" = config ]; then cat ' + dir + '/conf-$2 2>/dev/null || exit 2; else echo stub-pct; fi'); stub('qm', 'if [ "$1" = config ]; then cat ' + dir + '/conf-$2 2>/dev/null || exit 2; else echo stub-qm; fi')
const conf = (id: number, text = 'hostname: x') => fs.writeFileSync(path.join(dir, `conf-${id}`), text)
const base: NodeMaintPolicy = { upgrade: 'upgrade', rebootAuto: true, denyGuests: [], noReboot: [], denySubnets: [] }
const setPolicy = (p: Partial<NodeMaintPolicy> | null) => { try { fs.unlinkSync(P.pol) } catch { /* none */ } if (p) fs.writeFileSync(P.pol, JSON.stringify({ ...base, ...p })) }
const run = (cmd: string, input?: string) => spawnSync('python3', ['-I', gate], { env: { PATH: `${stubs}:/usr/bin:/bin`, SSH_ORIGINAL_COMMAND: cmd }, encoding: 'utf8', input })
const refused = (cmd: string, input?: string) => run(cmd, input).status === 126
const allowed = (cmd: string) => allowedCommandPatterns().some(p => new RegExp(p, 's').test(cmd))
const pending = GUEST_SCRIPTS[0]
setPolicy({})

test('shipped gate has no environment overrides and checks file ownership', () => {
  assert.doesNotMatch(GATE_SOURCE, /HP_GATE|os\.environ\.get\('HP|environ\['HP/)
  assert.match(GATE_SOURCE, /CHECK_OWNER = True/); assert.match(GATE_SOURCE, /"\/etc\/hyperprox\/maint-policy"/)
})

test('refuses arbitrary commands, shells, injection and an empty command (exit 126)', () => {
  for (const c of ['', 'id', 'bash -i', 'cat /etc/shadow', 'rm -rf /', `${NODE_FACTS_COMMAND}; id`, `${NODE_SERVICES_COMMAND}\nid`, haMaintenance('x; id', true), haMaintenance('$(id)', false),
    'pct exec 100 -- bash', 'pveum user add x@pve', 'ha-manager set vm:1 --state stopped']) assert.equal(refused(c), true, JSON.stringify(c).slice(0, 50))
})

test('refuses dist-upgrade (policy upgrade, no policy, garbage policy), full-upgrade, installs', () => {
  const d = nodeUpgradeCommand('dist-upgrade')
  setPolicy({ upgrade: 'upgrade' }); assert.equal(refused(d), true)
  setPolicy(null); assert.equal(refused(d), true)
  fs.writeFileSync(P.pol, '{not json'); assert.equal(refused(d), true)
  for (const c of ['apt-get -y full-upgrade', 'apt-get -y install x', 'apt-mark unhold proxmox-default-kernel', nodeSimulateCommand('dist-upgrade')]) assert.equal(refused(c), true)
  setPolicy({ upgrade: 'dist-upgrade' }); assert.equal(run(d).status, 0); assert.equal(refused('apt-get -y full-upgrade'), true)
  setPolicy({})
})

test('allows the scheduled node commands, including apt update', () => {
  for (const c of [NODE_FACTS_COMMAND, nodeSimulateCommand('upgrade'), nodeUpgradeCommand('upgrade'), BOOT_ID, NODE_APT_REFRESH_COMMAND, haMaintenance('node-b', false), installedVersionsCommand(['pve-manager', 'libc6']), cephOsdOkToStopCommand([1, 2])]) assert.equal(allowed(c), true, c.slice(0, 50))
  assert.equal(run(NODE_APT_REFRESH_COMMAND).status, 0); assert.equal(run(BOOT_ID).status, 0)
})

test('maintenance: entering it only for this node; leaving it for any', () => {
  assert.equal(run(haMaintenance('node-a', true)).status, 0)
  assert.equal(refused(haMaintenance('node-b', true)), true)
  assert.equal(run(haMaintenance('node-b', false)).status, 0)
})

test('reboot: only when needed, only when the node policy says auto, not twice in 6 h, not when the cluster is unsafe', () => {
  setPolicy({}); try { fs.unlinkSync(P.reboot) } catch { /* none */ }
  assert.equal(refused(NODE_REBOOT_COMMAND), true)                       // nothing asks for a reboot (and the host runs its newest kernel or has none listed)
  fs.writeFileSync(P.reboot, '')
  setPolicy({ rebootAuto: false }); assert.equal(refused(NODE_REBOOT_COMMAND), true)
  setPolicy(null); assert.equal(refused(NODE_REBOOT_COMMAND), true)
  setPolicy({})
  fs.writeFileSync(P.corosync, '')                                        // clustered: quorum and maintenance are checked
  const pv = (q: string, ev = 3, tv = 3) => stub('pvecm', `printf 'Expected votes:   ${ev}\\nTotal votes:      ${tv}\\nQuorate:         ${q}\\n'`)
  const nodes = (up: number, st = 'online') => stub('pvesh', `echo '[{"node":"node-a","status":"online","uptime":9999},{"node":"node-b","status":"${st}","uptime":${up}}]'`)
  nodes(9999); stub('ha-manager', 'echo "lrm node-a (idle)"')
  pv('No'); assert.equal(refused(NODE_REBOOT_COMMAND), true)                      // not quorate
  pv('Yes', 3, 2); assert.equal(refused(NODE_REBOOT_COMMAND), true)               // a node is offline: votes differ
  pv('Yes'); nodes(600); assert.equal(refused(NODE_REBOOT_COMMAND), true)         // another node booted 10 minutes ago
  nodes(9999, 'offline'); assert.equal(refused(NODE_REBOOT_COMMAND), true)
  nodes(9999); stub('pvesh', 'exit 1'); assert.equal(refused(NODE_REBOOT_COMMAND), true)   // uptimes unreadable: refuse
  nodes(9999); stub('ha-manager', 'echo "lrm node-b (maintenance mode, ts)"')
  assert.equal(refused(NODE_REBOOT_COMMAND), true)                        // another node is in maintenance
  stub('ha-manager', 'echo "lrm node-a (maintenance mode, ts)"; echo "lrm node-b (idle)"')
  assert.equal(run(NODE_REBOOT_COMMAND).status, 0)                        // this node in maintenance is the normal sequence
  assert.equal(refused(NODE_REBOOT_COMMAND), true)                        // a second one within 6 h
  assert.match(fs.readFileSync(path.join(P.lock, 'stamp'), 'utf8'), /^node-a \d+\n$/)   // the cluster lock holds the stamp (node, time)
  fs.rmSync(P.lock, { recursive: true, force: true })
  fs.rmSync(P.state, { recursive: true, force: true }); fs.unlinkSync(P.corosync); fs.unlinkSync(P.reboot)
})

test('guests: known scripts only, injection and excluded/ignored/subnet guests refused, no policy file refuses all, reboot: never', () => {
  conf(101); setPolicy({})
  assert.equal(run('pct exec 101 -- bash -s', pending).status, 0)
  assert.equal(refused('pct exec 101 -- bash -s', 'id; cat /etc/shadow'), true); assert.equal(refused('pct exec 101 -- bash -s', pending + '\nid'), true)
  for (const c of ['pct exec 101; id -- bash -s', 'pct exec $(id) -- bash -s', 'pct exec 101 -- bash -c id', 'pct exec 1 01 -- bash -s', 'pct reboot 101; id', 'pct reboot $(id)', 'qm reboot 1x', 'pct reboot 101 --timeout 1', 'pct stop 101', 'qm destroy 101', 'pct exec -101 -- bash -s']) assert.equal(refused(c, pending), true, c)
  setPolicy({ denyGuests: [710], noReboot: [112] }); conf(710); conf(112)
  assert.equal(refused('pct exec 710 -- bash -s', pending), true); assert.equal(refused('pct reboot 710'), true); assert.equal(refused(haSetState('ct:710', 'started')), true)
  assert.equal(refused('pct reboot 112'), true); assert.equal(refused('qm reboot 112'), true)
  conf(120, 'tags: web;HyperProx-Ignore\nhostname: x'); setPolicy({})
  assert.equal(refused('pct exec 120 -- bash -s', pending), true); assert.equal(refused('pct reboot 120'), true); assert.equal(refused(haSetState('ct:120', 'started')), true)
  conf(130, 'net0: name=eth0,ip=192.0.2.50/24'); setPolicy({ denySubnets: ['192.0.2.0/24'] })
  assert.equal(refused('pct exec 130 -- bash -s', pending), true)
  assert.equal(refused('pct exec 999 -- bash -s', pending), true)         // config unreadable: fail closed
  setPolicy({}); assert.equal(run(haSetState('ct:101', 'started')).status, 0); assert.equal(run('pct reboot 101').status, 0)
  for (const f of [null, '{bad']) { if (f) fs.writeFileSync(P.pol, f); else setPolicy(null)
    for (const c of ['pct exec 101 -- bash -s', 'pct reboot 101', haSetState('ct:101', 'started')]) assert.equal(refused(c, pending), true, `${c} with ${f}`) }
  setPolicy({})
})

test('authorized key line: restrict, forced command, source address, no user rc; a non-address is refused; install fits one command line', () => {
  const l = authorizedKeyLine('ssh-ed25519 AAAA k', '192.0.2.7')
  assert.match(l, /^restrict,command="\/usr\/local\/lib\/hyperprox\/maint-gate",from="192\.0\.2\.7",no-user-rc ssh-ed25519 /)
  assert.throws(() => authorizedKeyLine('ssh-ed25519 AAAA k', '1.2.3.4" ; id'))
  assert.ok(installGateCommand({ ...base }).length < 100_000)
})

test('noout and maintenance changes are logged to syslog (the gate source carries the state-change line)', () => {
  assert.match(GATE_SOURCE, /state change/)
})

test('cluster reboot lock: refused while one younger than 30 minutes exists, a stale one is replaced, nothing else is written', () => {
  setPolicy({}); fs.writeFileSync(P.reboot, ''); fs.writeFileSync(P.corosync, '')
  stub('pvecm', `printf 'Expected votes:   3\\nTotal votes:      3\\nQuorate:         Yes\\n'`)
  stub('pvesh', `echo '[{"node":"node-a","status":"online","uptime":9999},{"node":"node-b","status":"online","uptime":9999}]'`)
  stub('ha-manager', 'echo "lrm node-a (maintenance mode, ts)"; echo "lrm node-b (idle)"')
  const reset = () => { fs.rmSync(P.state, { recursive: true, force: true }); fs.rmSync(P.lock, { recursive: true, force: true }) }
  reset()
  fs.mkdirSync(P.lock); fs.writeFileSync(path.join(P.lock, 'stamp'), 'node-b 1\n')
  assert.equal(refused(NODE_REBOOT_COMMAND), true)                        // fresh lock held by another node
  assert.equal(fs.existsSync(P.state), false)                             // refused before anything was recorded
  const old = new Date(Date.now() - 31 * 60_000); fs.utimesSync(P.lock, old, old)
  assert.equal(run(NODE_REBOOT_COMMAND).status, 0)                        // stale: removed and retaken
  assert.match(fs.readFileSync(path.join(P.lock, 'stamp'), 'utf8'), /^node-a \d+\n$/)
  assert.ok(Date.now() - fs.statSync(P.lock).mtimeMs < 60_000)
  reset(); fs.unlinkSync(P.corosync); fs.unlinkSync(P.reboot)
})

test('an HA guest is stopped (for its restart) only when the policy lets HyperProx restart it; a policy file from before says no', () => {
  conf(101); conf(102)
  const stop = haSetState('ct:101', 'stopped')
  setPolicy({}); assert.equal(refused(stop), true, 'no list: an older policy file')
  setPolicy({ rebootGuests: [101] }); assert.equal(run(stop).status, 0); assert.equal(refused(haSetState('ct:102', 'stopped')), true)
  setPolicy({ rebootGuests: [101], noReboot: [101] }); assert.equal(refused(stop), true)
  setPolicy({ rebootGuests: [101], denyGuests: [101] }); assert.equal(refused(stop), true)
  setPolicy(null); assert.equal(refused(stop), true)
  setPolicy({ rebootGuests: [101] }); for (const c of [`${stop}; id`, haSetState('ct:$(id)', 'stopped'), 'ha-manager set ct:101 --state disabled']) assert.equal(refused(c), true, c)
  setPolicy({})
})

test('starting a guest that was running: any guest HyperProx may touch, digits only; never one that is left alone', () => {
  conf(101); conf(120, 'tags: hyperprox-ignore')
  setPolicy({}); assert.equal(run(guestStartCommand('lxc', 101)).status, 0); assert.equal(run(guestStartCommand('qemu', 101)).status, 0)
  assert.equal(refused(guestStartCommand('lxc', 120)), true)
  for (const c of ['pct start 101 --debug 1', 'pct start 101; id', 'pct start x']) assert.equal(refused(c), true, c)
  setPolicy({ denyGuests: [101] }); assert.equal(refused(guestStartCommand('lxc', 101)), true)
  setPolicy({})
})

test('reads a run needs: whether Ceph is there, and how a handoff went, by ids only', () => {
  assert.match(run(CEPH_PRESENT_COMMAND).stdout, /HP_CEPH_(YES|NO)/)
  for (const c of [readHandoffCommand('cjob1', 'cstep2'), readHandoffFlagsCommand('cjob1', 'cstep2')]) assert.equal(allowed(c), true)
  assert.equal(allowed(readHandoffFlagsCommand('cjob1', 'cstep2').replace('cjob1', '../../etc/x')), false)
  assert.equal(allowed(readHandoffFlagsCommand('cjob1', 'cstep2').replace(/cjob1/g, 'a;id;')), false)
})

test('a refusal says why, so the run\'s report can', () => {
  setPolicy({ denyGuests: [710] }); conf(710)
  assert.match(run('pct reboot 710').stderr, /^hyperprox-maint-gate: refused \(guest 710 is excluded by policy\)/)
  setPolicy({})
})
