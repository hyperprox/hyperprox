// Network rates for the Infrastructure list. Proxmox's /cluster/resources gives each guest's netin / netout as
// cumulative byte counters, so a rate needs two samples. The list is already polled every few seconds; each poll
// is one sample, so this adds no request to Proxmox. A small per-guest history (one point a minute for 30 minutes)
// feeds the sparkline. Counter resets (a guest restart, or a counter that went backwards) skip that interval
// instead of showing a huge or negative rate.

export const NET_BUCKET_MS = 60_000
export const NET_BUCKETS = 30
/** Longest gap between two samples that still counts as one interval (a paused poller must not smear a rate). */
const MAX_GAP_MS = 120_000
/** The "current" rate averages the intervals of this long a window, so one jittery poll does not flicker. */
const CURRENT_WINDOW_MS = 30_000

export interface NetCounters { t: number; netin: number; netout: number; uptime: number }
export interface NetReading {
  /** Bytes per second now; null when the guest is stopped or there is no usable interval yet. */
  in: number | null; out: number | null
  /** The last 30 minutes, one value per minute (bytes per second), oldest first; 0 where nothing was seen. */
  histIn: number[]; histOut: number[]
}

/** Bytes per second between two samples, or null when the interval cannot be trusted. */
export function intervalRate(prev: NetCounters, cur: NetCounters): { in: number; out: number; dt: number } | null {
  const dt = cur.t - prev.t
  if (dt <= 0 || dt > MAX_GAP_MS) return null
  // A restarted guest starts its counters again; so does a counter that wrapped. Either way, no rate for this interval.
  if (cur.uptime < prev.uptime || cur.netin < prev.netin || cur.netout < prev.netout) return null
  return { in: (cur.netin - prev.netin) / (dt / 1000), out: (cur.netout - prev.netout) / (dt / 1000), dt }
}

interface Acc { in: number; out: number; ms: number }
interface Track { last: NetCounters | null; recent: Array<{ t: number; in: number; out: number; dt: number }>; buckets: Map<number, Acc>; seeded: boolean }

export class NetSampler {
  private tracks = new Map<string, Track>()

  private track(key: string): Track {
    let t = this.tracks.get(key)
    if (!t) { t = { last: null, recent: [], buckets: new Map(), seeded: false }; this.tracks.set(key, t) }
    return t
  }

  /** Has this guest's history been filled from Proxmox's own rrd data yet (or is a fill under way)? */
  needsSeed(key: string): boolean { return !this.track(key).seeded }
  markSeeded(key: string): void { this.track(key).seeded = true }

  /** Fill minutes the poller has not seen from Proxmox's rrd points (bytes per second). Never overwrites a live minute. */
  seed(key: string, points: Array<{ t: number; in: number; out: number }>): void {
    const tr = this.track(key)
    for (const p of points) {
      const b = Math.floor(p.t / NET_BUCKET_MS)
      if (!tr.buckets.has(b) && Number.isFinite(p.in) && Number.isFinite(p.out)) tr.buckets.set(b, { in: p.in * (NET_BUCKET_MS / 1000), out: p.out * (NET_BUCKET_MS / 1000), ms: NET_BUCKET_MS })
    }
  }

  /** Record one poll and read the guest's rate. A stopped guest has no rate and loses its last sample. */
  observe(key: string, running: boolean, c: NetCounters): NetReading {
    const tr = this.track(key)
    if (!running) { tr.last = null; tr.recent = [] }
    else {
      const iv = tr.last ? intervalRate(tr.last, c) : null
      if (iv) {
        tr.recent.push({ t: c.t, in: iv.in, out: iv.out, dt: iv.dt })
        const b = Math.floor(c.t / NET_BUCKET_MS)
        const acc = tr.buckets.get(b) ?? { in: 0, out: 0, ms: 0 }
        // Bytes moved in the interval go to the minute it ended in; ms tracks how much of that minute was seen.
        acc.in += iv.in * (iv.dt / 1000); acc.out += iv.out * (iv.dt / 1000); acc.ms += iv.dt
        tr.buckets.set(b, acc)
      }
      // A sample the poller cannot compare (first one, or after a reset) just becomes the new baseline.
      if (!tr.last || c.t > tr.last.t) tr.last = c
    }
    tr.recent = tr.recent.filter(r => c.t - r.t <= CURRENT_WINDOW_MS)
    const nowB = Math.floor(c.t / NET_BUCKET_MS)
    for (const k of tr.buckets.keys()) if (k <= nowB - NET_BUCKETS) tr.buckets.delete(k)
    const histIn: number[] = [], histOut: number[] = []
    for (let i = nowB - NET_BUCKETS + 1; i <= nowB; i++) {
      const a = tr.buckets.get(i)
      histIn.push(a && a.ms ? a.in / (a.ms / 1000) : 0); histOut.push(a && a.ms ? a.out / (a.ms / 1000) : 0)
    }
    const ms = tr.recent.reduce((s, r) => s + r.dt, 0)
    if (!running || !ms) return { in: null, out: null, histIn, histOut }
    return { in: tr.recent.reduce((s, r) => s + r.in * r.dt, 0) / ms, out: tr.recent.reduce((s, r) => s + r.out * r.dt, 0) / ms, histIn, histOut }
  }

  /** Forget guests that are no longer listed. */
  keep(keys: Set<string>): void { for (const k of this.tracks.keys()) if (!keys.has(k)) this.tracks.delete(k) }
}

/** rrddata rows (netin / netout in bytes per second, `time` in seconds) as points; rows with no figure are skipped. */
export function rrdPoints(rows: any[] | null | undefined): Array<{ t: number; in: number; out: number }> {
  const out: Array<{ t: number; in: number; out: number }> = []
  for (const r of rows ?? []) {
    const t = Number(r?.time) * 1000, i = Number(r?.netin), o = Number(r?.netout)
    if (Number.isFinite(t) && Number.isFinite(i) && Number.isFinite(o) && r.netin != null && r.netout != null) out.push({ t, in: i, out: o })
  }
  return out
}
