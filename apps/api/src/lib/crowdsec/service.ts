// =============================================================================
//  HyperProx — CrowdSec: what the plug-in reads, and what its buttons do
//
//  Reads (through client.ts, which holds the machine login): the attacks CrowdSec's own engine caught in the last day
//  (alerts), the blocks that are active now with the time each has left, the size of the community blocklist, and the
//  top countries and attack types. The numbers are counted here from CrowdSec's own records, never typed in.
//
//  Actions: block an address for a set time, lift a block, and allow-list an address. Each is checked field by field,
//  audited before it runs and read back after. HyperProx never blocks a private, Tailscale or loopback address, and
//  never an address that is in the allow-list. Allow-listing is done in the container (CrowdSec's Local API has no
//  call for it), through the same fixed-script door the Sites feature uses.
// =============================================================================

import { BlockList, isIP } from 'node:net'

export interface LapiClient {
  get(path: string, timeoutMs?: number, maxBytes?: number): Promise<any>
  post(path: string, body: Record<string, unknown> | Array<Record<string, unknown>>, timeoutMs?: number): Promise<any>
  del(path: string, timeoutMs?: number): Promise<any>
}

export class CrowdsecRefusal extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); this.name = 'CrowdsecRefusal' }
}

// ── Plain words ──────────────────────────────────────────────────────────────
const REGION = (() => { try { return new Intl.DisplayNames(['en'], { type: 'region' }) } catch { return null } })()
export function countryName(code: string | null | undefined): string {
  const c = String(code ?? '').toUpperCase()
  if (!/^[A-Z]{2}$/.test(c)) return 'Unknown'
  try { return REGION?.of(c) ?? c } catch { return c }
}

/** "crowdsecurity/http-bf-wordpress_bf" to "WordPress login brute force". Unknown names are shown tidied, not guessed at. */
export function scenarioLabel(raw: string): string {
  const s = String(raw ?? '').replace(/^[a-z0-9-]+\//i, '')
  const known: Array<[RegExp, string]> = [
    [/wordpress.*(bf|brute)|http-bf-wordpress/i, 'WordPress login brute force'],
    [/wordpress.*user.?enum|user-enum/i, 'WordPress user probing'],
    [/xmlrpc/i, 'WordPress XML-RPC abuse'],
    [/cve|log4j|spring4shell|CVE/i, 'Known-exploit (CVE) probe'],
    [/appsec|vpatch|virtual-patch/i, 'Blocked by virtual patching'],
    [/sensitive.?files/i, 'Probing for secret files'],
    [/admin.?interface/i, 'Probing for admin pages'],
    [/backdoor/i, 'Probing for backdoors'],
    [/bad.?user.?agent/i, 'Known bad bot'],
    [/crawl/i, 'Aggressive crawler'],
    [/probing/i, 'Path probing'],
    [/path.?traversal/i, 'Path traversal'],
    [/sqli/i, 'SQL injection'],
    [/xss/i, 'Cross-site scripting'],
    [/dos|flood/i, 'Request flood'],
    [/ssh/i, 'SSH brute force'],
    [/manual|hyperprox/i, 'Blocked by hand'],
  ]
  for (const [re, label] of known) if (re.test(s)) return label
  return s.replace(/[_-]+/g, ' ').replace(/^http /, '').slice(0, 60) || 'Unknown'
}

/** A Go duration such as "161h56m46s" or "-2m29s" in seconds. Anything else is null. */
export function goSeconds(d: unknown): number | null {
  const s = String(d ?? '').trim()
  const m = /^(-)?(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?$/.exec(s)
  if (!m || s === '' || s === '-') return null
  const v = Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0)
  return m[1] ? -v : v
}

const COMMUNITY = new Set(['CAPI', 'lists'])
export const ALERT_LIMIT = 500

// ── Addresses HyperProx will never block ─────────────────────────────────────
// Parsed by node's own address handling (net.BlockList), so every spelling of an address (expanded or compressed IPv6,
// IPv4-mapped in either notation) is judged by its value, never by its text.
const LOCAL = new BlockList()
/** Kept apart: node judges an IPv4 address against an IPv6 mapped range as inside it, so this list is asked only about IPv6 input. */
const MAPPED = new BlockList()
MAPPED.addSubnet('::ffff:0:0', 96, 'ipv6')
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]] as const) LOCAL.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) LOCAL.addSubnet(net, bits, 'ipv6')
/** Loopback, private, link-local, Tailscale (100.64/10), multicast, unspecified and every IPv4-mapped address: never blocked from here. */
export function isLocalAddress(ip: string): boolean {
  const s = String(ip ?? '').trim()
  const v = isIP(s)
  if (!v) return true
  try { return LOCAL.check(s, v === 4 ? 'ipv4' : 'ipv6') || (v === 6 && MAPPED.check(s, 'ipv6')) } catch { return true }
}

