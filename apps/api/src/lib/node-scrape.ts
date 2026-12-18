// =============================================================================
//  HyperProx — "is the node down, or can HyperProx just not read it?"
//
//  Two different things used to share one alert. Proxmox (corosync, the cluster status) is the only source that
//  can say a node is down. A failed node_exporter scrape only says HyperProx cannot read that node's live stats:
//  the exporter is missing, or the address in the metrics list does not answer from here. That is a notice with a
//  reason and a fix, never "Node X is down", and never a problem that counts toward "needs you".
//
//  The pure parts (classifying a scrape error, ordering addresses, reconciling alerts with Proxmox) are tested
//  with fixtures; the production parts read Prometheus' target list and the Proxmox node list.
// =============================================================================

import axios from 'axios'
import { prometheusBase } from './service-health'
import { readTargets, writeTargets, targetsDir } from './targets'

export type ScrapeReason = 'no-exporter' | 'unreachable' | 'timeout' | 'unknown'

/** What a reason means, in words for the page. */
export const SCRAPE_REASON_TEXT: Record<ScrapeReason, string> = {
  'no-exporter': 'The node answers, but nothing serves its stats on port 9100: node_exporter is not installed or not running.',
  'unreachable': 'The address in the metrics list cannot be reached from HyperProx (no route). HyperProx may reach this node on another address.',
  'timeout':     'The node did not answer on port 9100 in time: a firewall drops it, or HyperProx is trying an address it cannot reach.',
  'unknown':     'The last scrape failed.',
}

/** Prometheus' lastError for a target, read as a reason. */
export function scrapeReason(lastError: string | undefined | null): ScrapeReason {
  const e = String(lastError ?? '').toLowerCase()
  if (!e) return 'unknown'
  if (/connection refused|server returned http status 404|status 404/.test(e)) return 'no-exporter'
  if (/deadline exceeded|i\/o timeout|timed out|timeout/.test(e)) return 'timeout'
  if (/no route to host|network is unreachable|host is unreachable|no such host|connection reset/.test(e)) return 'unreachable'
  return 'unknown'
}

// ── addresses ────────────────────────────────────────────────────────────────

function ipv4(a: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a)
  if (!m) return null
  const o = m.slice(1).map(Number)
  return o.every(x => x <= 255) ? o : null
}

/** 0 = LAN (RFC 1918), 1 = tailnet / CGNAT (100.64.0.0/10), 2 = anything else. Loopback and link-local are never candidates. */
export function addressRank(a: string): 0 | 1 | 2 | null {
  const o = ipv4(a)
  if (!o) return a.includes(':') && !/^(::1$|fe80:)/i.test(a) ? 2 : null
  if (o[0] === 127 || (o[0] === 169 && o[1] === 254) || o[0] === 0) return null
  if (o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168)) return 0
  if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return 1
  return 2
}

/** The addresses worth trying for a node, in order: LAN, then the tailnet, then others. Duplicates and unusable ones go. */
export function orderAddresses(list: Array<string | null | undefined>): string[] {
  const seen = new Set<string>()
  const out: Array<{ a: string; r: number; i: number }> = []
  list.forEach((raw, i) => {
    const a = String(raw ?? '').trim().replace(/\/\d+$/, '')
    if (!a || seen.has(a)) return
    const r = addressRank(a)
    if (r === null) return
    seen.add(a)
    out.push({ a, r, i })
  })
  return out.sort((x, y) => x.r - y.r || x.i - y.i).map(x => x.a)
}

/** The first address that answers, tried in the order given. Null when none does. */
export async function firstAnswering(candidates: string[], answers: (address: string) => Promise<boolean>): Promise<string | null> {
  for (const a of candidates) if (await answers(a).catch(() => false)) return a
  return null
}

/** The host part of a "host:port" target ("[v6]:port" too). */
export function targetHost(target: string): string {
  const v6 = /^\[([^\]]+)\](?::\d+)?$/.exec(target)
  if (v6) return v6[1]
  return target.replace(/:\d+$/, '')
}

/** nodes.json with this node's entry pointed at `address` (port 9100). Every other entry is kept exactly. */
export function retargetNode(existing: any[], node: string, address: string): any[] {
  const host = address.includes(':') ? `[${address}]` : address
  const entry = { targets: [`${host}:9100`], labels: { node } }
  let replaced = false
  const out = (Array.isArray(existing) ? existing : []).map(e => {
    if (e?.labels?.node !== node) return e
    replaced = true
    return { ...e, targets: entry.targets, labels: { ...(e.labels ?? {}), node } }
  })
  return replaced ? out : [...out, entry]
}

