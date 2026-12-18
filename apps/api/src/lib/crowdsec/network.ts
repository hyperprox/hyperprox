// =============================================================================
//  HyperProx — CrowdSec "Protect your network": the pieces that decide and the scripts that act
//
//  One central CrowdSec (a small container named "crowdsec") runs the engine and the Local API. Website installs and
//  the reverse proxy report to it as agents. The proxy gets the nftables firewall bouncer, which drops banned
//  addresses on ports 80 and 443 only, and never an address in the allow-list (the admin's own address, the cluster's
//  private ranges, HyperProx, any host the admin ticks). Optionally the router gets an address list kept in step
//  with CrowdSec's bans, and one raw drop rule on its internet link.
//
//  Everything here is pure: the allow-list, the router sync, the plans and the fixed scripts. network-service.ts runs
//  them. Every value that reaches a script is checked here first, and quoted again in the script.
// =============================================================================

import { BlockList, isIPv4 } from 'node:net'
import { shq } from '../shell'
import { goSeconds, type LapiClient } from './service'
import { ALLOW_RANGES, COLLECTIONS, LAPI_PORT, MACHINE_STEPS, isPrivateV4 } from './install'
import type { PackageManager } from './pkg'
import type { ChangePlan } from '../mikrotik-change/types'

export const CENTRAL_HOSTNAME = 'crowdsec'
export const CENTRAL_SIZE = { cores: 1, memoryMb: 1024, swapMb: 512, diskGb: 8 } as const
export const NETWORK_ALLOWLIST = 'hyperprox-network'
export const PROXY_MACHINE = 'hyperprox-proxy'
export const PROXY_BOUNCER = 'hyperprox-proxy-firewall'
export const WEB_PORTS = [80, 443] as const
export const BLOCK_LIST = 'crowdsec-block'
export const ROUTER_COMMENT = 'hyperprox-crowdsec'
export const REVERT_SCHEDULER = 'hyperprox-crowdsec-revert'
export const CONFIRM_SECONDS = 120
/** The router's list is kept to this many entries, local bans first: a home router is not a 20,000-row firewall. */
export const MAX_ROUTER_ENTRIES = 2000
/** RFC 1918: the first three of the website install's never-block ranges. */
export const PRIVATE_RANGES = ALLOW_RANGES.slice(0, 3)
export const CENTRAL_MARK = '/etc/hyperprox-crowdsec-central'
export const PROXY_NFT = '/etc/nftables-hyperprox-crowdsec.nft'
export const BOUNCER_PKG = 'crowdsec-firewall-bouncer-nftables'
export const BOUNCER_CONF = '/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.yaml'

// ── allow-list ───────────────────────────────────────────────────────────────

export type AllowWhy = 'you' | 'lan' | 'tailscale' | 'hyperprox' | 'ticked' | 'loopback'
/** Tailscale's address range (CGNAT). In the allow-list whenever Tailscale is in use. */
export const TAILSCALE_RANGE = '100.64.0.0/10'
export interface AllowEntry { address: string; why: AllowWhy }

const CIDR = /^(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2}))?$/

/** An IPv4 address or IPv4 range, normalised ("10.0.0.5" or "10.0.0.0/24"); null when it is neither. */
export function normalizeRange(v: unknown): string | null {
  const m = CIDR.exec(String(v ?? '').trim())
  if (!m || !isIPv4(m[1])) return null
  if (m[2] === undefined || m[2] === '32') return m[1]
  const bits = Number(m[2])
  if (bits < 8 || bits > 32) return null
  const n = m[1].split('.').reduce((a, o) => a * 256 + Number(o), 0)
  const net = bits === 0 ? 0 : Math.floor(n / 2 ** (32 - bits)) * 2 ** (32 - bits)
  return `${[24, 16, 8, 0].map(s => Math.floor(net / 2 ** s) % 256).join('.')}/${bits}`
}

const inRange = (ip: string, range: string) => {
  const b = new BlockList(); const [a, bits] = range.split('/')
  if (bits) b.addSubnet(a, Number(bits), 'ipv4'); else b.addAddress(a, 'ipv4')
  return b.check(ip, 'ipv4')
}

/** The RFC 1918 blocks the cluster's own addresses sit in: the home network that must never be blocked. */
export function lanRangesOf(addresses: string[]): string[] {
  const found = PRIVATE_RANGES.filter(r => addresses.some(a => isIPv4(a) && inRange(a, r)))
  return found.length ? [...found] : [...PRIVATE_RANGES]
}

/**
 * The allow-list shown before anything is enabled, and applied on the central CrowdSec and on the proxy's firewall.
 * The admin's own address (when it is a public one: a private one is already in the LAN ranges), the cluster's
 * private ranges, HyperProx, loopback, and any address or range the admin ticked. A ticked range wider than /8, or
 * anything that is not IPv4, is refused in words.
 */
