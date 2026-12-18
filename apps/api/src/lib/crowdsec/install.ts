// =============================================================================
//  HyperProx — CrowdSec: "Protect a website" (installing it inside one website container)
//
//  Optional, never forced, and off until an admin asks for one chosen website. Two fixed scripts run in that container
//  through the door the Sites feature already uses:
//
//    inspectScript (read-only)   what the container is: its system, whether nginx is there and answers `nginx -t`, how
//                                much memory it has, whether CrowdSec is already installed, and whether nginx already
//                                reads the visitor's real address from the proxy in front of it.
//    installScript               everything, in order, from CrowdSec's own package repository: the engine, the nginx,
//                                WordPress, HTTP-CVE and base HTTP collections plus virtual patching (appsec), reading
//                                only that website's nginx logs, one allow-list for private, Tailscale and loopback
//                                addresses, the nginx bouncer (so a block only ever affects this website), the Local API
//                                opened to HyperProx's address alone, and a machine login for HyperProx.
//
//  Nothing is changed on the proxy, the router or any other guest, and no firewall bouncer is installed. Every file
//  that is changed is copied to /root/crowdsec-backup-<time> first. The page asks for a container snapshot first.
//  Every value that reaches a script is an IPv4 address checked here, and the script quotes it again.
// =============================================================================

import { isIPv4 } from 'node:net'
import { shq } from '../shell'

export const LAPI_PORT = 8080
export const MACHINE = 'hyperprox'
export const ALLOWLIST = 'local-lan'
export const COLLECTIONS = ['crowdsecurity/nginx', 'crowdsecurity/wordpress', 'crowdsecurity/http-cve', 'crowdsecurity/base-http-scenarios', 'crowdsecurity/appsec-virtual-patching'] as const
/** Never blocked: the home network, Tailscale and loopback. */
export const ALLOW_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '127.0.0.1'] as const
export const MIN_MEMORY_MB = 1024

export function inspectScript(): string {
  return [
    'set -u',
    'export LC_ALL=C',
    '. /etc/os-release 2>/dev/null; echo "CSX1 os ${ID:-unknown} ${VERSION_ID:-0}"',
    'mem=0; while read -r k v _; do if [ "$k" = "MemTotal:" ]; then mem=$((v / 1024)); break; fi; done </proc/meminfo; echo "CSX1 mem $mem"',
    'if command -v nginx >/dev/null 2>&1; then echo "CSX1 nginx yes"; if nginx -T >/tmp/hyperprox-csx.$$ 2>&1; then echo "CSX1 nginxconfig ok"; else echo "CSX1 nginxconfig bad"; fi; else echo "CSX1 nginx no"; fi',
    // Who talks to nginx: the commonest client addresses in its access logs (the default one and any access_log nginx -T
    // names). Behind a reverse proxy that is the proxy, which is how the proxy's address is found when HyperProx's own
    // proxy list does not name it.
    'if [ -f /tmp/hyperprox-csx.$$ ]; then { echo /var/log/nginx/access.log; grep -E "^[[:space:]]*access_log[[:space:]]+/" /tmp/hyperprox-csx.$$ | sed -E "s/^[[:space:]]*access_log[[:space:]]+([^ ;]+).*/\\1/"; } | sort -u | head -n 6 | while read -r f; do [ -f "$f" ] && tail -n 500 "$f" 2>/dev/null; done | cut -d" " -f1 | grep -E "^[0-9]{1,3}(\\.[0-9]{1,3}){3}$" | sort | uniq -c | sort -rn | head -n 5 | sed -E "s/^[[:space:]]*([0-9]+)[[:space:]]+(.*)$/CSX1 peer \\1 \\2/"; fi',
    'if [ -f /tmp/hyperprox-csx.$$ ]; then grep -E "^[[:space:]]*set_real_ip_from[[:space:]]+[0-9.]+;" /tmp/hyperprox-csx.$$ | sed -E "s/^[[:space:]]*set_real_ip_from[[:space:]]+([0-9.]+);.*/CSX1 realip \\1/" | sort -u; grep -q -E "^[[:space:]]*real_ip_header[[:space:]]+X-Forwarded-For;" /tmp/hyperprox-csx.$$ && echo "CSX1 realipheader yes"; rm -f /tmp/hyperprox-csx.$$; fi',
    'if command -v cscli >/dev/null 2>&1 || dpkg -s crowdsec >/dev/null 2>&1; then echo "CSX1 crowdsec yes"; else echo "CSX1 crowdsec no"; fi',
    'if command -v apt-get >/dev/null 2>&1; then echo "CSX1 apt yes"; fi',
    '[ -f /etc/nftables-crowdsec-lapi.nft ] && echo "CSX1 ours yes"',
    'ip=""; for a in $(hostname -I 2>/dev/null </dev/null); do ip=$a; break; done',
    'if [ -z "$ip" ] && [ -r /proc/net/fib_trie ]; then ip=$(sed -n \'/32 host/{g;s/.*|-- //p};h\' /proc/net/fib_trie | grep -v "^127\\." | head -n1); fi',
    'echo "CSX1 ip $ip"',
    'for a in $(hostname -I 2>/dev/null </dev/null); do echo "CSX1 addr $a"; done',
    'echo "CSX1 end"',
  ].join('\n')
}

