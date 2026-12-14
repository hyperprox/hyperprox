// What a Catalogue install offers right now: Cancel while it runs, Roll back once it failed, Retry when a roll-back left something.

export interface RollbackStepView { id: string; label: string; status: string; detail?: string }
export interface RollbackView { status: 'running' | 'done' | 'failed'; steps: RollbackStepView[]; summary?: string; left?: string[] }
export interface InstallActionJob {
  status: string; created?: boolean; removed?: boolean; cancelRequested?: boolean; cancelled?: boolean; settling?: boolean
  rollback?: RollbackView
  ledger?: unknown; vaultItem?: unknown
}

export interface InstallActions {
  /** The Cancel button: shown while the install runs and has not reached its last safe point. */
  canCancel: boolean
  /** Cancel was asked for: the install is finishing its current step, then rolling back. */
  cancelling: boolean
  /** The Roll back button (or Retry when a roll-back left something). */
  canRollBack: boolean
  retry: boolean
  /** Poll the job while it, or its roll-back, is running. */
  watching: boolean
}

export function installActions(job: InstallActionJob | null): InstallActions {
  if (!job) return { canCancel: false, cancelling: false, canRollBack: false, retry: false, watching: false }
  const rolling = job.rollback?.status === 'running'
  const running = job.status === 'running'
  const ended = job.status === 'failed' || job.status === 'interrupted'
  const retry = ended && job.rollback?.status === 'failed'
  // Anything an install made is in its journal; a failed one that made nothing has nothing to roll back.
  const madeSomething = Boolean(job.created || job.ledger || job.vaultItem)
  return {
    canCancel: running && !job.cancelRequested && !job.settling && !rolling,
    cancelling: running && Boolean(job.cancelRequested),
    canRollBack: ended && !rolling && !job.removed && job.rollback?.status !== 'done' && (madeSomething || retry),
    retry,
    watching: running || rolling,
  }
}
