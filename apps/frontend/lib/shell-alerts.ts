// What the alerts bell shows. Pure, so it can be tested. The list is the same one the Monitoring page counts:
// Prometheus's alerts, the website alerts and Ceph's health checks (mergeAlerts), so the two never disagree.
import { cephAlerts, withCephAlerts, type CephAlert, type CephReading } from './monitoring-title'
import { isAcceptedFullAlert } from './storage-accept'

export interface BellAlert { name: string; severity: string; state: string; node?: string | null; summary?: string; firedAt?: string }
export type BellTone = 'none' | 'info' | 'warn' | 'crit'

/** The count of alerts firing now, the worst tone among them, the newest few, and the words for the button's label. */
export function alertSummary(alerts: BellAlert[] | null | undefined, show = 8): { count: number; tone: BellTone; recent: BellAlert[]; label: string } {
  const firing = (alerts ?? []).filter(a => a.state === 'firing')
  const tone: BellTone = firing.some(a => a.severity === 'critical') ? 'crit' : firing.some(a => a.severity === 'warning') ? 'warn' : firing.length ? 'info' : 'none'
  const recent = [...firing].sort((a, b) => Date.parse(b.firedAt ?? '') - Date.parse(a.firedAt ?? '') || 0).slice(0, show)
  const label = alerts === null || alerts === undefined ? 'Alerts' : firing.length === 0 ? 'Alerts: none firing' : `Alerts: ${firing.length} firing`
  return { count: firing.length, tone, recent, label }
}

/**
 * The current alerts, as Monitoring lists and counts them: Prometheus's, then the websites', then Ceph's checks
 * (an accepted check left out, Prometheus's whole-cluster Ceph alert dropped when the checks are shown). Null when
 * nothing answered at all, so "nothing is firing" is never claimed without a reading.
 */
export function mergeAlerts<A extends { name: string }>(prom: A[] | null, site: A[], ceph: CephReading | null | undefined, accepted: Record<string, unknown> | null | undefined): Array<A | CephAlert> | null {
  const checks = cephAlerts(ceph, accepted ?? {})
  if (prom === null && !site.length && !checks.length) return null
  // A storage the owner accepted as full on purpose (lib/storage-accept.ts) is left out too.
  const live = (prom ?? []).filter(a => !isAcceptedFullAlert(a as { name?: string; summary?: string }, accepted))
  return withCephAlerts([...live, ...site], checks)
}
