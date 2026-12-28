// =============================================================================
//  HyperProx — the scheduler credential
//
//  Scheduled maintenance (the scheduled update run, automatic reboots and the guest restarts and HA node
//  maintenance tied to them) must run when nobody is signed in. The vault is locked then, so these jobs
//  carry a credential of their own:
//    - a Proxmox API token whose user holds one custom role with the least these jobs need (SCHEDULER_PRIVS);
//    - a dedicated SSH key, authorised on the nodes for these jobs only (never the node logins in the vault);
//    - a copy of the nodes' confirmed SSH host keys (fingerprints, public): the pins are in the vault too;
//    - optionally a copy of the Plex address and token, so "no viewers" can still be read.
//  It is sealed on the host (AES-256-GCM, key in a root-only file outside the data folder, bound to this
//  machine's id). It is never stored with, or derived from, the vault's master key, and nothing here can read
//  a vault item. Only code that runs inside `runAsScheduler` ever sees it.
// =============================================================================

import { AsyncLocalStorage } from 'node:async_hooks'
import { createCipheriv, createDecipheriv, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { dataDir } from '../vault/config'
import { ProxmoxClient } from '../proxmox-client'
import type { TerminalCredential } from '../ssh-broker'
import { opensshPrivateKey, sshKeyProblem, toOpensshPrivateKey } from './openssh-key'

export const SCHEDULER_ROLE = 'HyperProxScheduler'
export const SCHEDULER_USER = 'hyperprox-scheduler@pve'
export const SCHEDULER_TOKEN = 'maintenance'

/**
 * The exact minimum, from the API calls the scheduled jobs make (updates/executor.ts): everything else those jobs
 * do goes over SSH. Each line names the calls that need it.
 */
export const SCHEDULER_PRIVS: Record<string, string> = {
  'Sys.Audit':        'cluster, HA, Ceph and node status; apt lists (read); task status and lists; HA rules; cluster options',
  'VM.Audit':         'guest list, guest config, snapshot list (read)',
  'Datastore.Audit':  'GET /storage (which storages every node reaches, for the restart plan)',
}
export const SCHEDULER_PRIVS_LIST = Object.keys(SCHEDULER_PRIVS).sort()
/** What is deliberately absent: rollback, power control, guest creation, user and permission changes, vault anything. */
export const SCHEDULER_PRIVS_ABSENT = ['Sys.Modify', 'VM.Snapshot', 'VM.Snapshot.Rollback', 'VM.PowerMgmt', 'Sys.PowerMgmt', 'Sys.Console', 'Permissions.Modify', 'User.Modify', 'VM.Allocate', 'Datastore.Allocate']

export interface SchedulerBundle {
  v: 1
  createdAt: string
  proxmox: { host: string; port: number; tokenId: string; secret: string }
  ssh: { username: string; port: number; privateKey: string; publicKey: string }
  /**
   * The nodes' SSH host key fingerprints an admin confirmed or HyperProx verified, by `address:port`, copied at an unlock.
   * The pins themselves are in the vault; without this copy a locked run would refuse every node. Absent: sealed by an
   * earlier version, filled in at the next unlock.
   */
  hostKeys?: Record<string, string>
  plex?: { url: string; token: string }
}

// ---- sealing -----------------------------------------------------------------

const sealDir = () => process.env.HYPERPROX_SEAL_DIR || '/var/lib/hyperprox-scheduler'
const sealedPath = () => path.join(dataDir(), 'scheduler-credential.sealed')
const publicPath = () => path.join(dataDir(), 'scheduler-key.pub')
const settingPath = () => path.join(dataDir(), 'scheduler-setting.json')

function machineId(): Buffer {
  try { return Buffer.from(fs.readFileSync('/etc/machine-id', 'utf8').trim()) } catch { return Buffer.alloc(0) }
}

function hostKey(create: boolean): Buffer | null {
  const dir = sealDir(), file = path.join(dir, 'seal.key')
  try { const k = fs.readFileSync(file); if (k.length === 32) return k } catch { /* none yet */ }
  if (!create) return null
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const k = randomBytes(32)
  fs.writeFileSync(file, k, { mode: 0o600 })
  return k
}

/**
 * Why a bundle must not be used or sealed: an empty or unreadable SSH key (or token secret) only fails later, in the middle of a
 * scheduled run, as "Cannot parse privateKey". The key is judged by ssh2, the library that logs in with it: node's own crypto reads
 * formats ssh2 refuses. Null when it is sound.
 */
export function bundleProblem(b: SchedulerBundle | null | undefined): string | null {
  if (!b) return 'there is no bundle'
  if (!b.proxmox?.secret?.trim()) return 'the Proxmox token secret is empty'
  if (!/^ssh-ed25519 \S+/.test(b.ssh?.publicKey ?? '')) return 'the SSH public key is empty or not an ed25519 key'
  if (!b.ssh?.privateKey?.trim()) return 'the SSH private key is empty'
  return sshKeyProblem(b.ssh.privateKey, b.ssh.publicKey)
}

export function sealBundle(b: SchedulerBundle): void {
  const bad = bundleProblem(b)
  if (bad) throw new Error(`the scheduler credential was not sealed: ${bad}`)
  const key = hostKey(true)!
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(machineId())
  const ct = Buffer.concat([c.update(JSON.stringify(b), 'utf8'), c.final()])
  const out = JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') })
  const tmp = `${sealedPath()}.tmp`
  fs.writeFileSync(tmp, out, { mode: 0o600 })
  fs.renameSync(tmp, sealedPath())
  notePublicKey(b)
}

/**
 * The public half beside it, in the clear: the nodes have it anyway, and uninstall.sh tells by it which maintenance key in
 * authorized_keys is this HyperProx's, also when its container is off or has a new address.
 */
export function notePublicKey(b: SchedulerBundle): void { fs.writeFileSync(publicPath(), `${b.ssh.publicKey}\n`, { mode: 0o644 }) }

/** The sealed bundle, or null when there is none or it cannot be opened (another host, a lost key). */
export function openBundle(): SchedulerBundle | null {
  try {
    const key = hostKey(false)
    if (!key) return null
    const j = JSON.parse(fs.readFileSync(sealedPath(), 'utf8'))
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(j.iv, 'base64'), { authTagLength: 16 })
    d.setAAD(machineId())
    d.setAuthTag(Buffer.from(j.tag, 'base64'))
    const b = JSON.parse(Buffer.concat([d.update(Buffer.from(j.ct, 'base64')), d.final()]).toString('utf8'))
    // Sealed by an earlier version: the key is in a format ssh2 cannot read. The same key, rewritten.
    if (typeof b?.ssh?.privateKey === 'string') b.ssh.privateKey = toOpensshPrivateKey(b.ssh.privateKey)
    return b?.v === 1 && !bundleProblem(b) ? b as SchedulerBundle : null
  } catch { return null }
}