export function buildAllowList(i: { requester: string | null; clusterAddresses: string[]; hyperprox: string | null; ticked?: unknown; tailscale?: boolean }): { entries: AllowEntry[]; problems: string[] } {
  const out: AllowEntry[] = []; const problems: string[] = []
  const add = (address: string, why: AllowWhy) => { if (!out.some(e => e.address === address)) out.push({ address, why }) }
  const req = i.requester && isIPv4(i.requester.replace(/^::ffff:/, '')) ? i.requester.replace(/^::ffff:/, '') : null
  if (req) add(req, 'you')
  else problems.push('HyperProx could not read your own address (IPv6 or a proxy in between), so it is not in the allow-list by itself. Tick it below if you reach this page from outside your network.')
  for (const r of lanRangesOf(i.clusterAddresses)) add(r, 'lan')
  if (i.tailscale || i.clusterAddresses.some(isTailscale)) add(TAILSCALE_RANGE, 'tailscale')
  if (i.hyperprox && isIPv4(i.hyperprox)) add(i.hyperprox, 'hyperprox')
  add('127.0.0.1', 'loopback')
  const ticked = Array.isArray(i.ticked) ? i.ticked.slice(0, 50) : []
  for (const t of ticked) {
    const r = normalizeRange(t)
    if (!r) { problems.push(`"${String(t).slice(0, 40)}" is not an IPv4 address or range, so it was left out.`); continue }
    add(r, 'ticked')
  }
  return { entries: out, problems }
}

export const isTailscale = (ip: string) => isIPv4(ip) && inRange(ip, TAILSCALE_RANGE)

/**
 * The order HyperProx tries a container's addresses in to reach its Local API: the LAN (private) ones, then
 * Tailscale's, then any other. Loopback and link-local are never tried.
 */
export function orderAddresses(addrs: string[]): string[] {
  const all = [...new Set(addrs.map(a => a.trim()).filter(a => isIPv4(a) && !a.startsWith('127.') && !a.startsWith('169.254.')))]
  const rank = (a: string) => isTailscale(a) ? 1 : isPrivateV4(a) ? 0 : 2
  return all.map((a, i) => ({ a, i })).sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i).map(x => x.a)
}

export function isAllowed(ip: string, allow: Array<AllowEntry | string>): boolean {
  if (!isIPv4(ip)) return false
  return allow.some(e => inRange(ip, typeof e === 'string' ? (normalizeRange(e) ?? '255.255.255.255') : e.address))
}

// ── decisions and the router's list ──────────────────────────────────────────

export interface Ban { ip: string; remainingSec: number; origin: string }

/** The active bans the central CrowdSec holds: its own engine's and the admin's (not the community list's). */
export async function activeBans(c: LapiClient): Promise<Ban[]> {
  const [own, manual] = await Promise.all([
    c.get('/v1/alerts?origin=crowdsec&has_active_decision=true&limit=1000', 30_000, 32 * 1024 * 1024),
    c.get('/v1/alerts?origin=cscli&has_active_decision=true&limit=500', 30_000),
  ])
  return bansFromAlerts([...(Array.isArray(own) ? own : []), ...(Array.isArray(manual) ? manual : [])])
}

export function bansFromAlerts(alerts: any[]): Ban[] {
  const best = new Map<string, Ban>()
  for (const a of alerts) for (const d of Array.isArray(a?.decisions) ? a.decisions : []) {
    if (String(d?.type ?? '').toLowerCase() !== 'ban' || String(d?.scope ?? '').toLowerCase() !== 'ip') continue
    const ip = String(d?.value ?? '')
    const left = goSeconds(d?.duration)
    if (!isIPv4(ip) || left === null || left <= 0) continue
    const prev = best.get(ip)
    if (!prev || prev.remainingSec < left) best.set(ip, { ip, remainingSec: Math.floor(left), origin: String(d?.origin ?? a?.source?.scope ?? 'crowdsec') })
  }
  return [...best.values()]
}

/** RouterOS duration for an address-list timeout: 1d2h3m4s. */
export function routerTimeout(sec: number): string {
  let s = Math.max(60, Math.floor(sec))
  const d = Math.floor(s / 86400); s -= d * 86400
  const h = Math.floor(s / 3600); s -= h * 3600
  const m = Math.floor(s / 60); s -= m * 60
  return `${d ? `${d}d` : ''}${h ? `${h}h` : ''}${m ? `${m}m` : ''}${s ? `${s}s` : ''}` || '1m'
}

export interface RouterListEntry { id: string; address: string; list: string; comment?: string; dynamic?: boolean }
export interface RouterSyncPlan { add: Array<{ address: string; timeout: string }>; remove: Array<{ id: string; address: string }>; filtered: number; capped: number }

/**
 * What to change on the router's crowdsec-block list: add every ban not there yet (with its time left as the
 * entry's timeout), remove HyperProx's own entries whose ban is gone. Never adds an allowed address (LAN, the admin,
 * HyperProx), and removes one that somehow got there. Entries someone else added to the list are left alone.
 */
export function routerSyncPlan(bans: Ban[], existing: RouterListEntry[], allow: Array<AllowEntry | string>, max = MAX_ROUTER_ENTRIES): RouterSyncPlan {
  let filtered = 0
  const wanted = bans.filter(b => {
    const ok = isIPv4(b.ip) && !isPrivateV4(b.ip) && !b.ip.startsWith('127.') && !isAllowed(b.ip, allow) && b.remainingSec >= 60
    if (!ok) filtered++
    return ok
  }).sort((a, b) => b.remainingSec - a.remainingSec)
  const capped = Math.max(0, wanted.length - max)
  const keep = new Map(wanted.slice(0, max).map(b => [b.ip, b]))
  const ours = existing.filter(e => e.list === BLOCK_LIST && e.comment === ROUTER_COMMENT)
  const present = new Set(existing.filter(e => e.list === BLOCK_LIST).map(e => e.address.replace(/\/32$/, '')))
  const remove = ours.filter(e => !keep.has(e.address.replace(/\/32$/, ''))).map(e => ({ id: e.id, address: e.address }))
  const add = [...keep.values()].filter(b => !present.has(b.ip)).map(b => ({ address: b.ip, timeout: routerTimeout(b.remainingSec) }))
  return { add, remove, filtered, capped }
}

