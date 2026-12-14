// The words beside the big stream number on the Plex page (the number is drawn once, separately; none for 0 streams).
// Counts merged cards, and says the raw session count only when it differs.
export function streamsRunningText(cards: number, sessions: number): string {
  const head = cards === 0 ? 'No streams running' : cards === 1 ? 'stream running' : 'streams running'
  return cards > 0 && sessions > cards ? `${head} (${sessions} sessions)` : head
}

/** "3,108 items in 19 libraries": the total line on the Libraries card. */
export function librariesTotalText(counts: number[]): string {
  const items = counts.reduce((n, c) => n + c, 0).toLocaleString('en-US')
  return `${items} ${counts.length === 1 ? 'item' : 'items'} in ${counts.length} ${counts.length === 1 ? 'library' : 'libraries'}`
}
