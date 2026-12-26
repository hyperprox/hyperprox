// =============================================================================
//  HyperProx — waiting for a Proxmox task
//
//  The one place that decides how a Proxmox task ended, and the one loop that waits for it:
//    * "OK" is a success, and so is "WARNINGS: n": the work was done, and Proxmox had something to say about it.
//    * A poll that gets no answer says nothing about the task, which goes on. It is asked again, for a long time,
//      before the wait gives up. Only "there is no such task" ends it at once.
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

/** Polls in a row without an answer before the wait gives up: about half an hour at the usual 2 seconds. */
const BLIND_POLLS = 900

export interface WaitOptions {
  /** The longest wait, or none: as long as Proxmox says it runs. */
  timeoutMs?: number
  pollMs?: number | (() => number)
  /** Polls in a row without an answer before it gives up. */
  blindPolls?: number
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
  let blind = 0
  for (let waited = 0; ;) {
    await o.onPoll?.(waited)
    const st = await read().then(r => { blind = 0; return r }, e => { if (saysGone(e) || ++blind >= (o.blindPolls ?? BLIND_POLLS)) throw e; return null })
    if (st?.status === 'stopped') {
      const exit = String(st.exitstatus ?? 'unknown'), end = taskResult(exit)
      if (end !== 'failed') return end === 'warnings' ? exit : null
      throw await (o.failed?.(exit) ?? new Error(`Proxmox task failed (${exit})`))
    }
    if (o.timeoutMs !== undefined && waited >= o.timeoutMs) throw await (o.late?.(waited) ?? new Error(`Proxmox task still running after ${Math.round(waited / 1000)}s`))
    const step = typeof o.pollMs === 'function' ? o.pollMs() : o.pollMs ?? 2000
    await sleep(step)
    waited += Math.max(step, 1)
  }
}