/** The script the router runs by itself after two minutes unless HyperProx is told to keep the change. */
export const REVERT_ON_EVENT = `/ip firewall raw remove [find comment="${ROUTER_COMMENT}"]; /ip firewall address-list remove [find list="${BLOCK_LIST}" comment="${ROUTER_COMMENT}"]; /system scheduler remove [find name="${REVERT_SCHEDULER}"]`

const IFACE = /^[A-Za-z0-9][A-Za-z0-9 ._@:+-]{0,62}$/
const ruleStep = (wan: string) => ({
  words: `Drop everything from addresses on the ${BLOCK_LIST} list that arrives on ${wan}, before the router does anything else with it.`,
  forward: { kind: 'add' as const, path: '/ip/firewall/raw', top: true, props: { chain: 'prerouting', action: 'drop', 'src-address-list': BLOCK_LIST, 'in-interface': wan, comment: ROUTER_COMMENT } },
  inverse: [{ kind: 'remove' as const, path: '/ip/firewall/raw', where: { comment: ROUTER_COMMENT, 'in-interface': wan } }],
})
const schedulerProps = { name: REVERT_SCHEDULER, interval: `${CONFIRM_SECONDS / 60}m`, 'on-event': REVERT_ON_EVENT, policy: 'read,write,policy,test', comment: ROUTER_COMMENT }

/** "Block at the router too": the raw drop rule on each internet link, plus the router's own two-minute undo. */
export function routerEnablePlan(wan: string[]): ChangePlan {
  const links = wan.filter(w => IFACE.test(w))
  if (!links.length) throw new Error('HyperProx could not tell which of the router\'s links faces the internet, so it adds no rule.')
  return {
    title: 'Block CrowdSec\'s attackers at the router', kind: 'crowdsec.router', checkWan: true, needsTick: null,
    warnings: [`The router takes the rule out again by itself after ${CONFIRM_SECONDS / 60} minutes unless you press "Keep it".`],
    steps: [...links.map(ruleStep), {
      words: `Arm the router's own undo: in ${CONFIRM_SECONDS / 60} minutes it removes the rule and the list unless you keep them.`,
      forward: { kind: 'add', path: '/system/scheduler', props: schedulerProps },
      inverse: [{ kind: 'remove', path: '/system/scheduler', where: { name: REVERT_SCHEDULER } }],
    }],
  }
}

/** "Keep it": the undo timer is taken off the router, so the rule stays. */
export function routerConfirmPlan(): ChangePlan {
  return {
    title: 'Keep the CrowdSec rule on the router', kind: 'crowdsec.router.keep', checkWan: false, needsTick: null, warnings: [],
    steps: [{ words: 'Take the two-minute undo off the router, so the drop rule stays.', forward: { kind: 'remove', path: '/system/scheduler', where: { name: REVERT_SCHEDULER } }, inverse: [{ kind: 'add', path: '/system/scheduler', props: schedulerProps }] }],
  }
}

/** Turning router blocking off: the drop rule(s) and any undo timer. The list's entries are removed beside it. */
export function routerOffPlan(wan: string[]): ChangePlan {
  return {
    title: 'Stop blocking CrowdSec\'s attackers at the router', kind: 'crowdsec.router.off', checkWan: false, needsTick: null, warnings: [],
    steps: [
      { words: 'Remove the CrowdSec drop rule.', forward: { kind: 'remove', path: '/ip/firewall/raw', where: { comment: ROUTER_COMMENT } }, inverse: wan.filter(w => IFACE.test(w)).map(w => ruleStep(w).forward) },
      { words: 'Remove the undo timer, if it is still there.', forward: { kind: 'remove', path: '/system/scheduler', where: { name: REVERT_SCHEDULER } }, inverse: [] },
    ],
  }
}

// ── scripts ──────────────────────────────────────────────────────────────────

const v4 = (ip: string) => { if (!isIPv4(ip)) throw new Error('Refused: an address in the plan is not an IPv4 address.'); return ip }
const ranges = (list: Array<AllowEntry | string>) => list.map(e => {
  const r = normalizeRange(typeof e === 'string' ? e : e.address)
  if (!r) throw new Error('Refused: an allow-list entry is not an IPv4 address or range.')
  return r
})
const SECRET = /^[A-Za-z0-9._~+=-]{16,200}$/
const NAME = /^[a-z0-9][a-z0-9-]{2,40}$/
const secret = (s: string) => { if (!SECRET.test(s)) throw new Error('Refused: a generated secret has an unexpected form.'); return s }
const name = (s: string) => { if (!NAME.test(s)) throw new Error('Refused: a login name has an unexpected form.'); return s }

const HEAD = [
  'set -u', 'umask 022', 'export LC_ALL=C DEBIAN_FRONTEND=noninteractive',
  'BK=/root/crowdsec-backup-$(date +%Y%m%d%H%M%S)', 'mkdir -p "$BK" || { echo "CSX1 failed backup"; exit 3; }', 'LOG="$BK/install.log"',
  'step() { echo "CSX1 step $1"; }',
]
const failWith = (restore: string[]) => [
  'restore() {', ...restore.map(l => `  ${l}`), '  :', '}',
  'fail() { echo "CSX1 failed $1"; [ -s "$LOG" ] && tail -n 4 "$LOG" | tr -cd "\\040-\\176\\n" | cut -c1-200 | sed "s/^/CSX1 detail /"; restore; echo "CSX1 backup $BK"; exit 3; }',
]
/**
 * CrowdSec's own allowlist made exactly the given entries: new ones added, and ones a previous run added that are no
 * longer in the list (an admin address from last time, an untick) removed. Found live: adding only meant every
 * address an admin ever installed from stayed never-blocked for good.
 */
