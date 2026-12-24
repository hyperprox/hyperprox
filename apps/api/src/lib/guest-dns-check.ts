// =============================================================================
//  HyperProx — running containers whose DNS server they cannot use, and the fix
//
//  lib/guest-dns.ts keeps new containers right; this finds the ones made before it (or outside HyperProx). Proxmox is
//  asked first: a container whose config names a usable server is fine. The rest are looked at from their node, because
//  only the container knows what is in its /etc/resolv.conf, whether it runs Tailscale (then Tailscale's DNS is right)
//  and whether it runs a resolver of its own (then a loopback address is right). A container that could not be looked at
//  is listed as such, never as fine. The fix sets the server in Proxmox, so it lasts, and in the running container, so
//  nothing has to restart; then it tries a lookup.
// =============================================================================

import type { GuestPve, NodeShell } from './guest-config/service'
import { LOOKUP_SCRIPT, chosenDnsProblem, containerNameserver, dnsList, dnsProblem } from './guest-dns'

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

interface Seen { servers: string[]; tailscale: boolean; ownResolver: boolean }

/** Port 53 is 0035 in /proc/net/udp; a resolver inside the container listens there. */
const LOOK = `[ -r /etc/resolv.conf ] && echo HPX_READ
awk '$1 == "nameserver" { print "HPX_NS " $2 }' /etc/resolv.conf 2>/dev/null
[ -d /sys/class/net/tailscale0 ] && echo HPX_TAILSCALE
awk '$2 ~ /:0035$/ { f = 1 } END { if (f) print "HPX_RESOLVER" }' /proc/net/udp /proc/net/udp6 2>/dev/null
exit 0
`
const inGuest = (vmid: number, script: string, seconds: number) => `timeout ${seconds} pct exec ${vmid} -- sh -s <<'HPXDNS' 2>&1\n${script}HPXDNS\n`

export function parseLook(output: string): Map<number, Seen> {
  const out = new Map<number, Seen>()
  for (const part of output.split(/^HPX_CT /m).slice(1)) {
    const lines = part.split('\n').map(l => l.trim())
    if (!lines.includes('HPX_READ')) continue
    out.set(Number(lines[0]), { servers: lines.filter(l => l.startsWith('HPX_NS ')).map(l => l.slice(7)), tailscale: lines.includes('HPX_TAILSCALE'), ownResolver: lines.includes('HPX_RESOLVER') })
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

async function look(d: GuestDnsDeps, node: string, vmids: number[]): Promise<Map<number, Seen>> {
  const r = await d.shell.run(node, vmids.map(v => `echo "HPX_CT ${v}"\n${inGuest(v, LOOK, 8)}`).join('') + 'exit 0\n', 15_000 + vmids.length * 8_000).catch(() => null)
  return r ? parseLook(r.output) : new Map()
}

export async function checkGuestDns(d: GuestDnsDeps): Promise<DnsReport> {
  const rows = ((await d.pve.get<Array<{ type?: string; status?: string; template?: number; node: string; vmid: number; name?: string }>>('/cluster/resources?type=vm')) ?? []).filter(r => r.type === 'lxc' && r.status === 'running' && !r.template)
  const byNode = new Map<string, Array<{ vmid: number; name: string; node: string }>>()
  for (const r of rows) byNode.set(r.node, [...(byNode.get(r.node) ?? []), { vmid: Number(r.vmid), name: String(r.name ?? r.vmid), node: r.node }])
  const out: DnsReport = { findings: [], unchecked: [] }
  await Promise.all([...byNode].map(async ([node, guests]) => {
    const suspects: typeof guests = []
    for (const g of guests) {
      const cfg = await d.pve.get(`/nodes/${encodeURIComponent(node)}/lxc/${g.vmid}/config`).catch(() => null)
      const first = dnsList(cfg?.nameserver)[0]
      if (!first || dnsProblem(first)) suspects.push(g)
    }
    if (!suspects.length) return
    const seen = await look(d, node, suspects.map(g => g.vmid))
    for (const g of suspects) {
      const s = seen.get(g.vmid)
      if (!s) { out.unchecked.push(g); continue }
      const why = resolverProblem(s)
      if (why) out.findings.push({ ...g, servers: s.servers, why })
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
  const seen = (await look(d, g.node, [g.vmid])).get(g.vmid)
  if (!seen) throw new GuestDnsRefusal('unreachable', `HyperProx could not look inside container ${g.vmid} from ${g.node}, so nothing was changed.`)
  if (!resolverProblem(seen)) throw new GuestDnsRefusal('refused', `Container ${g.vmid} has a DNS server it can use now, so nothing was changed.`)
  const nameserver = await containerNameserver(p => d.pve.get(p), g.node, chosen, d.saved)
  await d.pve.put(`/nodes/${encodeURIComponent(g.node)}/lxc/${g.vmid}/config`, { nameserver })
  // Now, without a restart. A symlink belongs to a resolver in the container, so it is left for the next start.
  const write = `[ -L /etc/resolv.conf ] && { echo HPX_LINK; exit 0; }
keep=$(grep -v -e '^[[:space:]]*nameserver' -e 'ts\\.net' /etc/resolv.conf 2>/dev/null)
{ [ -z "$keep" ] || printf '%s\\n' "$keep"; ${nameserver.split(' ').map(a => `echo "nameserver ${a}"`).join('; ')}; } > /etc/resolv.conf || exit 1
${LOOKUP_SCRIPT}`
  const r = await d.shell.run(g.node, inGuest(g.vmid, write, 30), 45_000).catch(() => null)
  const works = /^HPX_DNS_OK /m.test(r?.output ?? '')
  await d.audit('guest.dns.fix', `ct/${g.vmid}`, { ...by, node: g.node, was: seen.servers.join(' ') || 'none', nameserver, works })
  return {
    nameserver, works,
    message: works ? `Container ${g.vmid} now uses ${nameserver}, and name lookups inside it work.`
      : /^HPX_LINK/m.test(r?.output ?? '') || !r ? `Container ${g.vmid} is set to use ${nameserver}. It takes effect when the container restarts.`
        : `Container ${g.vmid} is set to use ${nameserver}, but a test lookup inside it did not work. Check that the container can reach that server.`,
  }
}
