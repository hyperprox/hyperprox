// What the alerts bell shows, from the Prometheus alert list. Pure, so it can be tested.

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
