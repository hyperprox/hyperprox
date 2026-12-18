// =============================================================================
//  HyperProx — "Add HyperProx's key": the fix for a Deck pane whose key was refused
//
//  A container made after the Deck's key was handed out (by hand, by the Catalogue, by anyone) has no
//  /root/.ssh/authorized_keys, so its pane is refused. When the pane is a Proxmox container HyperProx manages, on
//  the home cluster or on a connected remote server, HyperProx can put the key there itself:
//
//    * Only the PUBLIC half goes anywhere. It is worked out from the Deck's own saved key (the one the pane just
//      tried), labelled hyperprox-terminal, and written inside the container from its node (`pct exec`, over the
//      node login HyperProx already has), so the container needs neither networking nor a working login.
//    * The write is idempotent: /root/.ssh is made 0700, authorized_keys 0600, and the line is appended only when
//      that key is not already in the file. Nothing else in the file is touched.
//    * A container tagged public, demo or untrusted (a Proxmox tag; "public-demo" and "demo_site" count too) is
//      never given the key. HyperProx says why and does nothing.
//    * VMs, hand-added machines that are not one of the clusters' containers, plug-in devices and logins for
//      anyone but root get the one-line command to run by hand instead, with a copy button.
//
//  The browser never names the container, the node or the key: all three are worked out here from the pane's id.
// =============================================================================

import { isIP } from 'node:net'
import { createHash } from 'node:crypto'
import { getCredential } from './credentials'
import { CREDENTIAL_CATEGORY, CRED_PROVIDER, SHARED_CREDENTIAL_ID, type TerminalCredential } from './ssh-broker'

const { utils } = require('ssh2') as typeof import('ssh2')

/** The label on the line HyperProx adds. The same one the Deck's key has always carried. */
export const TERMINAL_KEY_COMMENT = 'hyperprox-terminal'

/** Proxmox tag words that mean "never give HyperProx's key to this guest". */
export const UNTRUSTED_TAG_WORDS = ['public', 'demo', 'untrusted'] as const

const KEY_TYPES = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)$/

/**
 * The public line (`<type> <base64> hyperprox-terminal`) for a saved private key, or null when it has none or it
 * cannot be read. The private key itself never leaves this function.
 */
export function publicKeyLine(cred: Pick<TerminalCredential, 'privateKey' | 'passphrase'> | null | undefined): string | null {
  if (!cred?.privateKey) return null
  let parsed: any
  try { parsed = utils.parseKey(cred.privateKey, cred.passphrase) } catch { return null }
  if (!parsed || parsed instanceof Error) return null
  const k = Array.isArray(parsed) ? parsed[0] : parsed
  const type = String(k?.type ?? '')
  if (!KEY_TYPES.test(type) || typeof k.getPublicSSH !== 'function') return null
  const body = Buffer.from(k.getPublicSSH()).toString('base64')
  return checkedLine(`${type} ${body} ${TERMINAL_KEY_COMMENT}`)
}

/** A public key line HyperProx will write: a known type, base64, and its own label. Throws on anything else. */
export function checkedLine(line: string): string {
  const parts = String(line ?? '').trim().split(/\s+/)
  if (parts.length !== 3 || !KEY_TYPES.test(parts[0]) || !/^[A-Za-z0-9+/]+={0,2}$/.test(parts[1]) || parts[2] !== TERMINAL_KEY_COMMENT) {
    throw new Error('Not a public key HyperProx would add.')
  }
  return parts.join(' ')
}

/** The tag that marks a guest as public, demo or untrusted, or null. Proxmox separates tags with ; , or spaces. */
export function untrustedTag(tags: unknown): string | null {
  for (const raw of String(tags ?? '').split(/[;,\s]+/)) {
    const tag = raw.trim().toLowerCase()
    if (!tag) continue
    if (tag.split(/[-_.]+/).some(w => (UNTRUSTED_TAG_WORDS as readonly string[]).includes(w))) return tag
  }
  return null
}

/**
 * The script run inside the container (as its root, through `pct exec`). Fixed text; the only value is a checked
 * public key line. Prints HPX-KEY added|present, then HPX-KEY-COUNT with how many lines carry that key.
 */