// ── What the page gets ───────────────────────────────────────────────────────
export interface AttackView { id: number; machine: string; /** The website the attack was aimed at, as the proxy logged it; '' when the alert carries none. */ host: string; at: string; ip: string; country: string; countryName: string; network: string | null; scenario: string; label: string; events: number; blocked: boolean }
export interface BlockView { machine: string; ip: string; country: string; countryName: string; label: string; origin: 'crowdsec' | 'manual'; type: string; expiresAt: string; remainingSec: number
  /** Watch-only mode: CrowdSec would have banned it, but nothing is enforced. Never counted as a real block. */
  simulated: boolean }
export interface CountView { key: string; label: string; count: number }
export interface Overview {
  generatedAt: string
  state: 'calm' | 'probing' | 'attack'
  totals: { attacks24h: number; attackers24h: number; blocksNow: number; blocklist: number | null }
  feed: AttackView[]
  blocks: BlockView[]
  countries: CountView[]
  scenarios: CountView[]
  /** One entry per site that reports into this CrowdSec (a machine), plus the site HyperProx is connected to. */
  sites: SiteView[]
  /** The same sites merged per website (domain): what the page draws. A website seen by the proxy and by its own agent is one entry. */
  domains: DomainView[]
  /** Website names seen but not listed in `domains` (past the per-machine or the page limit). */
  domainsMore: number
  /** Attacks per hour for the last 24 hours, oldest first. */
  hourly: number[]
  problems: Array<{ id: string; severity: 'bad' | 'warn'; title: string }>
  actions: { allowlist: boolean }
}


// ── Protected sites ──────────────────────────────────────────────────────────
// CrowdSec's Local API cannot list its machines, so the sites are worked out from the alerts each machine sent. A
// machine's friendly name, its container and what blocks for it are kept by the admin in the plug-in's "sites" setting
// (JSON, not secret): { "<machine id>": { "name": "...", "guest": "...", "method": "..." } }.
export const LOCAL_ID = 'local'
export const QUIET_AFTER_MS = 7 * 86_400_000
export interface SiteLabel { name: string; guest: string; method: string; /** Hostnames this site answers to, so the proxy's per-host counts can be shown on its card. */ hosts: string[] }
/** What the proxy saw aimed at one website (a host), over the last 24 hours. `host` is '' for alerts that carry no host. */
export interface HostView { host: string; name: string; attacks24h: number; bans: number; top: CountView | null; lastAttack: string | null; countries: CountView[] }
export interface SiteView {
  machine: string; short: string; name: string; named: boolean; guest: string | null; method: string | null; local: boolean
  status: 'protected' | 'watching' | 'quiet'
  lastSeen: string | null; attacks24h: number; bans: number; wouldBan: number; scenarios: CountView[]
  /** Per-website numbers for the alerts this machine sent (a reverse proxy reports every site behind it), busiest first. */
  hosts: HostView[]; hostsMore: number
  /** The hostnames saved for this site (editable), and how many attacks the proxy saw for them; null when none were seen. */
  labelHosts: string[]; seenAtProxy: number | null
}

