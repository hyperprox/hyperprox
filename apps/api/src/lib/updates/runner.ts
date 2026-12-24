// =============================================================================
//  HyperProx — Updates: runner
//
//  Executes a plan one step at a time, checks gates between steps, and writes
//  every state change to the store before acting on it, so a restart finds the
//  job where it stopped.
//
//  How it stops:
//    - preflight fails             → the job fails before anything changed
//    - a gate fails between steps  → the job PAUSES; a person presses Resume
//    - a guest fails               → other guests carry on; the Ceph and node
//                                    phases wait (pause) until it is resolved
//    - a node does not come back   → the job FAILS and leaves `noout` and HA
//                                    maintenance on; clearing them is a person's call
//    - HyperProx restarts mid-job  → between two steps, or while the handoff updates HyperProx's own machine (always the
//                                    last step), the job carries on by itself; a step that was cut off in a state
//                                    nobody knows pauses it for a person
//    - HyperProx locks mid-job     → the job is held, with the reason and a limit, and carries on after the next sign-in.
//                                    It never keeps HyperProx unlocked
//    - it waits (viewers, Ceph, HA)→ the job says what for and when it gives up, and Cancel ends the wait within seconds
//
//  Commands come from commands.ts; side effects go through the injected
//  executor, so every path here runs in tests against a fake.
// =============================================================================
//
//  The class is built in layers, one file per job, in ./runner/: base, reporting, waits, ceph, guests, nodes, node-reboot,
//  handoffs, steps, planning, recovery. Each extends the one before it.

import { RunnerRecovery } from './runner/recovery'

export { ActiveJobError } from './store'
export { PolicyRequiredError, JobStateError, torontoClock, PLAN_EXPIRY_MS, PLAN_EXPIRED_REASON, BOOT_ID } from './runner/shared'
export type { RunnerTiming, RunnerDeps } from './runner/shared'

export class UpdatesRunner extends RunnerRecovery {}
