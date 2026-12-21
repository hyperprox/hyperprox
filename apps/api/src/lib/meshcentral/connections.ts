// =============================================================================
//  HyperProx — MeshCentral: the servers HyperProx is connected to
//
//  Each MeshCentral server is a connection: a name, an address, a login, and the one certificate it may present.
//  Everything lives in the vault, through the credential store (the same shape as the Home Assistant instances):
//
//    plugin/meshcentral            public_url, login_user, login_pass, insecure_tls, desktop_groups, tls_fingerprint:
//                                  the plug-in's own settings, exactly as before. This IS connection "default".
//    plugin/meshcentral  connections  the list: id, name, origin (catalogue | external), the guest id of a Catalogue
//                                  install. No address, no login.
//    plugin/meshcentral.<id>       the same keys for every other connection.
//
//    plugin/meshcentral.pending-<vmid>  name, login_user, login_pass: a login "Connect automatically" made for a guest
//                                  whose address it could not find, kept until the admin enters one. Not a connection.
//    plugin/meshcentral.users-<id>  one key per MeshCentral user: the last password HyperProx made for that user on
//                                  connection <id> (group and user management). Removed with the connection.
//
//  Migration is a read, not a move: with no list saved yet and a public_url set, the list is the one connection
//  "default". Nothing is written until someone edits a connection.
// =============================================================================

import crypto from 'node:crypto'
import { normaliseFingerprint } from '../clusters/tls-pin'
import { httpOnLanOnly } from '../plugin-host'

export const PLUGIN_ID = 'meshcentral'
export const CATEGORY = 'plugin'
export const DEFAULT_ID = 'default'
export const INDEX_KEY = 'connections'
export const MAX_CONNECTIONS = 20
const ID_RE = /^m[0-9a-f]{8}$/
/** The settings one connection holds, in its own provider. */
export const CONNECTION_KEYS = ['public_url', 'login_user', 'login_pass', 'insecure_tls', 'desktop_groups', 'tls_fingerprint'] as const

export interface ConnectionMeta {
  id:     string
  name:   string
  origin: 'catalogue' | 'external'
  /** The guest a Catalogue (or connected-automatically) server runs in. */
  vmid?:  number
}

export interface ConnectionView extends ConnectionMeta {
  url:         string
  user:        string
  hasLogin:    boolean
  fingerprint: string | null
  /** Legacy: the old "accept a self-signed certificate" toggle, kept only so the page can offer to replace it with a pin. */
  insecureTLS: boolean
}

/** The credential store's calls, injected so tests run without a vault. */
export interface CredentialIO {
  get(category: string, provider: string, key: string): Promise<string | null>
  set(category: string, provider: string, key: string, value: string, masked: boolean): Promise<void>
  del(category: string, provider: string, key: string): Promise<void>
  remove(category: string, provider: string): Promise<void>
}

export class ConnectionInputError extends Error {
  constructor(message: string, public status = 400) { super(message); this.name = 'ConnectionInputError' }
}

const providerFor = (id: string) => id === DEFAULT_ID ? PLUGIN_ID : `${PLUGIN_ID}.${id}`
const usersProvider = (id: string) => `${PLUGIN_ID}.users-${id}`
export function validConnectionId(id: string): boolean { return id === DEFAULT_ID || ID_RE.test(id) }

function cleanName(v: unknown): string {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim() : ''
  if (!s) throw new ConnectionInputError('Give the server a name, such as "Office" or "Workshop".')
  if (s.length > 40) throw new ConnectionInputError('Keep the name to 40 characters.')
  return s
}

export function cleanUrl(v: unknown): string {
  const s = typeof v === 'string' ? v.trim().replace(/\/+$/, '') : ''
  let u: URL
  try { u = new URL(s) } catch { throw new ConnectionInputError('The address must be a full URL, such as https://mesh.example.com.') }
  if (!['http:', 'https:'].includes(u.protocol)) throw new ConnectionInputError('The address must start with https:// (or http:// on your own network).')
  if (u.username || u.password) throw new ConnectionInputError('Leave the login out of the address; it is entered separately.')
  if (u.search || u.hash) throw new ConnectionInputError('The address should not carry a query string.')
  if (!httpOnLanOnly(s)) throw new ConnectionInputError('That address is plain http:// to a public host, so HyperProx will not send its login there. Use https://.')
  return s
}

