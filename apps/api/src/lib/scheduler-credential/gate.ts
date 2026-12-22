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
  GUEST_REBOOT_REQUIRED_SCRIPT, COMPOSE_LS_SCRIPT, guestRebootCommand, guestStartCommand, CEPH_PRESENT_COMMAND, NODE_APT_REFRESH_COMMAND,
} from '../updates/commands'
import { QUORUM_VOTES_COMMAND } from '../updates/reboots'
import { BOOT_ID } from '../updates/runner'
import { APT_RUNNING_SCRIPT, readHandoffCommand, readHandoffFlagsCommand } from '../updates/handoff'

export const GATE_PATH = '/usr/local/lib/hyperprox/maint-gate'
export const GATE_PATTERNS_PATH = '/usr/local/lib/hyperprox/maint-gate.json'
/** Root-only, node-local, written only at an admin unlock (never over the key): this node's allowed upgrade mode and the guests to leave alone. */
export const GATE_POLICY_PATH = '/etc/hyperprox/maint-policy'

/**
 * Written at unlock. `rebootAuto`: this node's policy says reboot: auto (a locked run may reboot it). `rebootGuests`: the guests
 * whose policy lets HyperProx restart them; only those may be stopped through HA (the first half of an HA guest's restart).
 */
export interface NodeMaintPolicy { upgrade: 'upgrade' | 'dist-upgrade'; rebootAuto: boolean; denyGuests: number[]; noReboot: number[]; rebootGuests?: number[]; denySubnets: string[] }
/** The cluster-wide reboot lock (a directory holding a stamp). The one place the gate writes under /etc/pve. */
export const CLUSTER_REBOOT_LOCK = '/etc/pve/priv/hyperprox-reboot.lock'
/**
 * An admin-signed-in run does not go through the gate, so it only looks at the cluster reboot lock: held by a reboot started in
 * the last 30 minutes (a locked run's, taken by the gate), it waits. Read-only: it never creates or removes anything under /etc/pve.
 */
export const REBOOT_LOCK_CHECK_COMMAND = `L=${CLUSTER_REBOOT_LOCK}; if [ -d "$L" ]; then a=$(( $(date +%s) - $(stat -c %Y "$L") )); if [ "$a" -lt 1800 ]; then echo "hp-reboot-lock-held $(cat "$L/stamp" 2>/dev/null)"; exit 1; fi; fi; echo hp-reboot-lock-free`
export const GATE_STATE_DIR = '/var/lib/hyperprox-gate'

const SENT = 'ZZSENTINELZZ'
const PARAM = '[A-Za-z0-9._:@+~-]+'
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const exact = (s: string) => `^${esc(s)}$`
const withParams = (s: string, sentinel: string, cls: string) => `^${esc(s).split(esc(sentinel)).join(cls)}$`

/** Every command a scheduled run may send to a node, as anchored regular expressions. */
export function allowedCommandPatterns(): string[] {
  const out: string[] = [
    CEPH_PRESENT_COMMAND, NODE_FACTS_COMMAND, nodeSimulateCommand('upgrade'), nodeUpgradeCommand('upgrade'), NODE_SERVICES_COMMAND, QUORUM_VOTES_COMMAND, BOOT_ID,
    CEPH_LAYOUT_COMMAND, CEPH_STATE_COMMAND, CEPH_OSD_DUMP_COMMAND, CEPH_NOOUT_SET, CEPH_NOOUT_UNSET, NODE_APT_REFRESH_COMMAND,
    ...(['mon', 'mgr', 'osd', 'mds'] as const).map(d => cephUnitsCommand(d)),
  ].map(exact)
  // Reading how a handoff went (one started while signed in, finished while locked): a file under one folder, by its ids.
  for (const c of [readHandoffCommand, readHandoffFlagsCommand]) out.push(withParams(c(SENT, SENT), SENT, '[A-Za-z0-9]+'))
  out.push(withParams(haMaintenance(SENT, false), SENT, PARAM))   // leaving maintenance restores normal: any node
  for (let n = 1; n <= 40; n++) out.push(withParams(installedVersionsCommand(Array(n).fill(SENT.toLowerCase())), SENT.toLowerCase(), '[a-z0-9][a-z0-9+.-]*'))
  for (let n = 1; n <= 40; n++) out.push(`^${esc(cephOsdOkToStopCommand(Array(n).fill(987654321))).split('987654321').join('[0-9]+')}$`)
  for (const d of ['mon', 'mds'] as const) for (let n = 1; n <= 12; n++) out.push(withParams(cephDaemonOkToStopCommand(d, Array(n).fill(SENT)), SENT, PARAM))
  return [...new Set(out)]
}