export interface Inspection {
  os: string; osVersion: string; memoryMb: number
  nginx: boolean; nginxConfigOk: boolean
  /** Addresses nginx already trusts to tell it the visitor's address (set_real_ip_from), and whether it reads X-Forwarded-For. */
  realIpFrom: string[]; realIpHeader: boolean
  crowdsec: boolean; apt: boolean; ip: string | null
  /** CrowdSec here was put there by HyperProx (its Local API rule is present), so a lost login can be re-made. */
  ours: boolean
  /** The commonest client addresses in nginx's access logs, busiest first (behind a proxy, the proxy). */
  peers: Array<{ ip: string; count: number }>
  /** Every address the container has (LAN, Tailscale...), for HyperProx to try in turn. */
  addresses: string[]
}

export function parseInspect(out: string, code = 0): Inspection {
  const r: Inspection = { os: 'unknown', osVersion: '0', memoryMb: 0, nginx: false, nginxConfigOk: false, realIpFrom: [], realIpHeader: false, crowdsec: false, apt: false, ip: null, ours: false, peers: [], addresses: [] }
  let ended = false
  for (const raw of out.split('\n')) {
    const l = raw.replace(/\r$/, '')
    let m: RegExpExecArray | null
    if (l === 'CSX1 end') { ended = true; break }
    if ((m = /^CSX1 os ([a-z0-9._-]{1,30}) ([0-9.]{1,10})$/.exec(l))) { r.os = m[1]; r.osVersion = m[2] }
    else if ((m = /^CSX1 mem (\d{1,9})$/.exec(l))) r.memoryMb = Number(m[1])
    else if (l === 'CSX1 nginx yes') r.nginx = true
    else if (l === 'CSX1 nginxconfig ok') r.nginxConfigOk = true
    else if ((m = /^CSX1 realip (\d{1,3}(?:\.\d{1,3}){3})$/.exec(l)) && isIPv4(m[1])) r.realIpFrom.push(m[1])
    else if (l === 'CSX1 realipheader yes') r.realIpHeader = true
    else if (l === 'CSX1 crowdsec yes') r.crowdsec = true
    else if (l === 'CSX1 apt yes') r.apt = true
    else if (l === 'CSX1 ours yes') r.ours = true
    else if ((m = /^CSX1 ip (\d{1,3}(?:\.\d{1,3}){3})$/.exec(l)) && isIPv4(m[1])) r.ip = m[1]
    else if ((m = /^CSX1 addr (\d{1,3}(?:\.\d{1,3}){3})$/.exec(l)) && isIPv4(m[1]) && r.addresses.length < 16) r.addresses.push(m[1])
    else if ((m = /^CSX1 peer (\d{1,9}) (\d{1,3}(?:\.\d{1,3}){3})$/.exec(l)) && isIPv4(m[2]) && r.peers.length < 5) r.peers.push({ ip: m[2], count: Number(m[1]) })
  }
  if (!ended) {
    const last = out.split('\n').map(x => x.replace(/\r$/, '').trim()).filter(Boolean).pop()
    // Nothing of ours came back and the command failed: that is the node, the transport or the push, not missing tools.
    if (code && !out.split('\n').some(x => x.startsWith('CSX1 '))) {
      const real = last ? last.replace(/[^\x20-\x7e]/g, '').slice(0, 160) : 'it gave no reason'
      throw new Error(`HyperProx could not run the look inside the container: ${real}`)
    }
    const why = !last ? 'The container printed nothing' : last.startsWith('CSX1 ') ? `The container stopped after "${last.slice(5, 40)}"` : `The container said: ${last.replace(/[^\x20-\x7e]/g, '').slice(0, 120)}`
    throw new Error(`The look inside the container did not finish. ${why}. HyperProx needs a POSIX shell, sed and grep there.`)
  }
  return r
}

