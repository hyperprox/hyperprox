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
    'echo "CSX1 mem $(awk \'/MemTotal/ {print int($2/1024)}\' /proc/meminfo)"',
    'if command -v nginx >/dev/null 2>&1; then echo "CSX1 nginx yes"; if nginx -T >/tmp/hyperprox-csx.$$ 2>&1; then echo "CSX1 nginxconfig ok"; else echo "CSX1 nginxconfig bad"; fi; else echo "CSX1 nginx no"; fi',
    'if [ -f /tmp/hyperprox-csx.$$ ]; then grep -E "^[[:space:]]*set_real_ip_from[[:space:]]+[0-9.]+;" /tmp/hyperprox-csx.$$ | sed -E "s/^[[:space:]]*set_real_ip_from[[:space:]]+([0-9.]+);.*/CSX1 realip \\1/" | sort -u; grep -q -E "^[[:space:]]*real_ip_header[[:space:]]+X-Forwarded-For;" /tmp/hyperprox-csx.$$ && echo "CSX1 realipheader yes"; rm -f /tmp/hyperprox-csx.$$; fi',
    'if command -v cscli >/dev/null 2>&1 || dpkg -s crowdsec >/dev/null 2>&1; then echo "CSX1 crowdsec yes"; else echo "CSX1 crowdsec no"; fi',
    'if command -v apt-get >/dev/null 2>&1; then echo "CSX1 apt yes"; fi',
    'echo "CSX1 ip $(hostname -I 2>/dev/null | awk \'{print $1}\')"',
    'echo "CSX1 end"',
  ].join('\n')
}

export interface Inspection {
  os: string; osVersion: string; memoryMb: number
  nginx: boolean; nginxConfigOk: boolean
  /** Addresses nginx already trusts to tell it the visitor's address (set_real_ip_from), and whether it reads X-Forwarded-For. */
  realIpFrom: string[]; realIpHeader: boolean
  crowdsec: boolean; apt: boolean; ip: string | null
}

export function parseInspect(out: string): Inspection {
  const r: Inspection = { os: 'unknown', osVersion: '0', memoryMb: 0, nginx: false, nginxConfigOk: false, realIpFrom: [], realIpHeader: false, crowdsec: false, apt: false, ip: null }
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
    else if ((m = /^CSX1 ip (\d{1,3}(?:\.\d{1,3}){3})$/.exec(l)) && isIPv4(m[1])) r.ip = m[1]
  }
  if (!ended) throw new Error('The look inside the container did not finish.')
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
  guestIp: string | null
}

export function planInstall(i: Inspection, input: { proxyAddress?: string | null; hyperproxAddress: string | null }): InstallPlan {
  const plan: InstallPlan = { steps: [], addRealIp: null, hyperproxAddress: input.hyperproxAddress ?? '', guestIp: i.ip }
  const refuse = (refusal: string): InstallPlan => ({ ...plan, refusal, steps: [] })
  if (!input.hyperproxAddress || !isIPv4(input.hyperproxAddress)) return refuse('HyperProx could not work out its own address, so it cannot limit CrowdSec\'s Local API to it. Set HYPERPROX_OWN_ADDRESSES and try again.')
  if (i.os !== 'debian' && i.os !== 'ubuntu') return refuse(`This container runs ${i.os}. HyperProx installs CrowdSec on Debian and Ubuntu only.`)
  if (!i.apt) return refuse('apt is not available in this container.')
  if (i.crowdsec) return refuse('CrowdSec is already installed in this container. Connect the plug-in to it in the plug-in\'s settings instead.')
  if (!i.nginx) return refuse('nginx is not installed here. HyperProx protects nginx websites only; a LiteSpeed or CyberPanel site is left alone.')
  if (!i.nginxConfigOk) return refuse('nginx -T fails here, so its configuration cannot be changed safely. Fix nginx first.')
  if (i.memoryMb && i.memoryMb < MIN_MEMORY_MB) return refuse(`This container has ${i.memoryMb} MB of memory. CrowdSec needs about 200 MB on top of the website; give it at least ${MIN_MEMORY_MB} MB first.`)
  if (!i.ip) return refuse('The container has no address HyperProx can reach it on.')
  const trusted = i.realIpHeader && i.realIpFrom.length > 0
  if (!trusted) {
    const p = input.proxyAddress ?? ''
    if (!isIPv4(p)) return refuse('nginx here does not yet read the visitor\'s real address from the proxy in front of it, and CrowdSec would then see only the proxy. Give the proxy\'s address and HyperProx adds the two lines that fix it.')
    plan.addRealIp = p
  }
  plan.steps = [
    'Add CrowdSec\'s own package repository and install the engine and the nginx bouncer.',
    `Install the collections ${COLLECTIONS.map(c => c.replace('crowdsecurity/', '')).join(', ')}.`,
    'Read only this website\'s nginx access and error logs, nothing else on the container.',
    `Never act on ${ALLOW_RANGES.join(', ')}: the home network, Tailscale and this container itself.`,
    ...(plan.addRealIp ? [`Tell nginx to trust ${plan.addRealIp} for the visitor's real address (two lines in one new file).`] : []),
    'Turn on the free community blocklist (CrowdSec\'s own list; no account needed).',
    `Open CrowdSec's Local API on port ${LAPI_PORT} to ${plan.hyperproxAddress} only, and make a login for HyperProx that goes straight into the vault.`,
    'Block bad visitors in this website\'s nginx only. Nothing is changed on the proxy, the router or any other guest.',
  ]
  return plan
}

