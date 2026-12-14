// What one cluster's card on the Command center says, worked out from the overview's panel and nothing else. Kept free of
// components so it can be tested: the verdict (the same scale as the dashboard's ring), the three gauges, the two count
// lines and the single "needs you" line. The full list of what is wrong lives in the bell; the card gives the headline.
import { clusterHealth, levelOf, type Level } from './dashboard-glance'
import type { ClusterPanel } from './clusters'

export interface CardGauge { label: 'CPU' | 'Memory' | 'Storage'; pct: number | null; level: Level }
export interface CardSummary {
  level: Level
  word: string
  /** The reasons behind the ring's colour, in words. */
  reasons: string[]
  gauges: CardGauge[]
  nodesLine: string
  guestsLine: string
  /** One line: what needs the owner, or that nothing does. */
  needsYou: string
  /** True when `needsYou` is a problem (so the card can draw it as one). */
  needsAction: boolean
  reachable: boolean
  /** Where the card goes: home's dashboard, or the remote's own. */
  href: string
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export function cardHref(p: Pick<ClusterPanel, 'id' | 'kind'>): string { return p.kind === 'home' ? '/dashboard' : `/clusters/${p.id}` }

export function cardSummary(p: ClusterPanel): CardSummary {
  const gauge = (label: CardGauge['label'], v: number | null): CardGauge => ({ label, pct: v === null || !Number.isFinite(v) ? null : Math.max(0, Math.min(100, Math.round(v))), level: v === null ? 'good' : levelOf(v) })
  const gauges = [gauge('CPU', p.cpuPct), gauge('Memory', p.memPct), gauge('Storage', p.storagePct)]
  const base = { gauges, nodesLine: `${p.nodes.online} of ${p.nodes.total} ${p.nodes.total === 1 ? 'node' : 'nodes'} online`, guestsLine: `${p.guests.running} ${p.guests.running === 1 ? 'guest' : 'guests'} running`, reachable: p.reachable, href: cardHref(p) }
  if (!p.reachable) {
    return { ...base, level: 'bad', word: 'Not answering', reasons: ['not answering'], needsYou: p.error ? (/^not answering/i.test(p.error) ? p.error : `Not answering: ${p.error}`) : 'Not answering right now.', needsAction: true, nodesLine: 'nodes unknown', guestsLine: 'guests unknown' }
  }
  const events = p.attention.filter(a => a.severity !== 'info').map(a => ({ tone: a.severity === 'crit' ? 'bad' as const : 'warn' as const }))
  const h = clusterHealth({ nodesOnline: p.nodes.online, nodesTotal: p.nodes.total, quorate: p.quorum === 'lost' ? false : p.quorum === 'ok' ? true : null,
    cpuPct: p.cpuPct ?? 0, memPct: p.memPct ?? 0, storagePct: p.storagePct, events })
  // The most serious item leads: critical before warning, then the order the overview gave.
  const ranked = [...p.attention].filter(a => a.severity !== 'info').sort((a, b) => (a.severity === 'crit' ? 0 : 1) - (b.severity === 'crit' ? 0 : 1))
  let needsYou = 'Nothing needs you.'
  let needsAction = false
  if (ranked.length) {
    needsAction = true
    needsYou = ranked.length === 1 ? ranked[0].title : `${ranked[0].title} and ${plural(ranked.length - 1, 'other item')}`
  } else if (h.reasons.length) {
    needsAction = true
    needsYou = h.reasons[0][0].toUpperCase() + h.reasons[0].slice(1)
  } else if (p.updates?.security) {
    needsAction = true
    needsYou = `${plural(p.updates.security, 'security update')} waiting`
  }
  return { ...base, level: h.level, word: h.word, reasons: h.reasons, needsYou, needsAction }
}

/** Cards in the order they are drawn: home first, then the remotes as given. Pure, so a sort rule has one place. */
export function orderedPanels<T extends { kind: 'home' | 'remote' }>(panels: T[]): T[] {
  return [...panels.filter(p => p.kind === 'home'), ...panels.filter(p => p.kind !== 'home')]
}