const clean = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
export const MACHINE_ID = /^[A-Za-z0-9._:-]{1,64}$/
export const HOST_NAME = /^[a-z0-9]([a-z0-9._-]{0,251}[a-z0-9])?$/
export const UNKNOWN_HOST = 'unknown host'
export const MAX_HOSTS_SHOWN = 50
export const MAX_LABEL_HOSTS = 20
/** A host as the proxy logged it, made comparable: lowercase, no port, no trailing dot. '' when it is not a plausible name. */
export function normalizeHost(v: unknown): string {
  let s = String(v ?? '').trim().toLowerCase().replace(/\.$/, '')
  if (!s.startsWith('[')) s = s.replace(/:\d{1,5}$/, '')
  return HOST_NAME.test(s) ? s : ''
}
/** The hostnames from a list or a comma/space separated text: tidied, de-duplicated, bad ones dropped, at most MAX_LABEL_HOSTS. */
export function parseHosts(v: unknown): string[] {
  const parts = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\s,]+/) : []
  return [...new Set(parts.map(normalizeHost).filter(Boolean))].slice(0, MAX_LABEL_HOSTS)
}
/** The website an alert was aimed at: the first event that names one (target_fqdn, else http_host). '' when none does. */
export function alertHost(a: any): string {
  for (const e of Array.isArray(a?.events) ? a.events : []) {
    const meta = Array.isArray(e?.meta) ? e.meta : []
    for (const key of ['target_fqdn', 'http_host']) {
      const m = meta.find((x: any) => x?.key === key)
      const h = m ? normalizeHost(m.value) : ''
      if (h) return h
    }
  }
  return ''
}
export const shortMachine = (m: string) => m.length > 12 ? `${m.slice(0, 8)}…` : m

/** The saved mapping. Anything unreadable gives an empty map: a bad setting must never break the page. */
export function parseSiteLabels(raw: string | null | undefined): Map<string, SiteLabel> {
  const out = new Map<string, SiteLabel>()
  let j: unknown
  try { j = JSON.parse(String(raw ?? '')) } catch { return out }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return out
  for (const [k, v] of Object.entries(j as Record<string, unknown>)) {
    if (!MACHINE_ID.test(k) || !v || typeof v !== 'object') continue
    const o = v as Record<string, unknown>
    out.set(k, { name: clean(o.name, 60), guest: clean(o.guest, 60), method: clean(o.method, 80), hosts: parseHosts(o.hosts) })
  }
  return out
}
export function serializeSiteLabels(m: Map<string, SiteLabel>): string { return JSON.stringify(Object.fromEntries(m)) }

const timeOf = (a: any): number => Date.parse(String(a?.start_at ?? a?.created_at ?? ''))

const top3 = (m: Map<string, CountView>): CountView[] => [...m.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, 3)
const bump = (m: Map<string, CountView>, key: string, label: string) => { const e = m.get(key) ?? { key, label, count: 0 }; e.count++; m.set(key, e) }

/** One machine's last-24-hour alerts grouped by the website they were aimed at. Alerts with no host go under "unknown host". */
export function hostStats(alerts: any[], now: number): { hosts: HostView[]; more: number } {
  const acc = new Map<string, { attacks: number; bans: number; last: number | null; scen: Map<string, CountView>; cc: Map<string, CountView> }>()
  for (const a of alerts) {
    const host = alertHost(a)
    const e = acc.get(host) ?? { attacks: 0, bans: 0, last: null, scen: new Map(), cc: new Map() }
    e.attacks++
    for (const d of Array.isArray(a?.decisions) ? a.decisions : []) if ((goSeconds(d?.duration) ?? 0) > 0 && !COMMUNITY.has(String(d?.origin)) && !(a?.simulated === true || d?.simulated === true)) e.bans++
    const t = timeOf(a); if (Number.isFinite(t) && now - t < 86_400_000) e.last = Math.max(e.last ?? t, t)
    if (a?.scenario) bump(e.scen, String(a.scenario), scenarioLabel(String(a.scenario)))
    const cn = String(a?.source?.cn ?? '').toUpperCase(); if (/^[A-Z]{2}$/.test(cn)) bump(e.cc, cn, countryName(cn))
    acc.set(host, e)
  }
  const all = [...acc].map(([host, e]): HostView => ({ host, name: host || UNKNOWN_HOST, attacks24h: e.attacks, bans: e.bans, top: top3(e.scen)[0] ?? null, lastAttack: e.last === null ? null : new Date(e.last).toISOString(), countries: top3(e.cc) }))
    .sort((a, b) => b.attacks24h - a.attacks24h || a.name.localeCompare(b.name))
  return { hosts: all.slice(0, MAX_HOSTS_SHOWN), more: Math.max(0, all.length - MAX_HOSTS_SHOWN) }
}

