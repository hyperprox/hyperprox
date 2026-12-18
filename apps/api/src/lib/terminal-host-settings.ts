// =============================================================================
//  HyperProx — per-host Deck settings
//
//  What a person can set on one Deck host beyond its saved login: a different user, a different port, a key borrowed
//  from another host's saved login, a jump host to go through, and a command to run when a new shell opens. Nothing
//  secret is stored here (ids and a command); logins stay in the vault and are only read on the server. Changing any of
//  it is an admin action and is audited, because it changes where and how a saved login is used.
// =============================================================================

import { createHash } from 'node:crypto'
import { isCharset, type Charset } from './terminal-charset'
import { getCredential, setCredential, deleteCredential } from './credentials'
import { CREDENTIAL_CATEGORY } from './terminal-hosts'
import { credentialId, loadCredentials, type TerminalCredential } from './ssh-broker'
import { resolveTerminalTarget, terminalIdKind, terminalTargetDeps } from './terminal-targets'

const PROVIDER = 'hostsettings'

export interface HostSettings {
  username?: string
  port?: number
  /** Another Terminal host id whose saved key is tried first for this host. */
  keyFrom?: string
  /** Another Terminal host id to reach this one through. */
  jump?: string
  /** Typed into a new shell once it is open. */
  startup?: string
  /** A file the server sends with hpx-open: 'always' opens what the Deck can show without asking. Default: ask. */
  fileOffers?: 'ask' | 'always'
  /** A sent file the Deck cannot show: 'download' saves it without asking (executables still warn). Default: ask. */
  unknownFiles?: 'ask' | 'download'
  /** Biggest file, in MB, parsed in the browser (PDF, Word, Excel, text, photos). Over it: download. Default 50. */
  viewMaxMB?: number
  /** The host's character set (PuTTY's "remote character set"). Default UTF-8. */
  charset?: Charset
  /** The MeshCentral device whose desktop this host opens: a node id, or 'none' to turn the automatic match off. */
  desktop?: string
}

const ID = /^[a-z0-9._-]{1,70}$/i
const MESH_NODE = /^node\/[A-Za-z0-9._-]{0,64}\/[A-Za-z0-9@$_-]{8,128}$/

/** Accepts what the browser sent and keeps only well-formed values. `id` is the host these belong to. */
export function normaliseHostSettings(raw: unknown, id: string): HostSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const out: HostSettings = {}
  if (typeof r.username === 'string' && /^[a-z_][a-z0-9_.-]{0,63}$/i.test(r.username.trim())) out.username = r.username.trim()
  const port = Number(r.port)
  if (Number.isInteger(port) && port >= 1 && port <= 65535) out.port = port
  for (const k of ['keyFrom', 'jump'] as const) {
    const v = typeof r[k] === 'string' ? (r[k] as string).trim() : ''
    if (v && ID.test(v) && v !== id && terminalIdKind(v)) out[k] = v
  }
  if (typeof r.startup === 'string') {
    const t = r.startup.replace(/\r/g, '').split('\n')[0].trim().slice(0, 500)
    if (t) out.startup = t
  }
  if (r.fileOffers === 'always') out.fileOffers = 'always'
  if (r.unknownFiles === 'download') out.unknownFiles = 'download'
  const mb = Number(r.viewMaxMB)
  if (Number.isInteger(mb) && mb >= 1 && mb <= 1024 && mb !== 50) out.viewMaxMB = mb
  if (isCharset(r.charset) && r.charset !== 'UTF-8') out.charset = r.charset
  if (r.desktop === 'none' || (typeof r.desktop === 'string' && MESH_NODE.test(r.desktop))) out.desktop = r.desktop
  return out
}

export async function loadHostSettings(id: string): Promise<HostSettings> {
  const raw = await getCredential(CREDENTIAL_CATEGORY, PROVIDER, credentialId(id))
  if (!raw) return {}
  try { return normaliseHostSettings(JSON.parse(raw), id) } catch { return {} }
}

export async function saveHostSettings(id: string, s: HostSettings): Promise<void> {
  if (!Object.keys(s).length) return deleteCredential(CREDENTIAL_CATEGORY, PROVIDER, credentialId(id))
  await setCredential(CREDENTIAL_CATEGORY, PROVIDER, credentialId(id), JSON.stringify(s), false)
}

/** The logins to try for a host, with its settings applied: a borrowed key first, then its own, under the chosen user. */
export async function loginsFor(id: string, settings: HostSettings): Promise<TerminalCredential[]> {
  const own = await loadCredentials(id)
  const borrowed = settings.keyFrom ? (await loadCredentials(settings.keyFrom).catch(() => [])).filter(c => !!c.privateKey) : []
  const user = settings.username ?? own[0]?.username
  return [...borrowed.map(c => ({ ...c, username: user ?? c.username })), ...own.map(c => ({ ...c, username: settings.username ?? c.username }))]
}

/** Where a jump host is and how to sign in to it, using the jump host's own settings (user, port); one hop, never chained. */
export async function resolveJump(jumpId: string): Promise<{ host: string; port: number; cred: TerminalCredential }> {
  const own = await loadHostSettings(jumpId)
  const creds = await loginsFor(jumpId, { username: own.username, keyFrom: own.keyFrom })
  if (!creds.length) throw new Error(`No saved login for the jump host ${jumpId}.`)
  const target = await resolveTerminalTarget(jumpId, own.port ?? creds[0].port, terminalTargetDeps())
  return { host: target.host, port: target.port, cred: creds[0] }
}

/** What the audit log keeps of a startup command: how long it is and a short hash, never the text. */
export function startupFingerprint(cmd: string | undefined): { startupLength: number; startupHash: string } | {} {
  return cmd ? { startupLength: cmd.length, startupHash: createHash('sha256').update(cmd).digest('hex').slice(0, 12) } : {}
}
