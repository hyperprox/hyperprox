// =============================================================================
//  HyperProx — CrowdSec: finding the reverse proxy in front of a website
//
//  nginx must be told which proxy to trust for the visitor's real address, or CrowdSec sees only the proxy. HyperProx
//  finds it itself, in this order, and asks the person only when both come up empty:
//
//    1. its own proxy list: the Nginx Proxy Manager host that serves the website's domain, and that NPM's LAN address
//       (the address nginx in the container sees the requests come from);
//    2. the website's nginx access log (proxyFromPeers in install.ts): the commonest private client address.
//
//  Read-only: nothing here changes the proxy or the container.
// =============================================================================

import { isIPv4 } from 'node:net'
import { lookup } from 'node:dns/promises'
import { isPrivateV4, type ProxyHint } from './install'

/** One proxy host as HyperProx's proxy list knows it, with the LAN address of the proxy that serves it. */
export interface ProxyListEntry {
  domains: string[]
  forwardHost: string
  /** The proxy's own LAN address (IPv4), or null when HyperProx cannot tell it. */
  proxyAddress: string | null
  /** The proxy's name, for the page. */
  proxyName: string
}

const host = (v: string) => v.trim().toLowerCase().replace(/\.$/, '')

/** The names a website answers to, as HyperProx recorded it: its domain and its URL's host. */
export function siteNames(site: { domain?: string; url?: string }): string[] {
  const out = new Set<string>()
  if (site.domain) out.add(host(site.domain))
  if (site.url) { try { out.add(host(new URL(site.url).hostname)) } catch { /* not a URL: the domain is enough */ } }
  return [...out].filter(n => n && !isIPv4(n))
}

const covers = (pattern: string, name: string) => {
  const p = host(pattern)
  return p === name || (p.startsWith('*.') && name.endsWith(p.slice(1)) && !name.slice(0, -(p.length - 1)).includes('.'))
}

/**
 * The proxy in front of a website, from HyperProx's proxy list: a host whose names include one of the website's, from
 * a proxy whose LAN address is known. An exact name beats a wildcard; a host that forwards to the website's own
 * container beats one that does not.
 */
export function proxyFromList(site: { domain?: string; url?: string; ip?: string | null }, entries: ProxyListEntry[]): ProxyHint | null {
  const names = siteNames(site)
  if (!names.length) return null
  let best: { e: ProxyListEntry; name: string; score: number } | null = null
  for (const e of entries) {
    if (!e.proxyAddress || !isIPv4(e.proxyAddress) || !isPrivateV4(e.proxyAddress)) continue
    for (const name of names) {
      const exact = e.domains.some(d => host(d) === name)
      if (!exact && !e.domains.some(d => covers(d, name))) continue
      const score = (exact ? 2 : 0) + (site.ip && host(e.forwardHost) === site.ip ? 1 : 0)
      if (!best || score > best.score) best = { e, name, score }
    }
  }
  return best ? { address: best.e.proxyAddress!, source: 'proxy-list', detail: `${best.e.proxyName} serves ${best.name}` } : null
}

/** A proxy's LAN address from the URL HyperProx reaches it at: the address itself, or the name looked up (IPv4 only). */
export async function proxyAddressOf(url: string, resolve: (h: string) => Promise<string[]> = defaultResolve): Promise<string | null> {
  let h: string
  try { h = new URL(url).hostname } catch { return null }
  if (!h) return null
  if (isIPv4(h)) return isPrivateV4(h) ? h : null
  const all = await resolve(h).catch(() => [] as string[])
  return all.find(a => isIPv4(a) && isPrivateV4(a)) ?? null
}

async function defaultResolve(h: string): Promise<string[]> {
  return (await lookup(h, { all: true, family: 4 })).map(a => a.address)
}