/** Every machine seen in `week` (alerts of the last 7 days), every mapped machine, and the local one, each with its numbers. */
export function deriveSites(i: { week: any[]; /** The bounded last-24-hours read, with events; the per-website numbers come from it (else from `week`). */ recent?: any[]; blocks: BlockView[]; now: number; labels: Map<string, SiteLabel>; localGuest?: string | null }): SiteView[] {
  const ids = new Set<string>()
  for (const a of i.week) { const m = String(a?.machine_id ?? '').trim(); if (MACHINE_ID.test(m)) ids.add(m) }
  for (const k of i.labels.keys()) ids.add(k)
  // The site HyperProx is connected to is the machine named with the same container. HyperProx's own login is not that
  // machine (it only sends hand-made blocks), so with no match the site is listed on its own, with nothing counted.
  // A named machine whose container is the connection's container IS the local site: one card, never two. No label and
  // no match means no guess (an unmapped machine with alerts is not assumed to be the local site).
  const sameGuest = (a: string, b: string) => !!a && a.trim().toLowerCase() === b.trim().toLowerCase()
  const local = i.localGuest ? [...i.labels].find(([, l]) => sameGuest(l.guest, i.localGuest as string))?.[0] ?? LOCAL_ID : null
  if (local) ids.add(local)
  const views = [...ids].map((machine): SiteView => {
    const mine = i.week.filter(a => String(a?.machine_id ?? '').trim() === machine)
    const times = mine.map(timeOf).filter(Number.isFinite)
    const newest = times.length ? Math.max(...times) : null
    const day = mine.filter(a => { const t = timeOf(a); return Number.isFinite(t) && i.now - t < 86_400_000 })
    const tally = new Map<string, CountView>()
    for (const a of day) { const k = String(a?.scenario ?? ''); if (!k) continue; const e = tally.get(k) ?? { key: k, label: scenarioLabel(k), count: 0 }; e.count++; tally.set(k, e) }
    const l = i.labels.get(machine)
    const hs = hostStats((i.recent ?? day).filter(a => String(a?.machine_id ?? '').trim() === machine), i.now)
    const method = l?.method || null
    const quiet = newest === null || i.now - newest >= QUIET_AFTER_MS
    const isLocal = machine === local
    return {
      machine, short: shortMachine(machine), name: l?.name || (machine === LOCAL_ID ? 'This website' : shortMachine(machine)), named: !!l?.name || machine === LOCAL_ID, guest: l?.guest || (isLocal ? i.localGuest ?? null : null) || null, method, local: isLocal,
      status: method ? 'protected' : quiet ? 'quiet' : 'watching',
      lastSeen: newest === null ? null : new Date(newest).toISOString(), attacks24h: day.length,
      bans: i.blocks.filter(b => b.machine === machine && !b.simulated).length,
      wouldBan: i.blocks.filter(b => b.machine === machine && b.simulated).length,
      scenarios: [...tally.values()].sort((a, b) => b.count - a.count).slice(0, 3),
      hosts: hs.hosts, hostsMore: hs.more, labelHosts: l?.hosts ?? [], seenAtProxy: null,
    }
  })
  // "Seen at the proxy": what OTHER machines saw aimed at a site's saved hostnames. Exact names only, never guessed.
  for (const v of views) {
    if (v.labelHosts.length === 0) continue
    let n = 0
    for (const o of views) if (o.machine !== v.machine) for (const h of o.hosts) if (h.host && v.labelHosts.includes(h.host)) n += h.attacks24h
    v.seenAtProxy = n > 0 ? n : null
  }
  return views.sort((a, b) => Number(b.local) - Number(a.local) || b.attacks24h - a.attacks24h || a.name.localeCompare(b.name))
}

// ── Websites, merged ─────────────────────────────────────────────────────────
// A reverse proxy reports every website behind it; a website may also run its own agent. Both see the same domain, so
// the page works per domain: one entry each, with the layers (proxy, own guard) that cover it. A machine counts as the
// proxy when it reports two or more websites it was not told it owns, or when its name or method says "proxy".
/** One machine's view of a domain. `host` is the bucket in that machine's per-website numbers ('' = alerts with no website);
 *  `hosts` is every bucket of that machine counted here (an own agent's alerts with no website add to its site's name). */
