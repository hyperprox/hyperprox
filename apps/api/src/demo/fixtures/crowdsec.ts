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
    { key: 'url', label: 'CrowdSec address', type: 'url', required: true, section: 'I already run CrowdSec', isSet: true, value: 'http://10.20.0.45:8080' },
    { key: 'machine', label: 'Machine login', type: 'text', required: true, section: 'I already run CrowdSec', isSet: true, value: 'hyperprox' },
    { key: 'password', label: 'Machine password', type: 'secret', required: true, section: 'I already run CrowdSec', isSet: true },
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

// Machines: one proxy that reports every website behind it, two websites with their own agent, one unnamed machine.
const PROXY = 'edge-proxy', BLOG = 'blog-guard', SHOP = 'shop-guard', RAW = 'a3f9c2d17b8e4455a1d0c6e9f2b37811'
const WHERE: Array<[string, string]> = [
  [PROXY, 'www.example.net'], [PROXY, 'shop.example.net'], [BLOG, 'blog.example.net'], [PROXY, 'blog.example.net'], [SHOP, 'shop.example.net'],
  [PROXY, 'www.example.net'], [PROXY, 'docs.example.net'], [RAW, ''], [PROXY, 'www.example.net'], [PROXY, 'status.example.net'],
]
const cnt = (key: string, label: string, count: number) => ({ key, label, count })
const WP = cnt('crowdsecurity/http-bf-wordpress_bf', 'WordPress login brute force', 0)
const host = (h: string, attacks: number, bans: number, top: ReturnType<typeof cnt> | null, min: number | null, countries: Array<[string, number]> = []) =>
  ({ host: h, name: h || 'unknown host', attacks24h: attacks, bans, top, lastAttack: min === null ? null : iso(min * MIN), countries: countries.map(([c, n]) => cnt(c, NAMES[c], n)) })
