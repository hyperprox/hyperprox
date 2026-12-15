// Demo fixtures: the plug-ins that HyperProx can install into a guest and then watch: Pi-hole, AdGuard Home, NGINX, Caddy, Envoy,
// HAProxy, 3proxy, K3s, the package cache, Immich, Jellyfin, Open WebUI, LLDAP, Authelia and Authentik.
// Shapes follow apps/frontend/components/plugins/<id>/. Invented guests, addresses, names and numbers only.
import type { FixtureRoute } from './types'
import { iso, HOUR, MIN, DAY, GiB, TiB, DOMAIN, seeded } from './data'

const ok = (data: unknown) => ({ success: true, data })
const base = (id: string, name: string, icon: string, description: string) =>
  ({ id, name, icon, kind: 'device', coreTransport: true, baseUrlSetting: 'url', auth: { kind: 'none' }, settings: [] as unknown[], description })

export const INSTALLABLE_PLUGINS = [
  base('pihole', 'Pi-hole', '🕳️', 'What Pi-hole is blocking: queries today, the top blocked domains and busiest devices, and whether its upstream DNS answers.'),
  base('adguard', 'AdGuard Home', '🛡️', 'What AdGuard Home is blocking: queries today, the top blocked domains and busiest devices, and whether its upstream DNS answers.'),
  base('nginx', 'NGINX', '🌐', 'Each NGINX proxy: its sites and upstreams, certificates as remaining-life bars, and the share of requests that failed.'),
  base('caddy', 'Caddy', '🔒', 'Each Caddy proxy: its routes and upstreams, and the certificates it holds or is still waiting for.'),
  base('envoy', 'Envoy', '🧭', 'Each Envoy proxy: its listeners, clusters and the health of every host behind them.'),
  base('haproxy', 'HAProxy', '⚖️', 'Every frontend, backend and server of each HAProxy, with live sessions, health checks and one-click drain and ready.'),
  base('3proxy', '3proxy', '🧦', 'Who uses each 3proxy forward proxy and where they go: requests a minute, bytes, denied requests and the users it knows.'),
  base('k3s', 'K3s', '☸️', 'Nodes, workloads and troubled pods of each K3s cluster, with a fix behind each: restart, roll back, scale, cordon or drain.'),
  base('apt-cacher-ng', 'Package cache', '📦', 'How much of what your guests download the package cache served itself, which packages and repositories, and how full its disk is.'),
  base('immich', 'Immich', '📷', 'The photo library: photos and videos, who uses how much space, the version and every job queue as a bar.'),
  { ...base('jellyfin', 'Jellyfin', '🍿', 'Who is watching, how each stream is delivered, the libraries, and a clear-out tool for what nobody plays.'), refreshSeconds: 60 },
  base('openwebui', 'Open WebUI', '💬', 'The connection to your Ollama, the models available, and whether open sign-up is closed.'),
  base('lldap', 'LLDAP', '👥', 'People and groups in a lightweight LDAP directory, with a form to add someone and a sign-in link for HyperProx.'),
  base('authelia', 'Authelia', '🔐', 'People, recent sign-ins and the health of Authelia’s configuration, with the policy it applies by default.'),
  base('authentik', 'Authentik', '🪪', 'People, applications, outposts and the last day of sign-ins in Authentik.'),
]

export const INSTALLABLE_ABOUT: Record<string, string> = {
  pihole: 'Shows what Pi-hole is blocking and whether its upstream DNS answers. It can update a stale list or switch away from a dead upstream from the page.',
  adguard: 'Shows what AdGuard Home is blocking and whether its upstream DNS answers. It can update a stale list or switch away from a dead upstream from the page.',
  nginx: 'Shows each NGINX proxy: its sites, upstreams and certificates, and the share of requests that failed, with a fix for what is wrong.',
  caddy: 'Shows each Caddy proxy: its routes, upstreams and certificates, and which upstream is not answering.',
  envoy: 'Shows each Envoy proxy: its listeners, clusters, and which hosts behind them are unhealthy.',
  haproxy: 'Shows every frontend, backend and server of each HAProxy with live sessions and health checks, and drains or readies a server with one click.',
  '3proxy': 'Shows who uses each 3proxy forward proxy and where they go, and manages its users.',
  k3s: 'Shows the nodes, workloads and troubled pods of each K3s cluster, with a fix behind each one.',
  'apt-cacher-ng': 'Shows how much of what your guests download the package cache served itself, and how full its disk is.',
  immich: 'Shows the photo library, who uses how much space, and every job queue, with a fix for a paused queue or failed jobs.',
  jellyfin: 'Shows who is watching and how each stream is delivered, the libraries, and which films nobody has played.',
  openwebui: 'Shows the connection to your Ollama and the models available, and whether open sign-up is closed.',
  lldap: 'Shows the people and groups in LLDAP and adds someone to a group, with a sign-in link for HyperProx.',
  authelia: 'Shows the people, recent sign-ins and configuration health of Authelia.',
  authentik: 'Shows the people, applications, outposts and sign-ins of Authentik.',
}