export interface DomainLayer { kind: 'proxy' | 'own'; machine: string; host: string; hosts: string[]; attacks24h: number; bans: number }
export interface DomainView {
  /** Stable and unique per entry: two proxies' "unknown host" entries, or two unnamed sites, share a name but not an id. */
  id: string
  /** The website, or the name of the site when no website name is known. Never a machine id. */
  domain: string
  /** False for the catch-all entries ("unknown host", "Unnamed site"): alerts that name no website. They are not a site. */
  named: boolean
  /** Larger of the layers' counts, not their sum: the proxy and the own agent often flag the same visitor. */
  attacks24h: number; bans: number; top: CountView | null; lastAttack: string | null; countries: CountView[]
  layers: DomainLayer[]
}
export const MAX_DOMAINS = 200
/** The name an own agent's alerts go under when none carries a website and nothing names the site. */
export const UNNAMED_SITE = 'Unnamed site'
const PROXY_WORDS = /proxy|npm|traefik|caddy|haproxy/i
export function isProxyMachine(s: SiteView): boolean {
  const own = new Set(s.labelHosts)
  const unowned = s.hosts.filter(h => h.host && !own.has(h.host)).length + s.hostsMore
  return unowned >= 2 || (unowned >= 1 && PROXY_WORDS.test(`${s.name} ${s.method ?? ''}`))
}
/** Every domain, busiest first, plus how many website names are not listed: a machine reports at most MAX_HOSTS_SHOWN
 *  websites (the rest only as a count) and the page lists at most MAX_DOMAINS. */
export function domainsOverview(sites: SiteView[]): { domains: DomainView[]; more: number } {
  type Row = { machine: string; kind: DomainLayer['kind']; host: string; attacks24h: number; bans: number; row: HostView | null }
  const acc = new Map<string, { domain: string; named: boolean; rows: Row[] }>()
  const add = (key: string, domain: string, r: Row, named = true) => {
    const e = acc.get(key) ?? { domain, named, rows: [] }
    e.rows.push(r); acc.set(key, e)
  }
  for (const s of sites) {
    const proxy = isProxyMachine(s)
    const fallback = s.labelHosts[0] ?? (s.named ? s.name : UNNAMED_SITE)
    const fallbackNamed = s.labelHosts.length > 0 || s.named
    const seen = new Set<string>()
    for (const h of s.hosts) {
      const domain = h.host || (proxy ? UNKNOWN_HOST : fallback)
      // A proxy's alerts with no website stay that proxy's own entry: two proxies' unknowns are not one website.
      const key = h.host ? domain.toLowerCase() : proxy ? `u:${s.machine}` : s.labelHosts[0] ? fallback.toLowerCase() : `m:${s.machine}`
      seen.add(domain)
      add(key, domain, { machine: s.machine, kind: proxy ? 'proxy' : 'own', host: h.host, attacks24h: h.attacks24h, bans: h.bans, row: h }, !!h.host || (!proxy && fallbackNamed))
    }
    if (proxy) continue
    // An own agent also covers the websites it was told about and the site itself, even with nothing to report.
    const quietNames = s.labelHosts.length ? s.labelHosts : s.hosts.length ? [] : [fallback]
    for (const d of quietNames) if (!seen.has(d)) add(s.labelHosts.length ? d.toLowerCase() : `m:${s.machine}`, d, { machine: s.machine, kind: 'own', host: d, attacks24h: 0, bans: 0, row: null }, fallbackNamed)
  }
  const all = [...acc].map(([id, e]): DomainView => {
    // First each machine's rows add up (its website rows and its no-website rows for the same site), then the larger
    // machine wins: the proxy and the own agent see the same visitors, so their counts are never summed.
    const per = new Map<string, DomainLayer & { best: HostView | null }>()
    for (const r of e.rows) {
      const l = per.get(r.machine) ?? { kind: r.kind, machine: r.machine, host: r.host, hosts: [], attacks24h: 0, bans: 0, best: null }
      if (!l.hosts.includes(r.host)) l.hosts.push(r.host)
      l.attacks24h += r.attacks24h; l.bans += r.bans
      if (r.row && (!l.best || r.row.attacks24h > l.best.attacks24h)) l.best = r.row
      per.set(r.machine, l)
    }
    const layers = [...per.values()]
    const lead = [...layers].sort((a, b) => b.attacks24h - a.attacks24h)[0]
    const last = e.rows.map(r => r.row?.lastAttack).filter((x): x is string => !!x).sort().pop() ?? null
    return {
      id, domain: e.domain, named: e.named, attacks24h: Math.max(...layers.map(l => l.attacks24h)), bans: Math.max(...layers.map(l => l.bans)),
      top: lead.best?.top ?? null, lastAttack: last, countries: lead.best?.countries ?? [],
      layers: layers.map(({ best: _best, ...l }) => l).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'proxy' ? -1 : 1)),
    }
  })
  all.sort((a, b) => b.attacks24h - a.attacks24h || a.domain.localeCompare(b.domain) || a.id.localeCompare(b.id))
  const unlisted = sites.reduce((n, s) => n + s.hostsMore, 0)
  return { domains: all.slice(0, MAX_DOMAINS), more: unlisted + Math.max(0, all.length - MAX_DOMAINS) }
}
export const deriveDomains = (sites: SiteView[]): DomainView[] => domainsOverview(sites).domains

