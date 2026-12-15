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
export interface AttackView { id: number; at: string; ip: string; country: string; countryName: string; network: string | null; scenario: string; label: string; events: number; blocked: boolean }
export interface BlockView { ip: string; country: string; countryName: string; label: string; origin: 'crowdsec' | 'manual'; type: string; expiresAt: string; remainingSec: number }
export interface CountView { key: string; label: string; count: number }
export interface Overview {
  generatedAt: string
  state: 'calm' | 'probing' | 'attack'
  totals: { attacks24h: number; attackers24h: number; blocksNow: number; blocklist: number | null }
  feed: AttackView[]
  blocks: BlockView[]
  countries: CountView[]
  scenarios: CountView[]
  /** Attacks per hour for the last 24 hours, oldest first. */
  hourly: number[]
  problems: Array<{ id: string; severity: 'bad' | 'warn'; title: string }>
  actions: { allowlist: boolean }
}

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

export async function readOverview(c: LapiClient, opts: { allowlist: boolean; now?: () => number } = { allowlist: false }): Promise<Overview> {
  const now = (opts.now ?? Date.now)()
  const [local, manual] = await Promise.all([
    c.get('/v1/alerts?origin=crowdsec&since=24h&limit=500', 30_000),
    c.get('/v1/alerts?origin=cscli&has_active_decision=true&limit=200', 30_000),
  ])
  const alerts: any[] = Array.isArray(local) ? local : []
  const hand: any[] = Array.isArray(manual) ? manual : []
  const blocklist = await blocklistSize(c, now)

  const all: AttackView[] = alerts.map(a => {
    const cn = String(a?.source?.cn ?? '').toUpperCase()
    return {
      id: Number(a?.id) || 0, at: String(a?.start_at ?? a?.created_at ?? ''), ip: ipOf(a), country: /^[A-Z]{2}$/.test(cn) ? cn : '', countryName: countryName(cn),
      network: a?.source?.as_name ? String(a.source.as_name).slice(0, 60) : null,
      scenario: String(a?.scenario ?? ''), label: scenarioLabel(String(a?.scenario ?? '')), events: Number(a?.events_count) || 0,
      blocked: (Array.isArray(a?.decisions) ? a.decisions : []).some((d: any) => (goSeconds(d?.duration) ?? 0) > 0),
    }
  }).filter(a => a.ip)
  const feed = all.slice(0, 60)

  const blocks: BlockView[] = []
  for (const [src, origin] of [[alerts, 'crowdsec'], [hand, 'manual']] as const) {
    for (const a of src) for (const d of Array.isArray(a?.decisions) ? a.decisions : []) {
      const left = goSeconds(d?.duration)
      if (left === null || left <= 0 || COMMUNITY.has(String(d?.origin))) continue
      const cn = String(a?.source?.cn ?? '').toUpperCase()
      blocks.push({ ip: String(d?.value ?? ''), country: /^[A-Z]{2}$/.test(cn) ? cn : '', countryName: countryName(cn), label: scenarioLabel(String(d?.scenario ?? a?.scenario ?? '')), origin, type: String(d?.type ?? 'ban'), expiresAt: new Date(now + left * 1000).toISOString(), remainingSec: Math.round(left) })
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

  return {
    generatedAt: new Date(now).toISOString(),
    state: lastQuarter >= 5 ? 'attack' : lastQuarter >= 1 ? 'probing' : 'calm',
    totals: { attacks24h: alerts.length, attackers24h: attackers.size, blocksNow: blocks.length, blocklist },
    feed, blocks: blocks.slice(0, 100),
    countries: tally(a => a.country, a => a.countryName),
    scenarios: tally(a => a.scenario, a => a.label),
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
