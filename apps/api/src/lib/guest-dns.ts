// =============================================================================
//  HyperProx — the DNS server a new container gets, and whether an address can serve as one
//
//  A container created with no nameserver gets a copy of the node's own /etc/resolv.conf. On a node that runs Tailscale
//  that is 100.100.100.100, which only the node can reach, so every name lookup in the container fails. So every create
//  names a server: the one the person chose, else Settings → Naming & addresses, else the node's own servers when a
//  container can use them, else 1.1.1.1. bootstrap.sh follows the same order for HyperProx's own container.
// =============================================================================

import { isIP } from 'node:net'
import { readSavedNaming } from './naming'
import { isRemoteContext } from './clusters/context'

export const FALLBACK_DNS = '1.1.1.1'
const FALLBACK_DNS_V6 = '2606:4700:4700::1111'

export const isLoopback = (address: string) => /^127\./.test(address) || address === '::1'

/** Why a container cannot use this DNS server, in words that follow its address; null when it can. */
export function dnsProblem(address: string): string | null {
  const a = address.trim().toLowerCase()
  if (!isIP(a)) return 'is not an address'
  if (isLoopback(a)) return 'is a loopback address, which inside a container means the container itself'
  if (a === '100.100.100.100' || a.startsWith('fd7a:115c:a1e0:')) return 'is Tailscale\'s own DNS, which only a machine running Tailscale can reach'
  const cgnat = /^100\.(\d+)\./.exec(a)
  if (cgnat && Number(cgnat[1]) >= 64 && Number(cgnat[1]) <= 127) return 'is in Tailscale\'s range (100.64.0.0/10), which only a machine running Tailscale can reach'
  return a === '0.0.0.0' || a === '::' ? 'is not the address of a server' : null
}
export const dnsList = (v: unknown): string[] => (typeof v === 'string' ? v : '').split(/[\s,]+/).filter(Boolean)
/** What is wrong with the servers a person typed, as a sentence; null when all can be used (or none was typed). */
export function chosenDnsProblem(v: unknown): string | null {
  for (const a of dnsList(v)) { const p = dnsProblem(a); if (p) return `The DNS server ${a} ${p}. Choose another, or leave it blank.` }
  return null
}

/** The node's own DNS servers, as Proxmox reports them. */
export async function nodeDns(get: (path: string) => Promise<unknown>, node: string): Promise<string[]> {
  const r = await get(`/nodes/${encodeURIComponent(node)}/dns`) as { dns1?: unknown; dns2?: unknown; dns3?: unknown } | null
  return [r?.dns1, r?.dns2, r?.dns3].filter((x): x is string => typeof x === 'string' && x !== '')
}

/** Whether a guest's network lines give it IPv6 and no IPv4 at all, so an IPv4 server is one it cannot reach. */
export function ipv6Only(conf: Record<string, unknown>): boolean {
  const nets = Object.entries(conf).filter(([k, v]) => /^net\d+$/.test(k) && typeof v === 'string').map(([, v]) => String(v))
  const has = (key: string) => nets.some(n => { const v = new RegExp(`(?:^|,)${key}=([^,]+)`).exec(n)?.[1]; return !!v && v !== 'manual' })
  return !has('ip') && has('ip6')
}

/**
 * The `nameserver` value for a container about to be created on `node`: always at least one server, never one it cannot
 * reach. Throws when the person's own choice is such a server, rather than quietly using another. The saved settings
 * describe the home network, so another cluster's containers go by their node. `v6`: the container has IPv6 only.
 */
export async function containerNameserver(
  get: (path: string) => Promise<unknown>, node: string, chosen?: unknown,
  { saved = readSavedNaming, v6 = false }: { saved?: () => Promise<{ dns: string[] } | null>; v6?: boolean } = {},
): Promise<string> {
  const bad = chosenDnsProblem(chosen)
  if (bad) throw new Error(`${bad} Nothing was created.`)
  const usable = (l: string[] | undefined) => (l ?? []).filter(a => !dnsProblem(a) && (!v6 || isIP(a) === 6))
  const picks = [
    async () => dnsList(chosen),
    async () => isRemoteContext() ? [] : usable((await saved())?.dns),
    async () => usable(await nodeDns(get, node)),
  ]
  for (const pick of picks) {
    const l = await pick().catch(() => [])
    if (l.length) return l.slice(0, 3).join(' ')
  }
  return v6 ? FALLBACK_DNS_V6 : FALLBACK_DNS
}

/**
 * The `nameserver` to set on a VM cloned from a cloud-init template; undefined leaves it as it is. The template's own
 * stands. With none there Proxmox puts the node's servers into cloud-init, on DHCP too, so a DHCP clone is left alone
 * only while the node's can be used.
 */
export async function cloneNameserver(get: (path: string) => Promise<unknown>, node: string, o: { chosen?: string; template?: unknown; dhcp: boolean }): Promise<string | undefined> {
  if (!dnsList(o.chosen).length) {
    if (dnsList(o.template).length) return undefined
    if (o.dhcp && !(await nodeDns(get, node).catch(() => [])).some(a => dnsProblem(a))) return undefined
  }
  return containerNameserver(get, node, o.chosen)
}

// ── can a site look names up? ────────────────────────────────────────────────

export interface HealthCheck { url: string; ok: boolean; detail: string; /** It could not be checked: neither good nor bad. */ skipped?: boolean }

/** Two unrelated names, so one provider's bad day does not read as broken DNS. */
export const LOOKUP_SCRIPT = `command -v getent >/dev/null || { echo HPX_DNS_UNKNOWN; exit 0; }
for n in wordpress.org debian.org; do timeout 6 getent ahosts "$n" >/dev/null 2>&1 && { echo "HPX_DNS_OK $n"; exit 0; }; done
echo "HPX_DNS_BAD $(awk '$1 == "nameserver" { print $2 }' /etc/resolv.conf | tr '\\n' ' ')"
`
/** The part of a website's health a visitor's request cannot show: the site's own calls out (updates, plug-ins, mail) need names. */
export async function siteLookup<S>(site: S, run: (site: S, script: string, timeoutMs?: number) => Promise<{ code: number | null; output: string }>): Promise<HealthCheck> {
  const url = 'Name lookups from inside the container'
  const skipped = (why: string): HealthCheck => ({ url, ok: true, skipped: true, detail: `were not checked: ${why}` })
  try {
    const { output } = await run(site, LOOKUP_SCRIPT, 30_000)
    if (/^HPX_DNS_OK /m.test(output)) return { url, ok: true, detail: 'work' }
    const bad = /^HPX_DNS_BAD(.*)$/m.exec(output)
    if (!bad) return skipped('the container has no tool to test them with.')
    const servers = dnsList(bad[1])
    const why = servers.map(a => { const p = dnsProblem(a); return p ? ` ${a} ${p}.` : '' }).join('')
    return { url, ok: false, detail: `fail, so pages that call other sites hang. ${servers.length ? `Its DNS server is ${servers.join(', ')}.` : 'It has no DNS server.'}${why}` }
  } catch (e) { return skipped(String(e instanceof Error ? e.message : e).slice(0, 160)) }
}
