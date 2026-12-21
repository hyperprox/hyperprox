// =============================================================================
//  HyperProx — Addresses an admin may point a server-side request at
//
//  A service address an admin types (an Ollama server, an AI provider) is fetched by the API itself, so it must be a
//  plain http(s) address that does not lead back into the machine HyperProx runs on or to a cloud metadata service.
//  A LAN address (10.x, 172.16-31.x) is the normal case and stays allowed.
// =============================================================================
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string }

/** http or https, with a host, no login in the address. */
export function checkHttpUrl(raw: unknown): UrlCheck {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) return { ok: false, reason: 'The address must be a web address such as http://10.0.0.20:11434.' }
  let url: URL
  try { url = new URL(raw.trim()) } catch { return { ok: false, reason: 'That is not a valid web address.' } }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: 'The address must start with http:// or https://.' }
  if (url.username || url.password) return { ok: false, reason: 'Leave the user name and password out of the address.' }
  return { ok: true, url }
}

/** Why an IP literal is not allowed (loopback, unspecified, link-local, metadata), or null. */
export function blockedAddress(ip: string): string | null {
  let a = ip.toLowerCase().replace(/^\[|\]$/g, '')
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a)
  if (mapped) a = mapped[1]
  if (isIP(a) === 4) {
    const [o1, o2] = a.split('.').map(Number)
    if (o1 === 127) return 'loopback'
    if (o1 === 0) return 'unspecified'
    if (o1 === 169 && o2 === 254) return 'link-local'
    return null
  }
  if (isIP(a) === 6) {
    if (a === '::1') return 'loopback'
    if (a === '::') return 'unspecified'
    if (/^fe[89ab]/.test(a)) return 'link-local'
    if (/^fd00:ec2::/.test(a)) return 'metadata'
    return null
  }
  return null
}

const BLOCKED_NAMES = new Set(['localhost', 'metadata', 'metadata.google.internal', 'instance-data'])

/**
 * The address, or why it is refused: not http(s), or a host that is (or resolves to) this machine, a link-local
 * address or a metadata service. A name that does not resolve is let through: the request itself will say so.
 */
export async function checkServiceUrl(raw: unknown, resolve: (host: string) => Promise<string[]> = defaultResolve): Promise<UrlCheck> {
  const c = checkHttpUrl(raw)
  if (!c.ok) return c
  const host = c.url.hostname.toLowerCase().replace(/\.$/, '')
  // The managed local AI (the installer's Ollama beside HyperProx) listens on loopback port 11434: that one port is allowed.
  const bare = host.replace(/^\[|\]$/g, '')
  const loopback = host === 'localhost' || host.endsWith('.localhost') || blockedAddress(bare) === 'loopback'
  if (loopback && c.url.port === '11434') return c
  const refuse = (why: string): UrlCheck => ({ ok: false, reason: `That address points at ${why}. Use the address of the Ollama server on your network.` })
  if (BLOCKED_NAMES.has(host) || host.endsWith('.localhost')) return refuse('this machine')
  const literal = blockedAddress(host)
  if (literal) return refuse(literal === 'loopback' || literal === 'unspecified' ? 'this machine' : 'a link-local or metadata address')
  if (isIP(host.replace(/^\[|\]$/g, '')) === 0) {
    const addrs = await resolve(host).catch(() => [] as string[])
    for (const ad of addrs) {
      const why = blockedAddress(ad)
      if (why) return refuse(why === 'loopback' || why === 'unspecified' ? 'this machine' : 'a link-local or metadata address')
    }
  }
  return c
}

async function defaultResolve(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map(r => r.address)
}
