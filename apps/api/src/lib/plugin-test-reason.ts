// =============================================================================
//  HyperProx — why a plug-in's test failed, in plain words, with what to do
//
//  "Saved, but the test failed: Immich could not be read" is a dead end. Every plug-in's Save and test goes through
//  POST /api/plugins/:id/test, and a failure there is explained here by what kind of failure it is:
//
//    unreachable   nothing answered at the address (refused, timed out, no route, a name that does not resolve);
//                  when HyperProx is on a tailnet, the same service's tailnet address is tried and offered
//    scheme        https:// on a plain HTTP port, or http:// on an HTTPS port
//    tls           the certificate is expired, self-signed or for another name
//    key-refused   401: the key or password was refused
//    permission    403: the key works but lacks a permission (named when the app or the plug-in says which)
//    not-the-app   the address answers, but not like this app (404, a page that is not JSON)
//    version       the app is older or newer than the plug-in can read
//    redirect      the address redirects, which a plug-in's login never follows
//
//  Never the key, a password or the app's own answer: only a permission NAME is lifted from a refusal, and only when
//  it looks like one. The plug-in's own refusals (not configured, a key still needed) keep their words.
// =============================================================================

import { classifyFailure } from './failure'
import { addressRank, isTailnetAddress, ownTailnetAddresses, withHost } from './reachable-address'

export type FailureKind =
  | 'unreachable' | 'scheme' | 'tls' | 'key-refused' | 'permission' | 'not-the-app' | 'version' | 'redirect'
  | 'not-configured' | 'other'

export interface PluginTestReason {
  ok: false
  kind: FailureKind
  /** What went wrong, one sentence. */
  error: string
  /** What to do about it. */
  fix: string
  /** The permission the key lacks, in the app's own name (Immich: server.statistics). */
  permission?: string
  /** The plug-in's `not_configured` / `credential_required` code, when it is one of those. */
  code?: string
  /** An address that answers from HyperProx, to offer as "Use … instead". The setting it goes in. */
  tryAddress?: { url: string; setting: string }
}

/**
 * A plug-in's device answered with an error status. Thrown by the broker (lib/plugin-host.ts); the message keeps
 * the "<name> returned HTTP <n>" shape older code matches on. `permission` is a permission name only, never the body.
 */
export class PluginHttpError extends Error {
  constructor(
    readonly pluginName: string,
    readonly status: number,
    readonly path: string,
    readonly permission?: string,
    /** The app said only "Forbidden" on a route the plug-in knows is for administrators. */
    readonly adminOnly?: boolean,
    /** A web server said plain HTTP was sent to its HTTPS port. */
    readonly plainToHttps?: boolean,
  ) {
    super(`${pluginName} returned HTTP ${status}`)
    this.name = 'PluginHttpError'
  }
}

/** The address answers, but not like the app (a plug-in checked its answer). */
export class PluginWrongAppError extends Error {
  constructor(readonly pluginName: string, message?: string) {
    super(message ?? `${pluginName} did not return JSON`)
    this.name = 'PluginWrongAppError'
  }
}

/** The app's version is one the plug-in cannot read. `found` is what the app reports, `need` the range in words. */
export class PluginVersionError extends Error {
  constructor(readonly pluginName: string, readonly found: string, readonly need: string, readonly tooNew = false) {
    super(`${pluginName} ${found} is ${tooNew ? 'newer' : 'older'} than HyperProx can read (${need}).`)
    this.name = 'PluginVersionError'
  }
}

const PERMISSION_NAME = /^[a-z][a-zA-Z0-9]*(?:[._:-][a-zA-Z0-9]+){0,4}$/

/**
 * The permission a refusal names, if it names one: "Missing required permission: server.statistics" (Immich),
 * "requires the 'read:stats' scope". Only something shaped like a permission name comes out; the rest is dropped.
 */
