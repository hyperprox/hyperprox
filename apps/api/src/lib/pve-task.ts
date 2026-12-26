// =============================================================================
//  HyperProx — waiting for a Proxmox task
//
//  The one place that decides how a Proxmox task ended, and the one loop that waits for it:
//    * "OK" is a success, and so is "WARNINGS: n": the work was done, and Proxmox had something to say about it.
//    * A poll that gets no answer (an error, or an empty one) says nothing about the task, which goes on. It is asked
//      again until `blindMs` have passed without an answer. Only "there is no such task" ends it at once.
//    * Without `timeoutMs` the wait lasts as long as Proxmox says the task runs.
// =============================================================================

export interface TaskState { status?: string; exitstatus?: string }

/** How a finished task ended: done, done with warnings, or failed. */
export function taskResult(exitstatus: unknown): 'ok' | 'warnings' | 'failed' {
  const e = String(exitstatus ?? '')
  return e === 'OK' ? 'ok' : /^WARNINGS?: ?\d+$/i.test(e) ? 'warnings' : 'failed'
}
export const taskOk = (exitstatus: unknown): boolean => taskResult(exitstatus) !== 'failed'

/** Proxmox says there is no such thing (as opposed to not answering). */
export const saysGone = (e: unknown): boolean => /does not exist|no such|HTTP 404/i.test(String((e as Error)?.message ?? e))

/** How long Proxmox may give no answer before the wait gives up. A poll to a node that is down can take a minute, so this is time, not polls. */
const BLIND_MS = 30 * 60_000

export interface WaitOptions {
  /** The longest wait, or none: as long as Proxmox says it runs. */
  timeoutMs?: number
  pollMs?: number | (() => number)
  /** How long there may be no answer before it gives up. */
  blindMs?: number
  /** Called after every poll without an answer, with how long there has been none. */
  onBlind?: (blindMs: number) => Promise<void> | void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Called before every poll with how long it has been. What it throws ends the wait. */
  onPoll?: (waitedMs: number) => Promise<void> | void
  /** The error for a task that failed, or that did not end in time. */
  failed?: (exitstatus: string) => Error | Promise<Error>
  late?: (waitedMs: number) => Error | Promise<Error>
}

/** Waits for a task to stop. Returns what Proxmox warned about ("WARNINGS: 2"), or null. Throws when it failed. */
export async function waitPveTask(read: () => Promise<TaskState | null | undefined>, o: WaitOptions = {}): Promise<string | null> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
  const now = o.now ?? Date.now, start = now()
  let slept = 0, seen = 0
  // The clock, or the time slept when that is more (a clock that was set back must not make this wait for ever).
  const elapsed = () => Math.max(now() - start, slept)
  for (;;) {
    const waited = elapsed()
    await o.onPoll?.(waited)
    let none: unknown = null
    const st = await read().catch(e => { if (saysGone(e)) throw e; none = e; return null })
    if (st?.status) seen = elapsed()
    else {
      const blind = elapsed() - seen
      if (blind >= (o.blindMs ?? BLIND_MS)) throw none ?? new Error('Proxmox did not say how the task is doing.')
      await o.onBlind?.(blind)
    }
    if (st?.status === 'stopped') {
      const exit = String(st.exitstatus ?? 'unknown'), end = taskResult(exit)
      if (end !== 'failed') return end === 'warnings' ? exit : null
      throw await (o.failed?.(exit) ?? new Error(`Proxmox task failed (${exit})`))
    }
    if (o.timeoutMs !== undefined && waited >= o.timeoutMs) throw await (o.late?.(waited) ?? new Error(`Proxmox task still running after ${Math.round(waited / 1000)}s`))
    const step = typeof o.pollMs === 'function' ? o.pollMs() : o.pollMs ?? 2000
    await sleep(step)
    slept += Math.max(step, 1)
  }
}