const allowlistLines = (entries: string[]) => [
  `cscli allowlists create ${NETWORK_ALLOWLIST} -d "Never blocked (HyperProx)" >>"$LOG" 2>&1 || true`,
  `cscli allowlists add ${NETWORK_ALLOWLIST} ${entries.map(shq).join(' ')} -d "never block" >>"$LOG" 2>&1 || true`,
  `for v in $(cscli allowlists inspect ${NETWORK_ALLOWLIST} -o json 2>/dev/null | grep -o '"value": *"[0-9./]*"' | cut -d'"' -f4); do`,
  `  case " ${entries.join(' ')} " in *" $v "*) ;; *) cscli allowlists remove ${NETWORK_ALLOWLIST} "$v" >>"$LOG" 2>&1 || fail "allowlist" ;; esac`,
  'done',
  `cscli allowlists inspect ${NETWORK_ALLOWLIST} >/dev/null 2>&1 || fail "allowlist"`,
]

/** Look inside the central container (or a proxy): system, package manager, CrowdSec, our marks, NPM's log folder. */
export function lookScript(): string {
  return [
    'set -u', 'export LC_ALL=C',
    '. /etc/os-release 2>/dev/null; echo "CSX1 os ${ID:-unknown} ${VERSION_ID:-0}"',
    'if command -v apt-get >/dev/null 2>&1; then echo "CSX1 pm apt"; elif command -v dnf >/dev/null 2>&1; then echo "CSX1 pm dnf"; fi',
    'if command -v cscli >/dev/null 2>&1; then echo "CSX1 crowdsec yes"; fi',
    `[ -f ${CENTRAL_MARK} ] && echo "CSX1 central yes"`,
    `[ -f ${PROXY_NFT} ] && echo "CSX1 proxyfw yes"`,
    'systemctl is-active --quiet crowdsec 2>/dev/null && echo "CSX1 active yes"',
    'for d in /data/logs /opt/*/data/logs /root/*/data/logs /srv/*/data/logs /var/lib/docker/volumes/*/_data/logs; do ls "$d"/proxy-host-*_access.log >/dev/null 2>&1 && { echo "CSX1 npmlogs $d"; break; }; done',
    '[ -f /var/log/nginx/access.log ] && echo "CSX1 nginxlogs yes"',
    'command -v nft >/dev/null 2>&1 && echo "CSX1 nft yes"',
    'for a in $(hostname -I 2>/dev/null </dev/null); do echo "CSX1 addr $a"; done',
    'echo "CSX1 end"',
  ].join('\n')
}

export interface Look { addresses: string[]; os: string; pm: 'apt' | 'dnf' | null; crowdsec: boolean; central: boolean; proxyFirewall: boolean; active: boolean; npmLogs: string | null; nginxLogs: boolean; nft: boolean }
export function parseLook(out: string): Look {
  if (!/^CSX1 end$/m.test(out)) throw new Error('The look inside the container did not finish.')
  const has = (k: string) => new RegExp(`^CSX1 ${k} yes$`, 'm').test(out)
  const npm = /^CSX1 npmlogs (\/[A-Za-z0-9._\/-]{1,200})$/m.exec(out)
  const pm = /^CSX1 pm (apt|dnf)$/m.exec(out)
  const addresses = [...out.matchAll(/^CSX1 addr (\d{1,3}(?:\.\d{1,3}){3})$/gm)].map(m => m[1]).filter(a => isIPv4(a)).slice(0, 16)
  return { addresses, os: /^CSX1 os ([a-z0-9._-]{1,30}) /m.exec(out)?.[1] ?? 'unknown', pm: pm ? pm[1] as 'apt' | 'dnf' : null, crowdsec: has('crowdsec'), central: has('central'), proxyFirewall: has('proxyfw'), active: has('active'), npmLogs: npm ? npm[1] : null, nginxLogs: has('nginxlogs'), nft: has('nft') }
}

/**
 * The central CrowdSec: the engine and the Local API, open on port 8080 to the cluster's private ranges only, with
 * the network allow-list and a login for HyperProx. Safe to run again: a container already set up by HyperProx only
 * gets its allow-list refreshed and HyperProx's login made again.
 */
