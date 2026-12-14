// What the History tab shows of a timeline: the filter chips and the day groups (in the reader's own timezone).
import type { TimelineCategory, TimelineItem } from './types'

export const TIMELINE_FILTERS: Array<{ id: TimelineCategory | 'all'; label: string }> = [
  { id: 'all', label: 'All' }, { id: 'power', label: 'Power' }, { id: 'moves', label: 'Moves' },
  { id: 'backups', label: 'Backups' }, { id: 'config', label: 'Config' }, { id: 'hyperprox', label: 'HyperProx' },
]

export function filterItems(items: TimelineItem[], f: TimelineCategory | 'all'): TimelineItem[] {
  return f === 'all' ? items : items.filter(i => i.category === f)
}

/** "Today", "Yesterday", or the date, by the day the event fell on in `tz` (default: the browser's). Input is newest first. */
export function groupByDay(items: TimelineItem[], now: Date = new Date(), tz?: string): Array<{ day: string; label: string; items: TimelineItem[] }> {
  const key = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
  const today = key(now), yesterday = key(new Date(now.getTime() - 86_400_000))
  const out: Array<{ day: string; label: string; items: TimelineItem[] }> = []
  for (const it of items) {
    const d = new Date(it.at), k = key(d)
    let g = out[out.length - 1]
    if (!g || g.day !== k) {
      g = { day: k, label: k === today ? 'Today' : k === yesterday ? 'Yesterday' : new Intl.DateTimeFormat(undefined, { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(d), items: [] }
      out.push(g)
    }
    g.items.push(it)
  }
  return out
}

export const timeOf = (iso: string, tz?: string) => new Intl.DateTimeFormat(undefined, { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(new Date(iso))
