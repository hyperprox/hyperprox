// =============================================================================
//  HyperProx — Updates: a bounded pool for reading machines
//
//  Machines are read in parallel, but never more than `cap` at once overall and never more than `perKeyCap` on one
//  key (the node a guest runs on), so a node is not overloaded by its own guests being read. Results keep the order
//  of the input. Pure: no I/O of its own, so the limits are tested directly.
// =============================================================================

/** Machines read at once on one node. */
export const PER_NODE_CAP = 4
/** Machines read at once across the cluster. */
export const TOTAL_CAP = 16
/** A read younger than this is reused instead of asked for again (a resume after a cancel, a run after a check). */
export const FRESH_MS = 15 * 60_000

export interface PoolOptions<T> {
  cap?: number
  perKeyCap?: number
  keyOf?: (t: T) => string
  /** Awaited before each item starts after the first (a deliberate pause; default none). */
  gap?: () => Promise<void>
}

export async function runLimited<T, R>(items: T[], opts: PoolOptions<T>, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const cap = Math.max(1, opts.cap ?? TOTAL_CAP)
  const perKey = Math.max(1, opts.perKeyCap ?? PER_NODE_CAP)
  const out: R[] = new Array(items.length)
  const started = new Array<boolean>(items.length).fill(false)
  const perKeyRunning = new Map<string, number>()
  let running = 0
  let done = 0
  let first = true
  return new Promise<R[]>((resolve, reject) => {
    if (!items.length) return resolve(out)
    let failed = false
    const pump = async (): Promise<void> => {
      if (failed) return
      for (let i = 0; i < items.length && running < cap; i++) {
        if (started[i]) continue
        const key = opts.keyOf ? opts.keyOf(items[i]) : ''
        if ((perKeyRunning.get(key) ?? 0) >= perKey) continue
        started[i] = true
        running++
        perKeyRunning.set(key, (perKeyRunning.get(key) ?? 0) + 1)
        const wait = !first && opts.gap ? opts.gap() : Promise.resolve()
        first = false
        void wait.then(() => fn(items[i], i)).then(r => { out[i] = r }, e => { failed = true; reject(e) }).finally(() => {
          running--
          perKeyRunning.set(key, (perKeyRunning.get(key) ?? 1) - 1)
          done++
          if (!failed && done === items.length) resolve(out)
          else void pump()
        })
      }
    }
    void pump()
  })
}

/** Whether an ISO stamp is younger than `maxAgeMs` at `now` (ms). A missing or unreadable stamp is not fresh. */
export function isFresh(stamp: string | undefined | null, now: number, maxAgeMs = FRESH_MS): boolean {
  const t = stamp ? Date.parse(stamp) : NaN
  return Number.isFinite(t) && now - t >= 0 && now - t < maxAgeMs
}
