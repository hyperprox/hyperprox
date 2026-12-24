// =============================================================================
//  HyperProx — running containers whose DNS server they cannot use, and the fix
//
//  lib/guest-dns.ts keeps new containers right; this finds the ones made before it (or outside HyperProx). Every running
//  container is looked at from its node: a server set in Proxmox may wait for a restart, and only the container knows what is in its /etc/resolv.conf, whether it runs Tailscale (then Tailscale's DNS is right)
//  and whether it runs a resolver of its own (then a loopback address is right). A container that could not be looked at
//  is listed as such, never as fine. The fix sets the server in Proxmox, so it lasts, and in the running container, so
//  nothing has to restart; then it tries a lookup. A fix whose lookup failed is remembered, and that container stays
//  listed until a lookup in it works.
// =============================================================================

import type { GuestPve, NodeShell } from './guest-config/service'
import { LOOKUP_SCRIPT, chosenDnsProblem, containerNameserver, dnsList, dnsProblem, ipv6Only } from './guest-dns'
import { wizardStore } from './catalogue-store'
import { currentClusterId } from './clusters/context'

export class GuestDnsRefusal extends Error {
  constructor(public code: 'bad_request' | 'refused' | 'unreachable', message: string) { super(message) }
}
export interface DnsFinding { vmid: number; name: string; node: string; servers: string[]; why: string }
export interface DnsReport { findings: DnsFinding[]; unchecked: Array<{ vmid: number; name: string; node: string }> }
export interface GuestDnsDeps {
  pve: GuestPve; shell: NodeShell
  audit(action: string, resource: string, details: Record<string, unknown>): Promise<void>
  /** Tests stand in for the saved naming settings. */
  saved?: () => Promise<{ dns: string[] } | null>
}

interface Seen { servers: string[]; tailscale: boolean; ownResolver: boolean; /** What a test lookup said; absent when none was made. */ works?: boolean }

/** Port 53 is 0035 in /proc/net/udp; a resolver inside the container listens there. */
const LOOK = `[ -r /etc/resolv.conf ] && echo HPX_READ
awk '$1 == "nameserver" { print "HPX_NS " $2 }' /etc/resolv.conf 2>/dev/null
[ -d /sys/class/net/tailscale0 ] && echo HPX_TAILSCALE
awk '$2 ~ /:0035$/ { f = 1 } END { if (f) print "HPX_RESOLVER" }' /proc/net/udp /proc/net/udp6 2>/dev/null
`
const inGuest = (vmid: number, script: string, seconds: number) => `timeout ${seconds} pct exec ${vmid} -- sh -s <<'HPXDNS' 2>&1\n${script}HPXDNS\n`

export function parseLook(output: string): Map<number, Seen> {
  const out = new Map<number, Seen>()
  for (const part of output.split(/^HPX_CT /m).slice(1)) {
    const lines = part.split('\n').map(l => l.trim())
    if (!lines.includes('HPX_READ')) continue
    out.set(Number(lines[0]), { servers: lines.filter(l => l.startsWith('HPX_NS ')).map(l => l.slice(7)), tailscale: lines.includes('HPX_TAILSCALE'), ownResolver: lines.includes('HPX_RESOLVER'),
      ...(lines.some(l => /^HPX_DNS_(OK|BAD)\b/.test(l)) ? { works: lines.some(l => l.startsWith('HPX_DNS_OK')) } : {}) })
  }
  return out
}

/** Why this container's lookups fail, or null. The first server decides: one that never answers stalls every lookup. */
export function resolverProblem(s: Seen): string | null {
  const first = s.servers[0]
  if (!first) return s.ownResolver ? null : 'It has no DNS server.'
  const p = dnsProblem(first)
  if (!p || (s.ownResolver && /loopback/.test(p)) || (s.tailscale && /Tailscale/.test(p))) return null
  return `Its DNS server ${first} ${p}.`
}

/** Fixes whose test lookup failed, one row a container: their server looks right, so only another lookup can clear them. */
const rowId = (vmid: number | '') => `guest-dns-failed:${currentClusterId()}:${vmid}`
async function failedFixes(): Promise<Set<number>> {
  const rows = await wizardStore().list('setting')
  return new Set(rows.filter(r => r.id.startsWith(rowId(''))).map(r => Number(r.id.slice(rowId('').length))))
}

async function look(d: GuestDnsDeps, node: string, vmids: number[], lookups: Set<number>): Promise<Map<number, Seen>> {
  const one = (v: number) => `echo "HPX_CT ${v}"\n${lookups.has(v) ? inGuest(v, LOOK + LOOKUP_SCRIPT, 25) : inGuest(v, LOOK, 8)}`
  const r = await d.shell.run(node, vmids.map(one).join('') + 'exit 0\n', 15_000 + vmids.length * 8_000 + lookups.size * 25_000).catch(() => null)
  return r ? parseLook(r.output) : new Map()
}
const configOf = (d: GuestDnsDeps, node: string, vmid: number) => d.pve.get<Record<string, unknown>>(`/nodes/${encodeURIComponent(node)}/lxc/${vmid}/config`)
const usableIn = (conf: Record<string, unknown> | null) => dnsList(conf?.nameserver).filter(a => !dnsProblem(a))

