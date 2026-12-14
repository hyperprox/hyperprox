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
  installedVersionsCommand, nodeSimulateCommand, nodeUpgradeCommand,
} from '../updates/commands'
import { QUORUM_VOTES_COMMAND } from '../updates/reboots'
import { BOOT_ID } from '../updates/runner'

export const GATE_PATH = '/usr/local/lib/hyperprox/maint-gate'
export const GATE_PATTERNS_PATH = '/usr/local/lib/hyperprox/maint-gate.json'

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

export const GATE_SOURCE = String.raw`#!/usr/bin/env python3
# HyperProx maintenance gate: the forced command of the scheduler's SSH key. Runs SSH_ORIGINAL_COMMAND only when it
# fully matches an allowed pattern (maint-gate.json, root-owned); refuses and logs everything else.
import json, os, re, stat, sys, syslog

PATTERNS = os.environ.get('HP_GATE_PATTERNS', '${GATE_PATTERNS_PATH}')

def refuse(why, cmd=''):
    syslog.openlog('hyperprox-maint-gate')
    syslog.syslog(syslog.LOG_WARNING, 'refused (%s): %r' % (why, cmd[:200]))
    sys.stderr.write('hyperprox-maint-gate: refused\n')
    sys.exit(126)

cmd = os.environ.get('SSH_ORIGINAL_COMMAND', '')
if not cmd:
    refuse('no command: this key has no shell')
try:
    st = os.stat(PATTERNS)
    if os.environ.get('HP_GATE_PATTERNS') is None and (st.st_uid != 0 or st.st_mode & (stat.S_IWGRP | stat.S_IWOTH)):
        refuse('allow-list is not root-only')
    pats = json.load(open(PATTERNS))
except Exception:
    refuse('allow-list unreadable', cmd)
if not any(re.fullmatch(p, cmd, re.S) for p in pats):
    refuse('not a scheduled-maintenance command', cmd)
syslog.openlog('hyperprox-maint-gate')
syslog.syslog(syslog.LOG_INFO, 'allowed: %r' % (cmd[:120],))
os.execv('/bin/bash', ['bash', '-c', cmd])
`.replace('${GATE_PATTERNS_PATH}', GATE_PATTERNS_PATH)

/** The shell command that installs the gate and its allow-list on a node (root-owned, not writable by others). */
export function installGateCommand(): string {
  const py = zlibSafe(GATE_SOURCE), js = zlibSafe(JSON.stringify(allowedCommandPatterns()))
  return [
    'set -e', 'umask 022', 'mkdir -p /usr/local/lib/hyperprox',
    `echo ${py} | base64 -d | gunzip > ${GATE_PATH}.new && chmod 755 ${GATE_PATH}.new && mv ${GATE_PATH}.new ${GATE_PATH}`,
    `echo ${js} | base64 -d | gunzip > ${GATE_PATTERNS_PATH}.new && chmod 644 ${GATE_PATTERNS_PATH}.new && mv ${GATE_PATTERNS_PATH}.new ${GATE_PATTERNS_PATH}`,
    'echo hp-gate-installed',
  ].join('; ')
}

/** The authorized_keys line: forced command, source address, nothing else granted. */
export function authorizedKeyLine(publicKey: string, fromAddress: string): string {
  if (!/^[0-9a-fA-F:.]+$/.test(fromAddress)) throw new Error('not an address')
  return `command="${GATE_PATH}",from="${fromAddress}",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding ${publicKey}`
}