const tile = (headline: string, tone: 'good' | 'warn', rows: Array<{ label: string; value: string; tone?: 'good' | 'warn' }>) => ({ ok: true, headline, tone, rows })
export const INSTALLABLE_DATA: Record<string, unknown> = {
  pihole: tile('24.7% blocked', 'good', [{ label: 'Queries today', value: '48,213' }, { label: 'Blocked', value: '11,902' }, { label: 'Upstream', value: '1 slow', tone: 'warn' }]),
  adguard: tile('21.3% blocked', 'good', [{ label: 'Queries today', value: '31,840' }, { label: 'Blocked', value: '6,782' }, { label: 'Block lists', value: '9 days old', tone: 'warn' }]),
  nginx: tile('Healthy', 'good', [{ label: 'Sites', value: '6' }, { label: 'Certificates', value: '4' }, { label: 'Errors, 5 min', value: '0.3%' }]),
  caddy: tile('1 upstream down', 'warn', [{ label: 'Routes', value: '4' }, { label: 'Certificates', value: '3' }, { label: 'Upstreams down', value: '1', tone: 'warn' }]),
  envoy: tile('Live', 'good', [{ label: 'Clusters', value: '3' }, { label: 'Hosts unhealthy', value: '0' }, { label: 'Requests', value: '412,880' }]),
  haproxy: tile('5 of 6 servers up', 'warn', [{ label: 'Backends', value: '3' }, { label: 'Servers up', value: '5 of 6', tone: 'warn' }, { label: 'Connections', value: '41' }]),
  '3proxy': tile('94 requests a minute', 'good', [{ label: 'Users', value: '3' }, { label: 'Denied, 1 h', value: '12', tone: 'warn' }, { label: 'Traffic, 1 h', value: '1.2 GB' }]),
  k3s: tile('1 pod needs a look', 'warn', [{ label: 'Nodes', value: '3 ready' }, { label: 'Pods', value: '27 of 28 running' }, { label: 'Warnings', value: '2', tone: 'warn' }]),
  'apt-cacher-ng': tile('86% from the cache', 'good', [{ label: 'Requests, 24 h', value: '2,418' }, { label: 'Downloaded from cache', value: '9.7 GB' }, { label: 'Disk', value: '41% full' }]),
  immich: tile('18,204 photos', 'good', [{ label: 'Videos', value: '1,372' }, { label: 'Library', value: '212 GB' }, { label: 'Queues', value: '1 paused', tone: 'warn' }]),
  jellyfin: tile('3 watching', 'good', [{ label: 'Transcoding', value: '1' }, { label: 'Libraries', value: '3' }, { label: 'Bandwidth', value: '27.4 Mbps' }]),
  openwebui: tile('Connected', 'good', [{ label: 'Models', value: '6' }, { label: 'Ollama', value: 'answering' }, { label: 'Sign-up', value: 'closed' }]),
  lldap: tile('5 people', 'good', [{ label: 'Groups', value: '4' }, { label: 'HyperProx sign-in', value: 'connected' }]),
  authelia: tile('5 people', 'good', [{ label: 'Sign-ins, 24 h', value: '38' }, { label: 'Failed', value: '4', tone: 'warn' }, { label: 'Default policy', value: 'two_factor' }]),
  authentik: tile('6 people', 'good', [{ label: 'Applications', value: '5' }, { label: 'Sign-ins, 24 h', value: '52' }, { label: 'Outposts', value: '1' }]),
}

// ---------------------------------------------------------------------------- jellyfin (the generic page's visual)
function jellyfinDetail() {
  const sessions = [
    { title: 'Severance', episode: 'Who Is Alive?', number: 'S2 · E4', year: 2025, mediaType: 'episode', user: 'sam', player: 'Living Room TV', mode: 'direct play', state: 'playing', progress: 38, mbps: 17.5, reasons: [] as string[], hardware: null },
    { title: 'Dune: Part Two', episode: null, number: null, year: 2024, mediaType: 'movie', user: 'jordan', player: 'iPad', mode: 'transcode', state: 'playing', progress: 71, mbps: 6.9, reasons: ['the video codec is not supported by this device', 'the bitrate is above what the connection allows'], hardware: 'NVENC' },
    { title: 'Bluey', episode: 'Sleepytime', number: 'S2 · E26', year: 2018, mediaType: 'episode', user: 'casey', player: 'Kids Tablet', mode: 'direct stream', state: 'paused', progress: 52, mbps: 3, reasons: [] as string[], hardware: null },
  ]
  return {
    ok: true,
    visual: {
      kind: 'jellyfin', sessions, counts: { streams: 3, transcodes: 1, direct: 2 }, bandwidth: { totalMbps: 27.4 },
      libraries: [{ name: 'Movies', type: 'movies', count: 842, paths: ['/media/movies'] }, { name: 'TV Shows', type: 'tvshows', count: 188, paths: ['/media/tv'] }, { name: 'Kids', type: 'tvshows', count: 96, paths: ['/media/kids'] }],
      recent: [{ at: Date.now() - 12 * MIN, user: 'sam', title: 'sam started Severance', what: 'play' }, { at: Date.now() - 31 * MIN, user: 'jordan', title: 'jordan started Dune: Part Two', what: 'play' },
        { at: Date.now() - 2 * HOUR, user: 'riley', title: 'riley finished The Bear', what: 'stop' }, { at: Date.now() - 5 * HOUR, user: 'casey', title: 'casey started Bluey', what: 'play' }],
      server: { version: '10.11.4', name: 'homelab-jellyfin' },
      problems: [{ id: 'update', level: 'notice', message: 'Jellyfin 10.11.5 is available. HyperProx pins what it installs: update it from the Updates page.', fix: { id: 'update', label: 'Open Updates' } }],
    },
    stats: [{ label: 'Watching', value: '3' }, { label: 'Transcoding', value: '1', tone: 'good' }, { label: 'Direct play', value: '2' }, { label: 'Bandwidth', value: '27.4 Mbps' }],
    tables: [],
  }
}
export const INSTALLABLE_DETAIL: Record<string, () => unknown> = { jellyfin: jellyfinDetail }

// ---------------------------------------------------------------------------- DNS blockers
const dnsHistory = (peak: number, share: number) => Array.from({ length: 24 }, (_, i) => {
  const hour = (new Date().getHours() - 23 + i + 24) % 24
  const load = 0.35 + 0.65 * Math.max(0, Math.sin(((hour - 5) / 24) * Math.PI * 2 * 0.9)) ** 1.4
  const total = Math.round(peak * load * (0.9 + 0.2 * seeded(`h${i}${peak}`)))
  return { at: Date.now() - (23 - i) * HOUR, total, blocked: Math.round(total * share * (0.85 + 0.3 * seeded(`b${i}${peak}`))) }
})