/** Allowed only on a node whose maint-policy file says dist-upgrade (the same held-package and Ceph guards as upgrade). */
export function distUpgradePatterns(): string[] { return [nodeUpgradeCommand('dist-upgrade'), nodeSimulateCommand('dist-upgrade')].map(exact) }

const cap = (src: string) => src.replace(PARAM, `(${PARAM})`)
/** Group 1 is the node: entering maintenance is allowed only for the node the gate runs on. */
export const MAINT_ENABLE_PATTERNS = [cap(withParams(haMaintenance(SENT, true), SENT, PARAM))]
/** Group 1 is the guest's type, group 2 its id. */
export const HA_START_PATTERNS = [withParams(haSetState(SENT, 'started'), SENT, '(ct|vm):([0-9]{1,9})')]
/** The first half of an HA guest's restart (it is set to started again right after). Same groups; only a guest in `rebootGuests`. */
export const HA_STOP_PATTERNS = [withParams(haSetState(SENT, 'stopped'), SENT, '(ct|vm):([0-9]{1,9})')]
/** Starting a guest that was running before its node was restarted and is not in HA. Group 1 is its id. */
export const GUEST_START_PATTERNS = (['lxc', 'qemu'] as const).map(t => `^${esc(guestStartCommand(t, 987654321)).split('987654321').join('([0-9]{1,9})')}$`)
export const REBOOT_PATTERNS = [exact(NODE_REBOOT_COMMAND)]

/** The scripts a locked run may put through a guest (read from stdin and compared whole), and the guest command shapes. */
export const GUEST_SCRIPTS: string[] = [GUEST_PENDING_SCRIPT, GUEST_REFRESH_SCRIPT, GUEST_UPGRADE_SCRIPT, GUEST_REBOOT_REQUIRED_SCRIPT, COMPOSE_LS_SCRIPT, APT_RUNNING_SCRIPT, 'true']
export const GUEST_EXEC_PATTERNS = ['^pct exec ([0-9]{1,9}) -- bash -s$', '^qm guest exec ([0-9]{1,9}) --timeout [0-9]{1,5} --pass-stdin 1 -- bash$']
export const GUEST_REBOOT_PATTERNS = [`^${esc(guestRebootCommand('lxc', 987654321)).split('987654321').join('([0-9]{1,9})')}$`, `^${esc(guestRebootCommand('qemu', 987654321)).split('987654321').join('([0-9]{1,9})')}$`]

/** What the node's gate reads: node commands, dist-upgrade commands, guest scripts, guest command shapes. */
export function gateDocument() {
  return { node: allowedCommandPatterns(), dist: distUpgradePatterns(), maintEnable: MAINT_ENABLE_PATTERNS, haStart: HA_START_PATTERNS, haStop: HA_STOP_PATTERNS, guestStart: GUEST_START_PATTERNS, reboot: REBOOT_PATTERNS, scripts: GUEST_SCRIPTS, guestExec: GUEST_EXEC_PATTERNS, guestReboot: GUEST_REBOOT_PATTERNS }
}