export function centralScript(p: { lanRanges: string[]; allow: Array<AllowEntry | string>; pm: PackageManager; tailscale?: boolean }): string {
  const lan = [...ranges(p.lanRanges), ...(p.tailscale ? [TAILSCALE_RANGE] : [])], allow = ranges(p.allow)
  const nft = '/etc/nftables-crowdsec-lapi.nft'
  return [...HEAD, ...failWith([`[ -f ${CENTRAL_MARK} ] || nft delete table inet crowdsec_lapi >/dev/null 2>&1`]),
    `if [ -f ${CENTRAL_MARK} ] && systemctl is-active --quiet crowdsec; then`,
    '  echo "CSX1 reuse"',
    'else',
    '  step repository', ...p.pm.repository().map(l => `  ${l}`),
    '  step engine', ...p.pm.install(['crowdsec', 'nftables'], 'install crowdsec').map(l => `  ${l}`),
    `  cscli collections install crowdsecurity/linux ${COLLECTIONS.join(' ')} >>"$LOG" 2>&1 || fail "collections"`,
    '  step localapi',
    // The firewall rule first: the Local API is never open beyond the cluster's own ranges, even for a moment.
    `  printf 'table inet crowdsec_lapi {\\n  chain input {\\n    type filter hook input priority 0; policy accept;\\n    tcp dport ${LAPI_PORT} ip saddr { 127.0.0.1, ${lan.join(', ')} } accept\\n    tcp dport ${LAPI_PORT} drop\\n  }\\n}\\n' > ${nft}`,
    `  nft delete table inet crowdsec_lapi >/dev/null 2>&1; nft -f ${nft} || fail "firewall rule"`,
    '  [ -f /etc/nftables.conf ] || printf "#!/usr/sbin/nft -f\\nflush ruleset\\n" > /etc/nftables.conf',
    `  grep -q "nftables-crowdsec-lapi" /etc/nftables.conf || echo 'include "${nft}"' >> /etc/nftables.conf`,
    '  systemctl enable nftables >/dev/null 2>&1',
    `  printf 'api:\\n  server:\\n    listen_uri: 0.0.0.0:${LAPI_PORT}\\n' > /etc/crowdsec/config.yaml.local`,
    '  systemctl enable crowdsec >/dev/null 2>&1; systemctl restart crowdsec >/dev/null 2>&1 || fail "start crowdsec"',
    '  sleep 8; systemctl is-active --quiet crowdsec || fail "crowdsec is not running"',
    `  date -u +%FT%TZ > ${CENTRAL_MARK}`,
    'fi',
    // CrowdSec's default Local API is 127.0.0.1 only, which nothing else can reach: refuse to go on like that.
    `ss -ltnH "sport = :${LAPI_PORT}" 2>/dev/null | grep -v "127.0.0.1:${LAPI_PORT}" | grep -q ":${LAPI_PORT}" || fail "local api listens on loopback only"`,
    'step allowlist', ...allowlistLines(allow),
    'step machine', ...MACHINE_STEPS,
    'echo "CSX1 ok"',
  ].join('\n')
}

/**
 * Bind the central Local API to the address HyperProx reached it on (and its port), then show it listens there.
 * The container's own engine and cscli sign in through local_api_credentials.yaml, which says 127.0.0.1: once the
 * Local API no longer listens there, the engine cannot start (found live), so that url moves to the same address.
 * When the restart fails, both files are put back and CrowdSec started as it was.
 */
export function centralBindScript(address: string): string {
  const a = v4(address)
  const local = '/etc/crowdsec/config.yaml.local', creds = '/etc/crowdsec/local_api_credentials.yaml'
  return ['set -u', 'umask 022', 'export LC_ALL=C', 'BK=$(mktemp -d /root/.hyperprox-bind.XXXXXX) || { echo "CSX1 failed backup"; exit 3; }',
    `undo() { [ -f "$BK/local" ] && cp -p "$BK/local" ${local}; [ -f "$BK/creds" ] && cp -p "$BK/creds" ${creds}; systemctl restart crowdsec >/dev/null 2>&1; rm -rf "$BK"; }`,
    'fail() { echo "CSX1 failed $1"; undo; exit 3; }',
    'changed=0',
    `if ! grep -qx "    listen_uri: ${a}:${LAPI_PORT}" ${local} 2>/dev/null; then`,
    `  [ -f ${local} ] && cp -p ${local} "$BK/local"`,
    `  printf 'api:\\n  server:\\n    listen_uri: ${a}:${LAPI_PORT}\\n' > ${local}; changed=1`,
    'fi',
    `if ! grep -qx "url: http://${a}:${LAPI_PORT}/\\?" ${creds} 2>/dev/null; then`,
    `  cp -p ${creds} "$BK/creds" || fail "engine login file"`,
    `  sed -i 's|^url: .*|url: http://${a}:${LAPI_PORT}/|' ${creds} || fail "engine login file"; changed=1`,
    'fi',
    '[ "$changed" = 1 ] && { systemctl restart crowdsec >/dev/null 2>&1 || fail "restart crowdsec"; }',
    `for i in 1 2 3 4 5 6; do ss -ltnH "sport = :${LAPI_PORT}" 2>/dev/null | grep -q "${a}:${LAPI_PORT}" && break; sleep 3; done`,
    `ss -ltnH "sport = :${LAPI_PORT}" 2>/dev/null | grep -q "${a}:${LAPI_PORT}" || fail "local api is not listening on ${a}:${LAPI_PORT}"`,
    'cscli lapi status >/dev/null 2>&1 || fail "the engine cannot reach its own local api"',
    'rm -rf "$BK"',
    'echo "CSX1 bound"', 'echo "CSX1 ok"'].join('\n')
}

/** On the central CrowdSec: the bouncer's last pull, from cscli's own list ("CSX1 lastpull <time>" or "none"). */
export function bouncerPulledScript(bouncer: string): string {
  const b = name(bouncer)
  return ['set -u', 'export LC_ALL=C',
    `lp=$(cscli bouncers list -o json 2>/dev/null | tr -d '\n ' | grep -o '{[^{}]*"name":"${b}"[^{}]*}' | grep -o '"last_pull":"[^"]*"' | head -n1 | cut -d'"' -f4)`,
    'echo "CSX1 lastpull ${lp:-none}"'].join('\n')
}
/** True once cscli shows the bouncer has pulled decisions at least once (a real time, not empty or year 1). */
export function parsePulled(out: string): boolean {
  const m = /^CSX1 lastpull (\S{1,64})$/m.exec(out)
  return !!m && m[1] !== 'none' && !m[1].startsWith('0001-') && /^\d{4}-\d{2}-\d{2}T/.test(m[1])
}

