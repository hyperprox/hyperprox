// =============================================================================
//  HyperProx — the node-side gate for the scheduler's SSH key
//
//  The key is authorised on each node as
//    command="/usr/local/lib/hyperprox/maint-gate",from="<HyperProx's address>",no-pty,no-port-forwarding,...
//  so whatever the holder asks for, the node runs only the gate. The gate runs the requested command only when it is,
//  character for character, one of the commands scheduled node maintenance sends (patterns below, built from the same
//  functions the update runner uses, so they cannot drift from it); everything else is refused and logged.
//  Deliberately absent: apt dist-upgrade and full-upgrade, apt install or remove, anything inside a guest, anything
//  that is a shell the caller composes. See docs/security.md.
// =============================================================================

import { zlibSafe } from './zip'
import {
  CEPH_LAYOUT_COMMAND, CEPH_NOOUT_SET, CEPH_NOOUT_UNSET, CEPH_OSD_DUMP_COMMAND, CEPH_STATE_COMMAND, NODE_FACTS_COMMAND, NODE_REBOOT_COMMAND,
  NODE_SERVICES_COMMAND, cephDaemonOkToStopCommand, cephOsdOkToStopCommand, cephUnitsCommand, haMaintenance, haSetState,
  installedVersionsCommand, nodeSimulateCommand, nodeUpgradeCommand, GUEST_PENDING_SCRIPT, GUEST_REFRESH_SCRIPT, GUEST_UPGRADE_SCRIPT,
  GUEST_REBOOT_REQUIRED_SCRIPT, COMPOSE_LS_SCRIPT, guestRebootCommand,
} from '../updates/commands'
import { QUORUM_VOTES_COMMAND } from '../updates/reboots'
import { BOOT_ID } from '../updates/runner'

export const GATE_PATH = '/usr/local/lib/hyperprox/maint-gate'
export const GATE_PATTERNS_PATH = '/usr/local/lib/hyperprox/maint-gate.json'
/** Root-only, node-local, written only at an admin unlock (never over the key): this node's allowed upgrade mode and the guests to leave alone. */
export const GATE_POLICY_PATH = '/etc/hyperprox/maint-policy'

export interface NodeMaintPolicy { upgrade: 'upgrade' | 'dist-upgrade'; denyGuests: number[]; noReboot: number[] }

const SENT = 'ZZSENTINELZZ'
const PARAM = '[A-Za-z0-9._:@+~-]+'
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const exact = (s: string) => `^${esc(s)}$`
const withParams = (s: string, sentinel: string, cls: string) => `^${esc(s).split(esc(sentinel)).join(cls)}$`

/** Every command a scheduled run may send to a node, as anchored regular expressions. */
export function allowedCommandPatterns(): string[] {
  const out: string[] = [
    NODE_FACTS_COMMAND, nodeSimulateCommand('upgrade'), nodeUpgradeCommand('upgrade'), NODE_SERVICES_COMMAND, QUORUM_VOTES_COMMAND, BOOT_ID,
    CEPH_LAYOUT_COMMAND, CEPH_STATE_COMMAND, CEPH_OSD_DUMP_COMMAND, CEPH_NOOUT_SET, CEPH_NOOUT_UNSET, NODE_REBOOT_COMMAND,
    ...(['mon', 'mgr', 'osd', 'mds'] as const).map(d => cephUnitsCommand(d)),
  ].map(exact)
  out.push(withParams(haMaintenance(SENT, true), SENT, PARAM), withParams(haMaintenance(SENT, false), SENT, PARAM), withParams(haSetState(SENT, 'started'), SENT, PARAM))
  for (let n = 1; n <= 40; n++) out.push(withParams(installedVersionsCommand(Array(n).fill(SENT.toLowerCase())), SENT.toLowerCase(), '[a-z0-9][a-z0-9+.-]*'))
  for (let n = 1; n <= 40; n++) out.push(`^${esc(cephOsdOkToStopCommand(Array(n).fill(987654321))).split('987654321').join('[0-9]+')}$`)
  for (const d of ['mon', 'mds'] as const) for (let n = 1; n <= 12; n++) out.push(withParams(cephDaemonOkToStopCommand(d, Array(n).fill(SENT)), SENT, PARAM))
  return [...new Set(out)]
}

/** Allowed only on a node whose maint-policy file says dist-upgrade (the same held-package and Ceph guards as upgrade). */
export function distUpgradePatterns(): string[] { return [nodeUpgradeCommand('dist-upgrade'), nodeSimulateCommand('dist-upgrade')].map(exact) }

/** The scripts a locked run may put through a guest (read from stdin and compared whole), and the guest command shapes. */
export const GUEST_SCRIPTS: string[] = [GUEST_PENDING_SCRIPT, GUEST_REFRESH_SCRIPT, GUEST_UPGRADE_SCRIPT, GUEST_REBOOT_REQUIRED_SCRIPT, COMPOSE_LS_SCRIPT, 'true']
export const GUEST_EXEC_PATTERNS = ['^pct exec ([0-9]{1,9}) -- bash -s$', '^qm guest exec ([0-9]{1,9}) --timeout [0-9]{1,5} --pass-stdin 1 -- bash$']
export const GUEST_REBOOT_PATTERNS = [`^${esc(guestRebootCommand('lxc', 987654321)).split('987654321').join('([0-9]{1,9})')}$`, `^${esc(guestRebootCommand('qemu', 987654321)).split('987654321').join('([0-9]{1,9})')}$`]

