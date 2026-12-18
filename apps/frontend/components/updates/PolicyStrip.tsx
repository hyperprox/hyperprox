'use client'

import type { UpdatesPolicyStatus, UpdatesScope } from '@hyperprox/types'
import { styles } from '@/components/visual/kit'
import { Badge, Btn, Icon, Notice } from './ui'

export function PolicyStrip({ policy, error, busy, activeJob, onRun, scope, onScope }: {
  policy: UpdatesPolicyStatus | null
  error: string | null
  busy: boolean             // a request from this page is in flight
  activeJob: boolean
  onRun: (mode: 'run' | 'dry-run') => void
  scope: UpdatesScope
  onScope: (s: UpdatesScope) => void
}) {
  const loaded = !!policy?.loaded
  const why = !loaded ? 'Updates are paused until the rules file loads.' : activeJob ? 'A job is already active.' : undefined
  // A dry run executes nothing, so it works without a policy file (it plans with the safe defaults).
  const dryWhy = activeJob ? 'A job is already active.' : undefined
  return (
    <div className="space-y-3">
      <div className={`${styles.panel} flex flex-wrap items-center gap-x-4 gap-y-3`}>
        <div className="flex flex-wrap items-center gap-2">
          {policy ? (
            <>
              <Badge tone={!loaded ? 'crit' : policy.rules === 'customised' ? 'accent' : 'good'}>
                {!loaded ? (policy.error && /No policy file/.test(policy.error) ? 'Rules: being written' : 'Rules file has an error')
                  : policy.rules === 'customised' ? 'Rules: customised' : policy.rules === 'defaults' ? 'Rules: safe defaults' : 'Rules loaded'}
              </Badge>
            </>
          ) : (
            <span className="text-sm" style={{ color: 'var(--text-muted)' }}>{error ? 'Policy status unavailable' : 'Reading policy...'}</span>
          )}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {/* What Dry run, Run and the plan below cover. Guests only leaves every node and Ceph alone. */}
          <div role="radiogroup" aria-label="What a run covers" className="flex overflow-hidden rounded-[9px] border" style={{ borderColor: 'var(--hx-line-hi)' }}>
            {([['all', 'Everything'], ['guests', 'Guests only']] as const).map(([v, label]) => (
              <button key={v} type="button" role="radio" aria-checked={scope === v} disabled={activeJob}
                      onClick={() => onScope(v)}
                      className="px-3 py-1.5 text-sm transition-colors disabled:opacity-50"
                      style={scope === v
                        ? { background: 'var(--accent)', color: 'var(--accent-ink)', fontWeight: 600 }
                        : { background: 'transparent', color: 'var(--text-muted)' }}>
                {label}
              </button>
            ))}
          </div>
          <span title={dryWhy}>
            <Btn onClick={() => onRun('dry-run')} disabled={activeJob || busy}><Icon name="dry" />Dry run</Btn>
          </span>
          {/* The one Update now button is on the top card; this is only for the narrower scope. */}
          {scope === 'guests' && (
            <span title={why}>
              <Btn kind="primary" onClick={() => onRun('run')} disabled={!loaded || activeJob || busy}><Icon name="play" />Update all guests</Btn>
            </span>
          )}
        </div>
      </div>
      {error && <Notice tone="crit">{error}</Notice>}
      {policy?.sections && policy.sections.some(x => x.cluster.kind === 'remote') && (
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
          Policy sections: {policy.sections.map(x => `${x.cluster.name} → ${x.cluster.kind === 'home' ? 'top level' : x.section ? `clusters.${x.section}` : 'built-in remote defaults'}`).join(' · ')}
        </p>
      )}
      {policy?.notes?.length ? (
        <Notice tone="info">
          {policy.section !== undefined && <div className="mb-1 font-mono text-xs">{policy.section ? `Policy section: clusters.${policy.section}` : 'No section of its own in the policy file'}</div>}
          <ul className="list-disc space-y-0.5 pl-5">{policy.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
        </Notice>
      ) : null}
      {policy && !loaded && (
        <Notice tone="warn">
          Updates are paused until the rules load; a dry run still works with the safe defaults.
          {policy.error && <div className="mt-1 font-mono text-xs">{policy.error}</div>}
          {!policy.section && <div className="mt-1">Fix it, or reset it, in <b>Update rules</b> below.</div>}
        </Notice>
      )}
    </div>
  )
}
