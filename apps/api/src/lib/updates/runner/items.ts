// The items a person chose for a run, and which of them wait for another one.

import type { UpdatesItemOutcome, UpdatesPlan, UpdatesPlanItem } from '@hyperprox/types'
import type { StepRecord } from '../store'
import { retryable } from './shared'

/**
 * The items of a run of chosen targets, mapped onto the job's steps. Empty (inactive) for a run of the whole plan,
 * which keeps its own rules: a failed guest holds the node phase, a failed node step pauses the run.
 */
export class Items {
  readonly active: boolean
  private bySeq = new Map<number, UpdatesPlanItem>()
  constructor(private plan: UpdatesPlan) {
    this.active = Array.isArray(plan.items)
    const off = plan.stepOffset ?? 0
    for (const it of plan.items ?? []) for (const q of it.seqs) this.bySeq.set(q + off, it)
  }
  of(step: { seq: number }): UpdatesPlanItem | undefined { return this.bySeq.get(step.seq) }
  dependents(id: string): UpdatesPlanItem[] { return (this.plan.items ?? []).filter(i => i.dependsOn.includes(id)) }
  /** Did this item finish without a failure? A step skipped for a routine reason (nothing left to do) counts as done. */
  private finished(it: UpdatesPlanItem, steps: StepRecord[]): boolean {
    const off = this.plan.stepOffset ?? 0
    const mine = steps.filter(s => it.seqs.includes(s.seq - off))
    // Old kernels left behind are untidy, not unsafe: a failed cleanup does not hold back what waits for the item.
    return mine.every(s => s.status === 'ok' || (s.action === 'kernel-cleanup' && s.status === 'failed')
      || (s.status === 'skipped' && !retryable(s.reason) && s.reason !== 'cancelled'))
  }
  /** True when an earlier step of `step`'s own item failed or was skipped for a reason that is not routine. */
  brokenBefore(step: StepRecord, steps: StepRecord[]): boolean {
    const it = this.of(step)
    if (!it) return false
    const off = this.plan.stepOffset ?? 0
    return steps.some(s => s.seq < step.seq && it.seqs.includes(s.seq - off) && s.action !== 'kernel-cleanup'
      && (s.status === 'failed' || (s.status === 'skipped' && retryable(s.reason))))
  }
  /** The label of the first prerequisite of `step`'s item that did not finish, or null. */
  async unmet(step: StepRecord, steps: StepRecord[]): Promise<string | null> {
    const it = this.of(step)
    if (!it) return null
    for (const d of it.dependsOn) {
      const dep = (this.plan.items ?? []).find(i => i.id === d)
      if (dep && !this.finished(dep, steps)) return dep.label
    }
    return null
  }
  /** Each item's outcome, for the report and the history. */
  outcomes(steps: StepRecord[]): UpdatesItemOutcome[] {
    const off = this.plan.stepOffset ?? 0
    return (this.plan.items ?? []).map(it => {
      const mine = steps.filter(s => it.seqs.includes(s.seq - off))
      const failed = mine.find(s => s.status === 'failed' && s.action !== 'kernel-cleanup')
      const skipped = mine.find(s => s.status === 'skipped' && (retryable(s.reason) || s.reason === 'cancelled' || /^the run stopped/.test(s.reason ?? '')))
      const status: UpdatesItemOutcome['status'] = failed ? 'failed' : skipped ? 'skipped'
        : mine.some(s => s.status === 'running') ? 'running' : mine.some(s => s.status === 'pending') ? 'pending'
        : mine.every(s => s.status === 'skipped') ? 'skipped' : 'ok'
      const why = failed?.reason ?? skipped?.reason ?? (status === 'skipped' ? mine.find(s => s.reason)?.reason : null) ?? null
      return { id: it.id, label: it.label, status, ...(why ? { reason: why } : {}) }
    })
  }
}
