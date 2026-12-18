// Pure helpers for the CrowdSec page: words, countdowns, the shield's state and where each recent attacker sits on it.

export interface Attack { id: number; machine: string; host: string; at: string; ip: string; country: string; countryName: string; network: string | null; scenario: string; label: string; events: number; blocked: boolean }
export interface Block { machine: string; ip: string; country: string; countryName: string; label: string; origin: 'crowdsec' | 'manual'; type: string; expiresAt: string; remainingSec: number; simulated: boolean }
export interface Count { key: string; label: string; count: number }
export interface HostRow { host: string; name: string; attacks24h: number; bans: number; top: Count | null; lastAttack: string | null; countries: Count[] }
export interface Site {
  machine: string; short: string; name: string; named: boolean; guest: string | null; method: string | null; local: boolean
  status: 'protected' | 'watching' | 'quiet'
  lastSeen: string | null; attacks24h: number; bans: number; wouldBan: number; scenarios: Count[]
  /** What the alerts this machine sent were aimed at, per website (a reverse proxy reports every site behind it). */
  hosts: HostRow[]; hostsMore: number
  /** The hostnames saved for this site, and how many attacks the proxy saw aimed at them. */
  labelHosts: string[]; seenAtProxy: number | null
}
/** One machine's view of a website: the proxy that reports it, or the site's own agent. `hosts` are that machine's buckets
 *  for it ('' = its alerts that named no website); `host` is the first. */
export interface DomainLayer { kind: 'proxy' | 'own'; machine: string; host: string; hosts?: string[]; attacks24h: number; bans: number }
/** A website, merged from every layer that covers it. Each layer's rows add up; the entry shows the larger layer, not a sum.
 *  `id` is unique (two proxies' "unknown host" entries share a name); `named` is false for those catch-all entries. */
export interface Domain { id: string; domain: string; named: boolean; attacks24h: number; bans: number; top: Count | null; lastAttack: string | null; countries: Count[]; layers: DomainLayer[] }
export interface Overview {
  generatedAt: string
  state: 'calm' | 'probing' | 'attack'
  totals: { attacks24h: number; attackers24h: number; blocksNow: number; blocklist: number | null }
  feed: Attack[]; blocks: Block[]; countries: Count[]; scenarios: Count[]; sites: Site[]; domains: Domain[]; domainsMore?: number; hourly: number[]
  problems: Array<{ id: string; severity: 'bad' | 'warn'; title: string }>
  actions: { allowlist: boolean }
}

export const DURATIONS: Array<{ value: string; label: string }> = [
  { value: '1h', label: '1 hour' }, { value: '4h', label: '4 hours' }, { value: '24h', label: '24 hours' }, { value: '7d', label: '7 days' }, { value: '30d', label: '30 days' },
]

/** "12 s ago", "4 min ago", "3 h ago" from the clock passed in (tests fix it). */
export function ago(iso: string, now: number): string {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return '--'
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 60) return `${s} s ago`
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

/** Time left on a block: "9m 04s", "3h 12m", "2d 4h". The reading's age is taken off so the number runs down on its own. */
export function countdown(remainingSec: number, recvAt: number, now: number): string {
  const left = Math.max(0, Math.round(remainingSec - (now - recvAt) / 1000))
  if (left < 60) return `${left}s`
  if (left < 3600) return `${Math.floor(left / 60)}m ${String(left % 60).padStart(2, '0')}s`
  if (left < 86400) return `${Math.floor(left / 3600)}h ${String(Math.floor((left % 3600) / 60)).padStart(2, '0')}m`
  return `${Math.floor(left / 86400)}d ${Math.floor((left % 86400) / 3600)}h`
}

/** How much of a block is left, 0 to 1, against the longest block shown (so the bars compare with each other). */
export function drain(remainingSec: number, recvAt: number, now: number, longest: number): number {
  if (longest <= 0) return 0
  return Math.min(1, Math.max(0, (remainingSec - (now - recvAt) / 1000) / longest))
}

export const STATE_WORD: Record<Overview['state'], string> = { calm: 'All quiet', probing: 'Probing', attack: 'Under attack' }
export const STATE_NOTE: Record<Overview['state'], string> = {
  calm: 'Nothing caught in the last 15 minutes.', probing: 'A few attacks in the last 15 minutes, all blocked.', attack: 'Five or more attacks in the last 15 minutes. CrowdSec is blocking them.',
}