export function addKeyScript(line: string): string {
  const pk = checkedLine(line)
  const body = pk.split(' ')[1]
  return [
    'set -e',
    'umask 077',
    'mkdir -p /root/.ssh',
    'chmod 700 /root/.ssh',
    'f=/root/.ssh/authorized_keys',
    'touch "$f"',
    'chmod 600 "$f"',
    `if grep -qF -- '${body}' "$f"; then echo "HPX-KEY present"; else`,
    // A file that does not end in a newline would otherwise have the key glued to its last line.
    '  if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then printf \'\\n\' >> "$f"; fi',
    `  printf '%s\\n' '${pk}' >> "$f"`,
    '  echo "HPX-KEY added"',
    'fi',
    `echo "HPX-KEY-COUNT $(grep -cF -- '${body}' "$f")"`,
  ].join('\n') + '\n'
}

/** The same, as one line to paste into a root shell on the machine. Public key only. */
export function manualAddKeyCommand(line: string, user = 'root'): string {
  const pk = checkedLine(line)
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new Error('Not a user name.')
  const home = user === 'root' ? '/root' : `/home/${user}`
  return `mkdir -p ${home}/.ssh && chmod 700 ${home}/.ssh && touch ${home}/.ssh/authorized_keys && chmod 600 ${home}/.ssh/authorized_keys && (grep -qF '${pk.split(' ')[1]}' ${home}/.ssh/authorized_keys || echo '${pk}' >> ${home}/.ssh/authorized_keys)`
}

// ---------------------------------------------------------------------------
//  Which container a pane is, and what may be done about it
// ---------------------------------------------------------------------------

export interface KeyFixContainer {
  clusterId: string
  /** The server's name as HyperProx shows it ("Home cluster" for home). */
  clusterName: string
  node: string
  vmid: number
  name: string
  tags: string
}

export type KeyFixPlan =
  /** HyperProx can add the key itself. */
  | { offer: 'fix'; words: string; container: { clusterName: string; node: string; vmid: number; name: string } }
  /** It will not: the container is tagged public, demo or untrusted. */
  | { offer: 'refused'; words: string }
  /** It cannot: a VM, a machine outside the clusters, another user. The command to run there by hand. */
  | { offer: 'manual'; words: string; command: string }
  /** There is no saved key to add (password logins only). */
  | { offer: 'none'; words: string }

export interface KeyFixDeps {
  /** The pane's logins, keys first, as the Deck tries them. */
  logins(id: string): Promise<TerminalCredential[]>
  /** The address a hand-added host (ssh-*) was saved with, or null. */
  manualAddress(id: string): Promise<string | null>
  /** The home cluster's id and name, then every connected remote server's. */
  clusters(): Array<{ id: string; name: string }>
  /** A cluster's guests (Proxmox /cluster/resources), read in that cluster's context. */
  resources(clusterId: string): Promise<any[]>
  /** A container's config in that cluster, for its address. */
  containerConfig(clusterId: string, node: string, vmid: number): Promise<Record<string, any> | null>
  /** Run a script inside a container from its node. Null when HyperProx has no login for that node. */
  runInContainer(c: KeyFixContainer, script: string): Promise<{ code: number; output: string } | null>
  audit(action: string, resource: string, details: Record<string, unknown>): Promise<void>
}

export class KeyFixRefusal extends Error {
  constructor(message: string, readonly status = 400) { super(message); this.name = 'KeyFixRefusal' }
}

const LXC_ID = /^lxc-(\d{1,9})$/
const QEMU_ID = /^qemu-(\d{1,9})$/
const MANUAL_ID = /^ssh-[a-z0-9._-]{1,60}$/

function ipOf(config: Record<string, any> | null): string[] {
  const out: string[] = []
  for (const [k, v] of Object.entries(config ?? {})) {
    if (!/^net\d+$/.test(k) || typeof v !== 'string') continue
    const m = v.match(/(?:^|,)ip=([0-9.]+)(?:\/\d+)?/)
    if (m && m[1] !== '0.0.0.0') out.push(m[1])
  }
  return out
}

