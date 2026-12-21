// =============================================================================
//  MeshCentral — "Add a machine": putting a device group's own agent on a machine.
//
//  Linux machines (containers, VMs, hand-added hosts) run MeshCentral's own installer for the chosen group, exactly
//  the one-line command MeshCentral's Add Agent page shows: fetch /meshagents?script=1 from the MeshCentral address,
//  run it with the group's id. The script reaches the machine through Remote access's executor (lib/remote/
//  executor.ts): `pct exec` from the node for a container, the qemu guest agent (or the saved Deck login) for a VM,
//  the saved Deck login for a hand-added host. It goes on stdin; nothing is staged on the node.
//
//  Windows and Mac machines get an install link instead (MeshCentral's own invitation page for the group, which offers
//  that group's installers). The agent then connects to MeshCentral's agent address (agentAliasDNS), which MeshCentral
//  writes into the group's settings file itself.
//
//  The group id is not a secret, but it is the key to joining that group, so it is only ever sent to the machine.
// =============================================================================

import type { Fleet, FleetDevice } from './fleet'

export const MESH_GROUP_ID = /^mesh\/[A-Za-z0-9._-]{0,64}\/[A-Za-z0-9@$_-]{8,128}$/

/** The id MeshCentral's installer takes: the last part of the group id. Throws on anything that is not one. */
export function installGroupKey(groupId: string): string {
  if (!MESH_GROUP_ID.test(groupId)) throw new Error('That is not a MeshCentral device group.')
  return groupId.split('/')[2]
}

/** The MeshCentral address the installer is fetched from: https or http, no credentials, no query, trailing slash dropped. */
export function installBase(url: string): string {
  let u: URL
  try { u = new URL(url) } catch { throw new Error('The MeshCentral address is not a valid web address.') }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('The MeshCentral address must start with https:// or http://.')
  if (u.username || u.password) throw new Error('The MeshCentral address must not carry a login.')
  const out = `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`
  if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+(\/[A-Za-z0-9._~\/-]*)?$/.test(out)) throw new Error('The MeshCentral address has characters HyperProx will not put in a command.')
  return out
}

/** Why the installer will not be fetched over this connection, or null when it may be. */
export function installTransportProblem(o: { url: string; insecureTLS?: boolean; pinned?: boolean }): string | null {
  if (!/^https:\/\//i.test(installBase(o.url))) {
    return 'HyperProx installs the agent only from an https:// MeshCentral address: the installer runs as root, so it must not be fetched over plain http. Use the install link instead, or give MeshCentral an https address.'
  }
  if (o.pinned) {
    return 'MeshCentral uses a certificate that only HyperProx has been told to trust, so a machine\'s wget or curl could not check it and HyperProx will not have a machine run an installer fetched that way. Use the install link instead, or give MeshCentral a trusted certificate.'
  }
  if (o.insecureTLS) {
    return 'MeshCentral is set to skip certificate checks, so HyperProx will not have a machine run an installer fetched that way (anyone in between could swap it). Give MeshCentral a trusted certificate, or use the install link instead.'
  }
  return null
}

/**
 * The script a Linux machine runs (as root, on stdin through bash). It needs wget or curl and installs wget with
 * the system's package manager when neither is there. Prints HPX-MESH-INSTALLED on success. Everything it
 * interpolates was validated above, and is single-quoted. The installer is fetched over https with the certificate
 * checked, never over http and never with checks off: it runs as root.
 */
export function linuxInstallScript(o: { url: string; groupId: string; insecureTLS?: boolean }): string {
  const problem = installTransportProblem(o)
  if (problem) throw new Error(problem)
  const base = installBase(o.url)
  const key = installGroupKey(o.groupId)
  return [
    'set -eu',
    `SERVER='${base}'`,
    `GROUP='${key}'`,
    'if [ "$(id -u)" != 0 ]; then echo "HyperProx needs root on this machine to install the agent." >&2; exit 3; fi',
    'if ! command -v wget >/dev/null 2>&1 && ! command -v curl >/dev/null 2>&1; then',
    '  echo "Installing wget..."',
    '  if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq wget >/dev/null',
    '  elif command -v dnf >/dev/null 2>&1; then dnf install -y -q wget',
    '  elif command -v yum >/dev/null 2>&1; then yum install -y -q wget',
    '  elif command -v apk >/dev/null 2>&1; then apk add -q wget bash',
    '  else echo "This machine has neither wget nor curl, and no package manager HyperProx knows." >&2; exit 4; fi',
    'fi',
    'command -v bash >/dev/null 2>&1 || { echo "MeshCentral\'s installer needs bash on this machine." >&2; exit 5; }',
    'WORK=$(mktemp -d)',
    'trap \'rm -rf "$WORK"\' EXIT',
    'cd "$WORK"',
    'echo "Downloading the installer from MeshCentral..."',
    'if command -v wget >/dev/null 2>&1; then wget -q --https-only -O meshinstall.sh "$SERVER/meshagents?script=1"; else curl -fsS --proto =https -o meshinstall.sh "$SERVER/meshagents?script=1"; fi',
    'head -c 2 meshinstall.sh | grep -q "#!" || { echo "MeshCentral did not send its install script." >&2; exit 6; }',
    'echo "Running MeshCentral\'s installer for the group..."',
    'bash ./meshinstall.sh "$SERVER" "$GROUP" 2>&1 | tail -n 20',
    'for i in 1 2 3 4 5 6 7 8 9 10; do',
    '  if pgrep -x meshagent >/dev/null 2>&1 || systemctl is-active --quiet meshagent 2>/dev/null; then echo HPX-MESH-INSTALLED; exit 0; fi',
    '  sleep 2',
    'done',
    'echo "The installer finished but the Mesh Agent is not running." >&2',
    'exit 7',
    '',
  ].join('\n')
}

/** Output kept for the person: control characters removed, the group key never shown, at most the last 30 lines. */
export function installLog(output: string, groupId?: string): string[] {
  let t = output.replace(/\r/g, '\n').replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
  if (groupId && MESH_GROUP_ID.test(groupId)) t = t.split(groupId.split('/')[2]).join('<group>')
  return t.split('\n').map(l => l.trimEnd().slice(0, 300)).filter(Boolean).slice(-30)
}

export interface InstallHint { name: string; macs?: string[] }

const key = (s: string | null | undefined) => (s ?? '').toLowerCase().split('.')[0].replace(/[^a-z0-9]/g, '')

/**
 * The device that the install produced: online, in the group, and either new since `before` or matching the machine
 * by network card or name. A network card wins; then one new device whose name matches; then the only new device.
 * Null while it has not appeared.
 */
export function findInstalled(before: Pick<Fleet, 'devices'> | null, after: Pick<Fleet, 'devices'>, groupId: string, hint: InstallHint): FleetDevice | null {
  const old = new Set((before?.devices ?? []).filter(d => d.online).map(d => d.id))
  const inGroup = after.devices.filter(d => d.groupId === groupId && d.online)
  const macs = new Set((hint.macs ?? []).map(m => m.toUpperCase()))
  const byMac = inGroup.filter(d => d.macs.some(m => macs.has(m)))
  if (byMac.length === 1) return byMac[0]
  const fresh = inGroup.filter(d => !old.has(d.id))
  const k = key(hint.name)
  const byName = fresh.filter(d => k.length >= 2 && (key(d.name) === k || key(d.hostname) === k))
  if (byName.length === 1) return byName[0]
  if (fresh.length === 1) return fresh[0]
  return null
}