export interface InstallPlan {
  /** Why it cannot go ahead, in words; absent when it can. */
  refusal?: string
  /** What the install will do, one sentence each, for the confirmation and the page. */
  steps: string[]
  /** The proxy address nginx will be told to trust, when it does not already trust one; null when it already does. */
  addRealIp: string | null
  /** The address allowed to reach CrowdSec's Local API. */
  hyperproxAddress: string
  /** HyperProx's Tailscale address, also allowed to reach it, when HyperProx has one. */
  tailscaleAddress?: string | null
  guestIp: string | null
  /** Every address the container has; HyperProx saves the first whose Local API answers it (LAN, then Tailscale). */
  addresses?: string[]
  /** True when CrowdSec is already here from an earlier HyperProx install: only HyperProx's login is made again. */
  reconnect: boolean
  /** Where the proxy address came from, when one is used: typed by the person, found in HyperProx's proxy list, or read from nginx's access log. */
  proxySource?: ProxySource
  /** Set with a refusal that only needs the proxy's address: the page asks for it rather than showing an error. */
  needsProxy?: boolean
}

export type ProxySource = 'given' | 'proxy-list' | 'access-log'
export interface ProxyHint { address: string; source: ProxySource; /** In words, for the page: where it was found. */ detail: string }

/**
 * The proxy in front of nginx, read from its access log: the commonest client address, when it is a private one and
 * not the container itself. A public address at the top means visitors reach nginx directly (or the log is someone
 * else's format), so nothing is guessed.
 */
export function proxyFromPeers(i: Pick<Inspection, 'peers' | 'ip'>): ProxyHint | null {
  const top = i.peers.find(p => !p.ip.startsWith('127.') && p.ip !== i.ip)
  if (!top || !isPrivateV4(top.ip)) return null
  return { address: top.ip, source: 'access-log', detail: `nginx's access log: most requests come from ${top.ip}` }
}

/** The private IPv4 ranges and Tailscale's 100.64/10: where a reverse proxy in a home lab lives. */
export function isPrivateV4(ip: string): boolean {
  if (!isIPv4(ip)) return false
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
}