const ipOf = (a: any): string => String(a?.source?.ip ?? a?.source?.value ?? '')
const cleanIp = (v: unknown) => { const s = String(v ?? '').trim(); return isIP(s) ? s : '' }

let blocklistCache: { at: number; n: number } | null = null
export function resetBlocklistCache() { blocklistCache = null }

/** Counts the community blocklist. CrowdSec returns it as one very large record, so this is read at most every ten minutes. */
async function blocklistSize(c: LapiClient, now: number): Promise<number | null> {
  if (blocklistCache && now - blocklistCache.at < 10 * 60_000) return blocklistCache.n
  try {
    const raw = await c.get('/v1/alerts?origin=CAPI&has_active_decision=true&limit=5', 60_000, 64 * 1024 * 1024)
    let n = 0
    for (const a of Array.isArray(raw) ? raw : []) for (const d of Array.isArray(a?.decisions) ? a.decisions : []) if (goSeconds(d?.duration) !== null && (goSeconds(d.duration) as number) > 0) n++
    blocklistCache = { at: now, n }
    return n
  } catch { return blocklistCache?.n ?? null }
}

export async function readOverview(c: LapiClient, opts: { allowlist: boolean; now?: () => number; localGuest?: string | null; sites?: string | null } = { allowlist: false }): Promise<Overview> {
  const now = (opts.now ?? Date.now)()
  const [local, manual, weekRaw] = await Promise.all([
    // The last day, newest first, capped at 500. Each alert comes with its events and their meta (the website is in there).
    c.get(`/v1/alerts?origin=crowdsec&since=24h&limit=${ALERT_LIMIT}`, 30_000, 32 * 1024 * 1024),
    c.get('/v1/alerts?origin=cscli&has_active_decision=true&limit=200', 30_000),
    // Only used to tell a quiet site from one that is down: if it cannot be read, the last day stands in.
    c.get('/v1/alerts?origin=crowdsec&since=168h&limit=1000', 30_000).catch(() => null),
  ])
  const alerts: any[] = Array.isArray(local) ? local : []
  const hand: any[] = Array.isArray(manual) ? manual : []
  const blocklist = await blocklistSize(c, now)

  const all: AttackView[] = alerts.map(a => {
    const cn = String(a?.source?.cn ?? '').toUpperCase()
    return {
      id: Number(a?.id) || 0, machine: String(a?.machine_id ?? '').trim(), host: alertHost(a), at: String(a?.start_at ?? a?.created_at ?? ''), ip: ipOf(a), country: /^[A-Z]{2}$/.test(cn) ? cn : '', countryName: countryName(cn),
      network: a?.source?.as_name ? String(a.source.as_name).slice(0, 60) : null,
      scenario: String(a?.scenario ?? ''), label: scenarioLabel(String(a?.scenario ?? '')), events: Number(a?.events_count) || 0,
      blocked: (Array.isArray(a?.decisions) ? a.decisions : []).some((d: any) => (goSeconds(d?.duration) ?? 0) > 0),
    }
  }).filter(a => a.ip)
  const feed = all.slice(0, 100)

  const blocks: BlockView[] = []
  for (const [src, origin] of [[alerts, 'crowdsec'], [hand, 'manual']] as const) {
    for (const a of src) for (const d of Array.isArray(a?.decisions) ? a.decisions : []) {
      const left = goSeconds(d?.duration)
      if (left === null || left <= 0 || COMMUNITY.has(String(d?.origin))) continue
      const cn = String(a?.source?.cn ?? '').toUpperCase()
      blocks.push({ machine: origin === 'crowdsec' ? String(a?.machine_id ?? '').trim() : '', ip: String(d?.value ?? ''), country: /^[A-Z]{2}$/.test(cn) ? cn : '', countryName: countryName(cn), label: scenarioLabel(String(d?.scenario ?? a?.scenario ?? '')), origin, type: String(d?.type ?? 'ban'), expiresAt: new Date(now + left * 1000).toISOString(), remainingSec: Math.round(left), simulated: a?.simulated === true || d?.simulated === true })
    }
  }
  blocks.sort((a, b) => a.remainingSec - b.remainingSec)

  const tally = (keyOf: (a: AttackView) => string, labelOf: (a: AttackView) => string, ): CountView[] => {
    const m = new Map<string, CountView>()
    for (const a of all) { const k = keyOf(a); if (!k) continue; const e = m.get(k) ?? { key: k, label: labelOf(a), count: 0 }; e.count++; m.set(k, e) }
    return [...m.values()].sort((a, b) => b.count - a.count).slice(0, 8)
  }
  const hourly = new Array<number>(24).fill(0)
  for (const a of alerts) {
    const t = Date.parse(String(a?.start_at ?? a?.created_at))
    if (Number.isFinite(t)) { const h = Math.floor((now - t) / 3_600_000); if (h >= 0 && h < 24) hourly[23 - h]++ }
  }
  const attackers = new Set(alerts.map(ipOf).filter(Boolean))
  const lastQuarter = alerts.filter(a => now - Date.parse(String(a?.start_at ?? a?.created_at)) < 15 * 60_000).length
  const problems: Overview['problems'] = []
  if (blocklist === null) problems.push({ id: 'blocklist', severity: 'warn', title: 'The community blocklist could not be read.' })
  else if (blocklist === 0) problems.push({ id: 'blocklist-empty', severity: 'warn', title: 'The community blocklist is empty. CrowdSec may not be enrolled in it.' })

  const sites = deriveSites({ week: Array.isArray(weekRaw) ? weekRaw : alerts, recent: alerts, blocks, now, labels: parseSiteLabels(opts.sites), localGuest: opts.localGuest })
  const merged = domainsOverview(sites)
  return {
    generatedAt: new Date(now).toISOString(),
    state: lastQuarter >= 5 ? 'attack' : lastQuarter >= 1 ? 'probing' : 'calm',
    totals: { attacks24h: alerts.length, attackers24h: attackers.size, blocksNow: blocks.filter(b => !b.simulated).length, blocklist },
    feed, blocks: blocks.slice(0, 100),
    countries: tally(a => a.country, a => a.countryName),
    scenarios: tally(a => a.scenario, a => a.label),
    sites, domains: merged.domains, domainsMore: merged.more,
    hourly, problems, actions: { allowlist: opts.allowlist },
  }
}

