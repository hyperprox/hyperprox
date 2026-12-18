'use client'

// The Update rules card, under Advanced: the rules file (config/updates.yaml) read as plain English and edited in
// place. HyperProx writes the safe defaults itself, so a new install never has to touch YAML. Every change is one
// confirmed, audited PUT /api/updates/policy/editor (validated, saved atomically, backup kept). "View as file" shows
// the YAML; a file with an error shows the line that is wrong and offers "Reset to safe defaults".

import { useCallback, useEffect, useState } from 'react'
import type { UpdatesPolicyOp, UpdatesRulesView } from '@hyperprox/types'
import { apiJson } from '@/lib/api'
import { RULES_STATE_LABEL, rulesSummary, type Rules } from '@/lib/update-rules'
import { Badge, Btn, ConfirmDialog, Notice, Panel, fmtTime } from './ui'

const TONE: Record<UpdatesRulesView['state'], 'good' | 'accent' | 'crit' | 'muted'> = { defaults: 'good', customised: 'accent', error: 'crit', missing: 'muted' }

export function RulesCard({ tag, canEdit, onChanged, onRules }: { tag?: React.ReactNode; canEdit: boolean; onChanged?: () => void; onRules?: (r: Rules | null) => void }) {
  const [view, setView] = useState<UpdatesRulesView | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [typed, setTyped] = useState<{ op: UpdatesPolicyOp; why: string; word: string } | null>(null)
  const [typedText, setTypedText] = useState('')
  const [resetAsk, setResetAsk] = useState(false)

  const load = useCallback(async () => {
    const r = await apiJson<UpdatesRulesView>('/api/updates/policy/rules')
    if (r.ok && r.body) { setView(r.body); setErr(null) } else setErr(r.error ?? 'The update rules could not be read.')
  }, [])
  useEffect(() => { void load() }, [load])
  useEffect(() => { onRules?.(view?.rules ?? null) }, [view, onRules])
  // While HyperProx is still reading the nodes' holds and pins, look again now and then.
  useEffect(() => {
    if (!view?.detectPending) return
    const t = setInterval(() => void load(), 30_000)
    return () => clearInterval(t)
  }, [view?.detectPending, load])

  const save = async (op: UpdatesPolicyOp, typedWord?: string) => {
    if (!view?.etag) return
    setBusy(true); setMsg(null)
    const r = await apiJson('/api/updates/policy/editor', 'PUT', { op, etag: view.etag, ...(typedWord ? { typed: typedWord } : {}) })
    setBusy(false)
    if (r.ok) { setTyped(null); setTypedText(''); setMsg('Saved. It applies to the next run; the old file was backed up.'); await load(); onChanged?.(); return }
    if (r.code === 'typed_required') {
      const m = /Type (\S+) to confirm\.?$/.exec(r.error ?? '')
      setTyped({ op, why: (r.error ?? '').replace(/ Type \S+ to confirm\.?$/, ''), word: m?.[1] ?? '' }); setTypedText('')
      return
    }
    await load()
    setErr(r.code === 'policy_changed' ? 'The rules changed since this card was read. It has been reloaded: try again.' : r.error ?? 'That did not work.')
  }

  const reset = async () => {
    setResetAsk(false); setBusy(true); setMsg(null)
    const r = await apiJson<UpdatesRulesView>('/api/updates/policy/rules/reset', 'POST', {})
    setBusy(false)
    if (r.ok && r.body) { setView(r.body); setErr(null); setMsg('Reset to the safe defaults. The old file was backed up.'); onChanged?.(); return }
    setErr(r.error ?? 'The reset did not work.')
  }

  const retry = async () => {
    setBusy(true)
    const r = await apiJson<UpdatesRulesView>('/api/updates/policy/rules/detect', 'POST', {})
    setBusy(false)
    if (r.ok && r.body) { setView(r.body); onChanged?.() } else setErr(r.error ?? 'Reading the nodes did not work.')
  }
  const failed = view?.protection?.filter(p => p.state === 'failed') ?? []

  const state = view?.state
  return (
    <Panel title="Update rules" tag={tag} right={view && (
      <span className="flex flex-wrap items-center gap-2">
        <Badge tone={TONE[view.state]}>{RULES_STATE_LABEL[view.state]}</Badge>
        {canEdit && view.state !== 'missing' && (
          <Btn small onClick={() => setResetAsk(true)} disabled={busy || view.state === 'defaults'}
               title={view.state === 'defaults' ? 'The rules are already the safe defaults.' : undefined}>Reset to safe defaults</Btn>
        )}
      </span>
    )}>
      {!view && !err && <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Reading the rules…</p>}
      {err && <Notice tone="warn">{err}</Notice>}
      {msg && <p role="status" className="mb-2 text-sm" style={{ color: 'var(--good, var(--text-soft))' }}>{msg}</p>}

      {state === 'missing' && <p className="text-sm" style={{ color: 'var(--text-soft)' }}>HyperProx is writing the safe defaults. This card fills in a moment.</p>}

      {state === 'error' && view && (
        <div className="space-y-2">
          <Notice tone="crit">
            <div>The rules file has an error, so updates are paused until it is fixed or reset. Dry runs still work.</div>
            <div className="mt-1 font-mono text-xs">{view.error?.line ? `Line ${view.error.line}: ` : ''}{view.error?.message}</div>
          </Notice>
          {canEdit && <Btn kind="primary" onClick={() => setResetAsk(true)} disabled={busy}>Reset to safe defaults</Btn>}
        </div>
      )}

      {failed.length > 0 && (
        <Notice tone="warn">
          {failed.map(f => <div key={f.node}>Couldn&apos;t read protected packages on {f.node}: {f.reason}. It is not updated or rebooted until this works.</div>)}
          {canEdit && <div className="mt-2"><Btn small onClick={() => void retry()} disabled={busy}>Retry</Btn></div>}
        </Notice>
      )}
      {view?.detectPending && failed.length === 0 && (
        <p className="mb-2 text-sm" style={{ color: 'var(--text-soft)' }}>Checking protected packages on the nodes… No node is updated until this is done.</p>
      )}
      {view?.rules && <RulesBody rules={view.rules} busy={busy || !canEdit} onSave={op => void save(op)} detectPending={view.detectPending} />}

      {view?.text != null && (
        <details className="mt-3" open={state === 'error'}>
          <summary className="cursor-pointer select-none text-xs" style={{ color: 'var(--text-muted)' }}>View as file <span className="font-mono">{view.path}</span></summary>
          <FileView text={view.text} badLine={view.error?.line} />
        </details>
      )}
      {view?.edited && <p className="mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>Last change: {view.edited.summary}, by {view.edited.by}, {fmtTime(view.edited.at)}.</p>}

      {typed && (
        <ConfirmDialog title="Type to confirm" onClose={() => setTyped(null)}>
          <p className="text-sm" style={{ color: 'var(--text-soft)' }}>{typed.why}</p>
          <label className="block text-sm">Type <b className="font-mono">{typed.word}</b> to go ahead
            <input className="mt-1 block w-full rounded border px-2 py-1 font-mono text-sm" value={typedText} onChange={e => setTypedText(e.target.value)} aria-label={`Type ${typed.word} to confirm`} autoComplete="off" />
          </label>
          <div className="flex justify-end gap-2">
            <Btn kind="danger" disabled={busy || typedText !== typed.word} onClick={() => void save(typed.op, typedText)}>Make the change</Btn>
            <Btn onClick={() => setTyped(null)}>Cancel</Btn>
          </div>
        </ConfirmDialog>
      )}
      {resetAsk && (
        <ConfirmDialog title="Reset the update rules to the safe defaults?" onClose={() => setResetAsk(false)}>
          <ul className="list-disc space-y-1.5 pl-5 text-sm" style={{ color: 'var(--text-soft)' }}>
            <li>Nodes and guests updated; nodes one at a time with a plain upgrade, never a full upgrade.</li>
            <li>No automatic reboots after updates; no schedule; guest exclusions and other changes are dropped.</li>
            <li>Held packages and pinned kernels the file names are kept, even from a file with an error. If the file is not readable YAML, the reset is refused.</li>
            <li>Every node is read again for held packages and pinned kernels; no node is updated until that is done.</li>
            <li>The current file is backed up beside it first.</li>
          </ul>
          <div className="flex justify-end gap-2">
            <Btn kind="danger" onClick={() => void reset()}>Reset the rules</Btn>
            <Btn onClick={() => setResetAsk(false)}>Cancel</Btn>
          </div>
        </ConfirmDialog>
      )}
    </Panel>
  )
}

function Toggle({ label, hint, on, disabled, onChange }: { label: string; hint: string; on: boolean; disabled: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="flex items-start justify-between gap-3 py-2">
      <span className="min-w-0">
        <span className="block text-sm" style={{ color: 'var(--text-bright)' }}>{label}</span>
        <span className="block text-xs" style={{ color: 'var(--text-muted)' }}>{hint}</span>
      </span>
      <input type="checkbox" role="switch" aria-label={label} className="mt-1 shrink-0" checked={on} disabled={disabled} onChange={e => onChange(e.target.checked)} />
    </label>
  )
}

function RulesBody({ rules: r, busy, onSave, detectPending }: { rules: Rules; busy: boolean; onSave: (op: UpdatesPolicyOp) => void; detectPending: boolean }) {
  return (
    <div>
      <div className="space-y-1 text-sm" style={{ color: 'var(--text-soft)' }}>
        {rulesSummary(r).map((l, i) => <p key={i}>{l}</p>)}
        {detectPending && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Reading each node&apos;s held packages and pinned kernel; they are added as protections when the nodes answer.</p>}
      </div>
      <div className="mt-3 divide-y" style={{ borderColor: 'var(--border-soft)' }}>
        <Toggle label="Update nodes" hint="Off: nodes and Ceph are never updated." on={r.allowNodes} disabled={busy} onChange={on => onSave({ kind: 'rules', allowNodes: on })} />
        <Toggle label="Update guests" hint="Off: no container or VM is updated." on={r.allowGuests} disabled={busy} onChange={on => onSave({ kind: 'rules', allowGuests: on })} />
        <Toggle label="Allow full upgrades on nodes" hint="dist-upgrade can add or remove packages. Protected nodes always get a plain upgrade." on={r.nodeUpgrade === 'dist-upgrade'} disabled={busy} onChange={on => onSave({ kind: 'rules', nodeUpgrade: on ? 'dist-upgrade' : 'upgrade' })} />
        <Toggle label="Reboot nodes after their update" hint="Off: a node that needs a reboot waits for you or the Automatic reboots window." on={r.nodeReboot === 'auto'} disabled={busy} onChange={on => onSave({ kind: 'rules', nodeReboot: on ? 'auto' : 'manual' })} />
        <label className="flex items-start justify-between gap-3 py-2">
          <span className="min-w-0">
            <span className="block text-sm" style={{ color: 'var(--text-bright)' }}>Guest reboots</span>
            <span className="block text-xs" style={{ color: 'var(--text-muted)' }}>When a guest asks for a reboot after its update.</span>
          </span>
          <select aria-label="Guest reboots" className="shrink-0 rounded border px-2 py-1 text-sm" style={{ background: 'var(--surface)', color: 'var(--text-bright)', borderColor: 'var(--border)' }}
                  value={r.guestReboot} disabled={busy} onChange={e => onSave({ kind: 'rules', guestReboot: e.target.value as Rules['guestReboot'] })}>
            <option value="never">Never</option>
            <option value="if-required">VMs, right after the update</option>
            <option value="auto">In the reboot window</option>
          </select>
        </label>
      </div>
      <div className="mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>
        Protected nodes:{' '}
        {r.protectedNodes.length
          ? r.protectedNodes.map(n => <span key={n.node} className="mr-3 inline-block font-mono">{n.node}{n.pin ? ` · kernel ${n.pin}` : ''}{n.holds.length ? ` · ${n.holds.length} hold${n.holds.length === 1 ? '' : 's'}` : ''}</span>)
          : detectPending ? 'reading…' : 'none (no node holds packages or pins a kernel)'}
      </div>
    </div>
  )
}

function FileView({ text, badLine }: { text: string; badLine?: number }) {
  const lines = text.replace(/\n$/, '').split('\n')
  return (
    <pre className="mt-2 max-h-96 overflow-auto rounded border p-2 text-xs leading-5" style={{ borderColor: 'var(--border-soft)', background: 'var(--surface)' }} aria-label="The rules file">
      {lines.map((l, i) => (
        <div key={i} className="flex" style={i + 1 === badLine ? { background: 'color-mix(in srgb, var(--crit, #e5484d) 22%, transparent)' } : undefined}
             {...(i + 1 === badLine ? { 'aria-label': `Line ${i + 1}, the line with the error` } : {})}>
          <span className="mr-3 inline-block w-8 shrink-0 select-none text-right" style={{ color: 'var(--text-muted)' }}>{i + 1}</span>
          <span className="whitespace-pre font-mono" style={{ color: 'var(--text-soft)' }}>{l}</span>
        </div>
      ))}
    </pre>
  )
}