export function planInstall(i: Inspection, input: { proxyAddress?: string | null; hyperproxAddress: string | null; /** HyperProx's own Tailscale address, when it has one. */ tailscaleAddress?: string | null; /** Found by HyperProx (its proxy list), used when none is typed. */ detectedProxy?: ProxyHint | null }): InstallPlan {
  const ts = isTailscaleAddress(input.tailscaleAddress) && input.tailscaleAddress !== input.hyperproxAddress ? input.tailscaleAddress : null
  const plan: InstallPlan = { steps: [], addRealIp: null, hyperproxAddress: input.hyperproxAddress ?? '', tailscaleAddress: ts, guestIp: i.ip, addresses: i.addresses ?? [], reconnect: false }
  const refuse = (refusal: string): InstallPlan => ({ ...plan, refusal, steps: [] })
  if (!input.hyperproxAddress || !isIPv4(input.hyperproxAddress)) return refuse('HyperProx could not work out its own address, so it cannot limit CrowdSec\'s Local API to it. Give HyperProx\'s address as the container sees it and try again.')
  if (i.os !== 'debian' && i.os !== 'ubuntu') return refuse(`This container runs ${i.os}. HyperProx installs CrowdSec on Debian and Ubuntu only.`)
  if (!i.apt) return refuse('apt is not available in this container.')
  if (i.crowdsec && i.ours) {
    if (!i.ip) return refuse('The container has no address HyperProx can reach it on.')
    return { ...plan, reconnect: true, steps: ['CrowdSec is already installed here by HyperProx. HyperProx\'s own login is deleted and made again, and goes straight into the vault.', 'Nothing else is changed: no package, no nginx file, no rule.'] }
  }
  if (i.crowdsec) return refuse('CrowdSec is already installed in this container. Connect the plug-in to it in the plug-in\'s settings instead.')
  if (!i.nginx) return refuse('nginx is not installed here. HyperProx protects nginx websites only; a LiteSpeed or CyberPanel site is left alone.')
  if (!i.nginxConfigOk) return refuse('nginx -T fails here, so its configuration cannot be changed safely. Fix nginx first.')
  if (i.memoryMb && i.memoryMb < MIN_MEMORY_MB) return refuse(`This container has ${i.memoryMb} MB of memory. CrowdSec needs about 200 MB on top of the website; give it at least ${MIN_MEMORY_MB} MB first.`)
  if (!i.ip) return refuse('The container has no address HyperProx can reach it on.')
  const trusted = i.realIpHeader && i.realIpFrom.length > 0
  if (!trusted) {
    // Typed by the person, else HyperProx's own proxy list, else nginx's access log; only when all three are empty is it asked for.
    const typed = input.proxyAddress && isIPv4(input.proxyAddress) ? { address: input.proxyAddress, source: 'given' as const } : null
    const hint = typed ?? (input.detectedProxy && isIPv4(input.detectedProxy.address) ? input.detectedProxy : null) ?? proxyFromPeers(i)
    if (!hint) return { ...refuse('nginx here does not yet read the visitor\'s real address from the proxy in front of it, and HyperProx could not find that proxy. Type the proxy\'s address and HyperProx adds the two lines that fix it.'), needsProxy: true }
    plan.addRealIp = hint.address
    plan.proxySource = hint.source
  }
  plan.steps = [
    'Add CrowdSec\'s package repository (its signing key is checked against a fixed fingerprint) and install the engine and the nginx bouncer.',
    `Install the collections ${COLLECTIONS.map(c => c.replace('crowdsecurity/', '')).join(', ')}.`,
    'Read only this website\'s nginx access and error logs, nothing else on the container.',
    `Never act on ${ALLOW_RANGES.join(', ')}: the home network, Tailscale and this container itself.`,
    ...(plan.addRealIp ? [`Tell nginx to trust ${plan.addRealIp} for the visitor's real address (two lines in one new file).`] : []),
    'Turn on the free community blocklist (CrowdSec\'s own list; no account needed).',
    'If a step fails, every file it changed is put back and nginx is left as it was; the packages stay installed.',
    `Open CrowdSec's Local API on port ${LAPI_PORT} to ${plan.hyperproxAddress}${ts ? ` (and HyperProx's Tailscale address ${ts})` : ''} only, and make a login for HyperProx that goes straight into the vault.`,
    'A website already behind a CrowdSec-protected proxy still gets this: an extra inside guard that reads its own logs and catches what gets past the proxy.',
    'Block bad visitors in this website\'s nginx only. Nothing is changed on the proxy, the router or any other guest.',
  ]
  return plan
}

/** The signing key CrowdSec's package repository is checked against (the primary key's fingerprint). */
export const REPO_KEY_FPR = '6A89E3C2303A901A889971D3376ED5326E93CD0C'
export const REPO_URL = 'https://packagecloud.io/crowdsec/crowdsec'
/**
 * The suite used when CrowdSec publishes none for the container's own release yet: the newest one it has for that
 * distribution. Checked 2026-12: debian has bookworm (no trixie), ubuntu has jammy and noble.
 */
export const REPO_FALLBACK_SUITE: Readonly<Record<'debian' | 'ubuntu', string>> = { debian: 'bookworm', ubuntu: 'noble' }
const CREDS = '/root/.hyperprox-lapi.yaml'
export const KEYRING = '/etc/apt/keyrings/crowdsec.gpg'
const NFT_MARK = '# hyperprox-lapi-rule'

/** The shell that makes HyperProx's login and prints it; the file stays until HyperProx has proved it and kept it (cleanupScript). */
export const MACHINE_STEPS = [
  `cscli machines delete ${MACHINE} >/dev/null 2>&1`,
  `shred -u ${CREDS} 2>/dev/null; rm -f ${CREDS}`,
  // made 0600 from the start: never readable by others, not even for a moment
  `(umask 077; cscli machines add ${MACHINE} --auto -f ${CREDS} >/dev/null 2>&1) || fail "machine login"`,
  `chmod 600 ${CREDS}`,
  `echo "CSX1 login $(sed -n 's/^login: *//p' ${CREDS} | head -n1)"`,
  `echo "CSX1 password $(sed -n 's/^password: *//p' ${CREDS} | head -n1)"`,
]

/**
 * CrowdSec's package repository, added the apt way (pkg.ts wraps it so a dnf path can sit beside it). Expects the
 * script's fail() and $LOG. Used by the website install and by the network installs (lib/crowdsec/network.ts).
 */
export function repositoryLines(): string[] {
  return [
    // An earlier run under umask 077 may have left the keyring 0600, which makes even the first apt update fail.
    `[ -f ${KEYRING} ] && chmod 0644 ${KEYRING}`,
    'apt-get update -qq >>"$LOG" 2>&1 || fail "apt update"',
    'apt-get install -y -qq curl gnupg ca-certificates apt-transport-https >>"$LOG" 2>&1 || fail "prerequisites"',
    '. /etc/os-release',
    'install -d -m 0755 /etc/apt/keyrings || fail "keyring folder"',
    'T=$(mktemp -d) || fail "temp dir"',
    'curl -fsSL https://packagecloud.io/crowdsec/crowdsec/gpgkey -o "$T/key.asc" 2>>"$LOG" || fail "download key"',
    'gpg --dearmor < "$T/key.asc" > "$T/key.gpg" 2>/dev/null || fail "read key"',
    `gpg --show-keys --with-colons "$T/key.gpg" 2>/dev/null | grep -q '^fpr:::::::::${REPO_KEY_FPR}:' || fail "repository key does not match"`,
    `install -m 0644 "$T/key.gpg" ${KEYRING} || fail "keyring"`,
    // CrowdSec's repository has a suite per release, and a new release comes later (Debian 13 "trixie" has none yet:
    // its Release file is a 404, which is why apt update failed). Use the release's own suite when it exists, else the
    // newest one CrowdSec publishes for that distribution (REPO_FALLBACK_SUITE): its packages are static Go builds that
    // run on the newer release, and the signature is still checked against the same fixed key.
    'SUITE="${VERSION_CODENAME:-}"',
    `R="${REPO_URL}/\${ID}"`,
    // Asked for its status code, so a 404 for a release CrowdSec has not published is an answer, not an error in the log.
    'if [ -z "$SUITE" ] || [ "$(curl -sSL -o /dev/null -w "%{http_code}" "$R/dists/$SUITE/InRelease" 2>/dev/null)" != 200 ]; then',
    `  case "\${ID}" in ${Object.entries(REPO_FALLBACK_SUITE).map(([d, f]) => `${d}) FB=${f} ;;`).join(' ')} *) FB="" ;; esac`,
    '  [ -n "$FB" ] && [ "$FB" != "$SUITE" ] || fail "no CrowdSec packages for ${ID} ${SUITE:-unknown}"',
    '  echo "CSX1 suite ${SUITE:-none} $FB"',
    '  SUITE=$FB',
    'fi',
    `echo "deb [signed-by=${KEYRING}] $R $SUITE main" > "$T/crowdsec.list"`,
    'install -m 0644 "$T/crowdsec.list" /etc/apt/sources.list.d/crowdsec.list || fail "repository file"',
    'rm -rf "$T"',
    'apt-get update -qq >>"$LOG" 2>&1 || { rm -f /etc/apt/sources.list.d/crowdsec.list; fail "repository"; }',
  ]
}