const GATE_TEMPLATE = String.raw`#!/usr/bin/env python3
# HyperProx maintenance gate: the forced command of the scheduler's SSH key. Runs SSH_ORIGINAL_COMMAND only when it
# fully matches an allowed pattern (maint-gate.json, root-owned) and the node's own policy file allows it; refuses and
# logs everything else. Reads no environment settings: its files are fixed.
import json, os, re, socket, stat, subprocess, sys, syslog, time, ipaddress

DOC, POL, STATE, RR, COROSYNC, LOCK = __DOC__, __POL__, __STATE__, __RR__, __COROSYNC__, __LOCK__
HOST = __HOST__ or socket.gethostname().split('.')[0]
CHECK_OWNER = __CHECK_OWNER__
os.environ['PATH'] = os.environ.get('PATH', '') + ':/usr/sbin:/sbin'

def refuse(why, cmd=''):
    syslog.openlog('hyperprox-maint-gate')
    syslog.syslog(syslog.LOG_WARNING, 'refused (%s): %r' % (why, cmd[:200]))
    sys.stderr.write('hyperprox-maint-gate: refused (%s)\n' % why)   # the run's report says why, not only the node's syslog
    sys.exit(126)

def root_only(path):
    st = os.stat(path)
    return (not CHECK_OWNER) or (st.st_uid == 0 and not st.st_mode & (stat.S_IWGRP | stat.S_IWOTH))

def load(path):
    if not root_only(path):
        raise ValueError('not root-only')
    return json.load(open(path))

cmd = os.environ.get('SSH_ORIGINAL_COMMAND', '')
if not cmd:
    refuse('no command: this key has no shell')
try:
    doc = load(DOC)
except Exception:
    refuse('allow-list unreadable', cmd)
try:
    pol = load(POL)
    assert isinstance(pol, dict) and pol.get('upgrade') in ('upgrade', 'dist-upgrade')
    deny = set(int(x) for x in pol['denyGuests']); noreb = set(int(x) for x in pol['noReboot'])
    subnets = [ipaddress.ip_network(x, strict=False) for x in pol['denySubnets']]
    reboot_auto = pol['rebootAuto'] is True
    may_stop = set(int(x) for x in pol.get('rebootGuests', []))
except Exception:
    pol = None   # missing or unparsable: fail closed for everything that depends on it

def log_ok():
    syslog.openlog('hyperprox-maint-gate')
    syslog.syslog(syslog.LOG_INFO, 'allowed: %r' % (cmd[:120],))

def sh(argv):
    r = subprocess.run(argv, capture_output=True, text=True)
    return r.returncode, r.stdout + r.stderr

def guest_ok(kind, gid):
    """kind: pct or qm. The app's rules: excluded id, hyperprox-ignore tag, excluded subnet. Any doubt: refuse."""
    if pol is None:
        refuse('node policy missing or unreadable: no guest actions', cmd)
    if gid in deny:
        refuse('guest %d is excluded by policy' % gid, cmd)
    rc, out = sh([kind, 'config', str(gid)])
    if rc != 0:
        refuse('guest %d config unreadable' % gid, cmd)
    for line in out.splitlines():
        k, _, v = line.partition(':')
        if k.strip() == 'tags' and 'hyperprox-ignore' in re.split(r'[;,\s]+', v.strip().lower()):
            refuse('guest %d carries hyperprox-ignore' % gid, cmd)
        for ip in re.findall(r'ip=([0-9.]+)', v) if k.startswith('net') else []:
            if any(ipaddress.ip_address(ip) in n for n in subnets):
                refuse('guest %d is on an excluded subnet' % gid, cmd)

def go(argv=None):
    log_ok()
    if 'noout' in cmd or 'node-maintenance' in cmd:
        syslog.syslog(syslog.LOG_NOTICE, 'state change: %s' % cmd[:120])
    if argv is None:
        os.execv('/bin/bash', ['bash', '-c', cmd])
    sys.stdout.flush()
    sys.exit(subprocess.run(argv[0], input=argv[1], stdout=sys.stdout, stderr=sys.stderr).returncode)

def cluster_safe():
    if not os.path.exists(COROSYNC):
        return True   # a single node: no cluster to protect
    rc, out = sh(['pvecm', 'status'])
    if rc != 0 or not re.search(r'Quorate:\s+Yes', out):
        refuse('cluster is not quorate', cmd)
    ev = re.search(r'Expected votes:\s+(\d+)', out); tv = re.search(r'Total votes:\s+(\d+)', out)
    if not ev or not tv or ev.group(1) != tv.group(1):
        refuse('not every node is online (total votes differ from expected votes)', cmd)
    rc, out = sh(['pvesh', 'get', '/nodes', '--output-format', 'json'])
    try:
        nodes = json.loads(out)
        assert rc == 0 and nodes
        for n in nodes:
            if n.get('status') != 'online' or float(n.get('uptime', 0)) < 1800:
                refuse('node %s is offline or booted less than 30 minutes ago' % n.get('node'), cmd)
    except SystemExit:
        raise
    except Exception:
        refuse('node uptimes unreadable', cmd)
    rc, out = sh(['ha-manager', 'status'])
    if rc != 0:
        refuse('HA status unreadable', cmd)
    for line in out.splitlines():
        m = re.match(r'lrm\s+(\S+)\s+\(.*maintenance', line)
        if m and m.group(1) != HOST:
            refuse('node %s is already in maintenance' % m.group(1), cmd)

def newest_kernel_differs():
    # stdout only: a login shell's own complaints on stderr (a broken ~/.bashrc) are not a kernel name
    r = subprocess.run(['bash', '-c', "ls -1 /boot/vmlinuz-* 2>/dev/null | sed 's#.*/vmlinuz-##' | sort -V | tail -1"], capture_output=True, text=True)
    out = r.stdout.strip()
    return r.returncode == 0 and out != '' and out != os.uname().release

if any(re.fullmatch(p, cmd, re.S) for p in doc['node']):
    go()
if any(re.fullmatch(p, cmd, re.S) for p in doc['dist']):
    if pol is None or pol['upgrade'] != 'dist-upgrade':
        refuse('this node is not set to dist-upgrade', cmd)
    go()
for p in doc['maintEnable']:
    m = re.fullmatch(p, cmd, re.S)
    if m:
        if m.group(1).strip("'") != HOST:
            refuse('maintenance only for this node (%s)' % HOST, cmd)
        go()
def take_cluster_lock():
    """One reboot at a time across the cluster: an atomic mkdir in the cluster filesystem, holding a stamp (node, time).
    Refused while one younger than 30 minutes exists; an older one is stale and is removed first. The only write there."""
    stamp = LOCK + '/stamp'
    for attempt in (0, 1):
        try:
            os.mkdir(LOCK, 0o700)
        except FileExistsError:
            try:
                age = time.time() - os.stat(LOCK).st_mtime
            except OSError:
                refuse('the cluster reboot lock cannot be read', cmd)
            if age < 1800:
                refuse('another reboot was started in the last 30 minutes (cluster reboot lock)', cmd)
            if attempt:
                refuse('the stale cluster reboot lock could not be replaced', cmd)
            try:
                try:
                    os.unlink(stamp)
                except FileNotFoundError:
                    pass
                os.rmdir(LOCK)
            except OSError:
                refuse('the stale cluster reboot lock could not be removed', cmd)
            continue
        except OSError:
            refuse('the cluster reboot lock could not be taken', cmd)
        try:
            with open(stamp, 'w') as f:
                f.write('%s %d\n' % (HOST, int(time.time())))
        except OSError:
            try:
                os.rmdir(LOCK)
            except OSError:
                pass
            refuse('the cluster reboot lock could not be stamped', cmd)
        return

for p in doc['reboot']:
    if re.fullmatch(p, cmd):
        if pol is None or not reboot_auto:
            refuse('this node is not set to reboot automatically', cmd)
        if not (os.path.exists(RR) or newest_kernel_differs()):
            refuse('no reboot is needed (no reboot-required file, running the newest kernel)', cmd)
        try:
            if time.time() - os.stat(STATE + '/last-reboot').st_mtime < 6 * 3600:
                refuse('this node was already rebooted in the last 6 hours', cmd)
        except FileNotFoundError:
            pass
        cluster_safe()
        take_cluster_lock()
        os.makedirs(STATE, mode=0o700, exist_ok=True)
        open(STATE + '/last-reboot', 'w').close()
        go()
for p in doc['haStart']:
    m = re.fullmatch(p, cmd)
    if m:
        guest_ok('pct' if m.group(1) == 'ct' else 'qm', int(m.group(2)))
        go()
for p in doc['haStop']:
    m = re.fullmatch(p, cmd)
    if m:
        gid = int(m.group(2))
        if pol is None or gid in noreb or gid not in may_stop:
            refuse('the policy does not let guest %d be restarted' % gid, cmd)
        guest_ok('pct' if m.group(1) == 'ct' else 'qm', gid)
        go()
for p in doc['guestStart']:
    m = re.fullmatch(p, cmd)
    if m:
        guest_ok(cmd.split()[0], int(m.group(1)))
        go()
for p in doc['guestReboot']:
    m = re.fullmatch(p, cmd)
    if m:
        gid = int(m.group(1))
        if pol is None or gid in noreb:
            refuse('guest %d is never rebooted by policy, or there is no policy' % gid, cmd)
        guest_ok(cmd.split()[0], gid)
        go()
for p in doc['guestExec']:
    m = re.fullmatch(p, cmd)
    if m:
        gid = int(m.group(1))
        script = sys.stdin.read()
        if script not in doc['scripts']:
            refuse('not a known guest maintenance script', cmd)
        guest_ok(cmd.split()[0], gid)
        go((['bash', '-c', cmd], script.encode()))
refuse('not a scheduled-maintenance command', cmd)
`

