'use client'

// =============================================================================
//  HyperProx — Redirects panel (Proxy page)
//  Nginx Proxy Manager redirection hosts: a list, a create form, and the same
//  preview → confirm → apply as every proxy write. Creating one makes the DNS
//  record, the redirect, the certificate and forced HTTPS; that takes minutes,
//  so the page shows each step as it happens and keeps showing it if the dialog
//  is closed. Nothing here is a dead end: every failure says what exists and
//  offers the next move.
// =============================================================================

import { useCallback, useEffect, useRef, useState } from 'react'
import { useFocusTrap } from '@/lib/focus-trap'
import { alpha } from '@/lib/theme'
import { errorText, failureText } from '@/lib/api'
import { Panel, styles } from '@/components/visual/kit'
import { Badge } from '@/components/proxy/HostCard'
import { CODE_CHOICES, certWords, jobHeadline, jobIsOpen, readTarget, shortAddress, type RedirectJob, type RedirectView } from '@/lib/redirects-view'

interface PlanCertificate { id: string; detail: string; offered: boolean; defaultOn: boolean; notes: string[] }
interface Plan { id: string; action: 'create' | 'update' | 'delete'; certificate?: PlanCertificate; instanceName: string; changes: string[]; consequences: string[]; warnings: string[]; resume: boolean; expiresAt: string }
export interface NpmInstance { id: string; name: string; kind: string }

const INPUT = {
  background: 'var(--ground-deep)', border: '1px solid var(--border-strong)', color: 'var(--text-bright)', borderRadius: 6,
  padding: '0 12px', minHeight: 40, fontFamily: 'IBM Plex Mono, monospace', fontSize: 13, outline: 'none', width: '100%',
} as React.CSSProperties
const LABEL = { display: 'block', fontSize: 11, fontFamily: 'IBM Plex Mono, monospace', color: 'var(--text-dim)', textTransform: 'uppercase' as const, letterSpacing: '0.14em', marginBottom: 6 }
const BTN_SECONDARY = { background: 'transparent', color: 'var(--text)', border: '1px solid var(--border-strong)', borderRadius: 6, height: 40, padding: '0 16px', fontSize: 14, fontWeight: 500 } as React.CSSProperties
const BTN_PRIMARY = { background: 'var(--accent)', color: 'var(--accent-ink)', border: 'none', borderRadius: 6, height: 40, padding: '0 20px', fontSize: 14, fontWeight: 600 } as React.CSSProperties

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init?.body ? { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) } } : init)
  const json = await res.json().catch(() => null)
  if (!json?.success) throw new Error(errorText(json, 'The proxy did not answer as expected.', res.status))
  return json.data as T
}

function Dialog({ title, eyebrow, onClose, children }: { title: string; eyebrow?: string; onClose: () => void; children: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  useFocusTrap(box, onClose)
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'var(--scrim)' }} onClick={onClose}>
      <div ref={box} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} className="rounded-lg border w-full overflow-y-auto" onClick={e => e.stopPropagation()}
        style={{ maxWidth: 600, maxHeight: 'calc(100dvh - 32px)', overscrollBehavior: 'contain', background: 'var(--surface)', borderColor: 'var(--border-strong)' }}>
        <div className="flex items-start justify-between p-5 border-b" style={{ borderColor: 'var(--border-soft)' }}>
          <div>
            {eyebrow && <div className="font-mono uppercase mb-1" style={{ fontSize: 11, letterSpacing: '0.14em', color: 'var(--accent)' }}>{eyebrow}</div>}
            <div className="font-display" style={{ fontSize: 22, fontWeight: 700, color: 'var(--text-bright)' }}>{title}</div>
          </div>
          <button onClick={onClose} aria-label="Close" style={{ color: 'var(--text-dim)', fontSize: 18 }}>✕</button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>
  )
}

const List = ({ items, color }: { items: string[]; color: string }) => (
  <ul className="flex flex-col gap-1.5 mb-4">{items.map((x, i) => <li key={i} className="text-sm pl-3 break-words" style={{ color: 'var(--text)', borderLeft: `2px solid ${color}` }}>{x}</li>)}</ul>
)

