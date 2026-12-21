// =============================================================================
//  MeshCentral — copy-paste install commands for one device group.
//
//  Every command is built from MeshCentral's OWN installers, the ones its "Add Agent" dialog offers:
//    Linux    /meshagents?script=1 (meshinstall.sh), run with the server address and the group's id
//    Windows  /meshagents?id=4&meshid=…&installflags=2 (the 64-bit agent with the group's settings inside), then
//             `-fullinstall`, the switch MeshCentral's own PowerShell installer uses; works on every release
//    macOS    /meshosxagent?id=10005&meshid=… (the Universal installer for the group); MeshCentral has no one-liner
//  The address is the one the owner saved (installBase validates it); the group id is checked against MESH_GROUP_ID.
//  Both are single-quoted in every command, and the id's `$`/`@` are escaped where it sits in a query string.
//  Nothing here talks to MeshCentral: the route asks it for the expiring invite (createInviteLink) and passes it in.
// =============================================================================

import { installBase, installGroupKey } from './install'

export type CommandKind = 'linux' | 'windows' | 'mac' | 'invite'
export const COMMAND_KINDS: readonly CommandKind[] = ['linux', 'windows', 'mac', 'invite']

export interface InstallCommandSet {
  linux:   string
  windows: string
  mac:     string
  /** The macOS installer's address, for "download it in the browser instead". */
  macDownload: string
  /** The Windows agent's address, when there is no invite link to share instead. */
  windowsDownload: string
}

/** The group id as it goes into a query string: MeshCentral's own UI escapes `$` and `@` there. */
const queryKey = (key: string) => key.replace(/\$/g, '%24').replace(/@/g, '%40')

export function installCommands(url: string, groupId: string): InstallCommandSet {
  const base = installBase(url)
  const key = installGroupKey(groupId)
  const q = queryKey(key)
  const script = `${base}/meshagents?script=1`
  const windowsDownload = `${base}/meshagents?id=4&meshid=${q}&installflags=2`
  const macDownload = `${base}/meshosxagent?id=10005&meshid=${q}`
  return {
    // The Add Agent line, with curl first and wget when curl is missing; sudo when there is one, else as root.
    linux: `(curl -fsSL '${script}' -o ./meshinstall.sh || wget -q '${script}' -O ./meshinstall.sh) && chmod 755 ./meshinstall.sh && (sudo -E ./meshinstall.sh '${base}' '${key}' || ./meshinstall.sh '${base}' '${key}')`,
    windows: `$f = Join-Path $env:TEMP 'meshagent.exe'; Invoke-WebRequest -UseBasicParsing '${windowsDownload}' -OutFile $f; & $f -fullinstall`,
    mac: `cd ~/Downloads && curl -fLOJ '${macDownload}' && open ~/Downloads`,
    macDownload,
    windowsDownload,
  }
}

/** Whether machines elsewhere can reach this address: false for a bare name or a private, loopback or link-local address. */
export function reachableFromAnywhere(url: string): boolean {
  let host: string
  try { host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase() } catch { return false }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.internal')) return false
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return !(a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127))
  }
  if (host.includes(':')) return !(host === '::1' || /^f[cd]/.test(host) || host.startsWith('fe80'))
  return host.includes('.')
}
