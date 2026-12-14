// The node-side gate for the scheduler's SSH key: it runs only scheduled-maintenance commands and refuses the rest.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { GATE_SOURCE, GUEST_SCRIPTS, allowedCommandPatterns, authorizedKeyLine, gateDocument, installGateCommand } from '../src/lib/scheduler-credential/gate'
import { NODE_FACTS_COMMAND, NODE_REBOOT_COMMAND, NODE_SERVICES_COMMAND, haMaintenance, installedVersionsCommand, nodeSimulateCommand, nodeUpgradeCommand, cephOsdOkToStopCommand } from '../src/lib/updates/commands'
import { BOOT_ID } from '../src/lib/updates/runner'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-gate-'))
const gate = path.join(dir, 'gate.py'), pats = path.join(dir, 'pats.json')
const stubs = path.join(dir, 'bin'); fs.mkdirSync(stubs)
for (const n of ['pct', 'qm', 'systemctl', 'ha-manager', 'apt-get']) { fs.writeFileSync(path.join(stubs, n), '#!/bin/sh\necho stub-$(basename $0)\n'); fs.chmodSync(path.join(stubs, n), 0o755) }
const pol = path.join(dir, 'policy.json')
const setPolicy = (p: object) => fs.writeFileSync(pol, JSON.stringify(p))
fs.writeFileSync(gate, GATE_SOURCE); fs.writeFileSync(pats, JSON.stringify(gateDocument())); setPolicy({ upgrade: 'upgrade', denyGuests: [], noReboot: [] })
const run = (cmd: string, input?: string) => spawnSync('python3', ['-I', gate], { env: { PATH: `${stubs}:/usr/bin:/bin`, SSH_ORIGINAL_COMMAND: cmd, HP_GATE_PATTERNS: pats, HP_GATE_POLICY: pol }, encoding: 'utf8', input })
const allowed = (cmd: string) => allowedCommandPatterns().some(p => new RegExp(p, 's').test(cmd))

test('gate refuses arbitrary commands, shells, injection and an empty command (exit 126)', () => {
  for (const c of ['', 'id', 'bash -i', 'cat /etc/shadow', 'rm -rf /', `${NODE_FACTS_COMMAND}; id`, `${NODE_SERVICES_COMMAND}\nid`,
    haMaintenance('x; id', true), haMaintenance('$(id)', false), 'pct exec 100 -- bash', 'pveum user add x@pve', 'ha-manager set vm:1 --state stopped']) {
    const r = run(c)
    assert.equal(r.status, 126, `should refuse: ${JSON.stringify(c).slice(0, 60)}`)
    assert.match(r.stderr, /refused/)
  }
})

test('gate refuses dist-upgrade, full-upgrade and package installs', () => {
  for (const c of [nodeUpgradeCommand('dist-upgrade'), nodeSimulateCommand('dist-upgrade'), 'apt-get -y dist-upgrade', 'apt-get -y full-upgrade', 'apt-get -y install openssh-server', 'apt-mark unhold proxmox-default-kernel']) {
    assert.equal(run(c).status, 126, c.slice(0, 50)); assert.equal(allowed(c), false)
  }
})

test('gate allows exactly the scheduled commands (matched here; only read-only ones are executed)', () => {
  for (const c of [NODE_FACTS_COMMAND, nodeSimulateCommand('upgrade'), nodeUpgradeCommand('upgrade'), NODE_REBOOT_COMMAND, BOOT_ID, haMaintenance('node-a', true), haMaintenance('node-a', false),
    installedVersionsCommand(['pve-manager', 'libc6']), cephOsdOkToStopCommand([1, 2])]) assert.equal(allowed(c), true, c.slice(0, 50))
  assert.notEqual(run(NODE_SERVICES_COMMAND).status, 126)
  assert.equal(run(BOOT_ID).status, 0)
})

test('gate refuses when its allow-list is missing or unreadable', () => {
  const r = spawnSync('python3', ['-I', gate], { env: { PATH: process.env.PATH, SSH_ORIGINAL_COMMAND: BOOT_ID, HP_GATE_PATTERNS: path.join(dir, 'none.json'), HP_GATE_POLICY: pol }, encoding: 'utf8' })
  assert.equal(r.status, 126)
})

test('authorized key line: forced command, source address, no pty or forwarding; a non-address is refused; install fits one command line', () => {
  const l = authorizedKeyLine('ssh-ed25519 AAAA k', '192.0.2.7')
  assert.match(l, /^command="\/usr\/local\/lib\/hyperprox\/maint-gate",from="192\.0\.2\.7",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 /)
  assert.throws(() => authorizedKeyLine('ssh-ed25519 AAAA k', '1.2.3.4" ; id'))
  assert.ok(installGateCommand({ upgrade: 'upgrade', denyGuests: [], noReboot: [] }).length < 100_000)
})

test('dist-upgrade: refused when the node policy says upgrade (or there is no policy file), allowed only when it says dist-upgrade', () => {
  const d = nodeUpgradeCommand('dist-upgrade')
  setPolicy({ upgrade: 'upgrade', denyGuests: [], noReboot: [] }); assert.equal(run(d).status, 126)
  fs.unlinkSync(pol); assert.equal(run(d).status, 126)
  // allowed means: not refused by the gate (the apt command itself then fails or not on this test host; it is never run for real here)
  setPolicy({ upgrade: 'dist-upgrade', denyGuests: [], noReboot: [] })
  assert.ok(gateDocument().dist.some(p => new RegExp(p, 's').test(d)))
  assert.equal(run('apt-get -y full-upgrade').status, 126); assert.equal(run('apt-get -y install x').status, 126)
  setPolicy({ upgrade: 'upgrade', denyGuests: [], noReboot: [] })
})

test('guests: only known scripts on stdin, never an excluded id, injection in the id refused, reboots honour reboot: never', () => {
  const pending = GUEST_SCRIPTS[0]
  assert.equal(run('pct exec 101 -- bash -s', 'id; cat /etc/shadow').status, 126)       // not a known script
  assert.equal(run('pct exec 101 -- bash -s', pending + '\nid').status, 126)             // a known script with something added
  for (const c of ['pct exec 101; id -- bash -s', 'pct exec $(id) -- bash -s', 'pct exec 101 -- bash -c id', 'pct exec 101 -- sh', 'pct exec 1 01 -- bash -s',
    'pct reboot 101; id', 'pct reboot $(id)', 'qm reboot 1x', 'pct reboot 101 --timeout 1', 'pct stop 101', 'qm destroy 101', 'pct exec -101 -- bash -s']) assert.equal(run(c, pending).status, 126, c)
  setPolicy({ upgrade: 'upgrade', denyGuests: [710], noReboot: [112] })
  assert.equal(run('pct exec 710 -- bash -s', pending).status, 126)                        // excluded guest: not entered
  assert.equal(run('pct reboot 710').status, 126); assert.equal(run('qm reboot 710').status, 126)
  assert.equal(run('pct reboot 112').status, 126); assert.equal(run('qm reboot 112').status, 126)   // reboot: never
  // a permitted guest passes the gate (pct here is a stub that only echoes)
  const ok = run('pct exec 101 -- bash -s', GUEST_SCRIPTS[3]); assert.equal(ok.status, 0)
  assert.equal(run('pct reboot 101').status, 0)
  assert.ok(!/refused/.test(ok.stderr))
})