function cleanLogin(user: unknown, pass: unknown): { user: string; pass: string } {
  const u = typeof user === 'string' ? user.trim() : ''
  const p = typeof pass === 'string' ? pass : ''
  if (!u || u.length > 200 || /[\u0000-\u001f]/.test(u)) throw new ConnectionInputError('Enter the login name.')
  if (!p.trim() || p.length > 500 || /[\u0000-\u001f]/.test(p)) throw new ConnectionInputError('Enter the login password.')
  return { user: u, pass: p }
}

function cleanFingerprint(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null
  const f = typeof v === 'string' ? normaliseFingerprint(v) : null
  if (!f) throw new ConnectionInputError('A trusted certificate is a SHA-256 fingerprint (64 hex characters).')
  return f
}

/** Host and port: the part of an address a login is bound to. */
const endpointOf = (url: string) => { const u = new URL(url); return `${u.protocol}//${u.host}`.toLowerCase() }
const firstUrl = (v: string | null) => (v ?? '').split(/[\s,]+/).filter(Boolean)[0] ?? ''
const hostName = (url: string) => { try { return new URL(url).hostname } catch { return '' } }

function parseIndex(raw: string | null): ConnectionMeta[] | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw)
    if (!Array.isArray(v)) return null
    return v.filter(x => x && typeof x.id === 'string' && validConnectionId(x.id) && typeof x.name === 'string').map(x => ({
      id: x.id, name: String(x.name).slice(0, 40), origin: x.origin === 'catalogue' ? 'catalogue' as const : 'external' as const,
      ...(Number.isInteger(x.vmid) && x.vmid > 0 ? { vmid: x.vmid as number } : {}),
    }))
  } catch { return null }
}

export interface ConnectionInput {
  name?: unknown; url?: unknown; user?: unknown; pass?: unknown; fingerprint?: unknown
  origin?: 'catalogue' | 'external'; vmid?: number
}

export class ConnectionStore {
  private chain: Promise<unknown> = Promise.resolve()
  constructor(private io: CredentialIO) {}

  /** Changes run one at a time: two saves at once would otherwise both read, then one would lose. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => {})
    return run
  }

  /** Every connection. "default" is synthesised from the plug-in's own settings until the list is first saved. */
  async list(): Promise<ConnectionMeta[]> {
    const list = parseIndex(await this.io.get(CATEGORY, PLUGIN_ID, INDEX_KEY)) ?? []
    const url = firstUrl(await this.io.get(CATEGORY, PLUGIN_ID, 'public_url'))
    if (!list.some(i => i.id === DEFAULT_ID) && url) list.unshift({ id: DEFAULT_ID, name: hostName(url) || 'MeshCentral', origin: 'external' })
    return list
  }

  async get(id: string): Promise<ConnectionMeta | null> {
    if (!validConnectionId(id)) return null
    return (await this.list()).find(i => i.id === id) ?? null
  }