export interface GateBuild { doc: string; pol: string; state: string; reboot: string; host: string | null; corosync: string; checkOwner: boolean; lock?: string }
const SHIPPED: GateBuild = { doc: GATE_PATTERNS_PATH, pol: GATE_POLICY_PATH, state: GATE_STATE_DIR, reboot: '/var/run/reboot-required', host: null, corosync: '/etc/pve/corosync.conf', checkOwner: true, lock: CLUSTER_REBOOT_LOCK }

/** The gate's source with its fixed paths filled in. Tests build a copy that points at a temp folder; the shipped one has no overrides. */
export function gateSource(b: GateBuild = SHIPPED): string {
  return GATE_TEMPLATE.replace('__DOC__', JSON.stringify(b.doc)).replace('__POL__', JSON.stringify(b.pol)).replace('__STATE__', JSON.stringify(b.state))
    .replace('__RR__', JSON.stringify(b.reboot)).replace('__COROSYNC__', JSON.stringify(b.corosync)).replace('__HOST__', b.host ? JSON.stringify(b.host) : 'None').replace('__LOCK__', JSON.stringify(b.lock ?? CLUSTER_REBOOT_LOCK)).replace('__CHECK_OWNER__', b.checkOwner ? 'True' : 'False')
}
export const GATE_SOURCE = gateSource()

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
  return `restrict,command="${GATE_PATH}",from="${fromAddress}",no-user-rc ${publicKey}`
}
