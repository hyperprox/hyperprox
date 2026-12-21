// Follow a running install job: read it every `delayMs` until `isDone` says it is over. A read that fails (a network
// blip, a proxy error page) is reported and tried again after `retryMs`; it never ends the following. A good read
// clears the report. Returns a function that stops following (call it when the page goes away).

export interface FollowOptions<T> {
  read: () => Promise<{ ok: boolean; value?: T; error?: string }>
  onJob: (job: T) => void
  onError: (message: string | null) => void
  isDone: (job: T) => boolean
  delayMs: number
  retryMs: number
}

export function followJob<T>(o: FollowOptions<T>): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const tick = async (): Promise<void> => {
    let r: { ok: boolean; value?: T; error?: string }
    try { r = await o.read() } catch (e) { r = { ok: false, error: e instanceof Error ? e.message : String(e) } }
    if (stopped) return
    if (r.ok && r.value !== undefined) {
      o.onError(null)
      o.onJob(r.value)
      if (!o.isDone(r.value)) timer = setTimeout(tick, o.delayMs)
    } else {
      o.onError(r.error ?? 'Lost track of the install; trying again.')
      timer = setTimeout(tick, o.retryMs)
    }
  }
  timer = setTimeout(tick, o.delayMs)
  return () => { stopped = true; if (timer) clearTimeout(timer) }
}