  /** One connection's saved settings (never returned by a route). Empty when it has none. */
  async settings(id: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const k of CONNECTION_KEYS) { const v = await this.io.get(CATEGORY, providerFor(id), k); if (v !== null) out[k] = v }
    return out
  }

  /** Every connection with its settings. */
  async all(): Promise<Array<{ meta: ConnectionMeta; settings: Record<string, string> }>> {
    const out = []
    for (const meta of await this.list()) out.push({ meta, settings: await this.settings(meta.id) })
    return out
  }

  async views(): Promise<ConnectionView[]> {
    const out: ConnectionView[] = []
    for (const { meta, settings: s } of await this.all()) {
      out.push({
        ...meta, url: firstUrl(s.public_url ?? null), user: s.login_user ?? '', hasLogin: !!(s.login_user && s.login_pass),
        fingerprint: s.tls_fingerprint ? normaliseFingerprint(s.tls_fingerprint) : null, insecureTLS: /^(1|yes|true)$/i.test(s.insecure_tls ?? ''),
      })
    }
    return out
  }

  private async saveIndex(list: ConnectionMeta[]): Promise<void> {
    await this.io.set(CATEGORY, PLUGIN_ID, INDEX_KEY, JSON.stringify(list), false)
  }

  async create(input: ConnectionInput): Promise<ConnectionMeta> {
    return this.serial(async () => {
      const list = await this.list()
      if (list.length >= MAX_CONNECTIONS) throw new ConnectionInputError(`HyperProx holds up to ${MAX_CONNECTIONS} MeshCentral servers.`)
      const name = cleanName(input.name)
      if (list.some(i => i.name.toLowerCase() === name.toLowerCase())) throw new ConnectionInputError('Another server already has that name.', 409)
      const url = cleanUrl(input.url)
      const login = cleanLogin(input.user, input.pass)
      const fp = cleanFingerprint(input.fingerprint)
      // The first connection is the plug-in's own settings, so the plug-in's card and the Updates checks keep working from it.
      const id = list.some(i => i.id === DEFAULT_ID) ? `m${crypto.randomBytes(4).toString('hex')}` : DEFAULT_ID
      const meta: ConnectionMeta = { id, name, origin: input.origin === 'catalogue' ? 'catalogue' : 'external', ...(input.vmid ? { vmid: input.vmid } : {}) }
      const p = providerFor(id)
      await this.io.set(CATEGORY, p, 'public_url', url, false)
      await this.io.set(CATEGORY, p, 'login_user', login.user, false)
      await this.io.set(CATEGORY, p, 'login_pass', login.pass, true)
      if (fp) await this.io.set(CATEGORY, p, 'tls_fingerprint', fp, false)
      await this.saveIndex([...list, meta])
      return meta
    })
  }

  async update(id: string, input: ConnectionInput): Promise<ConnectionMeta> {
    return this.serial(async () => {
      const list = await this.list()
      const prev = list.find(i => i.id === id)
      if (!prev) throw new ConnectionInputError('No such MeshCentral server.', 404)
      const name = input.name === undefined ? prev.name : cleanName(input.name)
      if (list.some(i => i.id !== id && i.name.toLowerCase() === name.toLowerCase())) throw new ConnectionInputError('Another server already has that name.', 409)
      const p = providerFor(id)
      const oldUrl = firstUrl(await this.io.get(CATEGORY, p, 'public_url'))
      const url = input.url === undefined ? null : cleanUrl(input.url)
      const moved = url !== null && (!oldUrl || endpointOf(url) !== endpointOf(oldUrl))
      const hasNew = (typeof input.user === 'string' && input.user.trim() !== '') || (typeof input.pass === 'string' && input.pass !== '')
      // A login goes only to the address it was entered for: a new host or port needs the login again in the same save.
      if (moved && !hasNew) throw new ConnectionInputError('The address now points somewhere else, so enter the login again in the same save.')
      const login = hasNew ? cleanLogin(input.user, input.pass) : null
      const fp = input.fingerprint === undefined ? undefined : cleanFingerprint(input.fingerprint)
      if (url !== null) await this.io.set(CATEGORY, p, 'public_url', url, false)
      if (login) { await this.io.set(CATEGORY, p, 'login_user', login.user, false); await this.io.set(CATEGORY, p, 'login_pass', login.pass, true) }
      // A pin belongs to one host and port.
      if (fp) await this.io.set(CATEGORY, p, 'tls_fingerprint', fp, false)
      else if (moved || fp === null) await this.io.del(CATEGORY, p, 'tls_fingerprint')
      const next: ConnectionMeta = { ...prev, name, ...(input.vmid ? { vmid: input.vmid } : {}) }
      await this.saveIndex(list.map(i => i.id === id ? next : i))
      return next
    })
  }

  /** Pin the certificate (and turn the legacy "accept any certificate" off). */
  async trust(id: string, fingerprint: unknown): Promise<void> {
    return this.serial(async () => {
      if (!(await this.list()).some(i => i.id === id)) throw new ConnectionInputError('No such MeshCentral server.', 404)
      const fp = cleanFingerprint(fingerprint)
      if (!fp) throw new ConnectionInputError('A trusted certificate is a SHA-256 fingerprint (64 hex characters).')
      const p = providerFor(id)
      await this.io.set(CATEGORY, p, 'tls_fingerprint', fp, false)
      await this.io.set(CATEGORY, p, 'insecure_tls', 'false', false)
    })
  }

  /** The device groups HyperProx may open on this server. */
  async saveAllowlist(id: string, ids: string[]): Promise<void> {
    return this.serial(async () => { await this.io.set(CATEGORY, providerFor(id), 'desktop_groups', ids.join(','), false) })
  }

  /** Keep the password HyperProx made for a MeshCentral user on this server (masked; never returned by a route). */
  async saveUserPassword(id: string, username: string, pass: string): Promise<void> {
    if (!validConnectionId(id) || !/^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/.test(username)) throw new ConnectionInputError('That is not a MeshCentral user name HyperProx can keep a password for.')
    await this.io.set(CATEGORY, usersProvider(id), username.toLowerCase(), pass, true)
  }

  /** The logins waiting for an address, in the same vault. */
  pendingLogins(): PendingLogins { return new PendingLogins(this.io) }

  async remove(id: string): Promise<void> {
    return this.serial(async () => {
      const list = await this.list()
      if (!list.some(i => i.id === id)) throw new ConnectionInputError('No such MeshCentral server.', 404)
      if (id === DEFAULT_ID) { for (const k of CONNECTION_KEYS) await this.io.del(CATEGORY, PLUGIN_ID, k) }
      else await this.io.remove(CATEGORY, providerFor(id))
      await this.io.remove(CATEGORY, usersProvider(id))
      await this.saveIndex(list.filter(i => i.id !== id))
    })
  }
}