/** HyperProx's Tailscale address, when it has one: an IPv4 address in 100.64.0.0/10. */
export function isTailscaleAddress(ip: string | null | undefined): ip is string {
  if (!ip || !isIPv4(ip)) return false
  const [a, b] = ip.split('.').map(Number)
  return a === 100 && b >= 64 && b <= 127
}

/**
 * Who the website's Local API rule lets in: loopback, HyperProx's LAN address, and HyperProx's Tailscale address when it
 * has one (HyperProx saves whichever of the container's addresses answers it first, and that may be its Tailscale one).
 */
export function admitted(p: { hyperproxAddress: string; tailscaleAddress?: string | null }): string {
  if (!isIPv4(p.hyperproxAddress)) throw new Error('Refused: an address in the plan is not an IPv4 address.')
  if (p.tailscaleAddress != null && !isTailscaleAddress(p.tailscaleAddress)) throw new Error('Refused: the Tailscale address in the plan is not one.')
  return ['127.0.0.1', p.hyperproxAddress, ...(p.tailscaleAddress && p.tailscaleAddress !== p.hyperproxAddress ? [p.tailscaleAddress] : [])].join(', ')
}

/**
 * The install script. Every value is checked again here, so a plan from anywhere else cannot inject. Order matters:
 * everything that can be put back is backed up first, the firewall rule exists before the Local API is opened, and
 * any failure runs restore(): changed files are put back, files this run made are removed, and nginx is left testing clean.
 * The login file is kept (mode 600) until the caller has proved the login and stored it, then removed by cleanupScript.
 */
