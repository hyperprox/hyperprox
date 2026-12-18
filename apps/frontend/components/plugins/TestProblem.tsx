'use client'
// The reason a plug-in's Save and test failed, with what to do, and the tailnet address to switch to when one answers.

import { KIND_TITLE, addressLabel, type TestProblem } from '@/lib/plugin-test'
import { styles } from '@/components/visual/kit'

export function TestProblemNotice({ problem, onUseAddress, busy }: {
  problem: TestProblem
  /** Put the offered address in its setting and save and test again. */
  onUseAddress?: (setting: string, url: string) => void
  busy?: boolean
}) {
  return (
    <div role="alert" data-test-kind={problem.kind} className="flex flex-col gap-2 border-t px-6 py-4 text-[13px]"
      style={{ borderColor: 'var(--border-dim)', overflowWrap: 'anywhere' }}>
      <div className="font-display text-[13px] font-semibold uppercase tracking-[0.12em]" style={{ color: 'var(--crit)' }}>
        Saved, but the test failed · {KIND_TITLE[problem.kind]}
      </div>
      <p style={{ margin: 0, color: 'var(--text-bright)' }}>{problem.error}</p>
      <p style={{ margin: 0, color: 'var(--text-soft)' }}><strong style={{ color: 'var(--text-bright)' }}>What to do: </strong>{problem.fix}</p>
      {problem.tryAddress && onUseAddress && (
        <div>
          <button type="button" disabled={busy} className={`${styles.btn} ${styles.btnPri}`}
            onClick={() => onUseAddress(problem.tryAddress!.setting, problem.tryAddress!.url)}>
            Use {addressLabel(problem.tryAddress.url)} instead
          </button>
        </div>
      )}
    </div>
  )
}