/** Bar width in percent against the biggest count; a non-zero count always shows. */
export function share(count: number, max: number): number {
  if (max <= 0 || count <= 0) return 0
  return Math.max(4, Math.round((count / max) * 100))
}

const V4 = /^(\d{1,3})(\.\d{1,3}){3}$/
export function looksLikeAddress(v: string): boolean {
  const s = v.trim()
  if (V4.test(s)) return s.split('.').every(p => Number(p) <= 255)
  return /^[0-9a-fA-F:]{2,45}$/.test(s) && s.includes(':')
}

export const compact = (n: number | null): string => {
  if (n === null) return '--'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  return n.toLocaleString('en-US')
}

export const SITE_WORD: Record<Site['status'], string> = { protected: 'Protected', watching: 'Watching, not blocking', quiet: 'Quiet' }
/** One plain sentence under a site's status. A quiet site is not an offline one: no alerts only means no attacks. */
export function siteNote(s: Site): string {
  if (s.status === 'quiet') return `No attacks seen in 7 days.${s.method ? '' : ' No blocking method is set.'}`
  if (s.status === 'watching') return 'CrowdSec sees its attacks, but no blocking method is set for it.'
  return `Blocking with ${s.method}.`
}
/** "a.example.com, b.example.com" to the list the server wants. */
export const hostsText = (hosts: string[]): string => hosts.join(', ')

/** What HyperProx found in front of a website (POST /install/proxy). */
export interface ProxyFound { address: string | null; source: 'proxy-list' | 'access-log' | null; detail: string | null; needed: boolean }
/**
 * The quiet line under the proxy field: where the address came from, or a plain request for it when nothing was found.
 * Never an error: nothing has gone wrong before the person has acted.
 */
export function proxyNote(f: ProxyFound | null): string | null {
  if (!f) return null
  if (!f.needed) return 'nginx here already knows the proxy in front of it; nothing to fill in.'
  if (f.address) return `Found ${f.source === 'proxy-list' ? 'in your proxy list' : 'in the website\'s access log'}: ${f.detail ?? f.address}.`
  return 'HyperProx could not find a proxy in front of this website. If there is one, type its address.'
}
/** The proxy field fills itself in only while the person has not typed in it. */
export function autoProxy(current: string, typed: boolean, f: ProxyFound | null): string {
  return typed || !f?.address ? current : f.address
}
/** "nginx bouncer" -> "nginx", "Apache blocklist" -> "Apache"; anything else as typed; "agent" when no method is set. */
export function guardWord(method: string | null): string {
  const m = (method ?? '').trim()
  if (!m) return 'agent'
  if (/nginx/i.test(m)) return 'nginx'
  if (/apache/i.test(m)) return 'Apache'
  return m.length > 18 ? `${m.slice(0, 17)}…` : m
}
/** How hot a website runs, 0 to 1, against the busiest one. Square-rooted so a quiet-but-not-silent site still shows a tint. */
export function heatOf(attacks: number, max: number): number {
  if (attacks <= 0 || max <= 0) return 0
  return Math.min(1, Math.sqrt(attacks / max))
}
export const heatLevel = (h: number): 'none' | 'low' | 'mid' | 'high' => h <= 0 ? 'none' : h < 0.4 ? 'low' : h < 0.75 ? 'mid' : 'high'
/** The attacks aimed at one website: the alerts each of its layers sent for it. */
export const forDomain = <T extends { machine: string; host: string }>(rows: T[], d: Domain | null | undefined): T[] =>
  d ? rows.filter(r => d.layers.some(l => l.machine === r.machine && (l.hosts ?? [l.host]).includes(r.host))) : rows
/** The real websites: not the catch-all "unknown host" and "Unnamed site" entries for alerts that named none. */
export const realSites = (ds: Domain[]): Domain[] => ds.filter(d => d.named)
/** The line for website names seen but not listed (past the server's limits). Null when every name is listed. */
export const moreNamesText = (n: number | undefined): string | null => n && n > 0 ? `+${n.toLocaleString('en-US')} more website name${n === 1 ? '' : 's'} not listed here` : null
/** What a layer is called: a machine with no name is not shown by its id. */
export const layerName = (s: Site | undefined): string => !s ? 'Unknown machine' : s.named ? s.name : s.local ? 'Connected site' : 'Unnamed machine'
/** A website name as pieces split after each dot, so a long one wraps at a dot and never in the middle of a word. */
export const domainParts = (d: string): string[] => d.split(/(?<=\.)/)