function overview() {
  const feed = WHO.map(([ip, cc, sc, net, minAgo, events], i) => ({ id: 100 - i, machine: WHERE[i][0], host: WHERE[i][1], at: iso(minAgo * MIN), ip, country: cc, countryName: NAMES[cc], network: net, scenario: sc, label: LABEL(sc), events, blocked: i !== 3 }))
  const blocks = WHO.filter((_, i) => i !== 3).slice(0, 7).map(([ip, cc, sc], i) => ({ machine: WHERE[i][0], ip, country: cc, countryName: NAMES[cc], label: LABEL(sc), origin: 'crowdsec' as const, type: 'ban', expiresAt: iso(-(4 * HOUR - i * 31 * MIN)), remainingSec: 4 * 3600 - i * 31 * 60 }))
  const count = (key: (r: typeof feed[number]) => string, label: (r: typeof feed[number]) => string) => {
    const m = new Map<string, { key: string; label: string; count: number }>()
    for (const r of feed) { const e = m.get(key(r)) ?? { key: key(r), label: label(r), count: 0 }; e.count++; m.set(key(r), e) }
    return [...m.values()].sort((a, b) => b.count - a.count)
  }
  const wp = (n: number) => ({ ...WP, count: n })
  const probe = (n: number) => cnt('crowdsecurity/http-cve-probing', 'Known-exploit (CVE) probe', n)
  const site = (machine: string, name: string, named: boolean, guest: string | null, method: string | null, status: string, last: number | null, attacks: number, bans: number, hosts: unknown[], labelHosts: string[], seen: number | null, top: unknown[]) =>
    ({ machine, short: machine.length > 12 ? `${machine.slice(0, 8)}…` : machine, name, named, guest, method, local: false, status, lastSeen: last === null ? null : iso(last * MIN), attacks24h: attacks, bans, wouldBan: 0, scenarios: top, hosts, hostsMore: 0, labelHosts, seenAtProxy: seen })
  const own = (machine: string, host: string, attacks: number, bans: number) => ({ kind: 'own' as const, machine, host, attacks24h: attacks, bans })
  const prox = (host: string, attacks: number, bans: number) => ({ kind: 'proxy' as const, machine: PROXY, host, attacks24h: attacks, bans })
  const dom = (domain: string, attacks: number, bans: number, top: ReturnType<typeof cnt> | null, min: number | null, countries: Array<[string, number]>, layers: unknown[]) =>
    ({ domain, attacks24h: attacks, bans, top, lastAttack: min === null ? null : iso(min * MIN), countries: countries.map(([c, n]) => cnt(c, NAMES[c], n)), layers })
  return {
    generatedAt: iso(0), state: 'probing',
    totals: { attacks24h: 143, attackers24h: 61, blocksNow: blocks.length, blocklist: 15001 },
    feed, blocks, countries: count(r => r.country, r => r.countryName), scenarios: count(r => r.scenario, r => r.label),
    sites: [
      { ...site(PROXY, 'Edge proxy', true, 'pve-a:101', 'proxy bouncer', 'protected', 2, 126, 5, [host('www.example.net', 58, 2, wp(31), 2, [['RU', 21], ['CN', 14]]), host('shop.example.net', 31, 1, probe(12), 6, [['BR', 10], ['US', 8]]), host('blog.example.net', 22, 1, wp(15), 11, [['RU', 9]]), host('docs.example.net', 9, 1, probe(5), 80, [['DE', 4]]), host('status.example.net', 4, 0, probe(2), 400, [['NL', 2]]), host('', 2, 0, probe(2), 230, [['VN', 2]])], [], null, [wp(46), probe(21)]), local: true },
      site(BLOG, 'Blog', true, 'pve-b:210', 'nginx bouncer', 'protected', 11, 12, 1, [host('blog.example.net', 12, 1, wp(8), 11, [['RU', 6]])], ['blog.example.net'], 22, [wp(8)]),
      site(SHOP, 'Shop', true, 'pve-b:214', 'Apache blocklist', 'protected', 19, 14, 1, [host('shop.example.net', 14, 1, probe(7), 19, [['BR', 5]])], ['shop.example.net'], 31, [probe(7)]),
      site(RAW, 'a3f9c2d1…', false, null, null, 'watching', 40, 3, 0, [host('', 3, 0, probe(3), 40, [['IN', 3]])], [], null, [probe(3)]),
      site('wiki-guard', 'Wiki', true, 'pve-a:312', 'nginx bouncer', 'quiet', null, 0, 0, [], ['wiki.example.net'], null, []),
      site('tools-guard', 'Tools', true, 'pve-c:318', 'Apache blocklist', 'quiet', null, 0, 0, [], ['tools.example.net'], null, []),
      site('files-guard', 'Files', true, 'pve-c:320', 'nginx bouncer', 'quiet', null, 0, 0, [], ['files.example.net'], null, []),
    ],
    domains: [
      dom('www.example.net', 58, 2, wp(31), 2, [['RU', 21], ['CN', 14]], [prox('www.example.net', 58, 2)]),
      dom('shop.example.net', 31, 1, probe(12), 6, [['BR', 10], ['US', 8]], [prox('shop.example.net', 31, 1), own(SHOP, 'shop.example.net', 14, 1)]),
      dom('blog.example.net', 22, 1, wp(15), 11, [['RU', 9]], [prox('blog.example.net', 22, 1), own(BLOG, 'blog.example.net', 12, 1)]),
      dom('docs.example.net', 9, 1, probe(5), 80, [['DE', 4]], [prox('docs.example.net', 9, 1)]),
      dom('status.example.net', 4, 0, probe(2), 400, [['NL', 2]], [prox('status.example.net', 4, 0)]),
      dom('Unnamed site', 3, 0, probe(3), 40, [['IN', 3]], [own(RAW, '', 3, 0)]),
      dom('unknown host', 2, 0, probe(2), 230, [['VN', 2]], [prox('', 2, 0)]),
      dom('files.example.net', 0, 0, null, null, [], [own('files-guard', 'files.example.net', 0, 0)]),
      dom('tools.example.net', 0, 0, null, null, [], [own('tools-guard', 'tools.example.net', 0, 0)]),
      dom('wiki.example.net', 0, 0, null, null, [], [own('wiki-guard', 'wiki.example.net', 0, 0)]),
    ],
    hourly: [2, 1, 0, 3, 5, 4, 2, 6, 9, 7, 4, 3, 2, 1, 4, 8, 12, 15, 11, 9, 14, 17, 10, 7], problems: [], actions: { allowlist: true },
  }
}