export function installScript(p: { addRealIp: string | null; hyperproxAddress: string; tailscaleAddress?: string | null }): string {
  if (!isIPv4(p.hyperproxAddress) || (p.addRealIp !== null && !isIPv4(p.addRealIp))) throw new Error('Refused: an address in the plan is not an IPv4 address.')
  const nftFile = '/etc/nftables-crowdsec-lapi.nft'
  const out: string[] = [
    'set -u',
    // HyperProx runs with umask 077, and this shell inherits it: a keyring written 0600 cannot be read by apt's
    // signature check (it runs as _apt), and apt then calls the repository "not signed". Files here are world-readable
    // unless made otherwise (the login file is chmod 600 on its own).
    'umask 022',
    'export LC_ALL=C DEBIAN_FRONTEND=noninteractive',
    'BK=/root/crowdsec-backup-$(date +%Y%m%d%H%M%S)',
    'LOG=/dev/null',
    'MADE=""',
    'made() { MADE="$MADE $1"; }',
    'restore() {',
    '  [ -f "$BK/config.yaml" ] && cp -p "$BK/config.yaml" /etc/crowdsec/config.yaml',
    '  [ -f "$BK/nftables.conf" ] && cp -p "$BK/nftables.conf" /etc/nftables.conf',
    '  [ -f "$BK/crowdsec-nginx-bouncer.conf" ] && cp -p "$BK/crowdsec-nginx-bouncer.conf" /etc/crowdsec/bouncers/crowdsec-nginx-bouncer.conf',
    '  [ -d "$BK/acquis.d" ] && { rm -f /etc/crowdsec/acquis.d/*; cp -a "$BK/acquis.d/." /etc/crowdsec/acquis.d/; }',
    // Only what this run CREATED is removed (MADE); a file that already existed is put back from its backup, never deleted.
    '  nft delete table inet crowdsec_lapi >/dev/null 2>&1',
    '  for F in $MADE; do rm -f -- "$F"; done',
    '  if ! nginx -t >/dev/null 2>&1; then [ -e "$BK/nginx/conf.d/crowdsec_nginx.conf" ] || rm -f /etc/nginx/conf.d/crowdsec_nginx.conf; fi',
    '  if ! nginx -t >/dev/null 2>&1; then rm -rf /etc/nginx; cp -a "$BK/nginx" /etc/nginx; fi',
    '  nginx -t >/dev/null 2>&1 && systemctl reload nginx >/dev/null 2>&1',
    '  systemctl restart crowdsec >/dev/null 2>&1',
    '}',
    // What apt, curl and cscli said goes to $LOG, and a failure prints its last lines, so the page shows the real error
    // (for example "does not have a Release file"), not only the step name. Printable ASCII only, each line cut short.
    'fail() { echo "CSX1 failed $1"; [ -s "$LOG" ] && tail -n 4 "$LOG" | tr -cd "\\040-\\176\\n" | cut -c1-200 | sed "s/^/CSX1 detail /"; restore; echo "CSX1 backup $BK"; exit 3; }',
    'step() { echo "CSX1 step $1"; }',
    'mkdir -p "$BK" || { echo "CSX1 failed backup"; exit 3; }',
    'LOG="$BK/install.log"',
    'cp -a /etc/nginx "$BK/nginx" || { echo "CSX1 failed backup"; exit 3; }',
    '[ -f /etc/nftables.conf ] && cp -p /etc/nftables.conf "$BK/nftables.conf"',
    'step repository',
    ...repositoryLines(),
    'step engine',
    'apt-get install -y -qq crowdsec >>"$LOG" 2>&1 || fail "install crowdsec"',
    'step collections',
    `cscli collections install ${COLLECTIONS.join(' ')} >>"$LOG" 2>&1 || fail "collections"`,
    'step logs',
    'mkdir -p "$BK/acquis.d" && cp -a /etc/crowdsec/acquis.d/. "$BK/acquis.d/"',
    'cp -p /etc/crowdsec/config.yaml "$BK/config.yaml"',
    'rm -f /etc/crowdsec/acquis.d/setup.*.yaml',
    "printf 'filenames:\\n  - /var/log/nginx/access.log\\n  - /var/log/nginx/error.log\\nlabels:\\n  type: nginx\\nsource: file\\n' > /etc/crowdsec/acquis.d/setup.nginx.yaml",
    "printf 'source: appsec\\nlisten_addr: 127.0.0.1:7422\\nappsec_configs:\\n  - crowdsecurity/virtual-patching\\nlabels:\\n  type: appsec\\n' > /etc/crowdsec/acquis.d/appsec.yaml",
    'step allowlist',
    `cscli allowlists create ${ALLOWLIST} -d "Home network, Tailscale, loopback (HyperProx)" >>"$LOG" 2>&1 || fail "allowlist"`,
    `cscli allowlists add ${ALLOWLIST} ${ALLOW_RANGES.join(' ')} -d "never block" >>"$LOG" 2>&1 || fail "allowlist entries"`,
  ]
  if (p.addRealIp) {
    out.push('step realip',
      `[ -e /etc/nginx/conf.d/00-hyperprox-realip.conf ] && fail "exists realip"`,
      'made /etc/nginx/conf.d/00-hyperprox-realip.conf',
      `printf 'set_real_ip_from ${p.addRealIp};\\nreal_ip_header X-Forwarded-For;\\n' > /etc/nginx/conf.d/00-hyperprox-realip.conf`,
      'nginx -t >/dev/null 2>&1 || fail "nginx test after real address"')
  }
  out.push(
    'step bouncer',
    'apt-get install -y -qq crowdsec-nginx-bouncer >>"$LOG" 2>&1 || fail "install bouncer"',
    'cp -p /etc/crowdsec/bouncers/crowdsec-nginx-bouncer.conf "$BK/"',
    "sed -i 's|^APPSEC_URL=.*|APPSEC_URL=http://127.0.0.1:7422|; s|^RET_CODE=.*|RET_CODE=403|' /etc/crowdsec/bouncers/crowdsec-nginx-bouncer.conf",
    'nginx -t >/dev/null 2>&1 || fail "nginx test after bouncer"',
    'step localapi',
    // The firewall rule first: the port is never open, even for a moment, to anyone but HyperProx.
    `[ -e ${nftFile} ] && fail "exists firewall rule file"`,
    `made ${nftFile}`,
    `printf '${NFT_MARK}\\ntable inet crowdsec_lapi {\\n  chain input {\\n    type filter hook input priority 0; policy accept;\\n    tcp dport ${LAPI_PORT} ip saddr { ${admitted(p)} } accept\\n    tcp dport ${LAPI_PORT} drop\\n  }\\n}\\n' > ${nftFile}`,
    `command -v nft >/dev/null 2>&1 || apt-get install -y -qq nftables >>"$LOG" 2>&1`,
    `nft -f ${nftFile} || fail "firewall rule"`,
    '[ -f /etc/nftables.conf ] || { made /etc/nftables.conf; printf "#!/usr/sbin/nft -f\\nflush ruleset\\n" > /etc/nftables.conf; }',
    `grep -q "nftables-crowdsec-lapi" /etc/nftables.conf || echo 'include "${nftFile}"' >> /etc/nftables.conf`,
    'systemctl enable nftables >/dev/null 2>&1',
    `sed -i 's|listen_uri: 127.0.0.1:${LAPI_PORT}|listen_uri: 0.0.0.0:${LAPI_PORT}|' /etc/crowdsec/config.yaml`,
    'step start',
    'systemctl restart crowdsec >/dev/null 2>&1 || fail "start crowdsec"',
    'sleep 8',
    'systemctl is-active --quiet crowdsec || fail "crowdsec is not running"',
    'step machine',
    `made ${CREDS}`,
    ...MACHINE_STEPS,
    'nginx -t >/dev/null 2>&1 || fail "nginx test"',
    'systemctl reload nginx >/dev/null 2>&1 || fail "nginx reload"',
    'echo "CSX1 backup $BK"',
    'echo "CSX1 ok"',
  )
  return out.join('\n')
}