export function permissionFromBody(body: string): string | undefined {
  const t = String(body ?? '').slice(0, 2000)
  let m = /missing (?:required )?(?:permission|scope)s?:?\s*["'`]?([A-Za-z][\w.:-]{1,60})/i.exec(t)
  if (!m) m = /(?:requires?|needs?) (?:the )?["'`]?([A-Za-z][\w.:-]{1,60})["'`]? (?:permission|scope)/i.exec(t)
  const name = m?.[1]?.replace(/[.:-]+$/, '')
  return name && PERMISSION_NAME.test(name) ? name : undefined
}

/** The message of a JSON error body when it is exactly "Forbidden" (Immich's answer to a non-admin on an admin route). */
export function bareForbidden(body: string): boolean {
  try { const j = JSON.parse(body); return typeof j?.message === 'string' && /^forbidden\.?$/i.test(j.message.trim()) } catch { return false }
}

/** nginx, Apache, Caddy and Node's own words for plain HTTP sent to an HTTPS port. */
export function plainHttpToHttps(body: string): boolean {
  return /plain HTTP request was sent to HTTPS port|speaking plain HTTP to an SSL-enabled server|Client sent an HTTP request to an HTTPS server/i.test(String(body ?? '').slice(0, 4000))
}

const TLS_CODES = /^(CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT(_LOCALLY)?|ERR_TLS_CERT_ALTNAME_INVALID|HOSTNAME_MISMATCH|CERT_UNTRUSTED|CERT_REVOKED)$/
const WRONG_TLS = /wrong version number|packet length too long|unknown protocol|ERR_SSL_WRONG_VERSION_NUMBER|EPROTO|http request.*https|record layer failure/i

interface Flat { codes: string[]; messages: string[]; names: string[] }
function flatten(e: any, out: Flat = { codes: [], messages: [], names: [] }, depth = 0): Flat {
  if (!e || typeof e !== 'object' || depth > 5) return out
  if (typeof e.code === 'string') out.codes.push(e.code)
  if (typeof e.message === 'string') out.messages.push(e.message)
  if (typeof e.name === 'string') out.names.push(e.name)
  if (Array.isArray(e.errors)) for (const x of e.errors) flatten(x, out, depth + 1)   // AggregateError (IPv4 + IPv6 tries)
  return flatten(e.cause, out, depth + 1)
}

export interface ExplainContext {
  /** The plug-in's name, as people see it. */
  name: string
  /** The address in its settings (no credential: plug-in addresses never carry one, query keys are added per call). */
  url?: string
}

function hostOf(url?: string): { host: string; port: string; scheme: string } | null {
  if (!url) return null
  try {
    const u = new URL(url)
    return { host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || (u.protocol === 'https:' ? '443' : '80'), scheme: u.protocol.replace(':', '') }
  } catch { return null }
}

/** One failure, explained. Pure: the tailnet suggestion is added by suggestTailnet. */
export function explainPluginFailure(err: unknown, c: ExplainContext): PluginTestReason {
  const e = err as any
  const name = c.name
  const at = hostOf(c.url)
  const where = at ? `${at.host} port ${at.port}` : 'its address'
  const r = (kind: FailureKind, error: string, fix: string, extra: Partial<PluginTestReason> = {}): PluginTestReason => ({ ok: false, kind, error, fix, ...extra })

  // The plug-in's own states keep their words.
  const cl = classifyFailure(err)
  if (cl.body.code === 'not_configured' || cl.body.code === 'credential_required') {
    return r('not-configured', cl.body.error, 'Fill in what is missing and save again.', { code: cl.body.code })
  }
  if (cl.body.code === 'locked') return r('other', cl.body.error, 'Sign in to HyperProx, then test again.')

  if (e?.name === 'PluginVersionError') {
    return r('version', `${name} reports version ${e.found}, which is ${e.tooNew ? 'newer' : 'older'} than this plug-in can read (it reads ${e.need}).`,
      e.tooNew ? `Update HyperProx, or run a ${name} version it reads.` : `Update ${name} to ${e.need}.`)
  }
  if (e?.name === 'PluginRedirectError') {
    return r('redirect', `${name} at ${where} answered with a redirect, and HyperProx never follows one with a plug-in's key.`,
      at?.scheme === 'http' ? `Open the address in a browser and use the one it ends up at (often https://).` : 'Open the address in a browser and use the one it ends up at.')
  }
  if (e?.name === 'PluginHttpError') {
    const s = Number(e.status)
    if (e.plainToHttps) {
      return r('scheme', `${where} speaks HTTPS, but the address starts with http://.`, `Change the address to start with https://.`)
    }
    if (s === 401) {
      return r('key-refused', `${name} refused the key (HTTP 401).`, `Check the key in ${name}, paste it again and save. A key that was deleted or has expired is refused the same way.`)
    }
    if (s === 403) {
      if (e.adminOnly) {
        return r('permission', `${name} refused the key: it belongs to a user who is not an administrator, and ${e.permission ? `${e.permission} is` : 'this reading is'} for administrators only.`,
          `Make the key while signed in to ${name} as an administrator${e.permission ? `, with the ${e.permission} permission` : ''}.`, e.permission ? { permission: e.permission } : {})
      }
      if (e.permission) {
        return r('permission', `The key works, but it lacks the ${e.permission} permission.`, `In ${name}, edit the key (or make a new one) and tick ${e.permission}.`, { permission: e.permission })
      }
      return r('permission', `${name} refused the key for this reading (HTTP 403): it lacks a permission.`, `Give the key the permissions listed under the key field, or make a new key with them.`)
    }
    if (s === 404 || s === 405) {
      return r('not-the-app', `Something answers at ${where}, but not like ${name} (HTTP ${s} where ${name}'s API should be).`,
        `Check the port: use the one you open ${name} at in a browser, and leave any path off the address.`)
    }
    if (s === 400 && at?.scheme === 'http') {
      return r('scheme', `${where} refused the request (HTTP 400). It may want HTTPS.`, `Try the address with https:// in front.`)
    }
    if (s >= 500) return r('other', `${name} answered with an error of its own (HTTP ${s}).`, `Open ${name} and check it is running properly; its own log says why.`)
    return r('other', `${name} answered HTTP ${s}.`, `Check the address and key.`)
  }
  if (e?.name === 'PluginWrongAppError' || /did not return JSON|did not answer like itself/i.test(String(e?.message ?? ''))) {
    return r('not-the-app', `Something answers at ${where}, but it is not ${name}.`,
      `Check the port: use the one you open ${name} at in a browser. A reverse proxy's or router's page answers on other ports.`)
  }

  const f = flatten(e)
  const all = [...f.codes, ...f.messages].join(' ')
  if (f.codes.some(x => TLS_CODES.test(x)) || /certificate|self[- ]signed|altnames/i.test(f.messages.join(' '))) {
    const expired = f.codes.includes('CERT_HAS_EXPIRED') || /expired/i.test(all)
    const self = f.codes.some(x => /SELF_SIGNED|UNABLE_TO_(VERIFY|GET)/.test(x)) || /self[- ]signed/i.test(all)
    const nameWrong = f.codes.some(x => /ALTNAME|HOSTNAME/.test(x)) || /altnames|does not match/i.test(all)
    const what = expired ? 'has expired' : nameWrong ? `is for a different name than ${at?.host ?? 'the address'}` : self ? 'is self-signed, so HyperProx cannot check it' : 'could not be checked'
    return r('tls', `${name}'s security certificate ${what}.`,
      expired ? `Renew the certificate on ${name} (or its reverse proxy).` : nameWrong ? 'Use the address the certificate is for, or the plain http:// address on your LAN.' : `Use ${name}'s plain http:// address on your LAN, or give it a certificate from a trusted authority.`)
  }
  if (at?.scheme === 'https' && WRONG_TLS.test(all)) {
    return r('scheme', `${where} speaks plain HTTP, but the address starts with https://.`, 'Change the address to start with http://.')
  }
  const has = (re: RegExp) => f.codes.some(x => re.test(x)) || re.test(f.messages.join(' '))
  if (has(/ENOTFOUND|EAI_AGAIN|EAI_NONAME|getaddrinfo/)) {
    return r('unreachable', `The name ${at?.host ?? 'in the address'} does not resolve from HyperProx.`, `Use ${name}'s IP address instead, or add the name to your DNS.`)
  }
  if (has(/ECONNREFUSED/)) {
    return r('unreachable', `Nothing is listening at ${where}: the connection was refused.`, `Check ${name} is running, and that the port is the one you open it at in a browser.`)
  }
  if (has(/EHOSTUNREACH|ENETUNREACH|No route to host|network is unreachable/i)) {
    return r('unreachable', `HyperProx has no route to ${at?.host ?? 'that address'}.`, `Check the address. If ${name} is on another network, use an address HyperProx can reach (its tailnet address, say).`)
  }
  if (has(/ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|AbortError|TimeoutError|timed out|aborted/i)) {
    return r('unreachable', `${name} did not answer at ${where} in time.`, `Check the address and that a firewall lets HyperProx in. If ${name} is on another network, use an address HyperProx can reach.`)
  }
  if (at?.scheme === 'http' && has(/ECONNRESET|UND_ERR_SOCKET|HPE_|other side closed|socket hang up/i)) {
    return r('scheme', `${where} dropped the connection: it may speak HTTPS only.`, 'Try the address with https:// in front.')
  }
  if (has(/ECONNRESET|socket hang up|fetch failed/i)) {
    return r('unreachable', `The connection to ${where} was dropped.`, `Check ${name} is running and the address is right.`)
  }
  return r('other', cl.ownWords || cl.expected ? cl.body.error : `${name} could not be read.`, `Check the address and key. HyperProx's log has the technical detail under this plug-in's name.`)
}

// ── a tailnet address that answers ───────────────────────────────────────────

export interface TailnetPeer { name?: string; hostname?: string; dnsName?: string | null; addresses: string[]; online?: boolean }

export interface TailnetDeps {
  /** HyperProx's own tailnet addresses: empty when it is not on a tailnet. */
  own(): string[]
  /** The tailnet's machines (the Tailscale client or the Remote access API key), empty when neither can be read. */
  peers(): Promise<TailnetPeer[]>
  /** The names the plug-in's address goes by: its host name, the guest it runs in. */
  names(host: string): Promise<string[]>
  /** Does anything answer at this URL (any HTTP answer counts)? No credential is sent. */
  answers(url: string): Promise<boolean>
}

const full = (s?: string | null) => String(s ?? '').trim().toLowerCase().replace(/\.$/, '')
/** At most this many tailnet addresses are probed for one test. */
export const MAX_TAILNET_PROBES = 4

/**
 * For an unreachable address: when HyperProx is on a tailnet and a machine of the same name is on it too, try that
 * machine's tailnet address on the same port and scheme. Returns the URL that answered, or null.
 *
 * Names match whole: the address's own host name against a machine's full name or MagicDNS name, and the guest's name
 * (a single label) against a machine's host name or its MagicDNS short name. "photos.example.lan" never matches a
 * machine called "photos" by its first label alone. At most MAX_TAILNET_PROBES addresses are tried.
 */
export async function tailnetAlternative(url: string, d: TailnetDeps): Promise<string | null> {
  const at = hostOf(url)
  if (!at || isTailnetAddress(at.host)) return null
  if (!d.own().length) return null
  const isName = (n: string) => addressRank(n) === null && !n.includes(':') && !/^[\d.]+$/.test(n)
  const names = new Set([at.host, ...(await d.names(at.host).catch(() => [] as string[]))].filter(isName).map(full).filter(Boolean))
  if (!names.size) return null
  const peers = await d.peers().catch(() => [] as TailnetPeer[])
  const keysOf = (p: TailnetPeer) => {
    const dns = full(p.dnsName)
    return [full(p.hostname), full(p.name), dns, dns.includes('.') ? dns.split('.')[0] : ''].filter(Boolean)
  }
  let probes = 0
  for (const p of peers) {
    if (p.online === false) continue
    if (!keysOf(p).some(k => names.has(k))) continue
    for (const a of p.addresses.filter(isTailnetAddress)) {
      if (probes++ >= MAX_TAILNET_PROBES) return null
      const alt = withHost(url, a)
      if (await d.answers(alt).catch(() => false)) return alt
    }
  }
  return null
}

/** explainPluginFailure, plus the tailnet address to offer when nothing answered at the saved one. */
export async function explainWithTailnet(err: unknown, c: ExplainContext & { setting: string }, d: TailnetDeps): Promise<PluginTestReason> {
  const r = explainPluginFailure(err, c)
  if (r.kind !== 'unreachable' || !c.url) return r
  const alt = await tailnetAlternative(c.url, d).catch(() => null)
  if (alt) return { ...r, fix: `${c.name} answers on its tailnet address, ${new URL(alt).host}. Use that instead.`, tryAddress: { url: alt, setting: c.setting } }
  if (d.own().length) return { ...r, fix: `${r.fix} HyperProx is on a tailnet, but found no machine there that answers for ${c.name}.` }
  return r
}

export { ownTailnetAddresses }