function dnsReading(kind: 'pihole' | 'adguard') {
  const pi = kind === 'pihole'
  const history = dnsHistory(pi ? 3400 : 2300, pi ? 0.25 : 0.21)
  const queries = history.reduce((a, h) => a + h.total, 0), blocked = history.reduce((a, h) => a + h.blocked, 0)
  const clients = [['living-room-tv', '10.0.10.42', 6120], ['sam-laptop', '10.0.10.51', 5230], ['jordan-phone', '10.0.10.57', 4410], ['plex', '10.0.3.11', 3860], ['kitchen-display', '10.0.10.63', 2975],
    ['arr-stack', '10.0.3.12', 2410], ['casey-tablet', '10.0.10.71', 1980], [null, '10.0.10.88', 1240]].map(([name, ip, count]) => ({ name, ip, count }))
  return {
    kind, fetchedAt: iso(0), version: pi ? 'v6.1.4' : 'v0.107.59', newerVersion: pi ? null : null,
    protection: { on: true, secondsLeft: null },
    totals: { queries, blocked, percentBlocked: Math.round((blocked / queries) * 1000) / 10, cached: Math.round(queries * 0.46), clients: 14, avgMs: pi ? 6 : 9 },
    topBlocked: [['ads.example-metrics.net', 1840], ['tracker.demo-analytics.com', 1322], ['telemetry.sample-vendor.io', 988], ['pixel.example-ads.com', 740], ['beacon.demo-cdn.net', 611], ['stats.test-tracker.org', 502], ['collector.sample-ads.net', 377], ['adserver.example-media.com', 296]].map(([domain, count]) => ({ domain, count })),
    topDomains: [['plex.tv', 2210], ['example.com', 1950], ['time.example.org', 1410], ['updates.example.net', 1022]].map(([domain, count]) => ({ domain, count })),
    clients, clientsHidden: false,
    upstreams: pi
      ? [{ address: '1.1.1.1', name: 'Cloudflare', queries: 18420, avgMs: 11, state: 'ok', detail: null, probeMs: 9 }, { address: '9.9.9.9', name: 'Quad9', queries: 9115, avgMs: 148, state: 'slow', detail: 'Answers take about 150 ms, ten times slower than the other upstream.', probeMs: 151 }]
      : [{ address: 'https://dns.example-resolver.net/dns-query', name: 'Resolver (DoH)', queries: 14230, avgMs: 14, state: 'ok', detail: null, probeMs: 12 }, { address: '1.0.0.1', name: 'Cloudflare', queries: 6012, avgMs: 10, state: 'ok', detail: null, probeMs: 10 }],
    blocklists: { domains: pi ? 1_024_831 : 412_906, lists: pi ? 5 : 3, updatedAt: iso(pi ? 19 * HOUR : 9 * DAY), ageHours: pi ? 19 : 216, stale: !pi },
    history, answering: { ok: true, ms: pi ? 4 : 6, detail: null },
    problems: pi
      ? [{ id: 'slow-upstream', severity: 'warn', text: 'The upstream 9.9.9.9 answers in about 150 ms, ten times slower than 1.1.1.1. Every device that asks it waits.', fix: { action: 'switch_upstream', label: 'Switch to Cloudflare', params: { to: 'cloudflare' }, secure: true } }]
      : [{ id: 'stale-lists', severity: 'warn', text: 'The block lists were last updated 9 days ago, so newly listed trackers are not blocked yet.', fix: { action: 'update_lists', label: 'Update the lists now', secure: false } }],
    missing: [],
  }
}
const dnsInstance = (kind: 'pihole' | 'adguard') => ({
  id: `${kind}-1`, kind, name: kind === 'pihole' ? 'pihole' : 'adguard', hideClients: false, addedAt: iso(40 * DAY), hasPassword: true,
  guest: { kind: 'lxc', vmid: kind === 'pihole' ? 108 : 102 }, url: kind === 'pihole' ? 'http://10.0.1.18' : 'http://10.0.1.12:3000', insecureTLS: false, held: null,
  autoConnected: { at: Date.now() - 40 * DAY, evidence: [kind === 'pihole' ? 'port 80 answers as Pi-hole' : 'port 3000 answers as AdGuard Home'], vaultItem: null }, guestDns: null,
})
const dnsRoutes = (kind: 'pihole' | 'adguard'): FixtureRoute[] => [
  { path: `/api/plugins/${kind}/instances`, get: () => ok([dnsInstance(kind)]) },
  { path: `/api/plugins/${kind}/instances/:iid/reading`, get: () => ok({ ok: true, reading: dnsReading(kind) }) },
  { path: `/api/plugins/${kind}/guests`, get: () => ok([]) },
]

// ---------------------------------------------------------------------------- web proxies
const cert = (name: string, daysLeft: number, issuer = "Let's Encrypt") => ({
  name, path: `/etc/letsencrypt/live/${name}/fullchain.pem`, notAfter: iso(-daysLeft * DAY), daysLeft, issuer, ending: daysLeft < 21, expired: daysLeft < 0,
})
const classes = (c1: number, c2: number, c3: number, c4: number, c5: number) => ({ '1': c1, '2': c2, '3': c3, '4': c4, '5': c5 })

function nginxReading() {
  const site = (names: string[], proxyPass: string | null, ssl: boolean, kind = 'proxy', owned = true, file = 'sites-enabled/apps.conf') =>
    ({ file, names, listens: ssl ? ['443 ssl'] : ['80'], ssl, proxyPass, certificate: ssl ? `/etc/letsencrypt/live/${names[0]}/fullchain.pem` : null, kind, defaultServer: false, owned })
  return {
    id: 'nginx-1', kind: 'nginx', name: 'edge-nginx', vmid: 109, node: 'pve-a', at: Date.now(), ok: true,
    detail: {
      kind: 'nginx', version: '1.28.0', running: true, configOk: true, configMessage: 'the configuration file syntax is ok',
      status: { active: 38, accepts: 1_204_331, handled: 1_204_331, requests: 3_871_902, reading: 2, writing: 6, waiting: 30 },
      sites: [
        site([`www.${DOMAIN}`], 'http://10.0.2.17:80', true), site([`blog.${DOMAIN}`], 'http://blog_pool', true), site([`cloud.${DOMAIN}`], 'http://10.0.2.12:443', true),
        site([`photos.${DOMAIN}`], 'http://10.0.2.13:2283', true), site([`status.${DOMAIN}`], null, true, 'static', false, 'sites-enabled/status.conf'), site([`old.${DOMAIN}`], null, false, 'redirect', false, 'sites-enabled/redirects.conf'),
      ],
      upstreams: [{ file: 'conf.d/upstreams.conf', name: 'blog_pool', servers: ['10.0.2.18:80', '10.0.2.19:80'] }],
      certs: [cert(`www.${DOMAIN}`, 61), cert(`blog.${DOMAIN}`, 54), cert(`cloud.${DOMAIN}`, 38), cert(`photos.${DOMAIN}`, 12)],
      traffic: { total: 5812, byClass: classes(0, 5304, 311, 180, 17), errorRate: 0.003 }, certbot: true, openssl: true,
      reach: { '10.0.2.17:80': true, '10.0.2.18:80': true, '10.0.2.19:80': true, '10.0.2.12:443': true, '10.0.2.13:2283': true },
    },
    problems: [{ id: 'cert-ending', severity: 'warning', title: `The certificate for photos.${DOMAIN} ends in 12 days`, detail: 'It should have renewed by itself at 30 days left. Certbot runs twice a day, so something is stopping it.', fix: { id: 'renew', label: 'Renew the certificates now', confirm: 'Runs certbot renew in the container and reloads NGINX.' } }],
    actions: [{ id: 'reload', label: 'Reload NGINX', confirm: 'Reloads the configuration without dropping connections.' }],
  }
}