export async function checkGuestDns(d: GuestDnsDeps): Promise<DnsReport> {
  const all = (await d.pve.get<Array<{ type?: string; status?: string; template?: number; node: string; vmid: number; name?: string }>>('/cluster/resources?type=vm')) ?? []
  const failed = await failedFixes()
  for (const v of failed) if (all.length && !all.some(r => Number(r.vmid) === v)) await wizardStore().delete(rowId(v))
  const byNode = new Map<string, Array<{ vmid: number; name: string; node: string }>>()
  for (const r of all.filter(r => r.type === 'lxc' && r.status === 'running' && !r.template))
    byNode.set(r.node, [...(byNode.get(r.node) ?? []), { vmid: Number(r.vmid), name: String(r.name ?? r.vmid), node: r.node }])
  const out: DnsReport = { findings: [], unchecked: [] }
  await Promise.all([...byNode].map(async ([node, guests]) => {
    const ids = guests.map(g => g.vmid)
    const seen = await look(d, node, ids, new Set(ids.filter(v => failed.has(v))))
    for (const g of guests) {
      const s = seen.get(g.vmid)
      if (!s) { out.unchecked.push(g); continue }
      const problem = resolverProblem(s)
      if (problem) {
        const set = usableIn(await configOf(d, node, g.vmid).catch(() => null))
        out.findings.push({ ...g, servers: s.servers, why: set.length ? `${problem} Proxmox is already set to ${set.join(', ')}, which the container uses once it restarts.` : problem })
      } else if (s.works === false) out.findings.push({ ...g, servers: s.servers, why: `HyperProx changed its DNS server to ${s.servers.join(', ')}, but lookups inside still fail.` })
      else if (s.works) await wizardStore().delete(rowId(g.vmid))
    }
  }))
  const byId = (a: { vmid: number }, b: { vmid: number }) => a.vmid - b.vmid
  out.findings.sort(byId); out.unchecked.sort(byId)
  return out
}

/** Give one container a server it can use. Looked at again first, so a container that is fine by now is left alone. */
export async function fixGuestDns(d: GuestDnsDeps, g: { node: string; vmid: number }, chosen: unknown, by: Record<string, unknown>): Promise<{ nameserver: string; works: boolean; message: string }> {
  const bad = chosenDnsProblem(chosen)
  if (bad) throw new GuestDnsRefusal('bad_request', bad)
  const failed = await failedFixes()
  const seen = (await look(d, g.node, [g.vmid], new Set([g.vmid].filter(v => failed.has(v))))).get(g.vmid)
  if (!seen) throw new GuestDnsRefusal('unreachable', `HyperProx could not look inside container ${g.vmid} from ${g.node}, so nothing was changed.`)
  if (!resolverProblem(seen) && seen.works !== false) throw new GuestDnsRefusal('refused', `Container ${g.vmid} has a DNS server it can use now, so nothing was changed.`)
  // A usable server already set in Proxmox is somebody's choice: it is put to work, unless it is the one that just failed.
  const conf = await configOf(d, g.node, g.vmid)
  const own = seen.works === false ? '' : usableIn(conf).join(' ')
  const nameserver = await containerNameserver(p => d.pve.get(p), g.node, dnsList(chosen).length ? chosen : own, { saved: d.saved, v6: ipv6Only(conf) })
  await d.pve.put(`/nodes/${encodeURIComponent(g.node)}/lxc/${g.vmid}/config`, { nameserver })
  // Now, without a restart. A symlink belongs to a resolver in the container, so it is left for the next start.
  const write = `[ -L /etc/resolv.conf ] && { echo HPX_LINK; exit 0; }
keep=$(awk '$1 == "nameserver" { next }
$1 == "search" || $1 == "domain" { l = $1; n = 0; for (i = 2; i <= NF; i++) if ($i !~ /(^|[.])ts[.]net[.]?$/) { l = l " " $i; n++ }; if (n) print l; next }
{ print }' /etc/resolv.conf 2>/dev/null)
{ [ -z "$keep" ] || printf '%s\\n' "$keep"; ${nameserver.split(' ').map(a => `echo "nameserver ${a}"`).join('; ')}; } > /etc/resolv.conf || exit 1
${LOOKUP_SCRIPT}`
  const r = await d.shell.run(g.node, inGuest(g.vmid, write, 30), 45_000).catch(() => null)
  const works = /^HPX_DNS_OK /m.test(r?.output ?? '')
  const waits = /^HPX_LINK/m.test(r?.output ?? '') || !r
  if (works) await wizardStore().delete(rowId(g.vmid))
  else if (!waits) await wizardStore().put({ id: rowId(g.vmid), kind: 'setting', owner: String(by.by ?? ''), data: { nameserver }, expiresAt: null })
  await d.audit('guest.dns.fix', `ct/${g.vmid}`, { ...by, node: g.node, was: seen.servers.join(' ') || 'none', nameserver, works })
  return {
    nameserver, works,
    message: works ? `Container ${g.vmid} now uses ${nameserver}, and name lookups inside it work.`
      : waits ? `Container ${g.vmid} is set to use ${nameserver}. It takes effect when the container restarts.`
        : `Container ${g.vmid} is set to use ${nameserver}, but a test lookup inside it did not work. Check that the container can reach that server.`,
  }
}