// ── reconciling with Proxmox ─────────────────────────────────────────────────

export interface PveNode { node: string; status?: string }
export interface ScrapeTarget { labels?: Record<string, string>; scrapeUrl?: string; lastError?: string; health?: string; lastScrape?: string }

export interface ScrapeIssue {
  node: string
  /** The address Prometheus is trying. */
  address: string | null
  reason: ScrapeReason
  /** Prometheus' own words. */
  error: string
  words: string
  /** The fixes worth offering, most likely first. */
  fixes: Array<'install-exporter' | 'use-address'>
}

/**
 * Nodes Proxmox reports online whose node_exporter scrape is failing. A node Proxmox reports offline is not listed:
 * it is down, and that is said from Proxmox's own status. A node Proxmox does not name (another cluster's) is left alone.
 */
export function scrapeIssues(targets: ScrapeTarget[], nodes: PveNode[]): ScrapeIssue[] {
  const online = new Set(nodes.filter(n => n.status === 'online').map(n => n.node))
  const out: ScrapeIssue[] = []
  for (const t of targets ?? []) {
    const node = t?.labels?.node
    if (t?.labels?.job !== 'node' || !node || t.health !== 'down' || !online.has(node)) continue
    if (out.some(o => o.node === node)) continue
    const reason = scrapeReason(t.lastError)
    let address: string | null = null
    try { address = t.scrapeUrl ? new URL(t.scrapeUrl).hostname.replace(/^\[|\]$/g, '') : null } catch { address = null }
    if (!address && t.labels?.instance) address = targetHost(t.labels.instance)
    out.push({
      node, address, reason, error: String(t.lastError ?? ''), words: SCRAPE_REASON_TEXT[reason],
      fixes: reason === 'no-exporter' ? ['install-exporter', 'use-address'] : ['use-address', 'install-exporter'],
    })
  }
  return out.sort((a, b) => a.node.localeCompare(b.node))
}

export interface MappedAlert {
  name: string; severity: string; state: string; node: string; summary: string; description: string; firedAt?: string
  /** The cluster the alert is about: the rule's hpx_cluster label, or 'home' when it has none. */
  cluster?: string
  /** Where a NodeDown came from (the rule's source label): 'proxmox' (pve_up said 0) or 'scrape' (no Proxmox status, scrape failed). */
  source?: string
}

export const HOME_CLUSTER = 'home'

/** Each cluster's own Proxmox node list, by cluster id ('home' for home). Null or missing: that list could not be read. */
export type ClusterNodeLists = Record<string, PveNode[] | null | undefined>

export const STATS_ALERT = 'NodeStatsUnreadable'
export const statsSummary = (node: string) => `HyperProx can't read live stats from ${node}`
const STATS_DESCRIPTION = 'Proxmox reports this node online; only its live stats (node_exporter) cannot be read. Open the dashboard notice for the reason and a fix.'

/** The Proxmox name of an alert's node: a remote's series say "<node>@<cluster>" (clusters/overview remoteNodeLabel). */
export function proxmoxNodeName(node: string, cluster: string): string {
  const suffix = `@${cluster}`
  return cluster !== HOME_CLUSTER && node.endsWith(suffix) ? node.slice(0, -suffix.length) : node
}

/**
 * A NodeDown stands unless HyperProx's own Proxmox node list FOR THAT CLUSTER shows the node online; then it becomes the
 * softer notice. That holds for both rules: Proxmox's status through the exporter (source proxmox) can lag the API, and
 * the scrape-only rule (source scrape) fires exactly when there is no Proxmox status, so only the API can clear it.
 * A cluster whose list cannot be read softens nothing, with one exception: the old scrape-only rule (no source label,
 * a description naming node_exporter, still loaded on an install whose rule file is older) on the home cluster, since
 * that rule fired on a failed scrape alone. A real outage is never turned into an info notice.
 */