export function forgetBundle(): void { for (const f of [sealedPath(), publicPath()]) try { fs.unlinkSync(f) } catch { /* none */ } }
export function forgetSealKey(): void { try { fs.unlinkSync(path.join(sealDir(), 'seal.key')) } catch { /* none */ } }

// ---- the setting: "Scheduled maintenance runs while HyperProx is locked" (default on) ------------

/** The last time the credential was tried on every node for real (at an unlock): `problem` null when it worked. */
export interface SchedulerProof { at: string; problem: string | null }
const readSetting = (): { runsWhileLocked?: boolean; revokePending?: boolean; proof?: SchedulerProof } => { try { return JSON.parse(fs.readFileSync(settingPath(), 'utf8')) } catch { return {} } }
export function runsWhileLockedSetting(): boolean { return readSetting().runsWhileLocked !== false }
/** Turned off: the credential is to be removed everywhere; `revokePending` stays set until that has fully happened. */
export function setRunsWhileLocked(on: boolean): void {
  fs.writeFileSync(settingPath(), JSON.stringify({ runsWhileLocked: on, revokePending: !on }), { mode: 0o600 })
}
export function revokePending(): boolean { return readSetting().revokePending === true }
export function setRevokePending(v: boolean): void { fs.writeFileSync(settingPath(), JSON.stringify({ ...readSetting(), revokePending: v }), { mode: 0o600 }) }