// ── Actions ──────────────────────────────────────────────────────────────────
export const ACTIONS = ['block', 'unblock', 'allow'] as const
export type CrowdsecAction = typeof ACTIONS[number]
export const DURATIONS: Record<string, string> = { '1h': '1h', '4h': '4h', '24h': '24h', '7d': '168h', '30d': '720h' }

export interface ParsedAction { action: CrowdsecAction; ip: string; duration?: string }

export function parseAction(b: unknown): ParsedAction {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new CrowdsecRefusal('bad_request', 'Send a JSON body.')
  const o = b as Record<string, unknown>
  if (!(ACTIONS as readonly string[]).includes(o.action as string)) throw new CrowdsecRefusal('bad_request', 'Unknown action.')
  const action = o.action as CrowdsecAction
  const ip = cleanIp(o.ip)
  if (!ip) throw new CrowdsecRefusal('bad_request', 'Give one IPv4 or IPv6 address.')
  if (action === 'block') {
    if (isLocalAddress(ip)) throw new CrowdsecRefusal('local_address', 'HyperProx never blocks a private, Tailscale or loopback address.')
    if (typeof o.duration !== 'string' || !(o.duration in DURATIONS)) throw new CrowdsecRefusal('bad_request', 'Pick how long: 1 hour, 4 hours, 24 hours, 7 days or 30 days.')
    return { action, ip, duration: o.duration }
  }
  return { action, ip }
}

