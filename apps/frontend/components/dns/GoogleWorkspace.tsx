'use client'

// Google Workspace mail on a domain, in one step: the dialog (paste the codes, see the preview, apply) and the Check
// panel (each record at the DNS provider and at three public resolvers, with Undo). The API works out every record
// and refuses anything that is not in Google's format (apps/api/src/lib/dns-gworkspace.ts); this page only shows it.

import { useCallback, useEffect, useRef, useState } from 'react'
import { failureText } from '@/lib/api'
import { IN_PAGE } from '@/lib/confirm-bus'
import { useFocusTrap } from '@/lib/focus-trap'
import { ConfirmDialog } from '@/components/vault/ConfirmDialog'
import { Pill, styles, type PillTone } from '@/components/visual/kit'

const enc = encodeURIComponent
const base = (domain: string) => `/api/dns/domains/${enc(domain)}/google-workspace`

export interface GwsChange {
  action: 'add' | 'change' | 'remove' | 'keep'
  type: 'MX' | 'TXT'
  name: string
  value: string
  priority?: number
  was?: string
  why: string
  warn?: boolean
}

export interface GwsPlan {
  domain: string
  provider: 'godaddy' | 'cloudflare'
  changes: GwsChange[]
  foreignMx: Array<{ data: string; priority: number }>
  legacyMx: boolean
  needsMxConfirm: boolean
  notes: string[]
  planId: string
  nothingToDo: boolean
}

export interface GwsCheckRow {
  key: string
  label: string
  name: string
  state: 'ok' | 'missing' | 'wrong'
  words: string
  optional?: boolean
  resolvers: Array<{ id: string; label: string; state: 'ok' | 'missing' | 'wrong' | null }>
}

export interface GwsCheck { domain: string; setUp: boolean; setUpAt: string | null; rows: GwsCheckRow[] }

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  const json = await res.json().catch(() => ({}))
  if (!res.ok || json.success === false) {
    const err: any = new Error(json.error || 'HyperProx could not do that.')
    err.code = json.code
    err.body = json
    throw err
  }
  return json.data as T
}

const post = (body: unknown, inPage = false): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json', ...(inPage ? IN_PAGE : {}) }, body: JSON.stringify(body),
})

const ACTION_WORD: Record<GwsChange['action'], string> = { add: 'Add', change: 'Change', remove: 'Will be replaced', keep: 'Already right' }
const ACTION_TONE: Record<GwsChange['action'], PillTone> = { add: 'good', change: 'accent', remove: 'bad', keep: 'violet' }
const STATE_WORD = { ok: 'OK', missing: 'Missing', wrong: 'Wrong' } as const
const STATE_TONE: Record<'ok' | 'missing' | 'wrong', PillTone> = { ok: 'good', missing: 'warn', wrong: 'bad' }

const label = (name: string, domain: string) => (name === '@' ? domain : `${name}.${domain}`)

// ---------------------------------------------------------------------------
//  The dialog
// ---------------------------------------------------------------------------