export function reconcileNodeAlerts(alerts: MappedAlert[], lists: ClusterNodeLists): MappedAlert[] {
  const out: MappedAlert[] = []
  for (const a of alerts) {
    if (a.name !== 'NodeDown') { out.push(a); continue }
    const cluster = a.cluster || HOME_CLUSTER
    const list = lists[cluster]
    const online = Array.isArray(list) && list.some(n => n.node === proxmoxNodeName(a.node, cluster) && n.status === 'online')
    const legacy = cluster === HOME_CLUSTER && !a.source && /node_exporter/i.test(a.description)
    if (online || legacy) {
      out.push({ ...a, name: STATS_ALERT, severity: 'info', summary: statsSummary(a.node), description: STATS_DESCRIPTION })
      continue
    }
    out.push(a)
  }
  // One notice per node: the rule's own and a softened old one are the same thing.
  const seen = new Set<string>()
  return out.filter(a => {
    if (a.name !== STATS_ALERT) return true
    const key = `${a.cluster || HOME_CLUSTER}\u0000${a.node}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** The clusters whose node lists a reconcile needs: those of the NodeDown alerts. */
export function nodeDownClusters(alerts: MappedAlert[]): string[] {
  return [...new Set(alerts.filter(a => a.name === 'NodeDown').map(a => a.cluster || HOME_CLUSTER))]
}

/** Read each cluster's node list; one that throws (or is not registered) is null, never a guess. */
export async function readNodeLists(clusters: string[], read: (cluster: string) => Promise<PveNode[] | null>): Promise<ClusterNodeLists> {
  const out: ClusterNodeLists = {}
  await Promise.all(clusters.map(async c => {
    try { const l = await read(c); out[c] = Array.isArray(l) ? l : null } catch { out[c] = null }
  }))
  return out
}

// ── production ───────────────────────────────────────────────────────────────

export async function promTargets(base = prometheusBase()): Promise<ScrapeTarget[]> {
  const { data } = await axios.get(`${base}/api/v1/targets`, { params: { state: 'active' }, timeout: 5000 })
  return (data?.data?.activeTargets ?? []).map((t: any) => ({
    labels: { ...(t.discoveredLabels ?? {}), ...(t.labels ?? {}) }, scrapeUrl: t.scrapeUrl, lastError: t.lastError, health: t.health, lastScrape: t.lastScrape,
  }))
}

/** Does node_exporter answer at this address? (Its build-info line, not just an open port.) */
export async function exporterAnswers(address: string, timeoutMs = 3000): Promise<boolean> {
  const host = address.includes(':') ? `[${address}]` : address
  try {
    const r = await fetch(`http://${host}:9100/metrics`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) return false
    return /^node_exporter_build_info/m.test(await r.text())
  } catch { return false }
}

export interface UseAddressDeps {
  /** Every address Proxmox knows for the node (its cluster address, its interfaces). */
  addresses(node: string): Promise<string[]>
  answers(address: string): Promise<boolean>
  reload(): Promise<void>
  dir?: string
}

export class ScrapeRefusal extends Error { constructor(message: string, public status = 409) { super(message) } }

/** Point the metrics list at the first of the node's addresses whose node_exporter answers. */
export async function useAnsweringAddress(node: string, d: UseAddressDeps): Promise<{ node: string; address: string; tried: string[] }> {
  const dir = d.dir ?? targetsDir()
  const current = readTargets('nodes.json', dir).find((e: any) => e?.labels?.node === node)
  const currentHost = current?.targets?.[0] ? targetHost(String(current.targets[0])) : null
  const tried = orderAddresses([...(await d.addresses(node)), currentHost])
  if (!tried.length) throw new ScrapeRefusal(`No address is known for ${node}.`, 404)
  const pick = await firstAnswering(tried, d.answers)
  if (!pick) throw new ScrapeRefusal(`None of ${node}'s addresses (${tried.join(', ')}) answers on port 9100. Install the exporter on ${node} first.`)
  writeTargets('nodes.json', retargetNode(readTargets('nodes.json', dir), node, pick), dir)
  await d.reload()
  return { node, address: pick, tried }
}

export interface UseAddressAudit { (action: string, details: Record<string, unknown>): Promise<void> }

let useAddressBusy = false

/**
 * useAnsweringAddress, one at a time and audited. A second call while one runs is refused (409): both would rewrite
 * nodes.json. The attempt is recorded BEFORE anything is probed or written (and nothing happens if it cannot be);
 * the result, success or failure, after.
 */
export async function useAnsweringAddressAudited(node: string, d: UseAddressDeps, audit: UseAddressAudit, by?: string | null): Promise<{ node: string; address: string; tried: string[] }> {
  if (useAddressBusy) throw new ScrapeRefusal('Another address change for the metrics list is running. Try again in a moment.', 409)
  useAddressBusy = true
  try {
    await audit('monitoring.node_address.attempt', { by: by ?? null, node })
    let r: { node: string; address: string; tried: string[] }
    try { r = await useAnsweringAddress(node, d) } catch (e: any) {
      await audit('monitoring.node_address.result', { by: by ?? null, node, ok: false, error: String(e?.message ?? e) }).catch(() => { /* the attempt is on record */ })
      throw e
    }
    await audit('monitoring.node_address.result', { by: by ?? null, node, ok: true, address: r.address })
    return r
  } finally { useAddressBusy = false }
}