/**
 * Delete and make HyperProx's login again (CrowdSec already installed by HyperProx). When the Local API rule HyperProx
 * installed names another address than the one given, the rule file is rewritten for the new address and loaded first,
 * so the proof that follows can reach it. Prints the login; the file stays until cleanupScript.
 */
export function reconnectScript(p: { hyperproxAddress: string; tailscaleAddress?: string | null }): string {
  if (!isIPv4(p.hyperproxAddress)) throw new Error('Refused: an address in the plan is not an IPv4 address.')
  const nftFile = '/etc/nftables-crowdsec-lapi.nft'
  return ['set -u', 'export LC_ALL=C', 'fail() { echo "CSX1 failed $1"; exit 3; }', 'systemctl is-active --quiet crowdsec || fail "crowdsec is not running"',
    `if [ -f ${nftFile} ] && grep -q 'table inet crowdsec_lapi' ${nftFile}; then`,
    `  if ! grep -q 'saddr { ${admitted(p)} }' ${nftFile}; then`,
    `    cp -p ${nftFile} ${nftFile}.hyperprox-bak`,
    `    printf '${NFT_MARK}\\ntable inet crowdsec_lapi {\\n  chain input {\\n    type filter hook input priority 0; policy accept;\\n    tcp dport ${LAPI_PORT} ip saddr { ${admitted(p)} } accept\\n    tcp dport ${LAPI_PORT} drop\\n  }\\n}\\n' > ${nftFile}.new || fail "firewall rule"`,
    `    nft delete table inet crowdsec_lapi >/dev/null 2>&1`,
    `    if nft -f ${nftFile}.new; then cat ${nftFile}.new > ${nftFile}; rm -f ${nftFile}.new; echo "CSX1 rule updated"; else nft -f ${nftFile} >/dev/null 2>&1; rm -f ${nftFile}.new; fail "firewall rule"; fi`,
    '  fi',
    'fi',
    ...MACHINE_STEPS, 'echo "CSX1 ok"'].join('\n')
}

