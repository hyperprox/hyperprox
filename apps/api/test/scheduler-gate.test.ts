// The node-side gate for the scheduler's SSH key: it runs only scheduled-maintenance commands and refuses the rest.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { GATE_SOURCE, allowedCommandPatterns, authorizedKeyLine, installGateCommand } from '../src/lib/scheduler-credential/gate'
import { NODE_FACTS_COMMAND, NODE_REBOOT_COMMAND, NODE_SERVICES_COMMAND, haMaintenance, installedVersionsCommand, nodeSimulateCommand, nodeUpgradeCommand, cephOsdOkToStopCommand } from '../src/lib/updates/commands'
import { BOOT_ID } from '../src/lib/updates/runner'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-gate-'))
const gate = path.join(dir, 'gate.py'), pats = path.join(dir, 'pats.json')
fs.writeFileSync(gate, GATE_SOURCE); fs.writeFileSync(pats, JSON.stringify(allowedCommandPatterns()))
const run = (cmd: string) => spawnSync('python3', ['-I', gate], { env: { PATH: process.env.PATH, SSH_ORIGINAL_COMMAND: cmd, HP_GATE_PATTERNS: pats }, encoding: 'utf8' })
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
  const r = spawnSync('python3', ['-I', gate], { env: { PATH: process.env.PATH, SSH_ORIGINAL_COMMAND: BOOT_ID, HP_GATE_PATTERNS: path.join(dir, 'none.json') }, encoding: 'utf8' })
  assert.equal(r.status, 126)
})

test('authorized key line: forced command, source address, no pty or forwarding; a non-address is refused; install fits one command line', () => {
  const l = authorizedKeyLine('ssh-ed25519 AAAA k', '192.0.2.7')
  assert.match(l, /^command="\/usr\/local\/lib\/hyperprox\/maint-gate",from="192\.0\.2\.7",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 /)
  assert.throws(() => authorizedKeyLine('ssh-ed25519 AAAA k', '1.2.3.4" ; id'))
  assert.ok(installGateCommand().length < 100_000)
})