export const CROWDSEC_TILE = { ok: true, headline: '143 attacks caught today', tone: 'warn', rows: [{ label: 'Caught in 24 hours', value: '143' }, { label: 'Attackers', value: '61' }, { label: 'Blocked now', value: '7', tone: 'warn' }, { label: 'Community blocklist', value: '15,001 addresses', tone: 'good' }] }

// "Protect your network": the central container, the proxy behind the firewall bouncer, the router list kept.
const ALLOW = [{ address: '198.51.100.200', why: 'you' }, { address: '10.0.0.0/8', why: 'lan' }, { address: '100.64.0.0/10', why: 'tailscale' }, { address: '10.20.0.20', why: 'hyperprox' }, { address: '127.0.0.1', why: 'loopback' }]
function networkStatus() {
  const blocks = WHO.filter((_, i) => i !== 3).slice(0, 7)
  return {
    installed: true,
    central: { node: 'pve-a', vmid: 145, ip: '10.20.0.45', address: '10.20.0.45', created: true },
    websites: [{ name: 'Blog', node: 'pve-b', vmid: 210, machine: 'hyperprox-site-210' }, { name: 'Shop', node: 'pve-b', vmid: 214, machine: 'hyperprox-site-214' }],
    proxy: { name: 'Edge proxy', node: 'pve-a', vmid: 101, ip: '10.20.0.31', logs: 'npm', protected: true, selfTest: { at: iso(26 * HOUR), ok: true, checks: [
      { name: 'bouncer', ok: true, detail: 'The firewall bouncer is running.' }, { name: 'rules', ok: true, detail: 'The 80/443 drop rule and the allow-list are loaded.' },
      { name: 'admin-not-blocked', ok: true, detail: 'Your address 198.51.100.200 is not blocked.' }, { name: 'admin-allowed', ok: true, detail: 'Your address 198.51.100.200 is in the allow-list.' },
      { name: 'site:www.example.net', ok: true, detail: 'www.example.net answers through the proxy (HTTP 200).' }, { name: 'site:shop.example.net', ok: true, detail: 'shop.example.net answers through the proxy (HTTP 200).' },
    ] } },
    router: { available: true, enabled: true, confirmed: true, confirmBy: null, entries: blocks.length, lastSync: iso(1 * MIN), lastError: null },
    allow: ALLOW,
    blocked: { total: blocks.length, top: blocks.map(([ip], i) => ({ ip, remainingSec: 4 * 3600 - i * 31 * 60 })) },
    job: null,
    updatedAt: iso(1 * MIN),
  }
}
const NETWORK_OPTIONS = {
  central: { node: 'pve-a', vmid: 145, ip: '10.20.0.45', reuse: true },
  proxy: { node: 'pve-a', vmid: 101, ip: '10.20.0.31', name: 'Edge proxy', hosts: ['www.example.net', 'shop.example.net', 'blog.example.net'] },
  allow: ALLOW, problems: [], needsPlacement: false, installed: true, router: { available: true, enabled: true },
  steps: ['Use the CrowdSec container already there (10.20.0.45).', 'Open its Local API (port 8080) to your own network only, and keep HyperProx\'s login in the vault.', 'Join the websites HyperProx protected before, so they report to it.', 'Install a CrowdSec agent on your reverse proxy (Edge proxy) that reads its access logs.', 'Drop banned addresses on ports 80 and 443 only on the proxy, after letting the allow-list through.', 'Check the proxy still answers every site and that you are not blocked; if not, take the firewall part off again.'],
}

export const CROWDSEC_ROUTES: FixtureRoute[] = [
  { path: '/api/plugins/crowdsec/network/status', get: () => ok(networkStatus()) },
  { path: '/api/plugins/crowdsec/network/options', get: () => ok(NETWORK_OPTIONS) },
  { path: '/api/plugins/crowdsec/overview', get: () => ok(overview()) },
  { path: '/api/plugins/crowdsec/install/options', get: () => ok({ sites: [{ id: 'site-1', name: 'Example blog', vmid: 138, node: 'pve-b', url: 'https://blog.example.net' }], connected: true, hyperproxAddress: '10.20.0.20' }) },
]
