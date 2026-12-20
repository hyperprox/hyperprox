/**
 * Real progress inside a long install step, read from the step's own output.
 *
 * An apt run tells us exactly how much work it has: its summary line ("3 upgraded, 40 newly installed, 0 to
 * remove ...") gives the package count, and every package is then downloaded ("Get:12 ..."), unpacked
 * ("Unpacking php8.4-fpm ...") and set up ("Setting up php8.4-fpm ..."). The percentage is those actions
 * done over those actions owed, counted from the lines apt and dpkg print, and nothing else. apt's own
 * machine-readable status lines (APT::Status-Fd: "dlstatus:" and "pmstatus:") are read the same way when a
 * script turns them on.
 *
 * Anything that cannot be counted (a curl download of unknown size, a wp-cli run, docker pulling images,
 * a list refresh) has no percentage at all: the page shows an indeterminate bar and the time spent.
 */

/** What the page shows under a running step. `percent` exists only when it was counted. */
export interface StepProgress {
  /** 'packages': an apt run with a known package count. 'working': running, but not measurable. */
  kind:     'packages' | 'working'
  /** 0-100, from package counts. Absent when kind is 'working'. Never estimated. */
  percent?: number
  /** One line saying what is happening now: "Downloading 12/40 packages", "Setting up php8.4-fpm". */
  stage:    string
  /** Package actions done and owed in the current apt run (download, unpack and set up per package). */
  done?:    number
  total?:   number
  /** The last few lines of output, cleaned of terminal codes. */
  tail:     string[]
}