/** On the central CrowdSec: a login for one agent (its password made by HyperProx), and optionally a bouncer key. */
export function centralEnrolScript(p: { machine: string; password: string; bouncer?: { name: string; key: string } }): string {
  const m = name(p.machine), pw = secret(p.password)
  return ['set -u', 'export LC_ALL=C', 'fail() { echo "CSX1 failed $1"; exit 3; }',
    `cscli machines delete ${m} >/dev/null 2>&1`,
    `cscli machines add ${m} --password ${shq(pw)} -f /dev/null --force >/dev/null 2>&1 || fail "agent login"`,
    ...(p.bouncer ? [`cscli bouncers delete ${name(p.bouncer.name)} >/dev/null 2>&1`, `cscli bouncers add ${name(p.bouncer.name)} --key ${shq(secret(p.bouncer.key))} >/dev/null 2>&1 || fail "bouncer key"`] : []),
    'echo "CSX1 ok"'].join('\n')
}

/** On the central CrowdSec: remove the given agent logins and bouncer keys (turning off). Already gone is fine. */
export function centralForgetScript(p: { machines: string[]; bouncers: string[] }): string {
  return ['set -u', 'export LC_ALL=C', ...p.machines.map(m => `cscli machines delete ${name(m)} >/dev/null 2>&1`), ...p.bouncers.map(b => `cscli bouncers delete ${name(b)} >/dev/null 2>&1`), 'echo "CSX1 ok"'].join('\n')
}

const credsFile = (central: string, machine: string, password: string) =>
  `printf 'url: http://${v4(central)}:${LAPI_PORT}/\\nlogin: ${name(machine)}\\npassword: %s\\n' ${shq(secret(password))} > /etc/crowdsec/local_api_credentials.yaml && chmod 600 /etc/crowdsec/local_api_credentials.yaml`

/**
 * A website HyperProx protected earlier reports to the central CrowdSec from now on: its engine sends to the central
 * Local API (its own is turned off), and its nginx bouncer asks the central one. Every file is backed up first and put
 * back when a step fails.
 */
export function websiteJoinScript(p: { central: string; machine: string; password: string; bouncerKey: string }): string {
  const nb = '/etc/crowdsec/bouncers/crowdsec-nginx-bouncer.conf'
  return [...HEAD, ...failWith([
    'cp -p "$BK/local_api_credentials.yaml" /etc/crowdsec/local_api_credentials.yaml 2>/dev/null',
    `[ -f "$BK/crowdsec-nginx-bouncer.conf" ] && cp -p "$BK/crowdsec-nginx-bouncer.conf" ${nb}`,
    'if [ -f "$BK/config.yaml.local" ]; then cp -p "$BK/config.yaml.local" /etc/crowdsec/config.yaml.local; else rm -f /etc/crowdsec/config.yaml.local; fi',
    'systemctl restart crowdsec >/dev/null 2>&1; nginx -t >/dev/null 2>&1 && systemctl reload nginx >/dev/null 2>&1',
  ]),
    'step backup',
    'cp -p /etc/crowdsec/local_api_credentials.yaml "$BK/" 2>/dev/null', `[ -f ${nb} ] && cp -p ${nb} "$BK/"`, '[ -f /etc/crowdsec/config.yaml.local ] && cp -p /etc/crowdsec/config.yaml.local "$BK/"',
    'step join', credsFile(p.central, p.machine, p.password),
    "printf 'api:\\n  server:\\n    enable: false\\n' > /etc/crowdsec/config.yaml.local",
    `[ -f ${nb} ] && sed -i 's|^API_URL=.*|API_URL=http://${v4(p.central)}:${LAPI_PORT}|; s|^API_KEY=.*|API_KEY=${secret(p.bouncerKey)}|' ${nb}`,
    'systemctl restart crowdsec >/dev/null 2>&1 || fail "restart crowdsec"', 'sleep 5',
    'cscli lapi status >>"$LOG" 2>&1 || fail "central local api"',
    'nginx -t >/dev/null 2>&1 || fail "nginx test"', 'systemctl reload nginx >/dev/null 2>&1 || fail "nginx reload"',
    'echo "CSX1 backup $BK"', 'echo "CSX1 ok"'].join('\n')
}

/** The nftables table on the proxy: allow-list first, then drop banned addresses on 80 and 443 only. */
export function proxyNftRules(allow: Array<AllowEntry | string>): string {
  const a = ranges(allow)
  return [
    'table ip crowdsec {}', 'delete table ip crowdsec', 'table ip crowdsec {',
    '  set crowdsec-blacklists { type ipv4_addr; flags timeout; }',
    `  set hyperprox-allow { type ipv4_addr; flags interval; auto-merge; elements = { ${a.join(', ')} } }`,
    // prerouting, before Docker's DNAT: a proxy published from a container is covered as well as one on the host.
    '  chain hyperprox-web {', '    type filter hook prerouting priority -150; policy accept;',
    '    ip saddr @hyperprox-allow accept', `    tcp dport { ${WEB_PORTS.join(', ')} } ip saddr @crowdsec-blacklists drop`, '  }', '}', '',
  ].join('\n')
}

/**
 * The proxy: a CrowdSec agent reading the proxy's access logs and reporting to the central Local API, and the
 * nftables firewall bouncer in set-only mode feeding the table above. Re-running replaces the table and the bouncer's
 * settings; it does not add a second of anything.
 */