function caddyReading() {
  return {
    id: 'caddy-1', kind: 'caddy', name: 'caddy-apps', vmid: 111, node: 'pve-b', at: Date.now(), ok: true,
    detail: {
      kind: 'caddy', version: '2.10.0', unit: 'caddy.service', running: true, adminOk: true,
      servers: [{ name: 'srv0', listen: [':443'] }, { name: 'srv1', listen: [':80'] }],
      routes: [
        { id: 'wiki', server: 'srv0', hosts: [`wiki.${DOMAIN}`], upstreams: ['10.0.2.21:3000'], handler: 'reverse_proxy' },
        { id: 'git', server: 'srv0', hosts: [`git.${DOMAIN}`], upstreams: ['10.0.2.4:3000'], handler: 'reverse_proxy' },
        { id: 'files', server: 'srv0', hosts: [`files.${DOMAIN}`], upstreams: ['10.0.2.22:8080', '10.0.2.23:8080'], handler: 'reverse_proxy' },
        { id: 'docs', server: 'srv0', hosts: [`docs.${DOMAIN}`], upstreams: [], handler: 'file_server' },
      ],
      upstreams: [{ address: '10.0.2.21:3000', requests: 18211, fails: 0, reachable: true }, { address: '10.0.2.4:3000', requests: 9120, fails: 0, reachable: true },
        { address: '10.0.2.22:8080', requests: 4410, fails: 2, reachable: true }, { address: '10.0.2.23:8080', requests: 0, fails: 341, reachable: false }],
      certs: [cert(`wiki.${DOMAIN}`, 74, 'ZeroSSL'), cert(`git.${DOMAIN}`, 66, 'ZeroSSL'), cert(`docs.${DOMAIN}`, 41, 'ZeroSSL')], missingCerts: [`files.${DOMAIN}`], persist: true, openssl: true,
    },
    problems: [
      { id: 'upstream-down', severity: 'error', title: '10.0.2.23:8080 is not answering', detail: `files.${DOMAIN} sends half its requests there, and 341 of them have failed.` },
      { id: 'cert-missing', severity: 'warning', title: `files.${DOMAIN} has no certificate yet`, detail: 'Caddy asked for one and is still waiting. Check that the name points at this proxy.', fix: { id: 'reload', label: 'Ask Caddy to try again', confirm: 'Reloads the Caddy configuration, which retries the certificate.' } },
    ],
    actions: [{ id: 'reload', label: 'Reload Caddy', confirm: 'Reloads the configuration without dropping connections.' }],
  }
}

function envoyReading() {
  const host = (address: string, requests: number, errors = 0, healthy = true) => ({ address, healthy, flags: healthy ? [] : ['/failed_active_hc'], requests, errors })
  return {
    id: 'envoy-1', kind: 'envoy', name: 'envoy-mesh', vmid: 112, node: 'pve-c', at: Date.now(), ok: true,
    detail: {
      kind: 'envoy', version: '1.33.2', running: true, admin: '127.0.0.1:9901', adminOk: true, state: 'LIVE', uptimeSeconds: 19 * 86400 + 3 * 3600, draining: false,
      listeners: [{ name: 'ingress_http', address: '0.0.0.0:8080' }, { name: 'ingress_tls', address: '0.0.0.0:8443' }],
      clusters: [
        { name: 'api_backend', hosts: [host('10.0.2.31:9000', 182_410, 21), host('10.0.2.32:9000', 180_977, 18)] },
        { name: 'web_frontend', hosts: [host('10.0.2.33:3000', 96_204, 4), host('10.0.2.34:3000', 94_880, 6)] },
        { name: 'metrics', hosts: [host('10.0.2.35:9090', 11_340, 0)] },
      ],
      requests: { total: 565_811, byClass: classes(0, 551_204, 8_113, 6_343, 151), errorRate: 0.0003 }, dynamicFiles: ['/etc/envoy/cds.yaml', '/etc/envoy/lds.yaml'], unit: true,
    },
    problems: [], actions: [{ id: 'drain', label: 'Drain listeners', confirm: 'Stops accepting new connections and lets the open ones finish.', danger: true }],
  }
}

const webProxyRoutes = (kind: 'nginx' | 'caddy' | 'envoy', reading: () => unknown, found: unknown[] = []): FixtureRoute[] => [
  { path: `/api/plugins/${kind}/instances`, get: () => ok({ readings: [reading()], found }) },
  { path: `/api/plugins/${kind}/instances/:iid`, get: () => ok(reading()) },
]