/** Once HyperProx holds the login in the vault: remove the file it was printed from, and say whether it is gone. */
export function cleanupScript(): string { return ['set -u', `shred -u ${CREDS} 2>/dev/null`, `rm -f ${CREDS}`, `if [ -e ${CREDS} ]; then echo "CSX1 cleanupfailed"; else echo "CSX1 cleaned"; fi`].join('\n') }
export const parseCleanup = (out: string) => /^CSX1 cleaned$/m.test(out)

export interface InstallResult {
  ok: boolean; step: string | null; backup: string | null; login: string | null; password: string | null; message: string
  /** The last lines apt, curl or cscli printed before a failure (printable text only). */
  detail: string[]
  /** Set when the release had no suite of its own: [the release's codename, the suite used instead]. */
  suite: [string, string] | null
}

export function parseInstall(out: string, code: number | null): InstallResult {
  let step: string | null = null, backup: string | null = null, login: string | null = null, password: string | null = null, failed: string | null = null, ok = false
  const detail: string[] = []; let suite: [string, string] | null = null
  for (const raw of out.split('\n')) {
    const l = raw.replace(/\r$/, '')
    let m: RegExpExecArray | null
    if ((m = /^CSX1 step ([a-z]{3,20})$/.exec(l))) step = m[1]
    else if ((m = /^CSX1 backup (\/root\/crowdsec-backup-\d{14})$/.exec(l))) backup = m[1]
    else if ((m = /^CSX1 login ([A-Za-z0-9._-]{1,64})$/.exec(l))) login = m[1]
    else if ((m = /^CSX1 password ([A-Za-z0-9._~+=-]{8,200})$/.exec(l))) password = m[1]
    else if ((m = /^CSX1 failed ([A-Za-z0-9 ._-]{1,60})$/.exec(l))) failed = m[1]
    else if ((m = /^CSX1 detail (.{1,200})$/.exec(l)) && detail.length < 4) { const d = m[1].replace(/[^\x20-\x7e]/g, '').trim(); if (d) detail.push(d) }
    else if ((m = /^CSX1 suite ([a-z0-9]{1,20}) ([a-z0-9]{1,20})$/.exec(l))) suite = [m[1], m[2]]
    else if (l === 'CSX1 ok') ok = true
  }
  const said = detail.length ? ` It said: ${detail.join(' / ')}` : ''
  const via = suite ? ` CrowdSec has no packages for ${suite[0]} yet, so its ${suite[1]} packages were used.` : ''
  if (ok && login && password) return { ok: true, step, backup, login, password, message: `CrowdSec is installed and running. nginx passed its test and was reloaded.${via}`, detail, suite }
  if (failed) return { ok: false, step, backup, login: null, password: null, detail, suite, message: `Stopped at "${failed}"${step ? ` (step: ${step})` : ''}.${said}${said && !/[.!?]$/.test(said) ? '.' : ''} Every file it had changed was put back and nginx was left as it was. The packages stay installed: restore the container snapshot to remove them too${backup ? `, or see ${backup}` : ''}.` }
  return { ok: false, step, backup, login: null, password: null, detail, suite, message: `The install did not report back (exit ${code ?? 'unknown'}).` }
}

/** Allow-list one address in the container, and show it is there. */
export function allowlistScript(ip: string): string {
  if (!isIPv4(ip) && !/^[0-9a-f:]+$/i.test(ip)) throw new Error('Refused: not an address.')
  return ['set -u', 'export LC_ALL=C',
    `cscli allowlists add ${ALLOWLIST} ${shq(ip)} -d "added in HyperProx" >/dev/null 2>&1 || true`,
    `if cscli allowlists check ${shq(ip)} 2>&1 | grep -q " is allowlisted by "; then echo "CSX1 allowed"; else echo "CSX1 notallowed"; fi`].join('\n')
}
export const parseAllowlist = (out: string) => /^CSX1 allowed$/m.test(out)