/** What the node's gate reads: node commands, dist-upgrade commands, guest scripts, guest command shapes. */
export function gateDocument() {
  return { node: allowedCommandPatterns(), dist: distUpgradePatterns(), scripts: GUEST_SCRIPTS, guestExec: GUEST_EXEC_PATTERNS, guestReboot: GUEST_REBOOT_PATTERNS }
}

export const GATE_SOURCE = String.raw`#!/usr/bin/env python3
# HyperProx maintenance gate: the forced command of the scheduler's SSH key. Runs SSH_ORIGINAL_COMMAND only when it
# fully matches an allowed pattern (maint-gate.json, root-owned); refuses and logs everything else.
#  - dist-upgrade only when this node's maint-policy file says dist-upgrade;
#  - guest scripts only as exact known scripts on stdin, for a guest id that is not excluded;
#  - guest reboots only for a numeric id that is not excluded and not reboot: never.
import json, os, re, stat, subprocess, sys, syslog

DOC = os.environ.get('HP_GATE_PATTERNS', '${GATE_PATTERNS_PATH}')
POL = os.environ.get('HP_GATE_POLICY', '${GATE_POLICY_PATH}')
TEST = 'HP_GATE_PATTERNS' in os.environ

def refuse(why, cmd=''):
    syslog.openlog('hyperprox-maint-gate')
    syslog.syslog(syslog.LOG_WARNING, 'refused (%s): %r' % (why, cmd[:200]))
    sys.stderr.write('hyperprox-maint-gate: refused\n')
    sys.exit(126)

def root_only(path):
    st = os.stat(path)
    return TEST or (st.st_uid == 0 and not st.st_mode & (stat.S_IWGRP | stat.S_IWOTH))

cmd = os.environ.get('SSH_ORIGINAL_COMMAND', '')
if not cmd:
    refuse('no command: this key has no shell')
try:
    if not root_only(DOC):
        refuse('allow-list is not root-only')
    doc = json.load(open(DOC))
except SystemExit:
    raise
except Exception:
    refuse('allow-list unreadable', cmd)
try:
    if not root_only(POL):
        refuse('node policy is not root-only')
    pol = json.load(open(POL))
except SystemExit:
    raise
except Exception:
    pol = {'upgrade': 'upgrade', 'denyGuests': [], 'noReboot': []}   # no file: the strictest

def log_ok():
    syslog.openlog('hyperprox-maint-gate')
    syslog.syslog(syslog.LOG_INFO, 'allowed: %r' % (cmd[:120],))

def run(argv, stdin=None):
    log_ok()
    sys.stdout.flush()
    r = subprocess.run(argv, input=stdin, stdout=sys.stdout, stderr=sys.stderr)
    sys.exit(r.returncode)

if any(re.fullmatch(p, cmd, re.S) for p in doc['node']):
    log_ok(); os.execv('/bin/bash', ['bash', '-c', cmd])
if pol.get('upgrade') == 'dist-upgrade' and any(re.fullmatch(p, cmd, re.S) for p in doc['dist']):
    log_ok(); os.execv('/bin/bash', ['bash', '-c', cmd])
for p in doc['guestReboot']:
    m = re.fullmatch(p, cmd)
    if m:
        gid = int(m.group(1))
        if gid in pol.get('denyGuests', []) or gid in pol.get('noReboot', []):
            refuse('guest %d is left alone or never rebooted by policy' % gid, cmd)
        log_ok(); os.execv('/bin/bash', ['bash', '-c', cmd])
for p in doc['guestExec']:
    m = re.fullmatch(p, cmd)
    if m:
        gid = int(m.group(1))
        if gid in pol.get('denyGuests', []):
            refuse('guest %d is excluded by policy' % gid, cmd)
        script = sys.stdin.read()
        if script not in doc['scripts']:
            refuse('not a known guest maintenance script', cmd)
        run(['bash', '-c', cmd], script.encode())
refuse('not a scheduled-maintenance command', cmd)
`.replace('${GATE_PATTERNS_PATH}', GATE_PATTERNS_PATH).replace('${GATE_POLICY_PATH}', GATE_POLICY_PATH)

/** The shell command that installs the gate and its allow-list on a node (root-owned, not writable by others). */
export function installGateCommand(policy: NodeMaintPolicy): string {
  const py = zlibSafe(GATE_SOURCE), js = zlibSafe(JSON.stringify(gateDocument()))
  return [
    'set -e', 'umask 022', 'mkdir -p /usr/local/lib/hyperprox',
    `echo ${py} | base64 -d | gunzip > ${GATE_PATH}.new && chmod 755 ${GATE_PATH}.new && mv ${GATE_PATH}.new ${GATE_PATH}`,
    `echo ${js} | base64 -d | gunzip > ${GATE_PATTERNS_PATH}.new && chmod 644 ${GATE_PATTERNS_PATH}.new && mv ${GATE_PATTERNS_PATH}.new ${GATE_PATTERNS_PATH}`,
    `mkdir -p /etc/hyperprox && echo ${zlibSafe(JSON.stringify(policy))} | base64 -d | gunzip > ${GATE_POLICY_PATH}.new && chmod 644 ${GATE_POLICY_PATH}.new && mv ${GATE_POLICY_PATH}.new ${GATE_POLICY_PATH}`,
    'echo hp-gate-installed',
  ].join('; ')
}

/** The authorized_keys line: forced command, source address, nothing else granted. */
export function authorizedKeyLine(publicKey: string, fromAddress: string): string {
  if (!/^[0-9a-fA-F:.]+$/.test(fromAddress)) throw new Error('not an address')
  return `command="${GATE_PATH}",from="${fromAddress}",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding ${publicKey}`
}
