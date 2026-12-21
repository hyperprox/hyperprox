// "The newest read wins" for a plug-in page that reads on a timer and again when the user asks. A background poll is
// skipped while another read is still out, but a forced read (Refresh, or the read after a fix) is never dropped: it
// starts at once and the older answer, when it arrives, is ignored so it cannot overwrite the newer one.

export interface ReadGate {
  /** Begin a read. Returns its ticket, or null when a background poll should be skipped because a read is already out. */
  start(force: boolean): number | null
  /** True while this ticket is still the newest read, so its answer may be shown. */
  isLatest(ticket: number): boolean
  /** The read is over. Only the newest read clears the "reading" state. */
  done(ticket: number): void
  /** True while the newest read has not finished. */
  busy(): boolean
}

export function createReadGate(): ReadGate {
  let latest = 0
  let out = false
  return {
    start(force) {
      if (out && !force) return null
      out = true
      return ++latest
    },
    isLatest: ticket => ticket === latest,
    done(ticket) { if (ticket === latest) out = false },
    busy: () => out,
  }
}
