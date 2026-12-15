// Demo fixtures: the CrowdSec plug-in (its page is /plugins/crowdsec). Invented visitors on documentation addresses.
// Shapes follow apps/frontend/components/plugins/crowdsec/logic.ts.
import type { FixtureRoute } from './types'
import { iso, MIN, HOUR } from './data'

const ok = (data: unknown) => ({ success: true, data })

export const CROWDSEC_PLUGIN = {
  id: 'crowdsec', name: 'CrowdSec', icon: '🛡️', kind: 'device', baseUrlSetting: 'url', refreshSeconds: 0,
  description: 'Attack feed for a website protected by CrowdSec: what was caught, who is blocked and for how long, the community blocklist, top countries and attack types.',
  auth: { kind: 'basic', userSetting: 'machine', passSetting: 'password' },
  settings: [
    { key: 'url', label: 'CrowdSec address', type: 'url', required: true, isSet: true, value: 'http://10.0.3.38:8080' },
    { key: 'machine', label: 'Machine login', type: 'text', required: true, isSet: true, value: 'hyperprox' },
    { key: 'password', label: 'Machine password', type: 'secret', required: true, isSet: true },
    { key: 'guest', label: 'Container (node:id)', type: 'text', required: false, isSet: true, value: 'pve-b:138' },
  ],
}

const WHO: Array<[string, string, string, string, number, number]> = [
  ['203.0.113.9', 'RU', 'crowdsecurity/http-bf-wordpress_bf', 'Example Net', 2, 14], ['198.51.100.23', 'CN', 'crowdsecurity/http-cve-probing', 'Sample Telecom', 6, 5],
  ['203.0.113.77', 'BR', 'crowdsecurity/http-sensitive-files', 'Demo Hosting', 11, 9], ['198.51.100.140', 'US', 'crowdsecurity/http-bf-wordpress_bf', 'Test Cloud', 19, 22],
  ['203.0.113.201', 'IN', 'crowdsecurity/http-crawl-non_statics', 'Sample Broadband', 31, 40], ['198.51.100.8', 'NL', 'crowdsecurity/http-bad-user-agent', 'Example Hosting', 47, 3],
  ['203.0.113.130', 'VN', 'crowdsecurity/http-cve-probing', 'Demo Net', 80, 7], ['198.51.100.99', 'DE', 'crowdsecurity/http-probing', 'Test Hosting', 140, 12],
  ['203.0.113.42', 'RU', 'crowdsecurity/http-bf-wordpress_bf', 'Example Net', 230, 18], ['198.51.100.61', 'CN', 'crowdsecurity/http-sensitive-files', 'Sample Telecom', 400, 6],
]
const NAMES: Record<string, string> = { RU: 'Russia', CN: 'China', BR: 'Brazil', US: 'United States', IN: 'India', NL: 'Netherlands', VN: 'Vietnam', DE: 'Germany' }
const LABEL = (s: string) => /wordpress/.test(s) ? 'WordPress login brute force' : /cve/.test(s) ? 'Known-exploit (CVE) probe' : /sensitive/.test(s) ? 'Probing for secret files' : /crawl/.test(s) ? 'Aggressive crawler' : /user-agent/.test(s) ? 'Known bad bot' : 'Path probing'