export const TAIL_LINES = 8
const MAX_LINE = 240
const MAX_STAGE = 120

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[@-Z\\-_]/g
const SUMMARY = /^(\d+) upgraded, (\d+) newly installed, (\d+) to remove and \d+ not upgraded\.?$/
/** A package fetch, not an index fetch: "Get:12 http://host/debian trixie/main amd64 php8.4-fpm amd64 8.4.11-1 [2,018 kB]". */
const GET_PKG = /^Get:\d+\s+\S+\s+\S+\s+\S+\s+(\S+)\s+\S+\s+\S+\s+\[[^\]]+\]$/
const UNPACK  = /^Unpacking (\S+?)(?::[a-z0-9]+)? \(/
const SETUP   = /^Setting up (\S+?)(?::[a-z0-9]+)? \(/
const REMOVE  = /^Removing (\S+?)(?::[a-z0-9]+)? \(/
const DLSTATUS = /^dlstatus:[^:]*:[0-9.]+:Retrieving file (\d+) of (\d+)/
const PMSTATUS = /^pmstatus:([^:]+):[0-9.]+:(Unpacking|Installing|Preparing to configure|Setting up|Configuring|Removing|Installed|Configured)\b/
const LIST_REFRESH = /^(Hit|Get|Ign|Err):\d+ |^Fetched |^Reading package lists|^Building dependency tree|^Reading state information/

/** Counts, never lists: hostile output cannot make them large (each is capped at COUNT_CAP). */
interface AptRun { packages: number; removals: number; got: number; unpacked: number; setUp: number; removed: number; last: string }
/** No apt run is this big; a count past it is output that is not apt's, and is not believed. */
export const COUNT_CAP = 10_000
/** The longest unfinished line kept between chunks (a line with no end is cut, not stored whole). */
export const MAX_PARTIAL = 4 * MAX_LINE
const inc = (n: number, cap: number) => Math.min(n + 1, cap)

const clip = (s: string, n: number) => s.length > n ? `${s.slice(0, n - 1)}…` : s
const bare = (pkg: string) => pkg.replace(/:[a-z0-9]+$/, '')

/** Feed it a step's output as it arrives, in chunks of any size; read view() whenever. */
export class ProgressTracker {
  private partial = ''
  private tail: string[] = []
  private run: AptRun | null = null
  /** The run's count is exhausted (or the run ended); output after it is something else. */
  private runOver = false
  private refreshing = false
  private lastLine = ''

  feed(chunk: string): void {
    // A carriage return ends a line too: curl and wget redraw one line with it. Terminal codes are stripped per finished
    // line, so the unfinished one (at most MAX_PARTIAL long) is the only text looked at twice.
    const lines = (this.partial + chunk).split(/\r\n|\n|\r/)
    const rest = lines.pop() ?? ''
    this.partial = rest.length > MAX_PARTIAL ? rest.slice(-MAX_PARTIAL) : rest
    for (const l of lines) this.line(l.replace(ANSI, ''))
  }

  private line(raw: string): void {
    const l = raw.trim()
    if (!l) return
    const shown = clip(l, MAX_LINE)
    // A status-fd line is for us, not for a person: it updates the count but is not shown.
    const status = l.startsWith('dlstatus:') || l.startsWith('pmstatus:')
    if (!status) { this.tail.push(shown); if (this.tail.length > TAIL_LINES) this.tail.shift(); this.lastLine = shown }

    const sum = SUMMARY.exec(l)
    if (sum) {
      const packages = Math.min(Number(sum[1]) + Number(sum[2]), COUNT_CAP), removals = Math.min(Number(sum[3]), COUNT_CAP)
      this.run = packages + removals > 0 ? { packages, removals, got: 0, unpacked: 0, setUp: 0, removed: 0, last: '' } : null
      this.runOver = !this.run
      this.refreshing = false
      return
    }
    const run = this.run
    let m: RegExpExecArray | null
    if (run && !this.runOver) {
      if ((m = GET_PKG.exec(l))) { run.got = inc(run.got, run.packages); run.last = `Downloading ${m[1]}`; return this.settle() }
      if ((m = DLSTATUS.exec(l))) { run.got = Math.max(run.got, Math.min(Number(m[1]) || 0, run.packages)); return this.settle() }
      if ((m = UNPACK.exec(l)))   { run.unpacked = inc(run.unpacked, run.packages); run.last = `Unpacking ${bare(m[1])}`; return this.settle() }
      if ((m = SETUP.exec(l)))    { run.setUp = inc(run.setUp, run.packages); run.last = `Setting up ${bare(m[1])}`; return this.settle() }
      if ((m = REMOVE.exec(l)))   { run.removed = inc(run.removed, run.removals); run.last = `Removing ${bare(m[1])}`; return this.settle() }
      if ((m = PMSTATUS.exec(l))) {
        // Status-Fd repeats a package across its stages ("Installing", then "Installed"): only the first of each counts.
        const pkg = bare(m[1]), act = m[2]
        if (act === 'Installed' || act === 'Configured' || act === 'Preparing to configure') return
        if (act === 'Unpacking' || act === 'Installing') { run.unpacked = inc(run.unpacked, run.packages); run.last = `Unpacking ${pkg}` }
        else if (act === 'Removing') { run.removed = inc(run.removed, run.removals); run.last = `Removing ${pkg}` }
        else { run.setUp = inc(run.setUp, run.packages); run.last = `Setting up ${pkg}` }
        return this.settle()
      }
      return
    }
    this.refreshing = LIST_REFRESH.test(l)
  }

  /** A run whose every package is set up is over: what follows is not apt's. */
  private settle(): void {
    const c = this.counts()
    if (c && c.done >= c.total) this.runOver = true
  }

  private counts(): { done: number; total: number; got: number } | null {
    const r = this.run
    if (!r) return null
    // dpkg only starts once apt has every file, so the first unpack means the downloads are all in (cached ones print no Get).
    const got = r.unpacked || r.setUp ? r.packages : r.got
    const total = r.packages * 3 + r.removals
    const done = got + r.unpacked + r.setUp + r.removed
    return { done: Math.min(done, total), total, got }
  }

  view(): StepProgress {
    const tail = [...this.tail]
    const c = this.counts()
    if (c && this.run && !this.runOver) {
      const r = this.run
      const stage = r.unpacked || r.setUp || r.removed || !r.packages
        ? (r.last || (r.packages ? `Installing ${r.packages} packages` : `Removing ${r.removals} packages`))
        : `Downloading ${c.got}/${r.packages} packages`
      return { kind: 'packages', percent: Math.floor((c.done / c.total) * 100), stage: clip(stage, MAX_STAGE), done: c.done, total: c.total, tail }
    }
    const stage = this.refreshing ? 'Refreshing package lists' : (this.lastLine ? clip(this.lastLine, MAX_STAGE) : 'Starting')
    return { kind: 'working', stage, tail }
  }
}

/**
 * Takes secrets out of streamed output before it is kept anywhere: each value becomes ***. Output arrives in chunks,
 * so a secret can be split across two; the last (longest secret - 1) characters are held back until the next chunk
 * or flush(), and so are never shown before they have been checked whole.
 */
export class Redactor {
  private held = ''
  private readonly secrets: string[]
  private readonly keep: number
  constructor(values: Iterable<string>, minLength = 6) {
    this.secrets = [...new Set([...values].filter(v => typeof v === 'string' && v.length >= minLength))].sort((a, b) => b.length - a.length)
    this.keep = this.secrets.length ? this.secrets[0].length - 1 : 0
  }
  private scrub(t: string): string { for (const x of this.secrets) t = t.split(x).join('***'); return t }
  /** The part of the output so far that is safe to keep. */
  push(chunk: string): string {
    if (!this.secrets.length) return chunk
    const t = this.scrub(this.held + chunk)
    this.held = t.slice(Math.max(0, t.length - this.keep))
    return t.slice(0, t.length - this.held.length)
  }
  /** The rest, at the end of the output. */
  flush(): string { const t = this.scrub(this.held); this.held = ''; return t }
}