const STEP_COLOR: Record<string, string> = { done: 'var(--good)', skipped: 'var(--text-dim)', running: 'var(--accent)', failed: 'var(--crit-2)', pending: 'var(--text-faint)' }
const STEP_MARK: Record<string, string> = { done: '✓', skipped: '–', running: '…', failed: '✕', pending: '·' }

/** The job's steps, one line each, with the live detail ("waiting for example to resolve (40s so far)"). */
export function JobSteps({ job }: { job: RedirectJob }) {
  return (
    <ol className="flex flex-col gap-2 mb-4" aria-label="Steps" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
      {job.steps.map(s => (
        <li key={s.id} className="flex gap-3 items-start" aria-current={s.state === 'running' ? 'step' : undefined}>
          <span className={`font-mono ${s.state === 'running' ? 'animate-pulse' : ''}`} aria-hidden style={{ color: STEP_COLOR[s.state], width: 16, textAlign: 'center' }}>{STEP_MARK[s.state]}</span>
          <div className="min-w-0">
            <div className="text-sm" style={{ color: s.state === 'pending' ? 'var(--text-dim)' : 'var(--text-bright)' }}>
              {s.label}<span className="sr-only"> — {s.state}</span>
            </div>
            {s.detail && <div className="text-xs font-mono break-words" style={{ color: s.state === 'failed' ? 'var(--crit-2)' : 'var(--text-dim)' }}>{s.detail}</div>}
          </div>
        </li>
      ))}
    </ol>
  )
}

type FormInitial = { domain: string; targetUrl: string; httpCode: number; preservePath: boolean }
/** An edit: the redirect's id, every name it answers for, whether it is on, and whether it has a certificate now. */
type EditOf = { hostId: string; instanceId: string; enabled: boolean; ssl: boolean }