const HOSTS = ['www.example.com', 'shop.example.com', 'blog.example.com']
function overview() {
  const MACHINES = ['machine-a', 'machine-b', 'a3f9c2d17b8e4455a1d0c6e9f2b37811']
  const feed = WHO.map(([ip, cc, sc, net, minAgo, events], i) => ({ id: 100 - i, machine: MACHINES[i % 3], host: i % 3 === 0 ? HOSTS[(i / 3 | 0) % 3] : '', at: iso(minAgo * MIN), ip, country: cc, countryName: NAMES[cc], network: net, scenario: sc, label: LABEL(sc), events, blocked: i !== 3 }))
  const blocks = WHO.filter((_, i) => i !== 3).slice(0, 7).map(([ip, cc, sc], i) => ({ machine: MACHINES[i % 3], ip, country: cc, countryName: NAMES[cc], label: LABEL(sc), origin: 'crowdsec' as const, type: 'ban', expiresAt: iso(-(4 * HOUR - i * 31 * MIN)), remainingSec: 4 * 3600 - i * 31 * 60 }))
  const count = (key: (r: typeof feed[number]) => string, label: (r: typeof feed[number]) => string) => {
    const m = new Map<string, { key: string; label: string; count: number }>()
    for (const r of feed) { const e = m.get(key(r)) ?? { key: key(r), label: label(r), count: 0 }; e.count++; m.set(key(r), e) }
    return [...m.values()].sort((a, b) => b.count - a.count)
  }
  return {
    generatedAt: iso(0), state: 'probing',
    totals: { attacks24h: 143, attackers24h: 61, blocksNow: blocks.length, blocklist: 15001 },
    feed, blocks, countries: count(r => r.country, r => r.countryName), scenarios: count(r => r.scenario, r => r.label),
    sites: [
      { machine: 'machine-a', short: 'machine-a', name: 'Site A', named: true, guest: 'pve-b:138', method: 'nginx bouncer', local: true, status: 'protected', lastSeen: iso(2 * MIN), attacks24h: 96, bans: 3, hosts: [{ host: 'www.example.com', name: 'www.example.com', attacks24h: 58, bans: 2, top: { key: 'crowdsecurity/http-bf-wordpress_bf', label: 'WordPress login brute force', count: 40 }, lastAttack: iso(2 * MIN), countries: [] }, { host: 'shop.example.com', name: 'shop.example.com', attacks24h: 31, bans: 1, top: { key: 'crowdsecurity/http-cve-probing', label: 'Known-exploit (CVE) probe', count: 18 }, lastAttack: iso(14 * MIN), countries: [] }, { host: 'blog.example.com', name: 'blog.example.com', attacks24h: 7, bans: 0, top: null, lastAttack: iso(3 * HOUR), countries: [] }, { host: 'docs.example.com', name: 'docs.example.com', attacks24h: 0, bans: 0, top: null, lastAttack: null, countries: [] }], hostsMore: 0, labelHosts: [], seenAtProxy: null, scenarios: [{ key: 'crowdsecurity/http-bf-wordpress_bf', label: 'WordPress login brute force', count: 58 }, { key: 'crowdsecurity/http-cve-probing', label: 'Known-exploit (CVE) probe', count: 21 }, { key: 'crowdsecurity/http-probing', label: 'Path probing', count: 9 }] },
      { machine: 'machine-b', short: 'machine-b', name: 'Site B', named: true, guest: 'pve-c:204', method: null, local: false, status: 'watching', lastSeen: iso(11 * MIN), attacks24h: 41, bans: 2, hosts: [], hostsMore: 0, labelHosts: ['shop.example.com'], seenAtProxy: 31, scenarios: [{ key: 'crowdsecurity/http-sensitive-files', label: 'Probing for secret files', count: 30 }] },
      { machine: 'a3f9c2d17b8e4455a1d0c6e9f2b37811', short: 'a3f9c2d1…', name: 'a3f9c2d1…', named: false, guest: null, method: null, local: false, status: 'watching', lastSeen: iso(40 * MIN), attacks24h: 6, bans: 2, hosts: [], hostsMore: 0, labelHosts: [], seenAtProxy: null, scenarios: [{ key: 'crowdsecurity/http-crawl-non_statics', label: 'Aggressive crawler', count: 6 }] },
      { machine: 'machine-d', short: 'machine-d', name: 'Site D', named: true, guest: 'pve-a:312', method: 'Apache blocklist', local: false, status: 'quiet', lastSeen: iso(9 * 24 * HOUR), attacks24h: 0, bans: 0, hosts: [], hostsMore: 0, labelHosts: [], seenAtProxy: null, scenarios: [] },
    ],
    hourly: [2, 1, 0, 3, 5, 4, 2, 6, 9, 7, 4, 3, 2, 1, 4, 8, 12, 15, 11, 9, 14, 17, 10, 7], problems: [], actions: { allowlist: true },
  }
}

export const CROWDSEC_TILE = { ok: true, headline: '143 attacks caught today', tone: 'warn', rows: [{ label: 'Caught in 24 hours', value: '143' }, { label: 'Attackers', value: '61' }, { label: 'Blocked now', value: '7', tone: 'warn' }, { label: 'Community blocklist', value: '15,001 addresses', tone: 'good' }] }

export const CROWDSEC_ROUTES: FixtureRoute[] = [
  { path: '/api/plugins/crowdsec/overview', get: () => ok(overview()) },
  { path: '/api/plugins/crowdsec/install/options', get: () => ok({ sites: [{ id: 'site-1', name: 'Example blog', vmid: 138, node: 'pve-b', url: 'https://blog.example.com' }], connected: true, hyperproxAddress: '10.0.3.20' }) },
]