/** The install script. Every value is checked again here, so a plan from anywhere else cannot inject. */
export function installScript(p: { addRealIp: string | null; hyperproxAddress: string }): string {
  if (!isIPv4(p.hyperproxAddress) || (p.addRealIp !== null && !isIPv4(p.addRealIp))) throw new Error('Refused: an address in the plan is not an IPv4 address.')
  const out: string[] = [
    'set -u',
    'export LC_ALL=C DEBIAN_FRONTEND=noninteractive',
    'BK=/root/crowdsec-backup-$(date +%Y%m%d%H%M%S)',
    'fail() { echo "CSX1 failed $1"; echo "CSX1 backup $BK"; exit 3; }',
    'step() { echo "CSX1 step $1"; }',
    'mkdir -p "$BK" || fail backup',
    'cp -a /etc/nginx "$BK/nginx" || fail backup',
    '[ -f /etc/nftables.conf ] && cp -a /etc/nftables.conf "$BK/nftables.conf"',
    'step repository',
    'apt-get update -qq >/dev/null 2>&1 || fail "apt update"',
    'apt-get install -y -qq curl gnupg ca-certificates apt-transport-https >/dev/null 2>&1 || fail "prerequisites"',
    'curl -fsSL https://install.crowdsec.net | bash >/dev/null 2>&1 || fail "repository"',
    'step engine',
    'apt-get install -y -qq crowdsec >/dev/null 2>&1 || fail "install crowdsec"',
    'step collections',
    `cscli collections install ${COLLECTIONS.join(' ')} >/dev/null 2>&1 || fail "collections"`,
    // Setup guessed other services from what it found; this container's website is all that is watched.
    'step logs',
    'mkdir -p "$BK/acquis.d" && cp -a /etc/crowdsec/acquis.d/. "$BK/acquis.d/"',
    'rm -f /etc/crowdsec/acquis.d/setup.*.yaml',
    "printf 'filenames:\\n  - /var/log/nginx/access.log\\n  - /var/log/nginx/error.log\\nlabels:\\n  type: nginx\\nsource: file\\n' > /etc/crowdsec/acquis.d/setup.nginx.yaml",
    "printf 'source: appsec\\nlisten_addr: 127.0.0.1:7422\\nappsec_configs:\\n  - crowdsecurity/virtual-patching\\nlabels:\\n  type: appsec\\n' > /etc/crowdsec/acquis.d/appsec.yaml",
    'step allowlist',
    `cscli allowlists create ${ALLOWLIST} -d "Home network, Tailscale, loopback (HyperProx)" >/dev/null 2>&1 || fail "allowlist"`,
    `cscli allowlists add ${ALLOWLIST} ${ALLOW_RANGES.join(' ')} -d "never block" >/dev/null 2>&1 || fail "allowlist entries"`,
  ]
  if (p.addRealIp) {
    out.push('step realip',
      `[ -e /etc/nginx/conf.d/00-hyperprox-realip.conf ] && fail "exists realip"`,
      `printf 'set_real_ip_from ${p.addRealIp};\\nreal_ip_header X-Forwarded-For;\\n' > /etc/nginx/conf.d/00-hyperprox-realip.conf`)
  }
  out.push(
    'step bouncer',
    'apt-get install -y -qq crowdsec-nginx-bouncer >/dev/null 2>&1 || fail "install bouncer"',
    'cp -a /etc/crowdsec/bouncers/crowdsec-nginx-bouncer.conf "$BK/"',
    "sed -i 's|^APPSEC_URL=.*|APPSEC_URL=http://127.0.0.1:7422|; s|^RET_CODE=.*|RET_CODE=403|' /etc/crowdsec/bouncers/crowdsec-nginx-bouncer.conf",
    'step localapi',
    'cp -a /etc/crowdsec/config.yaml "$BK/config.yaml"',
    `sed -i 's|listen_uri: 127.0.0.1:${LAPI_PORT}|listen_uri: 0.0.0.0:${LAPI_PORT}|' /etc/crowdsec/config.yaml`,
    `printf 'table inet crowdsec_lapi {\\n  chain input {\\n    type filter hook input priority 0; policy accept;\\n    tcp dport ${LAPI_PORT} ip saddr { 127.0.0.1, ${p.hyperproxAddress} } accept\\n    tcp dport ${LAPI_PORT} drop\\n  }\\n}\\n' > /etc/nftables-crowdsec-lapi.nft`,
    'if command -v nft >/dev/null 2>&1; then nft -f /etc/nftables-crowdsec-lapi.nft || fail "firewall rule"; else apt-get install -y -qq nftables >/dev/null 2>&1 && nft -f /etc/nftables-crowdsec-lapi.nft || fail "firewall rule"; fi',
    '[ -f /etc/nftables.conf ] || printf "#!/usr/sbin/nft -f\\nflush ruleset\\n" > /etc/nftables.conf',
    'grep -q "nftables-crowdsec-lapi" /etc/nftables.conf || echo \'include "/etc/nftables-crowdsec-lapi.nft"\' >> /etc/nftables.conf',
    'systemctl enable nftables >/dev/null 2>&1',
    'step machine',
    `cscli machines add ${MACHINE} --auto -f /root/.hyperprox-lapi.yaml >/dev/null 2>&1 || fail "machine login"`,
    'chmod 600 /root/.hyperprox-lapi.yaml',
    'step start',
    'nginx -t >/dev/null 2>&1 || fail "nginx test"',
    'systemctl restart crowdsec >/dev/null 2>&1 || fail "start crowdsec"',
    'sleep 8',
    'systemctl is-active --quiet crowdsec || fail "crowdsec is not running"',
    'systemctl reload nginx >/dev/null 2>&1 || fail "nginx reload"',
    // The login leaves the container on this one channel and the file is removed at once: the vault is its only home.
    'echo "CSX1 login $(sed -n \'s/^login: *//p\' /root/.hyperprox-lapi.yaml | head -n1)"',
    'echo "CSX1 password $(sed -n \'s/^password: *//p\' /root/.hyperprox-lapi.yaml | head -n1)"',
    'rm -f /root/.hyperprox-lapi.yaml',
    'echo "CSX1 backup $BK"',
    'echo "CSX1 ok"',
  )
  return out.join('\n')
}