export function GoogleWorkspaceDialog({ domain, providerLabel, onClose, onDone }: {
  domain: string
  providerLabel?: string
  onClose: () => void
  /** After a successful apply: reload the records and open the Check panel. */
  onDone: () => void
}) {
  const box = useRef<HTMLDivElement>(null)
  useFocusTrap(box, onClose)
  const [verification, setVerification] = useState('')
  const [withDkim, setWithDkim] = useState(false)
  const [selector, setSelector] = useState('google')
  const [dkim, setDkim] = useState('')
  const [withDmarc, setWithDmarc] = useState(false)
  const [rua, setRua] = useState('')
  const [plan, setPlan] = useState<GwsPlan | null>(null)
  const [replaceMx, setReplaceMx] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string[] | null>(null)
  const [partial, setPartial] = useState<WriteReport | null>(null)

  const body = () => ({
    verification,
    dkim: withDkim && dkim.trim() ? { selector, value: dkim } : null,
    dmarc: withDmarc ? { enabled: true, rua } : null,
  })

  const preview = async () => {
    setBusy(true); setError(null)
    try {
      setPlan(await call<GwsPlan>(`${base(domain)}/preview`, post(body())))
      setReplaceMx(false)
    } catch (e) { setError(failureText(e)) } finally { setBusy(false) }
  }

  const apply = async () => {
    if (!plan) return
    setBusy(true); setError(null)
    try {
      // The preview above is this action's confirmation, so the API's confirmation is exchanged without a second dialog.
      const out = await call<{ written: string[] }>(`${base(domain)}/apply`, post({ ...body(), replaceMx, planId: plan.planId }, true))
      setDone(out.written)
      onDone()
    } catch (e: any) {
      const report = writeReport(e)
      if (report && (report.written.length || report.partly)) { setPartial(report); setError(e.message); onDone(); return }
      if (e?.code === 'plan_changed') { setError(e.message); await preview(); return }
      setError(failureText(e))
    } finally { setBusy(false) }
  }

  const canApply = !!plan && !plan.nothingToDo && (!plan.needsMxConfirm || replaceMx) && !busy

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'var(--scrim)', backdropFilter: 'blur(4px)' }}>
      <div ref={box} role="dialog" aria-modal="true" aria-labelledby="gws-title" tabIndex={-1}
        className="w-full max-w-2xl rounded-xl border p-5 sm:p-6 overflow-y-auto overscroll-contain max-h-[calc(100dvh-2rem)]"
        style={{ background: 'var(--surface-raised)', borderColor: 'var(--border-strong)' }}>
        <h2 id="gws-title" className="font-display mb-1" style={{ color: 'var(--text-bright)', fontSize: 22, fontWeight: 600 }}>Set up Google Workspace</h2>
        <p className="text-sm mb-4" style={{ color: 'var(--text-dim)', overflowWrap: 'anywhere' }}>
          Mail for <b style={{ color: 'var(--text-bright)' }}>{domain}</b>{providerLabel ? ` at ${providerLabel}` : ''}. Nothing is written until you have seen the changes.
        </p>

        {done ? (
          <div role="status">
            <p className="text-sm mb-3" style={{ color: 'var(--good)' }}>✓ Done: {done.length ? done.join(', ') : 'nothing needed changing'}.</p>
            <p className="text-sm mb-4" style={{ color: 'var(--text-dim)' }}>
              New records can take from a few minutes to a few hours to reach everyone. The Check panel on this page shows how far they have got.
              Then press <b>Verify</b> in Google Admin.
            </p>
            <div className="flex justify-end"><button className={`${styles.btn} ${styles.btnPri}`} onClick={onClose}>Close</button></div>
          </div>
        ) : !plan ? (
          <form onSubmit={e => { e.preventDefault(); preview() }} className="flex flex-col gap-4">
            <label className="flex flex-col gap-1 text-sm" style={{ color: 'var(--text-soft)' }}>
              Google verification code
              <input className={styles.input} value={verification} onChange={e => setVerification(e.target.value)} required
                placeholder="google-site-verification=…" spellCheck={false} autoComplete="off" />
              <span className="text-xs" style={{ color: 'var(--text-muted)' }}>From Google Admin, when it asks you to verify the domain with a TXT record.</span>
            </label>

            <fieldset className="flex flex-col gap-2 rounded-lg border p-3" style={{ borderColor: 'var(--border-soft)' }}>
              <label className="flex items-center gap-2 text-sm" style={{ color: 'var(--text-soft)' }}>
                <input type="checkbox" checked={withDkim} onChange={e => setWithDkim(e.target.checked)} />
                Add the DKIM key too (optional)
              </label>
              {withDkim && (
                <>
                  <label className="flex flex-col gap-1 text-sm" style={{ color: 'var(--text-soft)' }}>
                    Selector
                    <input className={styles.input} value={selector} onChange={e => setSelector(e.target.value)} style={{ maxWidth: 200 }} spellCheck={false} />
                  </label>
                  <label className="flex flex-col gap-1 text-sm" style={{ color: 'var(--text-soft)' }}>
                    DKIM value
                    <textarea className={styles.input} value={dkim} onChange={e => setDkim(e.target.value)} rows={4}
                      placeholder="v=DKIM1; k=rsa; p=…" spellCheck={false} style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 12, minHeight: 96 }} />
                    <span className="text-xs" style={{ color: 'var(--text-muted)' }}>Google Admin → Apps → Gmail → Authenticate email → Generate new record.</span>
                  </label>
                </>
              )}
            </fieldset>

            <fieldset className="flex flex-col gap-2 rounded-lg border p-3" style={{ borderColor: 'var(--border-soft)' }}>
              <label className="flex items-center gap-2 text-sm" style={{ color: 'var(--text-soft)' }}>
                <input type="checkbox" checked={withDmarc} onChange={e => setWithDmarc(e.target.checked)} />
                Add a DMARC record (optional)
              </label>
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                DMARC tells other mail servers what to do with mail that pretends to come from you. This one only watches (p=none): no mail is blocked,
                and a daily report goes to the address below. Added only if the domain has no DMARC record yet.
              </p>
              {withDmarc && (
                <label className="flex flex-col gap-1 text-sm" style={{ color: 'var(--text-soft)' }}>
                  Send reports to
                  <input className={styles.input} type="email" value={rua} onChange={e => setRua(e.target.value)} placeholder={`dmarc@${domain}`} />
                </label>
              )}
            </fieldset>

            {error && <p role="alert" className="text-sm" style={{ color: 'var(--crit-soft)' }}>{error}</p>}
            <div className="flex gap-2 justify-end flex-wrap">
              <button type="button" className={styles.btn} onClick={onClose}>Cancel</button>
              <button type="submit" className={`${styles.btn} ${styles.btnPri}`} disabled={busy || !verification.trim()}>{busy ? 'Reading the zone…' : 'Preview changes'}</button>
            </div>
          </form>
        ) : (
          <div className="flex flex-col gap-4">
            <PlanList plan={plan} domain={domain} replaceMx={replaceMx} onReplaceMx={setReplaceMx} />
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
              HyperProx keeps a copy of the records it changes. <b>Undo Google Workspace setup</b>, on this page, puts them back.
            </p>
            {error && <p role="alert" className="text-sm" style={{ color: 'var(--crit-soft)' }}>{error}</p>}
            {partial && <WriteReportView report={partial} />}
            <div className="flex gap-2 justify-end flex-wrap">
              <button type="button" className={styles.btn} onClick={() => { setPlan(null); setError(null); setPartial(null) }}>Back</button>
              <button type="button" className={`${styles.btn} ${styles.btnPri}`} onClick={apply} disabled={!canApply}>
                {busy ? 'Writing…' : plan.nothingToDo ? 'Nothing to do' : 'Apply these changes'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** The preview: what will be replaced, changed, added, and what is already right; the MX warning with its tick box. */
export function PlanList({ plan, domain, replaceMx, onReplaceMx }: { plan: GwsPlan; domain: string; replaceMx: boolean; onReplaceMx: (v: boolean) => void }) {
  const groups = (['remove', 'change', 'add', 'keep'] as const).map(a => ({ a, rows: plan.changes.filter(c => c.action === a) })).filter(g => g.rows.length)
  return (
    <>
      {plan.nothingToDo && <p role="status" className="text-sm" style={{ color: 'var(--good)' }}>✓ Everything is already in place. Nothing will be written.</p>}
      {groups.map(g => (
        <section key={g.a} aria-label={ACTION_WORD[g.a]}>
          <h3 className="text-xs uppercase tracking-wide mb-2" style={{ color: 'var(--text-muted)' }}>{ACTION_WORD[g.a]}</h3>
          <ul className="flex flex-col gap-2">
            {g.rows.map((c, i) => (
              <li key={`${c.type}-${c.name}-${i}`} className="rounded-lg border p-3"
                style={{ borderColor: c.warn ? 'var(--crit)' : 'var(--border-soft)', background: 'var(--ground-deep)' }}>
                <div className="flex items-center gap-2 flex-wrap mb-1">
                  <Pill tone={ACTION_TONE[c.action]}>{c.action === 'remove' ? 'replace' : c.action === 'keep' ? 'ok' : c.action}</Pill>
                  <span className="font-mono text-xs" style={{ color: 'var(--text-bright)' }}>{c.type}</span>
                  <span className="font-mono text-xs" style={{ color: 'var(--text-soft)', overflowWrap: 'anywhere' }}>{label(c.name, domain)}</span>
                </div>
                <div className="font-mono text-xs" style={{ color: 'var(--text)', overflowWrap: 'anywhere' }}>
                  {c.priority !== undefined ? `${c.priority} ` : ''}{c.value}
                </div>
                {c.was && <div className="font-mono text-xs mt-1" style={{ color: 'var(--text-dimmer)', overflowWrap: 'anywhere' }}>was: {c.was}</div>}
                <div className="text-xs mt-1" style={{ color: c.warn ? 'var(--crit-soft)' : 'var(--text-dim)' }}>{c.why}</div>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {plan.notes.map(n => <p key={n} className={styles.callout} style={{ color: 'var(--warn)' }}>{n}</p>)}
      {plan.needsMxConfirm && (
        <div role="alert" className="rounded-lg border p-3" style={{ borderColor: 'var(--crit)', background: 'color-mix(in srgb, var(--crit) 8%, transparent)' }}>
          <p className="text-sm mb-2" style={{ color: 'var(--crit-soft)' }}>
            ⚠ Mail for {domain} goes to {plan.foreignMx.map(m => m.data).join(', ')} today. After this, all new mail goes to Google instead,
            and nothing more arrives at the old mail host. Move the mailboxes first if you still need them.
          </p>
          <label className="flex items-center gap-2 text-sm" style={{ color: 'var(--text-bright)' }}>
            <input type="checkbox" checked={replaceMx} onChange={e => onReplaceMx(e.target.checked)} />
            Replace them: send mail to Google from now on
          </label>
        </div>
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
//  The Check panel
// ---------------------------------------------------------------------------

export function GoogleWorkspaceCheck({ domain, refreshKey = 0, onUndone }: { domain: string; refreshKey?: number; onUndone: () => void }) {
  const [check, setCheck] = useState<GwsCheck | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [askUndo, setAskUndo] = useState(false)
  const [undoing, setUndoing] = useState(false)
  const [undone, setUndone] = useState<string | null>(null)
  const [undoReport, setUndoReport] = useState<WriteReport | null>(null)

  const load = useCallback(async () => {
    setLoading(true); setError(null)
    try { setCheck(await call<GwsCheck>(`${base(domain)}/check`)) } catch (e) { setError(failureText(e)) } finally { setLoading(false) }
  }, [domain])

  const [status, setStatus] = useState<{ setUp: boolean; at?: string } | null>(null)
  const loadStatus = useCallback(async () => {
    try { setStatus(await call<{ setUp: boolean; at?: string }>(base(domain))) } catch { setStatus(null) }
  }, [domain])

  // The status is one cheap read; the Check asks three public resolvers, so it runs when asked (or right after a setup).
  useEffect(() => { setCheck(null); setUndone(null); setError(null); loadStatus(); if (refreshKey > 0) load() }, [load, loadStatus, refreshKey])
  const setUp = check?.setUp ?? status?.setUp ?? false
  const setUpAt = check?.setUpAt ?? status?.at ?? null

  const undo = async () => {
    setAskUndo(false); setUndoing(true); setError(null)
    try {
      const out = await call<{ restored: string[] }>(`${base(domain)}/undo`, post({}, true))
      setUndone(`Put back as they were: ${out.restored.join(', ')}.`)
      setUndoReport(null)
      onUndone(); await loadStatus(); await load()
    } catch (e: any) {
      setError(e?.message && e?.body ? e.message : failureText(e))
      const r = writeReport(e)
      setUndoReport(r && r.written.length ? r : null)
      if (r && r.written.length) onUndone()
    } finally { setUndoing(false) }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-sm" style={{ color: 'var(--text-dim)' }}>
          {setUp ? `Set up by HyperProx${setUpAt ? ` on ${new Date(setUpAt).toLocaleString()}` : ''}.` : 'Each record Google Workspace mail needs, at your DNS provider and at three public resolvers.'}
        </span>
        <span className="flex-1" />
        <button className={styles.btn} onClick={load} disabled={loading}>{loading ? 'Checking…' : check ? '↻ Check again' : 'Check'}</button>
        {setUp && (
          <button className={`${styles.btn} ${styles.btnWarn}`} onClick={() => setAskUndo(true)} disabled={undoing}>
            {undoing ? 'Undoing…' : 'Undo Google Workspace setup'}
          </button>
        )}
      </div>
      {undone && <p role="status" className="text-sm" style={{ color: 'var(--good)' }}>✓ {undone}</p>}
      {error && <p role="alert" className="text-sm" style={{ color: 'var(--crit-soft)' }}>{error}</p>}
      {undoReport && <WriteReportView report={undoReport} undo />}
      {!check && loading && <p className={`${styles.empty} animate-pulse`}>Asking the DNS provider and the public resolvers…</p>}
      {check && <CheckRows check={check} domain={domain} />}
      {askUndo && (
        <ConfirmDialog
          title="Undo Google Workspace setup?"
          message={`The records HyperProx changed on ${domain} go back to how they were before setup, mail routing included. Records you made yourself since are not touched unless they share a name with one of those.`}
          confirmLabel="Undo setup"
          danger
          onCancel={() => setAskUndo(false)}
          onConfirm={undo}
        />
      )}
    </div>
  )
}

/** Each record: OK, Missing or Wrong at the DNS provider, and how many public resolvers see it right. */
export function CheckRows({ check, domain }: { check: GwsCheck; domain: string }) {
  return (
    <ul className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 19rem), 1fr))' }} aria-label="Google Workspace records">
      {check.rows.map(r => {
        const seen = r.resolvers.filter(x => x.state === 'ok').length
        const asked = r.resolvers.filter(x => x.state !== null).length
        return (
          <li key={r.key} className="rounded-lg border p-3" style={{ borderColor: 'var(--border-soft)', background: 'var(--ground-deep)' }}>
            <div className="flex items-center gap-2 mb-1 flex-wrap">
              <span className="font-semibold text-sm" style={{ color: 'var(--text-bright)' }}>{r.label}</span>
              {r.optional && r.state !== 'ok' ? <Pill>Optional</Pill> : <Pill tone={STATE_TONE[r.state]}>{STATE_WORD[r.state]}</Pill>}
            </div>
            <div className="font-mono text-xs mb-1" style={{ color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>{label(r.name, domain)}</div>
            <p className="text-xs mb-2" style={{ color: 'var(--text-dim)' }}>{r.words}</p>
            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {r.state === 'ok' && <>Public resolvers: <b style={{ color: seen === r.resolvers.length ? 'var(--good)' : 'var(--warn)' }}>{seen} of {r.resolvers.length}</b> see it{seen < r.resolvers.length ? ' yet' : ''}.</>}
              {r.state !== 'ok' && asked > 0 && <>Public resolvers see it right: {seen} of {r.resolvers.length}.</>}
              <span className="flex gap-1 mt-1 flex-wrap">
                {r.resolvers.map(x => (
                  <span key={x.id} title={`${x.label} (${x.id})`} className="font-mono px-1.5 rounded"
                    style={{ border: '1px solid var(--border-soft)', color: x.state === 'ok' ? 'var(--good)' : x.state === null ? 'var(--text-dimmer)' : 'var(--warn)' }}>
                    {x.label}: {x.state === null ? 'no answer' : x.state === 'ok' ? 'yes' : 'not yet'}
                  </span>
                ))}
              </span>
            </div>
          </li>
        )
      })}
    </ul>
  )
}

/** What a run that stopped part way did: from the API's partial_write / plan_changed answer. */
export interface WriteReport { written: string[]; failed: string | null; notWritten: string[]; /** The set it stopped at may hold part of its write. */ partly?: boolean }

export function writeReport(e: any): WriteReport | null {
  const b = e?.body
  if (!b || !Array.isArray(b.written)) return null
  return { written: b.written.map(String), failed: typeof b.failed === 'string' ? b.failed : null, notWritten: Array.isArray(b.notWritten) ? b.notWritten.map(String) : [],
    ...(b.partlyWritten === true ? { partly: true } : {}) }
}

/** Which record sets were written, where it stopped, and which were not tried. */
export function WriteReportView({ report, undo }: { report: WriteReport; undo?: boolean }) {
  return (
    <ul className="text-xs rounded-lg border p-3 flex flex-col gap-1" style={{ borderColor: 'var(--warn)', color: 'var(--text-soft)' }} aria-label={undo ? 'What undo did' : 'What was written'}>
      {report.written.map(w => <li key={`w-${w}`}><span style={{ color: 'var(--good)' }}>✓ {undo ? 'Put back' : 'Written'}:</span> <span className="font-mono">{w}</span></li>)}
      {report.failed && <li><span style={{ color: 'var(--crit-soft)' }}>✕ Stopped at:</span> <span className="font-mono">{report.failed}</span>{report.partly ? ' (may be partly written)' : ''}</li>}
      {report.notWritten.map(w => <li key={`n-${w}`}><span style={{ color: 'var(--text-muted)' }}>– Not {undo ? 'put back' : 'written'}:</span> <span className="font-mono">{w}</span></li>)}
    </ul>
  )
}
