'use client'

// =============================================================================
//  The end of a template install: open the app, show the login (read from the vault on request), and optionally give
//  it a public address (proxy host, DNS record and certificate, the same code the Websites page uses).
// =============================================================================

import { useCallback, useEffect, useState } from 'react'
import { apiJson, failureText } from '@/lib/api'
import { styles } from '@/components/visual/kit'
import type { Job, PublishView } from './shared'
import s from './templates.module.css'

type Login = { items: Array<{ label: string; value: string; secret: boolean }>; note: string }
type AddressOptions = { dnsConfigured: boolean; domains: string[]; proxies: Array<{ id: string; name: string; kind: string; status: string | null; certificates: string }> }

export function InstallDone({ job, appName, fit }: { job: Job; appName: string; fit?: { href: string; label: string; status: 'now' | 'later'; generic: boolean } }) {
  const r = job.result
  const [login, setLogin] = useState<Login | null>(null)
  const [msg, setMsg] = useState('')
  const [addr, setAddr] = useState(false)
  const [pub, setPub] = useState<PublishView | undefined>(job.publish)

  const show = async () => {
    setMsg('')
    const x = await apiJson(`/api/templates/jobs/${encodeURIComponent(job.jobId)}/login`, 'POST', {})
    if (x.ok) setLogin(x.body.data)
    else if (x.code !== 'confirm_cancelled') setMsg(failureText(x.body?.error ?? 'The login could not be read.'))
  }

  // While a public address is being made, follow the job.
  useEffect(() => {
    if (pub?.status !== 'running') return
    let stop = false
    const tick = async () => {
      const x = await apiJson(`/api/templates/jobs/${encodeURIComponent(job.jobId)}`)
      if (stop) return
      if (x.ok && x.body.data.publish) { setPub(x.body.data.publish); if (x.body.data.publish.status !== 'running') return }
      setTimeout(tick, 3000)
    }
    const t = setTimeout(tick, 3000)
    return () => { stop = true; clearTimeout(t) }
  }, [pub?.status, job.jobId])

  const openUrl = pub?.status === 'done' && pub.url ? pub.url : r?.url
  return (
    <div style={{ display: 'grid', gap: 14 }} aria-live="polite">
      <p className={s.good} role="status">{appName} is installed{r?.ip ? ` and answering at ${r.ip}` : ''}.</p>
      <div className={s.chips}>
        {openUrl ? <a className={`${styles.btn} ${styles.btnPri}`} href={openUrl} target="_blank" rel="noreferrer" style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }}>Open {appName}</a>
          : <span className={s.note}>{r?.notes?.[0] ?? 'Its address could not be read yet.'}</span>}
        {!login && job.made?.vault && <button type="button" className={styles.btn} onClick={() => void show()}>Show the login</button>}
        {!addr && r?.ip && r.port && !pub && <button type="button" className={styles.btn} onClick={() => setAddr(true)}>Give it an address</button>}
      </div>
      {r?.url?.startsWith('https://') && !pub && <p className={s.note}>The first time you open it the browser may warn about the certificate: a new appliance makes its own. Giving it an address below replaces that with a real one.</p>}
      {msg && <p className={s.bad} role="alert">{msg}</p>}
      {login && (
        <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '6px 14px', fontSize: 14 }} aria-label="The login">
          {login.items.map(i => (<div key={i.label} style={{ display: 'contents' }}><dt className={s.lbl}>{i.label}</dt><dd className="font-mono" style={{ margin: 0, overflowWrap: 'anywhere', userSelect: 'all' }}>{i.value}</dd></div>))}
          <p className={s.note} style={{ gridColumn: '1 / -1' }}>{login.note} It is shown here for a short while after the install; the vault keeps it.</p>
        </dl>
      )}
      {fit && fit.status === 'now' && <p className={s.note}>{fit.generic ? 'This appliance has no plug-in of its own: ' : 'HyperProx has a plug-in for this app: '}<a href={fit.href} style={{ color: 'var(--accent)' }}>open the {fit.label}</a>.</p>}
      {addr && !pub && r && <AddressForm job={job} onStarted={v => { setPub(v); setAddr(false) }} onCancel={() => setAddr(false)} />}
      {pub && (
        <div style={{ display: 'grid', gap: 8 }}>
          <ul className={s.steps}>{pub.steps.map(st => <li key={st.id} className={s.step}><span className={s.dot} data-s={st.status} aria-hidden /><span>{st.label}{st.detail ? ` — ${st.detail}` : ''}</span></li>)}</ul>
          {pub.status === 'failed' && <p className={s.bad} role="alert">The address could not be made: {pub.error} The app itself is untouched.</p>}
        </div>
      )}
    </div>
  )
}

