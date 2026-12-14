// =============================================================================
//  HyperProx — which Search Console property belongs to a site
//
//  Search Console has two kinds of property: a Domain property ("sc-domain:example.com", covers every
//  subdomain and both http and https) and a URL-prefix property ("https://www.example.com/", exactly that
//  address). The Domain property wins when both are there. A property the service account can only see as
//  an unverified user cannot be read, so it never matches.
// =============================================================================

import type { Property } from './google'

const hostOf = (domain: string): string => domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/\.$/, '')
const bare = (h: string) => h.replace(/^www\./, '')

export function siteHost(site: { domain?: string; url?: string }): string | null {
  const h = hostOf(site.domain || site.url || '')
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(h) ? h : null
}

/** The best property for a site's address, or null. */
export function matchProperty(host: string, props: Property[]): string | null {
  const h = bare(host)
  let best: { p: string; score: number } | null = null
  for (const p of props) {
    if (p.permissionLevel === 'siteUnverifiedUser') continue
    let score = 0
    if (p.siteUrl.startsWith('sc-domain:')) {
      const d = bare(p.siteUrl.slice('sc-domain:'.length).toLowerCase())
      if (h === d) score = 100
      else if (h.endsWith('.' + d)) score = 80
    } else {
      let u: URL | null = null
      try { u = new URL(p.siteUrl) } catch { /* not a URL */ }
      // Only a prefix for the whole site counts: one that names a folder (/blog/) covers just that folder.
      if (u && bare(u.hostname) === h && (u.pathname === '/' || u.pathname === '')) {
        score = (u.protocol === 'https:' ? 60 : 50) - (u.hostname.startsWith('www.') === host.startsWith('www.') ? 0 : 1)
      }
    }
    if (score && (!best || score > best.score)) best = { p: p.siteUrl, score }
  }
  return best?.p ?? null
}

/** Plain words for "this site has no property": says which kind exists and what to do. */
export function noPropertyWords(host: string, props: Property[], email: string): string {
  const usable = props.filter(p => p.permissionLevel !== 'siteUnverifiedUser')
  if (!props.length) return `The service account ${email} cannot see any property yet. In Search Console, open Settings, then Users and permissions, and add ${email} as a Restricted user of the property for ${host}.`
  if (!usable.length) return `${email} is only an unverified user, which Google does not let HyperProx read. Add it again as a Restricted user.`
  return `${email} can see ${usable.map(p => p.siteUrl).join(', ')}, but none of them covers ${host}. Add ${email} as a Restricted user of the property for ${host}. A Domain property (sc-domain:) covers every address on the domain; a URL-prefix property only covers the exact address it names.`
}