export function saveProof(problem: string | null): void { fs.writeFileSync(settingPath(), JSON.stringify({ ...readSetting(), proof: { at: new Date().toISOString(), problem } }), { mode: 0o600 }) }
export function lastProof(): SchedulerProof | null { return readSetting().proof ?? null }

/** Whether a scheduled job that fires now, locked, can run: the setting is on and a bundle opens. */
export function canRunWhileLocked(): boolean { return runsWhileLockedSetting() && openBundle() !== null }

export interface SchedulerStatus { runsWhileLocked: boolean; ready: boolean; text: string }
export function schedulerStatus(): SchedulerStatus {
  const on = runsWhileLockedSetting(), ready = openBundle() !== null
  const text = !on ? 'Runs while locked: off. A scheduled run that falls while HyperProx is locked is skipped and alerted.'
    : ready ? (lastProof()?.problem ? `Runs while locked: on, but it did not work when it was last tried: ${lastProof()!.problem}` : 'Runs while locked: on') : lastProof()?.problem ? `Runs while locked: not set up. ${lastProof()!.problem![0].toUpperCase()}${lastProof()!.problem!.slice(1)}` : 'Runs while locked: on, set up the next time an admin unlocks HyperProx'
  return { runsWhileLocked: on, ready, text }
}

// ---- the scheduler context ---------------------------------------------------

const als = new AsyncLocalStorage<SchedulerBundle>()

/** Everything `fn` starts (a whole job included) uses the scheduler credential, not the vault. */
export function runAsScheduler<T>(b: SchedulerBundle, fn: () => T): T { return als.run(b, fn) }
export function currentScheduler(): SchedulerBundle | undefined { return als.getStore() }

let cachedClient: { key: string; client: ProxmoxClient } | null = null
/** The Proxmox client for the scheduler context, or null outside it. */
export function schedulerPve(): ProxmoxClient | null {
  const b = als.getStore()
  if (!b) return null
  const { host, port, tokenId, secret } = b.proxmox
  const key = `${host}|${port}|${tokenId}|${secret}`
  if (cachedClient?.key !== key) cachedClient = { key, client: new ProxmoxClient(host, port, tokenId, secret) }
  return cachedClient.client
}

/** The node login in the scheduler context: its own key, never a login from the vault. Null outside it. */
export function schedulerNodeCredential(): TerminalCredential | null {
  const b = als.getStore()
  return b ? { username: b.ssh.username, port: b.ssh.port, privateKey: b.ssh.privateKey } : null
}

/**
 * The sealed host key fingerprint for `host:port` in the scheduler context, null when it has none (the login is then never
 * sent), undefined outside the context.
 */
export function schedulerHostKey(host: string, port: number): string | null | undefined {
  const b = als.getStore()
  return b ? b.hostKeys?.[`${host}:${port}`] ?? null : undefined
}

/** Active Plex streams from the sealed copy, or undefined outside the context / without a copy. */
export async function schedulerPlexStreams(): Promise<number | null | undefined> {
  const b = als.getStore()
  if (!b) return undefined
  if (!b.plex) return null
  const r = await fetch(`${b.plex.url.replace(/\/+$/, '')}/status/sessions`, { headers: { 'X-Plex-Token': b.plex.token, Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
  if (!r.ok) throw new Error(`Plex answered HTTP ${r.status}`)
  const j: any = await r.json()
  return Number(j?.MediaContainer?.size ?? 0)
}

/** The sealed Plex address and token in the scheduler context, null without a copy, undefined outside the context. */
export function schedulerPlex(): { url: string; token: string } | null | undefined {
  const b = als.getStore()
  return b ? b.plex ?? null : undefined
}

// ---- making it ---------------------------------------------------------------

/** An OpenSSH public key line for an ed25519 KeyObject. */
export function opensshPublicKey(pub: KeyObject, comment = 'hyperprox-scheduler'): string {
  const raw = Buffer.from((pub.export({ format: 'jwk' }) as { x: string }).x, 'base64url')
  const s = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]) }
  return `ssh-ed25519 ${Buffer.concat([s(Buffer.from('ssh-ed25519')), s(raw)]).toString('base64')} ${comment}`
}

/** A new key pair: the private half in OpenSSH's format, the only one ssh2 reads for ed25519 (openssh-key.ts). */
export function newSshKey(): { privateKey: string; publicKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return { privateKey: opensshPrivateKey(privateKey), publicKey: opensshPublicKey(publicKey) }
}