// ---------------------------------------------------------------------------- HAProxy
function haproxyReading() {
  const check = (up: boolean, ms: number | null, code = 'L7OK') => ({ configured: true, enabled: true, code: up ? code : 'L4CON', words: up ? 'Layer 7 check passed' : 'Connection refused', durationMs: ms, failures: up ? 0 : 6 })
  const server = (name: string, address: string, state: 'up' | 'down' | 'drain', weight: number, sessions: number, rate: number, total: number, responseMs: number | null, extra: Record<string, unknown> = {}) => ({
    name, address, state, status: state === 'up' ? 'UP' : state === 'drain' ? 'DRAIN' : 'DOWN', weight, sessions, sessionsMax: sessions + 12, rate, total, queue: 0, errors: state === 'down' ? 6 : 0, http5xx: state === 'down' ? 0 : 3,
    responseMs, check: check(state !== 'down', state === 'down' ? null : 3 + (sessions % 5)), lastChangeS: state === 'up' ? 86400 * 6 : state === 'drain' ? 1260 : 740, downtimeS: state === 'down' ? 740 : 0, dynamic: false, ...extra,
  })
  const backend = (name: string, algorithm: string, servers: ReturnType<typeof server>[]) => ({
    name, status: servers.some(s => s.state === 'up') ? 'UP' : 'DOWN', algorithm, sessions: servers.reduce((a, s) => a + s.sessions, 0), rate: servers.reduce((a, s) => a + s.rate, 0), errors: servers.reduce((a, s) => a + s.errors, 0),
    http5xx: servers.reduce((a, s) => a + s.http5xx, 0), responseMs: 18, servers, healthy: servers.filter(s => s.state === 'up').length, internal: false,
  })
  const web = backend('web', 'roundrobin', [server('web1', '10.0.2.41:80', 'up', 100, 11, 4, 482_110, 14), server('web2', '10.0.2.42:80', 'up', 100, 10, 4, 479_902, 15), server('web3', '10.0.2.43:80', 'drain', 100, 2, 0, 211_044, 17)])
  const api = backend('api', 'leastconn', [server('api1', '10.0.2.44:9000', 'up', 100, 9, 5, 301_227, 27), server('api2', '10.0.2.45:9000', 'down', 100, 0, 0, 120_340, null)])
  const media = backend('media', 'source', [server('media1', '10.0.2.46:8096', 'up', 100, 3, 1, 48_220, 41)])
  return {
    fetchedAt: iso(0), version: '3.1.7', uptimeS: 21 * 86400, currentConnections: 41,
    frontends: [{ name: 'https_in', status: 'OPEN', sessions: 38, rate: 14, requestRate: 52, errors: 0, http5xx: 3, binds: ['*:443', '*:80'], backends: ['web', 'api'], internal: false },
      { name: 'media_in', status: 'OPEN', sessions: 3, rate: 1, requestRate: 2, errors: 0, http5xx: 0, binds: ['*:8096'], backends: ['media'], internal: false }],
    backends: [web, api, media], config: { ok: true, error: null },
    problems: [
      { id: 'api2-down', severity: 'bad', title: 'api2 is down', detail: 'Its health check has failed for 12 minutes: connection refused on 10.0.2.45:9000. The api backend is running on one server.', backend: 'api', server: 'api2', fixes: [{ id: 'retry', label: 'Check again now' }] },
      { id: 'web3-drain', severity: 'info', title: 'web3 is draining', detail: 'It takes no new sessions and has been this way for 21 minutes. Two sessions are still open.', backend: 'web', server: 'web3', fixes: [{ id: 'ready', label: 'Put web3 back in service', confirm: 'web3 takes new sessions again.' }] },
    ],
  }
}
const HAPROXY_INSTANCE = { id: 'hap-1', name: 'edge-haproxy', guest: { kind: 'lxc', vmid: 113 }, socket: '/run/haproxy/admin.sock', proxyInstanceId: null, via: 'stats socket', addedAt: Date.now() - 30 * DAY, saves: true }

// ---------------------------------------------------------------------------- 3proxy
function threeproxyReading() {
  const perMinute = Array.from({ length: 60 }, (_, i) => {
    const requests = Math.round(70 + 45 * Math.sin(i / 7) + 25 * seeded(`m${i}`))
    return { at: Date.now() - (59 - i) * MIN, requests, bytes: requests * 21_400 }
  })
  const sum = perMinute.reduce((a, m) => ({ requests: a.requests + m.requests, bytes: a.bytes + m.bytes }), { requests: 0, bytes: 0 })
  return {
    at: Date.now(), active: true, version: '0.9.5', listen: '10.0.1.25', minutes: 60, allow: ['10.0.10.0/24', '10.0.3.0/24'], lanTargets: false, perClient: true, users: ['sam', 'jordan', 'casey'], http: true, socks: true,
    conns: { http: 11, socks: 4 }, perMinute, totals: { ...sum, denied: 12, errors: 7 },
    denied: [{ code: 'lan-target', label: 'Asked for an address on the local network', count: 9 }, { code: 'bad-login', label: 'Wrong user name or password', count: 3 }],
    services: [{ name: 'HTTP', requests: Math.round(sum.requests * 0.82), bytes: Math.round(sum.bytes * 0.9) }, { name: 'SOCKS', requests: Math.round(sum.requests * 0.18), bytes: Math.round(sum.bytes * 0.1) }],
    byUser: [{ name: 'sam', requests: 2410, bytes: 612 * 1024 ** 2 }, { name: 'jordan', requests: 1630, bytes: 402 * 1024 ** 2 }, { name: 'casey', requests: 410, bytes: 88 * 1024 ** 2 }],
    byClient: [{ address: '10.0.10.51', requests: 2310, bytes: 590 * 1024 ** 2 }, { address: '10.0.10.57', requests: 1710, bytes: 421 * 1024 ** 2 }, { address: '10.0.10.71', requests: 430, bytes: 91 * 1024 ** 2 }],
  }
}
const THREEPROXY_INSTANCE = { id: 'tp-1', vmid: 114, node: 'pve-a', name: 'proxy-out', listen: '10.0.1.25', url: 'http://10.0.1.25:3128', vaultItem: 'proxy-out', addedAt: Date.now() - 22 * DAY, addedBy: 'alex@example.com', autoConnected: { at: Date.now() - 22 * DAY, evidence: ['3proxy answers on port 3128'] } }

