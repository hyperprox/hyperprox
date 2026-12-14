// Everything the bell lists, from every source, in one place. The dashboard used to show these as its own
// "Needs attention" section; they live in the bell now, and the count on the bell is the length of this list.
// Warnings the owner accepted are never here: they are removed upstream (mergeAlerts / cephAlerts), and a
// plug-in or cluster item cannot be an accepted one.
import { alertLink } from './monitoring-title'
import { pluginKind, type PluginReading } from './plugin-status'

export type BellTone = 'crit' | 'warn' | 'info'
export interface BellItem { key: string; source: 'alert' | 'updates' | 'cluster' | 'plugin'; tone: BellTone; title: string; detail?: string; href: string; hrefLabel: string }

export interface BellAlertIn { name: string; severity: string; state: string; node?: string | null; summary?: string; description?: string; firedAt?: string }
/** One line of GET /api/clusters/overview's `attention`, from every cluster. */
export interface ClusterAttentionIn { clusterId: string; clusterName: string; kind: 'home' | 'remote'; severity: 'warn' | 'crit' | 'info'; title: string; detail: string }
export interface PluginIn extends PluginReading { id: string; name: string; hasDetail?: boolean; loading?: boolean }

const RANK: Record<BellTone, number> = { crit: 0, warn: 1, info: 2 }

/** Where an all-clusters line is dealt with: the Updates page for updates, Backups for a backup, else the cluster. */
export function clusterAttentionLink(a: Pick<ClusterAttentionIn, 'clusterId' | 'kind' | 'title'>): { href: string; hrefLabel: string } {
  const remote = a.kind === 'remote'
  if (/updates/i.test(a.title)) return { href: remote ? `/clusters/${a.clusterId}/updates` : '/updates', hrefLabel: 'Open Updates' }
  if (/backup/i.test(a.title) && !remote) return { href: '/backups', hrefLabel: 'Open Backups' }
  return remote ? { href: `/clusters/${a.clusterId}`, hrefLabel: 'Open the cluster' } : { href: '/infrastructure', hrefLabel: 'Open Infrastructure' }
}

export function mergeBellItems(input: {
  alerts: BellAlertIn[] | null
  attention: ClusterAttentionIn[] | null
  plugins: PluginIn[] | null
  /** More than one cluster is known: say which one a line is about. */
  multi?: boolean
}): BellItem[] {
  const out: BellItem[] = []
  for (const a of input.alerts ?? []) {
    if (a.state !== 'firing') continue
    const link = alertLink({ name: a.name, node: a.node ?? undefined })
    out.push({
      key: `alert-${a.name}-${a.node ?? ''}`, source: 'alert', tone: a.severity === 'critical' ? 'crit' : a.severity === 'warning' ? 'warn' : 'info',
      title: a.summary && a.summary !== a.name ? a.summary : a.name, detail: a.description || (a.node ? `On ${a.node}` : undefined),
      href: link.href ?? '/monitoring', hrefLabel: link.hrefLabel ?? 'Open Monitoring',
    })
  }
  for (const c of input.attention ?? []) {
    const link = clusterAttentionLink(c)
    out.push({
      key: `cluster-${c.clusterId}-${c.title}`, source: /updates/i.test(c.title) ? 'updates' : 'cluster', tone: c.severity,
      title: input.multi ? `${c.title} (${c.clusterName})` : c.title, detail: c.detail, ...link,
    })
  }
  for (const p of input.plugins ?? []) {
    if (p.loading) continue
    const kind = pluginKind(p)
    if (kind !== 'unreachable' && kind !== 'attention') continue
    out.push({
      key: `plugin-${p.id}`, source: 'plugin', tone: kind === 'unreachable' || p.tone === 'bad' ? 'crit' : 'warn',
      title: kind === 'unreachable' ? `${p.name} is not reachable` : `${p.name}: ${p.headline ?? 'needs a look'}`,
      href: p.hasDetail === false ? '/plugins' : `/plugins/${p.id}`, hrefLabel: `Open ${p.name}`,
    })
  }
  // Stable: worst first, each group keeps the order it arrived in.
  return out.map((x, i) => [x, i] as const).sort((a, b) => RANK[a[0].tone] - RANK[b[0].tone] || a[1] - b[1]).map(([x]) => x)
}

export function bellSummary(items: BellItem[] | null): { count: number; tone: BellTone | 'none'; label: string } {
  if (items === null) return { count: 0, tone: 'none', label: 'Needs attention' }
  const tone = items.some(i => i.tone === 'crit') ? 'crit' : items.some(i => i.tone === 'warn') ? 'warn' : items.length ? 'info' : 'none'
  return { count: items.length, tone, label: items.length ? `Needs attention: ${items.length} item${items.length === 1 ? '' : 's'}` : 'Needs attention: nothing' }
}

/**
 * Prometheus's whole-cluster Ceph alert says the same thing as Ceph's own checks. With the checks listed it is already
 * dropped (mergeAlerts); when every check was accepted none is listed, so it must go too, or an accepted warning would
 * come back through it.
 */
export function withoutAcceptedCephAlert<A extends { name: string }>(alerts: A[] | null, ceph: { health?: { status?: string; checks?: Record<string, unknown> } } | null | undefined, accepted: Record<string, unknown> | null | undefined): A[] | null {
  if (!alerts) return alerts
  const keys = Object.keys(ceph?.health?.checks ?? {})
  if (!keys.length || !keys.every(k => accepted?.[k])) return alerts
  return alerts.filter(a => !/^CephHealth(Warning|Error)$/.test(a.name))
}