export interface ActionDeps {
  client: LapiClient
  audit(action: string, details: Record<string, unknown>): Promise<void>
  /** Allow-list an address in the container; null when the plug-in does not know which container it is. */
  allowlist: ((ip: string) => Promise<boolean>) | null
  now?: () => Date
}

const active = (ip: string) => `/v1/alerts?ip=${encodeURIComponent(ip)}&has_active_decision=true&limit=20`
const hasActive = async (c: LapiClient, ip: string): Promise<boolean> => {
  const r = await c.get(active(ip), 20_000)
  return (Array.isArray(r) ? r : []).some(a => (Array.isArray(a?.decisions) ? a.decisions : []).some((d: any) => (goSeconds(d?.duration) ?? 0) > 0 && String(d?.value) === ip))
}

/** One action, audited first, read back after. Returns what happened in words. */
export async function runAction(raw: unknown, actor: string, d: ActionDeps): Promise<{ message: string }> {
  const a = parseAction(raw)
  const c = d.client
  if (a.action === 'block') {
    if (await hasActive(c, a.ip)) throw new CrowdsecRefusal('already', `${a.ip} is already blocked.`, 409)
    await d.audit('crowdsec.block', { by: actor, ip: a.ip, duration: a.duration })
    const t = (d.now?.() ?? new Date()).toISOString().replace(/\.\d+Z$/, 'Z')
    const scenario = 'hyperprox manual block'
    await c.post('/v1/alerts', [{
      scenario, scenario_hash: '', scenario_version: '', message: `Blocked from HyperProx by ${actor}`.slice(0, 200), events_count: 1, start_at: t, stop_at: t, capacity: 0, leakspeed: '0', simulated: false, events: [],
      source: { scope: 'Ip', value: a.ip }, decisions: [{ duration: DURATIONS[a.duration!], origin: 'cscli', scenario, scope: 'Ip', type: 'ban', value: a.ip }],
    }])
    if (!await hasActive(c, a.ip)) throw new CrowdsecRefusal('not_applied', 'CrowdSec did not keep the block.', 502)
    return { message: `${a.ip} is blocked for ${a.duration} on the website. It is lifted by itself when the time is up.` }
  }
  if (a.action === 'unblock') {
    await d.audit('crowdsec.unblock', { by: actor, ip: a.ip })
    await c.del(`/v1/decisions?ip=${encodeURIComponent(a.ip)}`)
    if (await hasActive(c, a.ip)) throw new CrowdsecRefusal('not_applied', 'CrowdSec still shows a block on that address.', 502)
    return { message: `${a.ip} is no longer blocked. CrowdSec may block it again if it keeps attacking; allow-list it to stop that.` }
  }
  if (!d.allowlist) throw new CrowdsecRefusal('no_guest', 'HyperProx does not know which container CrowdSec runs in, so it cannot change the allow-list. Set it up from the plug-in\'s Protect a website panel, or run "cscli allowlists add local-lan <address>" there.', 409)
  await d.audit('crowdsec.allow', { by: actor, ip: a.ip })
  if (!await d.allowlist(a.ip)) throw new CrowdsecRefusal('not_applied', 'CrowdSec did not keep the allow-list entry.', 502)
  await c.del(`/v1/decisions?ip=${encodeURIComponent(a.ip)}`).catch(() => null)
  return { message: `${a.ip} is allow-listed: CrowdSec will never block it, and any block on it was lifted.` }
}