/** The managed container a pane is, or null when it is none (a VM, a plug-in device, a machine outside the clusters). */
export async function containerForPane(id: string, deps: KeyFixDeps): Promise<KeyFixContainer | null> {
  const [home, ...remotes] = deps.clusters()
  const asContainer = (cluster: { id: string; name: string }, r: any): KeyFixContainer => ({
    clusterId: cluster.id, clusterName: cluster.name, node: String(r.node), vmid: Number(r.vmid), name: String(r.name ?? r.vmid), tags: String(r.tags ?? ''),
  })
  const lxc = LXC_ID.exec(id)
  if (lxc) {
    const g = (await deps.resources(home.id)).find(r => r?.type === 'lxc' && Number(r?.vmid) === Number(lxc[1]))
    return g ? asContainer(home, g) : null
  }
  if (!MANUAL_ID.test(id)) return null
  // A hand-added host is one of the clusters' containers when its saved address is that container's address. Private
  // addresses repeat between sites, so every cluster is asked, and an address that more than one container has is
  // refused: the key must never go to a container the person did not mean.
  const address = await deps.manualAddress(id)
  if (!address || isIP(address) !== 4) return null
  const hits: KeyFixContainer[] = []
  for (const cluster of [home, ...remotes]) {
    let res: any[]
    try { res = await deps.resources(cluster.id) } catch { continue }
    const running = res.filter(r => r?.type === 'lxc' && r?.status === 'running' && !r?.template)
    const configs = await Promise.all(running.map(r => deps.containerConfig(cluster.id, String(r.node), Number(r.vmid)).catch(() => null)))
    running.forEach((r, i) => { if (ipOf(configs[i]).includes(address)) hits.push(asContainer(cluster, r)) })
  }
  if (hits.length > 1) {
    throw new KeyFixRefusal(`${address} belongs to more than one container (${hits.map(h => `CT ${h.vmid} on ${h.clusterName}`).join(', ')}), so HyperProx cannot tell which one this host is and will not add its key. Run the command by hand on the right machine.`, 409)
  }
  return hits[0] ?? null
}

/** What the refusal banner offers for this pane. Never throws for an ordinary pane; reads only. */
export async function planKeyFix(id: string, deps: KeyFixDeps): Promise<KeyFixPlan> {
  const logins = await deps.logins(id)
  const keyLogin = logins.find(c => !!c.privateKey)
  const line = publicKeyLine(keyLogin)
  if (!line) return { offer: 'none', words: 'HyperProx has no key saved for this host, so there is no key to add. Save a key for it, or check the saved password.' }
  const user = keyLogin!.username || 'root'
  const manual = (why: string): KeyFixPlan => ({ offer: 'manual', words: `${why} Run this once on that machine as ${user === 'root' ? 'root' : user}, then reconnect:`, command: manualAddKeyCommand(line, user) })

  if (QEMU_ID.test(id)) return manual('This is a VM, so HyperProx cannot add its key from the node.')
  let c: KeyFixContainer | null
  try { c = await containerForPane(id, deps) }
  catch (e) { if (e instanceof KeyFixRefusal) return { offer: 'refused', words: e.message }; throw e }
  if (!c) return manual('This machine is not one of your Proxmox containers, so HyperProx cannot add its key for you.')
  const flagged = untrustedTag(c.tags)
  if (flagged) return { offer: 'refused', words: `${c.name} (CT ${c.vmid}) is tagged "${flagged}", so HyperProx will not add its key there. Containers marked public, demo or untrusted never get HyperProx's key. Sign in with a password, or remove the tag if the container should be trusted.` }
  if (user !== 'root') return manual(`HyperProx adds its key for root only, and this host signs in as ${user}.`)
  return {
    offer: 'fix',
    words: `${c.name} (CT ${c.vmid}) does not have HyperProx's key yet. HyperProx can add it from ${c.node}: only the public key, as one line labelled ${TERMINAL_KEY_COMMENT} in root's authorized_keys.`,
    container: { clusterName: c.clusterName, node: c.node, vmid: c.vmid, name: c.name },
  }
}

/**
 * Add the key. Everything is worked out again here: the pane's container, its tags, the key. The browser's only
 * part is saying yes. Audited before anything is written; an untrusted or unmanaged container is refused.
 */