// ---------------------------------------------------------------------------- K3s
function k3sReading() {
  const fix = (action: string, label: string, kind: string, namespace: string | undefined, name: string, confirm?: string) => ({ action, label, ...(confirm ? { confirm } : {}), target: { kind, ...(namespace ? { namespace } : {}), name } })
  const node = (name: string, roles: string[], ip: string, pods: number, cpuUsed: number, memUsed: number) => ({
    name, ready: true, reason: null, roles, version: 'v1.32.5+k3s1', ip, os: 'Debian GNU/Linux 13', unschedulable: false, pressure: [] as string[], pods,
    cpu: { capMilli: 4000, usedMilli: cpuUsed }, mem: { capBytes: 8 * GiB, usedBytes: Math.round(memUsed * GiB) }, fixes: [fix('cordon', 'Cordon', 'Node', undefined, name, `${name} takes no new pods.`)],
  })
  const wl = (kind: 'Deployment' | 'StatefulSet' | 'DaemonSet', namespace: string, name: string, desired: number, ready: number, image: string, problem: string | null = null) => ({
    kind, namespace, name, desired, ready, updated: desired, available: ready, images: [image], problem, fixes: [fix('restart', 'Restart', kind, namespace, name, `Restarts every pod of ${name}, one at a time.`), fix('scale', 'Scale', kind, namespace, name)],
  })
  return {
    fetchedAt: iso(0), version: { current: 'v1.32.5+k3s1', latest: 'v1.32.6+k3s1', upgrade: null },
    nodes: [node('k3s-server', ['control-plane', 'master'], '10.0.2.51', 11, 920, 3.1), node('k3s-agent-1', ['worker'], '10.0.2.52', 9, 1480, 4.6), node('k3s-agent-2', ['worker'], '10.0.2.53', 8, 760, 3.4)],
    namespaces: [{ name: 'default', phase: 'Active', pods: 9, problems: 0 }, { name: 'kube-system', phase: 'Active', pods: 8, problems: 0 }, { name: 'monitoring', phase: 'Active', pods: 6, problems: 0 }, { name: 'shop', phase: 'Active', pods: 5, problems: 1 }],
    workloads: [wl('Deployment', 'default', 'web', 3, 3, 'nginx:1.28'), wl('Deployment', 'default', 'api', 2, 2, 'example/api:2.4.1'), wl('Deployment', 'shop', 'checkout', 2, 1, 'example/checkout:1.9.0', '1 of 2 pods is crash looping'),
      wl('StatefulSet', 'shop', 'postgres', 1, 1, 'postgres:17'), wl('Deployment', 'monitoring', 'grafana', 1, 1, 'grafana/grafana:12.1'), wl('StatefulSet', 'monitoring', 'prometheus', 1, 1, 'prom/prometheus:v3.5'),
      wl('DaemonSet', 'kube-system', 'node-exporter', 3, 3, 'prom/node-exporter:v1.9'), wl('Deployment', 'kube-system', 'coredns', 1, 1, 'rancher/mirrored-coredns:1.12')],
    problems: [{
      namespace: 'shop', name: 'checkout-6d9f7c8b5-x4k2p', node: 'k3s-agent-1', state: 'crashloop', reason: 'CrashLoopBackOff', message: 'back-off 2m40s restarting failed container checkout', container: 'checkout', restarts: 14, since: Date.now() - 52 * MIN,
      owner: { kind: 'Deployment', name: 'checkout' }, lastLines: ['2026-12-15T18:41:02Z INFO  starting checkout 1.9.0', '2026-12-15T18:41:02Z INFO  connecting to postgres.shop.svc:5432', '2026-12-15T18:41:07Z ERROR password authentication failed for user "checkout"', '2026-12-15T18:41:07Z FATAL cannot start without a database'],
      fixes: [fix('restart', 'Restart', 'Deployment', 'shop', 'checkout', 'Restarts every pod of checkout, one at a time.'), fix('rollback', 'Roll back to 1.8.2', 'Deployment', 'shop', 'checkout', 'Goes back to the previous revision of checkout.'), fix('logs', 'Show log', 'Pod', 'shop', 'checkout-6d9f7c8b5-x4k2p')],
    }],
    events: [{ namespace: 'shop', kind: 'Pod', name: 'checkout-6d9f7c8b5-x4k2p', reason: 'BackOff', message: 'Back-off restarting failed container checkout in pod', count: 41, last: Date.now() - 2 * MIN },
      { namespace: 'monitoring', kind: 'Pod', name: 'prometheus-0', reason: 'Unhealthy', message: 'Readiness probe failed: HTTP probe failed with statuscode: 503', count: 2, last: Date.now() - 3 * HOUR }],
    services: [{ namespace: 'default', name: 'web', type: 'LoadBalancer', clusterIP: '10.43.12.8', external: ['10.0.2.51'], ports: ['80:31080/TCP', '443:31443/TCP'] }, { namespace: 'default', name: 'api', type: 'ClusterIP', clusterIP: '10.43.88.2', external: [], ports: ['9000/TCP'] },
      { namespace: 'shop', name: 'checkout', type: 'ClusterIP', clusterIP: '10.43.4.91', external: [], ports: ['8080/TCP'] }, { namespace: 'monitoring', name: 'grafana', type: 'ClusterIP', clusterIP: '10.43.7.50', external: [], ports: ['3000/TCP'] }],
    ingresses: [{ namespace: 'default', name: 'web', hosts: [`k3s.${DOMAIN}`], addresses: ['10.0.2.51'], tls: true, paths: ['/'] }, { namespace: 'shop', name: 'checkout', hosts: [`shop.${DOMAIN}`], addresses: ['10.0.2.51'], tls: true, paths: ['/checkout'] }],
    counts: { pods: 28, running: 27, problems: 1, warnings: 2 }, health: { state: 'attention', reasons: ['1 pod is crash looping', '2 warnings in the last hour'] }, missing: [],
  }
}
const K3S_CLUSTER = { id: 'k3s-1', name: 'k3s-lab', url: 'https://10.0.2.51:6443', via: 'catalogue', guest: { kind: 'lxc', vmid: 115 }, agents: [{ kind: 'lxc', vmid: 116 }, { kind: 'lxc', vmid: 117 }], caFingerprint: 'sha256:4f2a…c91d', hasJoinToken: true }

// ---------------------------------------------------------------------------- package cache
function aptReading(hours: number) {
  const n = Math.min(hours, 168)
  const perHour = Array.from({ length: n }, (_, i) => {
    const h = (new Date().getHours() - (n - 1 - i) + 24 * 30) % 24
    const nightly = h === 3 || h === 4 ? 4 : 1
    const requests = Math.round((12 + 90 * seeded(`r${i}`) * (seeded(`s${i}`) > 0.8 ? 1 : 0.25)) * nightly)
    const hits = Math.round(requests * (0.78 + 0.2 * seeded(`k${i}`)))
    return { at: Date.now() - (n - 1 - i) * HOUR, requests, hits, bytes: requests * 3.9 * 1024 ** 2 / 4, hitBytes: hits * 3.9 * 1024 ** 2 / 4, fetchedBytes: (requests - hits) * 3.9 * 1024 ** 2 / 4 }
  })
  const t = perHour.reduce((a, b) => ({ requests: a.requests + b.requests, hits: a.hits + b.hits, bytes: a.bytes + b.bytes, hitBytes: a.hitBytes + b.hitBytes, fetchedBytes: a.fetchedBytes + b.fetchedBytes }), { requests: 0, hits: 0, bytes: 0, hitBytes: 0, fetchedBytes: 0 })
  return {
    at: Date.now(), active: true, version: '3.7.4', listen: '10.0.1.30', allow: ['10.0.0.0/16'], report: true, hours: n, disk: { sizeKb: 60 * 1024 * 1024, usedKb: Math.round(24.6 * 1024 * 1024), freeKb: Math.round(35.4 * 1024 * 1024) }, cacheGb: 60,
    totals: t, hitRatio: t.hits / t.requests, byteHitRatio: t.hitBytes / t.bytes, perHour,
    packages: [['linux-image-6.12.57-amd64_6.12.57-1_amd64.deb', 31, 31, 90], ['libc6_2.41-12_amd64.deb', 31, 30, 3], ['openssl_3.5.1-1_amd64.deb', 28, 28, 1.6], ['systemd_257.8-1_amd64.deb', 31, 29, 4.2], ['nodejs_22.14.0-1_amd64.deb', 12, 11, 28], ['postgresql-17_17.5-1_amd64.deb', 9, 9, 17.5]]
      .map(([name, requests, hits, mb]) => ({ name, requests, hits, bytes: Math.round((mb as number) * 1024 ** 2) * (requests as number) })),
    repos: [['debrep', 1612, 1411, 7.2], ['secdeb', 402, 389, 1.9], ['uburep', 311, 266, 2.1], ['ubusec', 93, 90, 0.5]].map(([name, requests, hits, gb]) => ({ name, requests, hits, bytes: Math.round((gb as number) * GiB) })),
    clients: [['plex', 'guest', 612, 2.1], ['arr-stack', 'guest', 488, 1.8], ['nextcloud', 'guest', 402, 1.7], ['pve-a', 'node', 288, 1.3], ['pve-b', 'node', 281, 1.2], ['pve-c', 'node', 247, 1.1], ['immich', 'guest', 100, 0.5]]
      .map(([name, kind, requests, gb]) => ({ name, kind, requests, bytes: Math.round((gb as number) * GiB) })),
    expiry: { at: Date.now() - 14 * HOUR, outcome: 'done' }, refused: 2, errors: 3,
  }
}
const APT_INSTANCE = { id: 'apt-1', vmid: 118, node: 'pve-b', name: 'pkg-cache', listen: '10.0.1.30', url: 'http://10.0.1.30:3142', vaultItem: 'pkg-cache', addedAt: Date.now() - 60 * DAY, addedBy: 'alex@example.com', autoConnected: { at: Date.now() - 60 * DAY, evidence: ['apt-cacher-ng answers on port 3142'] } }