export function proxyInstallScript(p: { central: string; machine: string; password: string; bouncerKey: string; logs: { kind: 'npm'; dir: string } | { kind: 'nginx' }; allow: Array<AllowEntry | string>; pm: PackageManager }): string {
  if (p.logs.kind === 'npm' && !/^\/[A-Za-z0-9._\/-]{1,200}$/.test(p.logs.dir)) throw new Error('Refused: the log folder has an unexpected form.')
  const acquis = p.logs.kind === 'npm'
    ? `printf 'filenames:\\n  - ${p.logs.dir}/proxy-host-*_access.log\\n  - ${p.logs.dir}/proxy-host-*_error.log\\nlabels:\\n  type: nginx-proxy-manager\\nsource: file\\n' > /etc/crowdsec/acquis.d/hyperprox-proxy.yaml`
    : "printf 'filenames:\\n  - /var/log/nginx/access.log\\n  - /var/log/nginx/error.log\\nlabels:\\n  type: nginx\\nsource: file\\n' > /etc/crowdsec/acquis.d/hyperprox-proxy.yaml"
  const collection = p.logs.kind === 'npm' ? 'crowdsecurity/nginx-proxy-manager' : 'crowdsecurity/nginx'
  const conf = [
    'mode: nftables', 'update_frequency: 10s', 'log_mode: file', 'log_dir: /var/log/', 'log_level: info',
    `api_url: http://${v4(p.central)}:${LAPI_PORT}/`, `api_key: ${secret(p.bouncerKey)}`, 'disable_ipv6: true', 'deny_action: DROP', 'deny_log: false',
    'supported_decisions_types:', '  - ban', 'blacklists_ipv4: crowdsec-blacklists',
    'nftables:', '  ipv4:', '    enabled: true', '    set-only: true', '    table: crowdsec', '    chain: crowdsec-chain', '  ipv6:', '    enabled: false',
  ].join('\\n')
  return [...HEAD, ...failWith([
    'systemctl stop crowdsec-firewall-bouncer >/dev/null 2>&1', 'nft delete table ip crowdsec >/dev/null 2>&1', 'nft delete table ip6 crowdsec >/dev/null 2>&1',
    `rm -f ${PROXY_NFT}`, `[ -f /etc/nftables.conf ] && sed -i '\\|nftables-hyperprox-crowdsec|d' /etc/nftables.conf`,
    ...p.pm.purge([BOUNCER_PKG]),
  ]),
    '[ -f /etc/nftables.conf ] && cp -p /etc/nftables.conf "$BK/nftables.conf"',
    'step repository', ...p.pm.repository(),
    'step agent', ...p.pm.install(['crowdsec', 'nftables'], 'install crowdsec'),
    `cscli collections install ${collection} crowdsecurity/base-http-scenarios crowdsecurity/http-cve >>"$LOG" 2>&1 || fail "collections"`,
    'rm -f /etc/crowdsec/acquis.d/setup.*.yaml', acquis,
    "printf 'api:\\n  server:\\n    enable: false\\n' > /etc/crowdsec/config.yaml.local",
    credsFile(p.central, p.machine, p.password),
    'systemctl enable crowdsec >/dev/null 2>&1; systemctl restart crowdsec >/dev/null 2>&1 || fail "start agent"', 'sleep 5',
    'cscli lapi status >>"$LOG" 2>&1 || fail "central local api"',
    'step firewall',
    // Our table (with the allow-list) exists before the bouncer runs, so it only ever fills our set.
    `cat > ${PROXY_NFT} <<'HPXNFT'\n${proxyNftRules(p.allow)}HPXNFT`,
    `nft -f ${PROXY_NFT} || fail "firewall table"`,
    '[ -f /etc/nftables.conf ] || printf "#!/usr/sbin/nft -f\\n" > /etc/nftables.conf',
    `grep -q "nftables-hyperprox-crowdsec" /etc/nftables.conf || echo 'include "${PROXY_NFT}"' >> /etc/nftables.conf`,
    'systemctl enable nftables >/dev/null 2>&1',
    'step bouncer', ...p.pm.install([BOUNCER_PKG], 'install firewall bouncer'),
    'systemctl stop crowdsec-firewall-bouncer >/dev/null 2>&1',
    // The package may have made its own all-ports table on install: ours replaces it.
    'nft delete table ip6 crowdsec >/dev/null 2>&1', `nft -f ${PROXY_NFT} || fail "firewall table"`,
    `printf '${conf}\\n' > ${BOUNCER_CONF} && chmod 600 ${BOUNCER_CONF}`,
    // The key HyperProx registered on the central CrowdSec, never the package's placeholder.
    `grep -q '<API_KEY>' ${BOUNCER_CONF} && fail "bouncer key placeholder"`,
    `grep -qx 'api_key: ${secret(p.bouncerKey)}' ${BOUNCER_CONF} || fail "bouncer key not written"`,
    'systemctl enable crowdsec-firewall-bouncer >/dev/null 2>&1; systemctl restart crowdsec-firewall-bouncer >/dev/null 2>&1 || fail "start bouncer"',
    'sleep 5', 'systemctl is-active --quiet crowdsec-firewall-bouncer || fail "bouncer is not running"',
    'echo "CSX1 backup $BK"', 'echo "CSX1 ok"'].join('\n')
}