export interface ProvisionDeps {
  /** A client that may create roles, users and tokens: the signed-in admin's own Proxmox access. */
  admin: Pick<ProxmoxClient, 'fetchStrict'>
  host: string
  port: number
  /** The node logins are the signed-in admin's: used once, to authorise the scheduler's key. */
  authorizeKey?: (publicKey: string) => Promise<void>
  /** The nodes' confirmed host keys, read after the key is authorised on them. */
  hostKeys?: () => Promise<Record<string, string>>
  plex?: () => Promise<{ url: string; token: string } | undefined>
  log?: (m: string) => void
}

const form = (o: Record<string, string | number>) => new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)] as [string, string])).toString()

/**
 * Create (or recreate) the role, the user, the token and its ACL, make the SSH key, seal it all. Idempotent: an existing
 * role is updated; an existing token is deleted and made again (its secret cannot be read back).
 */
export async function provisionSchedulerCredential(d: ProvisionDeps): Promise<SchedulerBundle> {
  const pve = d.admin
  const privs = SCHEDULER_PRIVS_LIST.join(',')
  const exists = async (p: string) => { try { await pve.fetchStrict(p); return true } catch { return false } }
  if (await exists(`/access/roles/${SCHEDULER_ROLE}`)) await pve.fetchStrict(`/access/roles/${SCHEDULER_ROLE}`, 'PUT', form({ privs }))
  else await pve.fetchStrict('/access/roles', 'POST', form({ roleid: SCHEDULER_ROLE, privs }))
  if (!await exists(`/access/users/${encodeURIComponent(SCHEDULER_USER)}`)) {
    await pve.fetchStrict('/access/users', 'POST', form({ userid: SCHEDULER_USER, comment: 'HyperProx scheduled maintenance (no password, no login)' }))
  }
  const tpath = `/access/users/${encodeURIComponent(SCHEDULER_USER)}/token/${SCHEDULER_TOKEN}`
  if (await exists(tpath)) await pve.fetchStrict(tpath, 'DELETE')
  const t = await pve.fetchStrict<{ value?: string; 'full-tokenid'?: string }>(tpath, 'POST', form({ privsep: 1, expire: 0, comment: 'HyperProx scheduled maintenance' }))
  if (!t?.value) throw new Error('Proxmox did not return the new token')
  const tokenFull = `${SCHEDULER_USER}!${SCHEDULER_TOKEN}`
  // A token with privilege separation holds the intersection of its own and its user's permissions: grant both the same role.
  await pve.fetchStrict('/access/acl', 'PUT', form({ path: '/', roles: SCHEDULER_ROLE, users: SCHEDULER_USER, tokens: tokenFull, propagate: 1 }))
  const key = newSshKey()
  if (d.authorizeKey) await d.authorizeKey(key.publicKey)
  const hostKeys = await d.hostKeys?.()
  const plex = await d.plex?.().catch(() => undefined)
  const b: SchedulerBundle = {
    v: 1, createdAt: new Date().toISOString(),
    proxmox: { host: d.host, port: d.port, tokenId: tokenFull, secret: t.value },
    ssh: { username: 'root', port: 22, ...key },
    ...(hostKeys ? { hostKeys } : {}),
    ...(plex ? { plex } : {}),
  }
  sealBundle(b)
  d.log?.(`[scheduler] created ${SCHEDULER_ROLE} and token ${tokenFull}; sealed on this host`)
  return b
}

/**
 * Refresh only what drifts (the nodes' host keys, the Plex copy) without making a new token or key. Sealed again only when
 * something changed; what cannot be read now is left as it was sealed.
 */
export async function refreshSealed(d: Pick<ProvisionDeps, 'plex' | 'hostKeys'>): Promise<void> {
  const b = openBundle(); if (!b) return
  const plex = d.plex ? await d.plex().catch(() => undefined) : b.plex
  const hostKeys = d.hostKeys ? await d.hostKeys().catch(() => b.hostKeys) : b.hostKeys
  if (JSON.stringify([plex, hostKeys]) === JSON.stringify([b.plex, b.hostKeys])) return
  sealBundle({ ...b, plex, hostKeys })
}