// ---------------------------------------------------------------------------- Immich, Open WebUI and the sign-in services
const immichOverview = () => ({
  version: 'v2.3.1', update: { latest: 'v2.3.1', available: false, checkedAt: iso(6 * HOUR) },
  photos: 18_204, videos: 1_372, bytes: Math.round(212 * GiB), photoBytes: Math.round(141 * GiB), videoBytes: Math.round(71 * GiB),
  users: [['alex', 8210, 640, 96], ['sam', 5120, 410, 61], ['jordan', 3200, 240, 38], ['casey', 1674, 82, 17]].map(([name, photos, videos, gb]) => ({ name, photos, videos, bytes: Math.round((gb as number) * GiB), quotaBytes: null })),
  queues: [['thumbnailGeneration', 'Thumbnails', 0, 0, 0], ['metadataExtraction', 'Metadata', 0, 0, 0], ['videoConversion', 'Video transcoding', 1, 14, 0], ['smartSearch', 'Smart search', 2, 31, 0], ['faceDetection', 'Face detection', 2, 12, 0],
    ['facialRecognition', 'Face recognition', 0, 0, 0], ['duplicateDetection', 'Duplicate detection', 0, 0, 0], ['library', 'Library scan', 0, 0, 0], ['sidecar', 'Sidecar files', 0, 0, 0], ['backupDatabase', 'Database backup', 0, 0, 0]]
    .map(([name, label, active, waiting, failed]) => ({ name, label, paused: name === 'duplicateDetection', active, waiting, failed, delayed: 0 })),
  problems: [{ id: 'paused-duplicateDetection', severity: 'warn', title: 'Duplicate detection is paused', detail: 'Nothing in this queue runs until it is resumed, so new duplicates are not found.', fix: { action: 'resume-queue', queue: 'duplicateDetection', label: 'Resume it', confirm: 'Duplicate detection starts working through its queue again.' } }],
})

const openwebuiOverview = () => ({
  version: '0.6.34',
  models: [['qwen3:32b', 19.8], ['llama3.3:70b-q3', 34.1], ['gemma3:12b', 8.1], ['mistral-small:24b', 14.3], ['nomic-embed-text', 0.3], ['llama3.2:3b', 2.0]].map(([name, gb]) => ({ name, sizeBytes: Math.round((gb as number) * GiB) })),
  ollama: { enabled: true, connected: true, answering: true, error: null }, signupOpen: false,
  problems: [] as unknown[],
})

const lldapOverview = () => ({
  users: [['admin', 'Administrator', 'admin@example.com', ['lldap_admin']], ['alex', 'Alex Rivera', 'alex@example.com', ['family', 'admins']], ['sam', 'Sam Rivera', 'sam@example.com', ['family']],
    ['jordan', 'Jordan Lee', 'jordan@example.com', ['friends']], ['casey', 'Casey Lee', 'casey@example.com', ['friends', 'kids']]]
    .map(([id, displayName, email, groups], i) => ({ id, email, displayName, created: iso((200 - i * 30) * DAY), groups })),
  groups: [{ id: 1, name: 'lldap_admin', members: 1, builtIn: true }, { id: 2, name: 'family', members: 2, builtIn: false }, { id: 3, name: 'friends', members: 2, builtIn: false }, { id: 4, name: 'admins', members: 1, builtIn: false }, { id: 5, name: 'kids', members: 1, builtIn: false }],
  adminUser: 'admin', signIn: { connected: true },
  problems: [{ id: 'no-email-casey', severity: 'warn', title: 'casey has no recovery path', detail: 'LLDAP cannot send a reset link without a working mail server, and casey has never signed in.', fix: null }],
})

const autheliaOverview = () => ({
  healthy: true,
  users: [['alex', 'Alex Rivera', 'alex@example.com', ['admins', 'family'], false], ['sam', 'Sam Rivera', 'sam@example.com', ['family'], false], ['jordan', 'Jordan Lee', 'jordan@example.com', ['friends'], false],
    ['casey', 'Casey Lee', 'casey@example.com', ['friends'], false], ['riley', 'Riley Chen', 'riley@example.com', ['friends'], true]].map(([username, displayName, email, groups, disabled]) => ({ username, displayName, email, groups, disabled })),
  events: { successes: 34, failures: [{ username: 'riley', count: 3, lastAt: iso(5 * HOUR) }, { username: 'admin', count: 1, lastAt: iso(9 * HOUR) }],
    recent: [['alex', true, 11 * MIN], ['sam', true, 47 * MIN], ['jordan', true, 2 * HOUR], ['riley', false, 5 * HOUR], ['casey', true, 6 * HOUR], ['alex', true, 9 * HOUR]].map(([username, okk, ago]) => ({ at: iso(ago as number), username, ok: okk })) },
  config: { parsed: true, defaultPolicy: 'two_factor', storage: 'postgres', oidc: true, oidcClients: 2, hyperproxClient: true, inlineSecrets: [], valid: true, validation: 'Configuration parsed and valid.' },
  signIn: { connected: true },
  problems: [{ id: 'disabled-riley', severity: 'warn', title: 'riley is disabled after 3 failed sign-ins', detail: 'The account is locked out. Enable it again if it was only a forgotten password.', fix: { action: 'set-disabled', label: 'Enable riley', confirm: 'riley can sign in again.', target: 'riley' } }],
})