export interface PendingLogin { name: string; user: string; pass: string }
const pendingProvider = (vmid: number) => `${PLUGIN_ID}.pending-${vmid}`

/**
 * Logins "Connect automatically" made for a guest whose address it could not find: kept in the vault, by guest, until
 * the admin enters the address (then they become a connection) or the account is made again.
 */
export class PendingLogins {
  constructor(private io: CredentialIO) {}
  async save(vmid: number, p: PendingLogin): Promise<void> {
    const at = pendingProvider(vmid)
    await this.io.set(CATEGORY, at, 'name', p.name.slice(0, 40), false)
    await this.io.set(CATEGORY, at, 'login_user', p.user, false)
    await this.io.set(CATEGORY, at, 'login_pass', p.pass, true)
  }
  async get(vmid: number): Promise<PendingLogin | null> {
    const at = pendingProvider(vmid)
    const user = await this.io.get(CATEGORY, at, 'login_user'), pass = await this.io.get(CATEGORY, at, 'login_pass')
    if (!user || !pass) return null
    return { name: (await this.io.get(CATEGORY, at, 'name')) || 'MeshCentral', user, pass }
  }
  async drop(vmid: number): Promise<void> { await this.io.remove(CATEGORY, pendingProvider(vmid)) }
}

let real: ConnectionStore | null = null
/** The store over the vault. */
export function connectionStore(): ConnectionStore {
  real ??= new ConnectionStore({
    get: async (c, p, k) => (await import('../credentials')).getCredential(c, p, k),
    set: async (c, p, k, v, m) => (await import('../credentials')).setCredential(c, p, k, v, m),
    del: async (c, p, k) => (await import('../credentials')).deleteCredential(c, p, k),
    remove: async (c, p) => (await import('../credentials')).deleteProviderCredentials(c, p),
  })
  return real
}