export async function applyKeyFix(id: string, o: { by: string; tokenName?: string; confirmed: boolean }, deps: KeyFixDeps): Promise<{ added: boolean; words: string }> {
  if (!o.confirmed) throw new KeyFixRefusal('Confirm adding HyperProx\'s key first.')
  const logins = await deps.logins(id)
  const keyLogin = logins.find(c => !!c.privateKey)
  const line = publicKeyLine(keyLogin)
  if (!line) throw new KeyFixRefusal('HyperProx has no key saved for this host, so there is no key to add.')
  if ((keyLogin!.username || 'root') !== 'root') throw new KeyFixRefusal('HyperProx adds its key for root only.')
  const c = QEMU_ID.test(id) ? null : await containerForPane(id, deps)
  if (!c) throw new KeyFixRefusal('HyperProx can add its key only to a Proxmox container it manages. Use the command shown instead.')
  const flagged = untrustedTag(c.tags)
  if (flagged) throw new KeyFixRefusal(`${c.name} (CT ${c.vmid}) is tagged "${flagged}", so HyperProx will not add its key there.`, 403)

  const fingerprint = keyFingerprint(line)
  await deps.audit('terminal.key.add', `${c.clusterId}:lxc:${c.vmid}`, {
    by: o.by, ...(o.tokenName ? { tokenName: o.tokenName } : {}), host: id, server: c.clusterName, node: c.node, vmid: c.vmid, name: c.name, key: fingerprint, label: TERMINAL_KEY_COMMENT,
  })
  const r = await deps.runInContainer(c, addKeyScript(line))
  if (!r) throw new KeyFixRefusal(`HyperProx has no login for ${c.node}, so it cannot reach CT ${c.vmid}. Add the node's login under Settings, Setup checklist, or run the command by hand.`, 409)
  if (r.code !== 0 || !/^HPX-KEY-COUNT [1-9]\d*\s*$/m.test(r.output)) {
    throw new KeyFixRefusal(/not running|is not running/i.test(r.output) ? `CT ${c.vmid} is not running. Start it, then try again.` : `Adding the key inside CT ${c.vmid} did not work. The details are in the log.`, 502)
  }
  const added = /^HPX-KEY added\s*$/m.test(r.output)
  return { added, words: added ? `HyperProx's key was added to ${c.name} (CT ${c.vmid}). Reconnecting.` : `${c.name} (CT ${c.vmid}) already had HyperProx's key. Reconnecting.` }
}

/** SHA256 fingerprint of a public key line, as ssh-keygen -l prints it: what the audit keeps instead of the key. */
export function keyFingerprint(line: string): string {
  return 'SHA256:' + createHash('sha256').update(Buffer.from(checkedLine(line).split(' ')[1], 'base64')).digest('base64').replace(/=+$/, '')
}

// ---------------------------------------------------------------------------
//  Containers HyperProx creates: the Deck's key from the start
// ---------------------------------------------------------------------------

/** The container an installer is about to create, as the key decision needs it. */
export interface NewContainer {
  node:     string
  vmid:     number
  hostname: string
  /** The Proxmox tags the create sets (raw text as Proxmox takes it), if any. */
  tags?:    string
}

/** How an installer asks for the Deck's key for the container it is about to create. */
export type NewContainerKey = (guest: NewContainer) => Promise<string | null>

/**
 * The public line of the Deck's shared login, for a container HyperProx is about to create (Proxmox's
 * ssh-public-keys), or null: no shared key, the vault locked, the new container is tagged untrusted, or the audit
 * row could not be written (no key is handed out without one).
 */
export async function terminalKeyForNewContainer(
  guest: NewContainer,
  read: () => Promise<TerminalCredential | null> = sharedDeckLogin,
  audit: KeyFixDeps['audit'] = async (action, resource, details) => { const { auditOrThrow } = await import('./audit'); await auditOrThrow(action, resource, details) },
): Promise<string | null> {
  if (untrustedTag(guest.tags)) return null
  let line: string | null
  try { line = publicKeyLine(await read()) } catch { return null }
  if (!line) return null
  try {
    await audit('terminal.key.add', `lxc:${guest.vmid}`, {
      host: `lxc-${guest.vmid}`, node: guest.node, vmid: guest.vmid, name: guest.hostname, key: keyFingerprint(line), label: TERMINAL_KEY_COMMENT, at: 'create',
    })
  } catch { return null }
  return line
}