const authentikOverview = () => ({
  version: '2025.10.2',
  users: [['akadmin', 'authentik Admin', 'admin@example.com', true, 3 * HOUR, ['authentik Admins']], ['alex', 'Alex Rivera', 'alex@example.com', true, 40 * MIN, ['admins', 'family']], ['sam', 'Sam Rivera', 'sam@example.com', true, 3 * HOUR, ['family']],
    ['jordan', 'Jordan Lee', 'jordan@example.com', true, 1 * DAY, ['friends']], ['casey', 'Casey Lee', 'casey@example.com', true, 2 * DAY, ['friends']], ['riley', 'Riley Chen', 'riley@example.com', false, 40 * DAY, ['friends']]]
    .map(([username, name, email, active, ago, groups], i) => ({ id: i + 1, username, name, email, active, lastLogin: iso(ago as number), groups })),
  groups: [{ id: 'g1', name: 'authentik Admins', members: 1 }, { id: 'g2', name: 'family', members: 2 }, { id: 'g3', name: 'friends', members: 3 }, { id: 'g4', name: 'admins', members: 1 }],
  apps: [{ name: 'Nextcloud', slug: 'nextcloud', provider: 'OAuth2/OIDC' }, { name: 'Immich', slug: 'immich', provider: 'OAuth2/OIDC' }, { name: 'Grafana', slug: 'grafana', provider: 'OAuth2/OIDC' }, { name: 'Gitea', slug: 'gitea', provider: 'OAuth2/OIDC' }, { name: 'Wiki', slug: 'wiki', provider: 'Proxy' }],
  logins24h: 52, failures24h: [{ username: 'riley', count: 4, lastAt: iso(3 * HOUR) }],
  outposts: [{ name: 'authentik Embedded Outpost', healthy: true, lastSeen: iso(MIN), version: '2025.10.2', outdated: false }],
  signIn: { connected: true },
  problems: [{ id: 'inactive-riley', severity: 'warn', title: 'riley is inactive but still in 1 group', detail: 'The account has not signed in for 40 days. Remove the group membership or delete the account.', fix: null }],
})

const overview = (id: string, make: () => unknown): FixtureRoute => ({ path: `/api/plugins/${id}/overview`, get: () => ok(make()) })

export const INSTALLABLE_ROUTES: FixtureRoute[] = [
  { path: '/api/auto-connect', get: () => ok({ dismissed: {}, connected: {}, pending: {}, lastRun: { at: Date.now() - 12 * MIN, waited: null }, waitingForUnlock: false }) },
  ...dnsRoutes('pihole'), ...dnsRoutes('adguard'),
  ...webProxyRoutes('nginx', nginxReading), ...webProxyRoutes('caddy', caddyReading), ...webProxyRoutes('envoy', envoyReading),
  { path: '/api/plugins/haproxy/instances', get: () => ok({ instances: [HAPROXY_INSTANCE], algorithms: { roundrobin: 'Take turns', leastconn: 'Fewest open sessions', source: 'Same visitor, same server' } }) },
  { path: '/api/plugins/haproxy/instances/:iid/reading', get: () => ok({ ok: true, reading: haproxyReading() }) },
  { path: '/api/plugins/haproxy/guests', get: () => ok([]) },
  { path: '/api/plugins/3proxy/proxies', get: () => ok([THREEPROXY_INSTANCE]) },
  { path: '/api/plugins/3proxy/proxies/:iid/reading', get: () => ok(threeproxyReading()) },
  { path: '/api/plugins/3proxy/proxies/:iid/problems', get: () => ok([{ id: 'lan-targets', severity: 'warn', title: '9 requests asked for an address on your local network', detail: 'The proxy refused them. If a person is trying to reach a home device through it, they need a different route.', fix: null }]) },
  { path: '/api/plugins/k3s/clusters', get: () => ok([K3S_CLUSTER]) },
  { path: '/api/plugins/k3s/clusters/:iid/reading', get: () => ok({ ok: true, reading: k3sReading() }) },
  { path: '/api/plugins/k3s/waiting', get: () => ok([]) },
  { path: '/api/plugins/apt-cacher-ng/caches', get: () => ok([APT_INSTANCE]) },
  { path: '/api/plugins/apt-cacher-ng/caches/:iid/reading', get: (_p, q) => ok(aptReading(Number(q.hours) || 24)) },
  { path: '/api/plugins/apt-cacher-ng/caches/:iid/problems', get: () => ok([]) },
  { path: '/api/plugins/apt-cacher-ng/use', get: () => ok({ mode: 'auto', nodes: true, cacheId: 'apt-1', effective: true, why: 'Automatic: one cache is connected, so every guest on the cluster uses it.', cache: { id: 'apt-1', name: 'pkg-cache' }, clients: 17 }) },
  overview('immich', immichOverview), overview('openwebui', openwebuiOverview), overview('lldap', lldapOverview), overview('authelia', autheliaOverview), overview('authentik', authentikOverview),
  { path: '/api/plugins/jellyfin/library', get: () => ok({
    libraries: [{ name: 'Movies', type: 'movies', count: 842 }, { name: 'TV Shows', type: 'tvshows', count: 188 }, { name: 'Kids', type: 'tvshows', count: 96 }],
    neverWatched: [['The Prestige', 2006, 16], ['Moon', 2009, 8], ['Sunshine', 2007, 12], ['Ad Astra', 2019, 15], ['Gravity', 2013, 17]].map(([title, year, gb], i) => ({ id: `jf-${i}`, title, year, kind: 'movie', library: 'Movies', addedAt: Date.now() - (400 + i * 90) * DAY, sizeBytes: Math.round((gb as number) * 1e9) })),
    duplicates: [], totalBytes: Math.round(7.4 * TiB),
  }) },
]