function AddressForm({ job, onStarted, onCancel }: { job: Job; onStarted: (p: PublishView) => void; onCancel: () => void }) {
  const [o, setO] = useState<AddressOptions | null>(null)
  const [zone, setZone] = useState(''); const [name, setName] = useState(''); const [inst, setInst] = useState('')
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    const x = await apiJson('/api/sites/address/options')
    if (!x.ok) { setErr(failureText(x.body?.error ?? 'The domains could not be read.')); return }
    const d: AddressOptions = x.body.data
    setO(d); setZone(z => z || d.domains[0] || ''); setInst(i => i || d.proxies.find(p => p.certificates !== 'none')?.id || '')
  }, [])
  useEffect(() => { void load() }, [load])
  const make = async () => {
    setBusy(true); setErr('')
    const x = await apiJson(`/api/templates/jobs/${encodeURIComponent(job.jobId)}/publish`, 'POST', { zone, name, instanceId: inst })
    setBusy(false)
    if (x.ok) onStarted(x.body.data)
    else if (x.code !== 'confirm_cancelled') setErr(failureText(x.body?.error ?? 'It could not be started.'))
  }
  if (!o) return <p className={s.note}>{err || 'Reading your domains and proxies…'}</p>
  if (!o.dnsConfigured || !o.domains.length || !o.proxies.length) return <p className={s.warn}>{!o.dnsConfigured || !o.domains.length ? 'No DNS provider with a domain is set up, so HyperProx cannot make a public name. Add one under Settings, DNS.' : 'No proxy is set up. Add one on the Proxy page first.'} <button type="button" className={styles.btn} onClick={onCancel}>Close</button></p>
  return (
    <fieldset style={{ border: '1px solid var(--border-dim)', borderRadius: 10, padding: 12, display: 'grid', gap: 12 }}>
      <legend className={s.lbl}>Give it an address</legend>
      <div className={s.form}>
        <div className={s.field}><label htmlFor="ad-name">Name</label><input id="ad-name" className={s.input} value={name} onChange={e => setName(e.target.value.toLowerCase())} placeholder="blog" autoCapitalize="off" spellCheck={false} /></div>
        <div className={s.field}><label htmlFor="ad-zone">Domain</label><select id="ad-zone" className={s.input} value={zone} onChange={e => setZone(e.target.value)}>{o.domains.map(d => <option key={d} value={d}>{d}</option>)}</select></div>
        <div className={s.field}><label htmlFor="ad-inst">Proxy</label><select id="ad-inst" className={s.input} value={inst} onChange={e => setInst(e.target.value)}>{o.proxies.map(p => <option key={p.id} value={p.id} disabled={p.certificates === 'none'}>{p.name} ({p.kind})</option>)}</select></div>
      </div>
      <p className={s.note}>Makes {name ? `${name}.` : ''}{zone}: a proxy host to {job.result?.ip}:{job.result?.port}, a DNS record, and a certificate. If any step fails, what it made is removed again. Some apps also need to be told their new address; the app's own settings say where.</p>
      {err && <p className={s.bad} role="alert">{err}</p>}
      <div className={s.chips}><button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={busy || !zone || !inst} onClick={() => void make()}>{busy ? 'Starting…' : 'Make the address'}</button><button type="button" className={styles.btn} onClick={onCancel}>Cancel</button></div>
    </fieldset>
  )
}
