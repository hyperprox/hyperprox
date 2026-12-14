// Accepting a storage that is full on purpose. It uses the ordinary accepted-warnings store (a code per storage), so
// the same list that greys Ceph checks also silences "media-hdd is 82% full" everywhere: the dashboard verdict and
// list, the bell and Monitoring. Pure, so the dashboard logic and its tests can load it directly.

/** From this share on a storage is a warning, and so is something that can be accepted. */
export const STORAGE_WARN_PCT = 80

/** The accepted-warnings code for a storage: upper case, digits and underscores ("media-hdd" is STORAGE_FULL_MEDIA_HDD). */
export function storageCode(name: string): string {
  return ('STORAGE_FULL_' + name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')).replace(/_+$/, '').slice(0, 64)
}

export type AcceptedMap = Record<string, unknown> | null | undefined

export const storageAccepted = (name: string, accepted: AcceptedMap): boolean => !!accepted?.[storageCode(name)]

/** Prometheus's pool-usage alert ("media-hdd is 82% full") for a storage that was accepted. */
export function isAcceptedFullAlert(a: { name?: string; summary?: string }, accepted: AcceptedMap): boolean {
  if (a.name !== 'CephPoolHighUsage' || !accepted) return false
  const m = /^(.+?) is \d+% full/.exec(a.summary ?? '')
  return !!m && storageAccepted(m[1], accepted)
}

/** The accepted-warnings code for a Prometheus alert by name ("NodeHighCPU" is ALERT_NODE_HIGH_CPU); every node's copy of it is accepted together. */
export function alertCode(name: string): string {
  return ('ALERT_' + name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toUpperCase().replace(/[^A-Z0-9]+/g, '_')).replace(/_+$/, '').slice(0, 64)
}

/** The storage an "X is N% full" pool alert is about, as its accepted-warnings code; null for any other alert. */
export function fullAlertCode(a: { name?: string; summary?: string }): string | null {
  if (a.name !== 'CephPoolHighUsage') return null
  const m = /^(.+?) is \d+% full/.exec(a.summary ?? '')
  return m ? storageCode(m[1]) : null
}

/** An alert the owner accepted: the pool alert through its storage, any other through its own name. */
export function isAcceptedAlert(a: { name?: string; summary?: string }, accepted: AcceptedMap): boolean {
  if (!accepted) return false
  const full = fullAlertCode(a)
  return !!accepted[full ?? alertCode(a.name ?? '')]
}