/** After enabling: the proxy still answers each site, the bouncer runs, the admin's address is allowed and not banned. */
export function proxySelfTestScript(p: { hosts: string[]; admin: string | null }): string {
  const hosts = p.hosts.filter(h => /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(h)).slice(0, 20)
  return ['set -u', 'export LC_ALL=C',
    'systemctl is-active --quiet crowdsec-firewall-bouncer && echo "CSX1 bouncer yes" || echo "CSX1 bouncer no"',
    'nft list chain ip crowdsec hyperprox-web >/dev/null 2>&1 && echo "CSX1 table yes" || echo "CSX1 table no"',
    ...(p.admin ? [
      `nft get element ip crowdsec crowdsec-blacklists '{ ${v4(p.admin)} }' >/dev/null 2>&1 && echo "CSX1 adminbanned yes" || echo "CSX1 adminbanned no"`,
      `nft get element ip crowdsec hyperprox-allow '{ ${v4(p.admin)} }' >/dev/null 2>&1 && echo "CSX1 adminallowed yes" || echo "CSX1 adminallowed no"`,
    ] : []),
    ...hosts.map(h => `c=$(curl -s -o /dev/null -m 8 -k -w '%{http_code}' --resolve ${h}:443:127.0.0.1 https://${h}/ 2>/dev/null); [ "$c" = 000 ] && c=$(curl -s -o /dev/null -m 8 -w '%{http_code}' -H 'Host: ${h}' http://127.0.0.1/ 2>/dev/null); echo "CSX1 site ${h} \${c:-000}"`),
    'echo "CSX1 end"'].join('\n')
}

export interface Check { name: string; ok: boolean; detail: string }
export function parseSelfTest(out: string, admin: string | null): { ok: boolean; checks: Check[] } {
  const checks: Check[] = []
  const yes = (k: string) => new RegExp(`^CSX1 ${k} yes$`, 'm').test(out)
  if (!/^CSX1 end$/m.test(out)) return { ok: false, checks: [{ name: 'self-test', ok: false, detail: 'The self-test did not finish.' }] }
  checks.push({ name: 'bouncer', ok: yes('bouncer'), detail: yes('bouncer') ? 'The firewall bouncer is running.' : 'The firewall bouncer is not running.' })
  checks.push({ name: 'rules', ok: yes('table'), detail: yes('table') ? 'The 80/443 drop rule and the allow-list are loaded.' : 'The firewall rules are not loaded.' })
  if (admin) {
    checks.push({ name: 'admin-not-blocked', ok: !yes('adminbanned'), detail: yes('adminbanned') ? `Your address ${admin} is on the block list.` : `Your address ${admin} is not blocked.` })
    checks.push({ name: 'admin-allowed', ok: yes('adminallowed'), detail: yes('adminallowed') ? `Your address ${admin} is in the allow-list.` : `Your address ${admin} is not in the allow-list.` })
  }
  for (const m of out.matchAll(/^CSX1 site (\S{1,253}) (\d{3})$/gm)) {
    const up = m[2] !== '000'
    checks.push({ name: `site:${m[1]}`, ok: up, detail: up ? `${m[1]} answers through the proxy (HTTP ${m[2]}).` : `${m[1]} does not answer through the proxy.` })
  }
  return { ok: checks.every(c => c.ok), checks }
}

/** Take the bouncer and its rules off the proxy (a failed self-test, or turning off). The agent's logs stay read. */
export function proxyRemoveScript(p: { pm: PackageManager; stopAgent: boolean }): string {
  return ['set -u', 'export LC_ALL=C DEBIAN_FRONTEND=noninteractive', 'LOG=/dev/null',
    'systemctl disable --now crowdsec-firewall-bouncer >/dev/null 2>&1',
    'nft delete table ip crowdsec >/dev/null 2>&1', 'nft delete table ip6 crowdsec >/dev/null 2>&1',
    `rm -f ${PROXY_NFT}`, `[ -f /etc/nftables.conf ] && sed -i '\\|nftables-hyperprox-crowdsec|d' /etc/nftables.conf`,
    ...p.pm.purge([BOUNCER_PKG]),
    ...(p.stopAgent ? ['systemctl disable --now crowdsec >/dev/null 2>&1'] : []),
    'nft list table ip crowdsec >/dev/null 2>&1 && echo "CSX1 left table" || echo "CSX1 removed"'].join('\n')
}
export const parseRemoved = (out: string) => /^CSX1 removed$/m.test(out)

export interface ScriptResult { ok: boolean; step: string | null; failed: string | null; detail: string[]; login: string | null; password: string | null; reused: boolean }
export function parseScript(out: string): ScriptResult {
  const r: ScriptResult = { ok: /^CSX1 ok$/m.test(out), step: null, failed: null, detail: [], login: null, password: null, reused: /^CSX1 reuse$/m.test(out) }
  for (const l of out.split('\n').map(x => x.replace(/\r$/, ''))) {
    let m: RegExpExecArray | null
    if ((m = /^CSX1 step ([a-z]{3,20})$/.exec(l))) r.step = m[1]
    else if ((m = /^CSX1 failed ([A-Za-z0-9 ._-]{1,60})$/.exec(l))) r.failed = m[1]
    else if ((m = /^CSX1 detail (.{1,200})$/.exec(l)) && r.detail.length < 4) r.detail.push(m[1].replace(/[^\x20-\x7e]/g, '').trim())
    else if ((m = /^CSX1 login ([A-Za-z0-9._-]{1,64})$/.exec(l))) r.login = m[1]
    else if ((m = /^CSX1 password ([A-Za-z0-9._~+=-]{8,200})$/.exec(l))) r.password = m[1]
  }
  if (r.failed) r.ok = false
  return r
}