export interface InstallResult { ok: boolean; step: string | null; backup: string | null; login: string | null; password: string | null; message: string }

export function parseInstall(out: string, code: number | null): InstallResult {
  let step: string | null = null, backup: string | null = null, login: string | null = null, password: string | null = null, failed: string | null = null, ok = false
  for (const raw of out.split('\n')) {
    const l = raw.replace(/\r$/, '')
    let m: RegExpExecArray | null
    if ((m = /^CSX1 step ([a-z]{3,20})$/.exec(l))) step = m[1]
    else if ((m = /^CSX1 backup (\/root\/crowdsec-backup-\d{14})$/.exec(l))) backup = m[1]
    else if ((m = /^CSX1 login ([A-Za-z0-9._-]{1,64})$/.exec(l))) login = m[1]
    else if ((m = /^CSX1 password ([A-Za-z0-9._~+=-]{8,200})$/.exec(l))) password = m[1]
    else if ((m = /^CSX1 failed ([A-Za-z0-9 ._-]{1,60})$/.exec(l))) failed = m[1]
    else if (l === 'CSX1 ok') ok = true
  }
  if (ok && login && password) return { ok: true, step, backup, login, password, message: 'CrowdSec is installed and running. nginx passed its test and was reloaded.' }
  if (failed) return { ok: false, step, backup, login: null, password: null, message: `Stopped at "${failed}"${step ? ` (step: ${step})` : ''}. Restore the container snapshot to go back to exactly how it was${backup ? `; the changed files were copied to ${backup} first` : ''}.` }
  return { ok: false, step, backup, login: null, password: null, message: `The install did not report back (exit ${code ?? 'unknown'}).` }
}

/** Allow-list one address in the container, and show it is there. */
export function allowlistScript(ip: string): string {
  if (!isIPv4(ip) && !/^[0-9a-f:]+$/i.test(ip)) throw new Error('Refused: not an address.')
  return ['set -u', 'export LC_ALL=C',
    `cscli allowlists add ${ALLOWLIST} ${shq(ip)} -d "added in HyperProx" >/dev/null 2>&1 || true`,
    `if cscli allowlists check ${shq(ip)} 2>&1 | grep -q " is allowlisted by "; then echo "CSX1 allowed"; else echo "CSX1 notallowed"; fi`].join('\n')
}
export const parseAllowlist = (out: string) => /^CSX1 allowed$/m.test(out)