function RedirectForm({ instances, onClose, onPlan, initial, edit }: {
  instances: NpmInstance[]; onClose: () => void; onPlan: (p: Plan, instanceId: string, body: Record<string, unknown>) => void
  initial?: FormInitial; edit?: EditOf
}) {
  const [instanceId, setInstanceId] = useState(edit?.instanceId ?? instances[0]?.id ?? 'npm')
  const [enabled, setEnabled] = useState(edit?.enabled ?? true)
  const [ssl, setSsl] = useState(edit?.ssl ?? true)
  const [domain, setDomain] = useState(initial?.domain ?? '')
  const [targetUrl, setTargetUrl] = useState(initial?.targetUrl ?? '')
  const [httpCode, setHttpCode] = useState<number>(initial?.httpCode ?? 302)
  const [preservePath, setPreservePath] = useState(initial?.preservePath ?? false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const read = readTarget(targetUrl)
  const keepClash = preservePath && read.ok && read.path !== ''
  const ready = domain.trim() !== '' && read.ok && !keepClash

  const submit = async () => {
    setBusy(true); setError(null)
    const names = domain.split(/[\s,]+/).filter(Boolean)
    const redirect: Record<string, unknown> = edit
      ? { domains: names, targetUrl: targetUrl.trim(), httpCode, preservePath, enabled, ssl }
      : { domain: domain.trim(), targetUrl: targetUrl.trim(), httpCode, preservePath }
    try {
      const plan = await call<Plan>('/api/proxy/redirects/preview', { method: 'POST', body: JSON.stringify(edit ? { action: 'update', instanceId, hostId: edit.hostId, redirect } : { action: 'create', instanceId, redirect }) })
      onPlan(plan, instanceId, redirect)
    } catch (e: any) { setError(failureText(e)) } finally { setBusy(false) }
  }

  return (
    <Dialog title={edit ? 'Edit redirect' : 'New redirect'} eyebrow="Nginx Proxy Manager" onClose={onClose}>
      <div className="flex flex-col gap-4">
        {!edit && instances.length > 1 && (
          <div><label style={LABEL} htmlFor="rd-inst">Proxy</label>
            <select id="rd-inst" value={instanceId} onChange={e => setInstanceId(e.target.value)} style={INPUT}>{instances.map(i => <option key={i.id} value={i.id}>{i.name}</option>)}</select></div>
        )}
        <div>
          <label style={LABEL} htmlFor="rd-domain">{edit ? 'Names to redirect (separate with commas)' : 'Name to redirect'}</label>
          <input id="rd-domain" value={domain} onChange={e => setDomain(e.target.value)} placeholder="go.example.com" style={INPUT} autoComplete="off" spellCheck={false} />
          <div className="text-xs mt-1" style={{ color: 'var(--text-dim)' }}>HyperProx makes its DNS record, so the name must be in a zone connected under Settings → DNS.</div>
        </div>
        <div>
          <label style={LABEL} htmlFor="rd-target">Send visitors to</label>
          <textarea id="rd-target" value={targetUrl} onChange={e => setTargetUrl(e.target.value)} rows={3} placeholder="https://other.example.net/some/long/path?with=a&query=string"
            style={{ ...INPUT, padding: 10, resize: 'vertical' }} spellCheck={false} aria-describedby="rd-target-read" />
          <div id="rd-target-read" className="text-xs mt-1 break-words" role="status" style={{ color: read.ok ? 'var(--text-soft)' : read.empty ? 'var(--text-dim)' : 'var(--warn-2)' }}>
            {read.ok ? <>Scheme <b className="font-mono">{read.scheme}</b> · host <b className="font-mono">{read.host}</b> · path <b className="font-mono">{read.path ? shortAddress(read.path, 70) : '(none)'}</b>. The whole address is kept as typed.</> : read.message}
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label style={LABEL} htmlFor="rd-code">HTTP code</label>
            <select id="rd-code" value={httpCode} onChange={e => setHttpCode(Number(e.target.value))} style={INPUT}>{CODE_CHOICES.map(c => <option key={c.code} value={c.code}>{c.label}</option>)}</select>
            <div className="text-xs mt-1" style={{ color: 'var(--text-dim)' }}>{CODE_CHOICES.find(c => c.code === httpCode)?.help}</div>
          </div>
          <div>
            <span style={LABEL}>Keep the visitor's path</span>
            <label className="flex items-center gap-2 cursor-pointer select-none" style={{ minHeight: 40 }}>
              <input type="checkbox" checked={preservePath} onChange={e => setPreservePath(e.target.checked)} />
              <span className="text-sm" style={{ color: 'var(--text)' }}>{preservePath ? 'On: /a/b goes to the target + /a/b' : 'Off: everyone lands on the target'}</span>
            </label>
          </div>
        </div>
        {edit && (
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex items-center gap-2 cursor-pointer select-none" style={{ minHeight: 40 }}>
              <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
              <span className="text-sm" style={{ color: 'var(--text)' }}>{enabled ? 'On: it redirects' : 'Off: its names stop answering'}</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer select-none" style={{ minHeight: 40 }}>
              <input type="checkbox" checked={ssl} onChange={e => setSsl(e.target.checked)} />
              <span className="text-sm" style={{ color: 'var(--text)' }}>{ssl ? 'HTTPS: certificate, forced HTTPS, HSTS' : 'Plain HTTP, no certificate'}</span>
            </label>
          </div>
        )}
        {keepClash && <div className="text-sm" role="alert" style={{ color: 'var(--warn-2)' }}>Keeping the visitor's path adds it after the target, so the target cannot have a path of its own. Turn that off, or remove the path from the target.</div>}
        {error && <div className="text-sm" role="alert" style={{ color: 'var(--crit-2)' }}>{error}</div>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} style={BTN_SECONDARY}>Cancel</button>
          <button onClick={submit} disabled={busy || !ready} style={{ ...BTN_PRIMARY, opacity: busy || !ready ? 0.6 : 1 }}>{busy ? 'Checking…' : 'Check it'}</button>
        </div>
      </div>
    </Dialog>
  )
}

function PlanDialog({ plan, onClose, onApplied, onBack }: {
  plan: Plan; onClose: () => void; onBack?: () => void
  onApplied: (r: { job?: RedirectJob; deleted?: boolean; message?: string }) => void
}) {
  const [withCert, setWithCert] = useState(!!plan.certificate?.defaultOn)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const del = plan.action === 'delete'
  const apply = async () => {
    setBusy(true); setError(null)
    try { onApplied(await call(`/api/proxy/redirects/plans/${plan.id}/apply`, { method: 'POST', body: JSON.stringify(del ? { deleteCertificate: withCert && !!plan.certificate?.offered } : {}) })) }
    catch (e: any) { setError(failureText(e)); setBusy(false) }
  }
  return (
    <Dialog title={del ? 'Remove this redirect?' : plan.action === 'update' ? 'Check before saving' : plan.resume ? 'Finish this redirect?' : 'Check before creating'} eyebrow={plan.instanceName} onClose={onClose}>
      <div style={LABEL}>What changes</div><List items={plan.changes} color="var(--accent)" />
      <div style={LABEL}>What that means</div><List items={plan.consequences} color="var(--warn-2)" />
      {del && plan.certificate && (
        <div className="mb-4">
          <div style={LABEL}>Its certificate</div>
          <label className="flex items-start gap-2 text-sm" style={{ color: 'var(--text)' }}>
            <input type="checkbox" className="mt-1" checked={withCert && plan.certificate.offered} disabled={!plan.certificate.offered} onChange={e => setWithCert(e.target.checked)} />
            <span>Also remove {plan.certificate.detail}<span className="block text-xs" style={{ color: 'var(--text-dim)' }}>{plan.certificate.notes.join(' ')}</span></span>
          </label>
        </div>
      )}
      {plan.warnings.length > 0 && <><div style={LABEL}>Worth knowing</div><List items={plan.warnings} color="var(--violet-2)" /></>}
      <div className="text-xs mb-4" style={{ color: 'var(--text-dim)' }}>Held by HyperProx until {new Date(plan.expiresAt).toLocaleTimeString()}. If NPM changes before you confirm, nothing is done.</div>
      {error && <div className="text-sm mb-3" role="alert" style={{ color: 'var(--crit-2)' }}>{error} <span style={{ color: 'var(--text-dim)' }}>Close this and check it again to get a fresh preview.</span></div>}
      <div className="flex justify-end gap-2">
        {onBack && <button onClick={onBack} style={BTN_SECONDARY}>Back</button>}
        <button onClick={onClose} style={BTN_SECONDARY}>Cancel</button>
        <button onClick={apply} disabled={busy} style={{ ...BTN_PRIMARY, background: del ? 'var(--crit-2)' : 'var(--accent)', opacity: busy ? 0.6 : 1 }}>
          {busy ? 'Working…' : del ? 'Remove redirect' : plan.action === 'update' ? 'Save changes' : plan.resume ? 'Finish redirect' : 'Create redirect'}
        </button>
      </div>
    </Dialog>
  )
}

function ProgressDialog({ job, onClose, onRetry }: { job: RedirectJob; onClose: () => void; onRetry: () => void }) {
  return (
    <Dialog title={jobHeadline(job)} eyebrow="Redirect" onClose={onClose}>
      <div className="text-xs font-mono mb-4 break-words" style={{ color: 'var(--text-dim)' }}>{job.domain} → {shortAddress(job.target, 110)}</div>
      <JobSteps job={job} />
      <div className="text-sm mb-4 rounded-md p-3" role={job.state === 'failed' ? 'alert' : 'status'} style={{
        color: job.state === 'failed' ? 'var(--crit-2)' : job.state === 'done' ? 'var(--good)' : 'var(--text-soft)',
        background: alpha(job.state === 'failed' ? 'var(--crit-2)' : job.state === 'done' ? 'var(--good)' : 'var(--accent)', 8),
      }}>{job.message}</div>
      {job.state === 'running' && <div className="text-xs mb-4" style={{ color: 'var(--text-dim)' }}>DNS can take a few minutes to spread. You can close this: the Redirects panel keeps showing the progress.</div>}
      <div className="flex justify-end gap-2">
        {job.state === 'failed' && <button onClick={onRetry} style={BTN_PRIMARY}>Try again</button>}
        <button onClick={onClose} style={BTN_SECONDARY}>{job.state === 'running' ? 'Hide' : 'Close'}</button>
      </div>
    </Dialog>
  )
}

/** The Redirects panel. Admins only: the list holds each target's full address, which can carry a token. */
export function RedirectsPanel({ instances, admin }: { instances: NpmInstance[]; admin: boolean }) {
  const [rows, setRows] = useState<RedirectView[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [form, setForm] = useState<{ initial?: FormInitial; edit?: EditOf } | null>(null)
  const [plan, setPlan] = useState<{ plan: Plan; redirect?: Record<string, unknown>; hostId?: string } | null>(null)
  const [job, setJob] = useState<RedirectJob | null>(null)
  const [showJob, setShowJob] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const lastRedirect = useRef<Record<string, unknown> | null>(null)
  const instanceId = instances[0]?.id

  const load = useCallback(async () => {
    if (!admin || !instanceId) return
    try { setRows((await call<{ redirects: RedirectView[] }>(`/api/proxy/redirects?instanceId=${encodeURIComponent(instanceId)}`)).redirects); setError(null) }
    catch (e: any) { setError(failureText(e)) }
  }, [admin, instanceId])
  useEffect(() => { void load() }, [load])

  // While a name's DNS or certificate is pending, ask the job how far it is.
  const jobId = job?.id, open = jobIsOpen(job)
  useEffect(() => {
    if (!jobId || !open) return
    let stop = false
    const tick = async () => {
      try { const j = await call<RedirectJob>(`/api/proxy/redirects/jobs/${jobId}`); if (!stop) { setJob(j); if (j.state !== 'running') void load() } }
      catch (e: any) { if (!stop) setJob(cur => cur && cur.id === jobId ? { ...cur, state: 'failed', message: `${failureText(e)} The set-up may still be running; look at the list again in a minute.` } : cur) }
    }
    const t = setInterval(tick, 2000)
    return () => { stop = true; clearInterval(t) }
  }, [jobId, open, load])

  if (!admin) return null
  if (!instanceId) return (
    <Panel title="Redirects" sub="needs Nginx Proxy Manager">
      <div className={styles.empty}>Redirects are made on Nginx Proxy Manager, and none is connected. Add one under Proxies above, or set its login in <a href="/settings?tab=proxy" style={{ color: 'var(--accent)' }}>Settings → Proxy</a>.</div>
    </Panel>
  )

  const remove = async (r: RedirectView) => {
    setNotice(null); setDone(null)
    try { setPlan({ plan: await call<Plan>('/api/proxy/redirects/preview', { method: 'POST', body: JSON.stringify({ action: 'delete', instanceId: r.instanceId, hostId: r.id }) }) }) }
    catch (e: any) { setNotice(failureText(e)) }
  }
  const editRow = (r: RedirectView) => {
    setNotice(null); setDone(null)
    setForm({ initial: { domain: r.domains.join(', '), targetUrl: r.target, httpCode: r.httpCode, preservePath: r.preservePath }, edit: { hostId: r.id, instanceId: r.instanceId, enabled: r.enabled, ssl: r.tls.kind === 'certificate' } })
  }
  const retry = () => {
    const r = lastRedirect.current as any
    setShowJob(false)
    setForm({ initial: r ? { domain: r.domain ?? (r.domains ?? []).join(', '), targetUrl: r.targetUrl, httpCode: r.httpCode, preservePath: r.preservePath } : undefined })
  }

  return (
    <Panel title="Redirects" sub={rows ? `${rows.length} ${rows.length === 1 ? 'redirect' : 'redirects'}` : 'loading'}
      actions={<button onClick={() => setForm({})} className={`${styles.btn} ${styles.btnPri}`} style={{ minHeight: 32, padding: '4px 12px' }}>+ New Redirect</button>}>
      {job && (
        <div className="rounded-md p-3 mb-3 flex items-center gap-3 flex-wrap" role="status" style={{ border: `1px solid ${alpha(job.state === 'failed' ? 'var(--crit-2)' : 'var(--accent)', 25)}`, background: 'var(--ground-deep)' }}>
          <span className={`font-mono ${job.state === 'running' ? 'animate-pulse' : ''}`} style={{ color: job.state === 'failed' ? 'var(--crit-2)' : job.state === 'done' ? 'var(--good)' : 'var(--accent)' }}>{job.state === 'running' ? '…' : job.state === 'done' ? '✓' : '✕'}</span>
          <span className="text-sm" style={{ color: 'var(--text-bright)' }}>{jobHeadline(job)}</span>
          <button onClick={() => setShowJob(true)} className="text-xs px-2 py-1 rounded ml-auto" style={{ color: 'var(--text-soft)', border: '1px solid var(--border-strong)' }}>Show steps</button>
          {job.state !== 'running' && <button onClick={() => setJob(null)} className="text-xs px-2 py-1 rounded" style={{ color: 'var(--text-dim)', border: '1px solid var(--border-strong)' }}>Dismiss</button>}
        </div>
      )}
      {notice && <div className="text-sm mb-3" role="alert" style={{ color: 'var(--crit)' }}>{notice}</div>}
      {done && <div className="text-sm mb-3" role="status" style={{ color: 'var(--good)' }}>{done}</div>}
      {error && <div className="text-sm mb-3" role="alert" style={{ color: 'var(--crit)' }}>{error}{' '}<button type="button" onClick={() => void load()} className="underline" style={{ color: 'var(--accent)' }}>Try again</button></div>}
      {rows === null && !error && <p className={`${styles.empty} animate-pulse`} role="status">loading redirects...</p>}
      {rows && rows.length === 0 && <p className={styles.empty}>No redirects yet. Use “+ New Redirect” to point a name at another address.</p>}
      {rows && rows.length > 0 && (
        <ul className="grid gap-2" style={{ listStyle: 'none', padding: 0, margin: 0 }} aria-label="Redirects">
          {rows.map(r => {
            const c = certWords(r)
            return (
              <li key={`${r.instanceId}/${r.id}`} className="rounded-md p-3" style={{ border: '1px solid var(--border-soft)', background: 'var(--ground-deep)' }}>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-display" style={{ fontSize: 17, fontWeight: 600, color: 'var(--text-bright)' }}>{r.domains.join(', ')}</span>
                  <Badge label={`HTTP ${r.httpCode}`} color="var(--accent)" title={CODE_CHOICES.find(x => x.code === r.httpCode)?.help} />
                  {r.preservePath && <Badge label="KEEPS PATH" color="var(--violet-2)" title="The visitor's path is added after the target" />}
                  <Badge label={c.text.toUpperCase()} color={c.tone === 'good' ? 'var(--good)' : c.tone === 'bad' ? 'var(--crit-2)' : 'var(--warn-2)'} />
                  {!r.enabled && <Badge label="OFF" color="var(--text-dim)" />}
                  {r.online === false && <Badge label="NOT ANSWERING" color="var(--warn-2)" title={r.error ?? undefined} />}
                  <button onClick={() => editRow(r)} className="text-xs px-2 py-1 rounded ml-auto" style={{ color: 'var(--text-soft)', border: '1px solid var(--border-strong)' }} aria-label={`Edit the redirect ${r.domains[0]}`}>Edit</button>
                  <button onClick={() => remove(r)} className="text-xs px-2 py-1 rounded" style={{ color: 'var(--crit-2)', border: '1px solid var(--border-strong)' }} aria-label={`Remove the redirect ${r.domains[0]}`}>Remove</button>
                </div>
                <div className="font-mono text-xs mt-2 break-all" style={{ color: 'var(--text-soft)' }} title={r.target}>→ {shortAddress(r.target, 160)}</div>
              </li>
            )
          })}
        </ul>
      )}

      {form && <RedirectForm instances={instances} initial={form.initial} edit={form.edit} onClose={() => setForm(null)}
        onPlan={(p, _i, redirect) => { lastRedirect.current = redirect; setForm(null); setPlan({ plan: p, redirect, hostId: form?.edit?.hostId }) }} />}
      {plan && <PlanDialog plan={plan.plan} onClose={() => setPlan(null)}
        onBack={plan.redirect ? () => { const r = plan.redirect as any; const edit = plan.plan.action === 'update' ? { hostId: plan.hostId!, instanceId: instanceId!, enabled: r.enabled, ssl: r.ssl } : undefined; setPlan(null); setForm({ initial: { domain: r.domains ? r.domains.join(', ') : r.domain, targetUrl: r.targetUrl, httpCode: r.httpCode, preservePath: r.preservePath }, edit }) } : undefined}
        onApplied={r => {
          const wasDelete = plan.plan.action === 'delete'
          setPlan(null)
          if (r.job) { setJob(r.job); setShowJob(true) }
          if (wasDelete) void load()
          if (r.message) setDone(r.message)
        }} />}
      {job && showJob && <ProgressDialog job={job} onClose={() => setShowJob(false)} onRetry={retry} />}
    </Panel>
  )
}