/**
 * The key for a create: a fixed line (tests, callers that already decided), or asked for with the guest as the create
 * will make it, tags included. A failure is no key, never a failed create.
 */
export async function keyForCreate(key: string | null | NewContainerKey | undefined, guest: NewContainer): Promise<string | null> {
  if (typeof key !== 'function') return key ?? null
  return key(guest).catch(() => null)
}

async function sharedDeckLogin(): Promise<TerminalCredential | null> {
  const raw = await getCredential(CREDENTIAL_CATEGORY, CRED_PROVIDER, SHARED_CREDENTIAL_ID)
  if (!raw) return null
  try { return JSON.parse(raw) as TerminalCredential } catch { return null }
}

// ---------------------------------------------------------------------------
//  Production wiring
// ---------------------------------------------------------------------------

export function productionKeyFixDeps(): KeyFixDeps {
  return {
    logins: async (id) => {
      const { loadHostSettings, loginsFor } = await import('./terminal-host-settings')
      return loginsFor(id, await loadHostSettings(id))
    },
    manualAddress: async (id) => {
      const { listManualHosts } = await import('./terminal-hosts')
      return (await listManualHosts()).find(h => h.id === id)?.address ?? null
    },
    clusters: () => {
      const { listClusters, homeRow, HOME_ID } = require('./clusters/registry') as typeof import('./clusters/registry')
      const remotes = listClusters().filter(c => c.kind === 'remote').map(c => ({ id: c.id, name: c.name }))
      return [{ id: HOME_ID, name: homeRow().name || 'Home cluster' }, ...remotes]
    },
    resources: async (clusterId) => {
      const { runInCluster } = await import('./clusters/context')
      const { pveFromEnv } = await import('./pve-env')
      return ((await runInCluster(clusterId, () => pveFromEnv().getClusterResources())) as any[]) ?? []
    },
    containerConfig: async (clusterId, node, vmid) => {
      const { runInCluster } = await import('./clusters/context')
      const { pveFromEnv } = await import('./pve-env')
      return ((await runInCluster(clusterId, () => pveFromEnv().getVMConfig(node, vmid, 'lxc'))) as Record<string, any>) ?? null
    },
    runInContainer: async (c, script) => {
      const { runInCluster } = await import('./clusters/context')
      const { pveFromEnv } = await import('./pve-env')
      const { nodeCredential, execOnNode, containerScriptCommand } = await import('./node-exec')
      const { nodeAddressInContext } = await import('./clusters/nodes')
      const { auditCredentialUse } = await import('./audit')
      return runInCluster(c.clusterId, async () => {
        const cred = await nodeCredential(c.node).catch(() => null)
        if (!cred) return null
        const host = await nodeAddressInContext(c.node, async () => {
          const rows = await pveFromEnv().fetchStrict<any[]>('/cluster/status').catch(() => [])
          return (rows ?? []).find((r: any) => r?.type === 'node' && r.name === c.node)?.ip ?? null
        })
        if (!host) return null
        await auditCredentialUse('node_login.use', c.node, { purpose: 'add HyperProx\'s terminal key to a container', vmid: c.vmid })
        // Only a node whose own host key is confirmed or verified is sent the login (execOnNode refuses any other).
        const r = await execOnNode({ host, cred, command: containerScriptCommand(c.vmid), input: script, timeoutMs: 60_000, requirePin: true, maxOutputBytes: 16_000, port: Number(cred.port) || 22 })
        return { code: r.code, output: r.output }
      })
    },
    audit: async (action, resource, details) => {
      const { auditOrThrow } = await import('./audit')
      await auditOrThrow(action, resource, details)
    },
  }
}

let depsOverride: KeyFixDeps | null = null
/** Tests stand in for the cluster, the stores and the node. Null puts the production wiring back. */
export function setKeyFixDeps(d: KeyFixDeps | null): void { depsOverride = d }
export function keyFixDeps(): KeyFixDeps { return depsOverride ?? productionKeyFixDeps() }
