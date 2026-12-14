'use client'
// The roll-back of a Catalogue install, shown as steps while it happens, then the plain summary.

import { alpha } from '@/lib/theme'
import { styles } from '@/components/visual/kit'
import type { RollbackView } from '@/lib/install-actions'

const TONE: Record<string, string> = { running: 'warn', done: 'ok', failed: 'bad' }

export function RollbackSteps({ rollback }: { rollback: RollbackView }) {
  const bad = rollback.status === 'failed'
  return (
    <div style={{ marginBottom: 12 }} aria-label="Roll-back">
      <ul className={styles.feed} style={{ marginBottom: 8 }} aria-label="Roll-back steps">
        {rollback.steps.map(s => (
          <li key={s.id} data-tone={TONE[s.status] ?? 'off'}>
            <span>{s.label} <small style={{ display: 'inline' }}>{s.status}</small>{s.detail && <small>{s.detail}</small>}</span>
          </li>
        ))}
        {rollback.status === 'running' && !rollback.steps.length && <li data-tone="warn"><span>Starting the roll-back…</span></li>}
      </ul>
      {rollback.summary && (
        <div className={styles.callout} role={bad ? 'alert' : 'status'}
          style={bad ? { borderStyle: 'solid', borderColor: alpha('var(--crit)', 45), background: alpha('var(--crit)', 8), color: 'var(--crit-soft)' } : undefined}>
          {rollback.summary}
        </div>
      )}
    </div>
  )
}
