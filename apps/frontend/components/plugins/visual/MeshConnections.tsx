'use client'

// =============================================================================
//  HyperProx — MeshCentral servers (the plug-in's settings, admins only)
//
//  One card per MeshCentral server HyperProx is connected to: its name, address, where it came from (Catalogue or
//  another server), whether it answers, and the fix for what is wrong. Add, Edit and Remove are confirmed in the page
//  (lib/confirm-bus.ts) and audited by the API; a login is never shown, only whether one is saved. A server with a
//  self-signed certificate is trusted by pinning that one certificate (shown with its fingerprint first), never by
//  turning certificate checks off. "Connect automatically" finds MeshCentral in the cluster and adds what the admin picks.
// =============================================================================

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { apiJson, atLeast } from '@/lib/api'
import { useSession } from '@/lib/session'
import { CANCELLED_CODE } from '@/lib/confirm-bus'
import { Pill, styles as s } from '@/components/visual/kit'
import { MeshGroupsChecklist } from '@/components/plugins/MeshGroupsChecklist'
import { MeshAutoConnect } from './MeshAutoConnect'

export interface ConnectionStatus { ok: boolean; problem?: { id: string; message: string } }
export interface ConnectionRow {
  id: string; name: string; origin: 'catalogue' | 'external'; vmid?: number
  url: string; user: string; hasLogin: boolean; fingerprint: string | null; insecureTLS: boolean
  status: ConnectionStatus | null
}
export interface Certificate { url: string; fingerprint: string; subject: string; issuer: string; validFrom: string; validTo: string; altNames: string[] }

export type FixId = 'retest' | 'address' | 'login' | 'trust'
export interface Fix { id: FixId; label: string }

/** The buttons that apply to a server, from what its last read said. */
export function fixesFor(c: ConnectionRow): Fix[] {
  const p = c.status?.problem
  const fixes: Fix[] = []
  const certProblem = !!p && /certificate/i.test(p.message)
  if (p) fixes.push({ id: 'retest', label: 'Test again' })
  if (p && (p.id === 'unreachable' || p.id === 'protocol' || p.id === 'not-connected')) fixes.push({ id: 'address', label: 'Check the address' })
  if (p && (p.id === 'auth' || p.id === 'not-connected')) fixes.push({ id: 'login', label: 'Replace the login' })
  if (c.insecureTLS || certProblem) fixes.push({ id: 'trust', label: 'Trust this certificate' })
  return fixes
}

const field = { background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border-strong)', borderRadius: 6, padding: '6px 8px', fontSize: 13, minWidth: 0, width: '100%' } as const
const lab = { display: 'block', fontSize: 11, letterSpacing: '.08em', textTransform: 'uppercase', color: 'var(--text-dim)', margin: '10px 0 4px' } as const
const card = { border: '1px solid var(--border-strong)', borderRadius: 10, padding: '12px 14px', background: 'var(--ground)' } as const

export function CertificateBox({ cert }: { cert: Certificate }) {
  return (
    <dl data-testid="mesh-certificate" style={{ margin: '8px 0 0', display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '2px 10px', fontSize: 12.5 }}>
      <dt style={{ color: 'var(--text-dim)' }}>Fingerprint</dt><dd style={{ margin: 0, fontFamily: 'var(--font-mono, monospace)', overflowWrap: 'anywhere' }}>{cert.fingerprint}</dd>
      <dt style={{ color: 'var(--text-dim)' }}>Issued to</dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{cert.subject}</dd>
      <dt style={{ color: 'var(--text-dim)' }}>Issued by</dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{cert.issuer}</dd>
      <dt style={{ color: 'var(--text-dim)' }}>Valid</dt><dd style={{ margin: 0 }}>{cert.validFrom} to {cert.validTo}</dd>
      {cert.altNames.length > 0 && <><dt style={{ color: 'var(--text-dim)' }}>Names</dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{cert.altNames.join(', ')}</dd></>}
    </dl>
  )
}

export function ConnectionCard({ c, busy, onFix, onEdit, onRemove, children }: {
  c: ConnectionRow; busy: boolean; onFix: (id: FixId) => void; onEdit: () => void; onRemove: () => void; children?: ReactNode
}) {
  const p = c.status?.problem
  const tone = !c.status ? 'unknown' : c.status.ok ? 'good' : 'bad'
  const fixes = fixesFor(c)
  return (
    <section data-testid="mesh-connection" aria-label={`MeshCentral server ${c.name}`} style={card}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span className={s.hdot} data-tone={tone} aria-hidden />
        <b style={{ flex: 1, minWidth: 120, fontSize: 15 }}>{c.name}</b>
        <Pill tone={c.origin === 'catalogue' ? 'accent' : undefined}>{c.origin === 'catalogue' ? 'Catalogue' : 'External'}</Pill>
        {c.fingerprint && <Pill tone="good" title={`Only the certificate ${c.fingerprint} is accepted`}>Certificate pinned</Pill>}
        {c.insecureTLS && <Pill tone="warn" title="This server's certificate is not checked">Certificate not checked</Pill>}
      </div>
      <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--text-soft)', overflowWrap: 'anywhere' }}>
        {c.url ? <a href={c.url} target="_blank" rel="noreferrer" style={{ color: 'var(--hx-accent)' }}>{c.url}</a> : 'No address saved'}
        {c.user ? ` · signs in as ${c.user}` : ''}{c.hasLogin ? '' : ' · no login saved'}
      </p>
      <p role="status" style={{ margin: '6px 0 0', fontSize: 13, color: !c.status ? 'var(--text-muted)' : c.status.ok ? 'var(--good)' : 'var(--crit-soft)' }}>
        {busy ? 'Testing...' : !c.status ? 'Not read yet.' : c.status.ok ? 'Connected.' : p?.message ?? 'It could not be read.'}
      </p>
      {c.insecureTLS && <p style={{ margin: '6px 0 0', fontSize: 12.5, color: 'var(--warn)' }}>HyperProx does not check this server's certificate. Trust its certificate to turn the check back on.</p>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
        {fixes.map(f => <button key={f.id} type="button" className={s.btn} disabled={busy} onClick={() => onFix(f.id)}>{f.label}</button>)}
        {!c.status?.problem && <button type="button" className={s.btn} disabled={busy} onClick={() => onFix('retest')}>{busy ? 'Testing...' : 'Test'}</button>}
        <button type="button" className={s.btn} disabled={busy} onClick={onEdit}>Edit</button>
        <button type="button" className={s.btn} disabled={busy} onClick={onRemove}>Remove</button>
      </div>
      {children}
    </section>
  )
}

/** Shows the certificate a server presents and pins it on a confirmed click; used from a card and from the add form. */
export function TrustPanel({ url, busy, cert, error, onRead, onTrust, trustLabel }: {
  url: string; busy: boolean; cert: Certificate | null; error: string | null
  onRead: () => void; onTrust: () => void; trustLabel: string
}) {
  return (
    <div data-testid="mesh-trust" style={{ marginTop: 10 }}>
      <button type="button" className={s.btn} disabled={busy || !url} onClick={onRead}>{busy ? 'Reading the certificate...' : cert ? 'Read it again' : 'Show its certificate'}</button>
      {error && <p role="alert" style={{ margin: '6px 0 0', color: 'var(--crit-soft)', fontSize: 13 }}>{error}</p>}
      {cert && (
        <>
          <CertificateBox cert={cert} />
          <p style={{ margin: '8px 0 6px', fontSize: 12.5, color: 'var(--text-muted)' }}>Compare this fingerprint with the one MeshCentral shows for its own certificate. HyperProx will accept only this certificate and refuse any other.</p>
          {trustLabel && <button type="button" className={`${s.btn} ${s.btnPri ?? ''}`} disabled={busy} onClick={onTrust}>{trustLabel}</button>}
        </>
      )}
    </div>
  )
}

interface FormValues { name: string; url: string; user: string; pass: string }

/** Add (no `existing`) or edit one server. A new host needs the login typed again; a blank password keeps the saved one. */
export function ConnectionForm({ existing, onDone, onCancel }: { existing?: ConnectionRow; onDone: () => void; onCancel: () => void }) {
  const [v, setV] = useState<FormValues>({ name: existing?.name ?? '', url: existing?.url ?? '', user: existing?.user ?? '', pass: '' })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [cert, setCert] = useState<Certificate | null>(null)
  const [certErr, setCertErr] = useState<string | null>(null)
  const [certBusy, setCertBusy] = useState(false)
  const set = (k: keyof FormValues) => (e: { target: { value: string } }) => { setV(x => ({ ...x, [k]: e.target.value })); if (k === 'url') setCert(null) }
  const read = async () => {
    setCertBusy(true); setCertErr(null)
    const r = await apiJson<{ data: Certificate }>('/api/plugins/meshcentral/connections/certificate', 'POST', { url: v.url.trim() })
    setCertBusy(false)
    if (r.ok && r.body?.data) setCert(r.body.data); else { setCert(null); setCertErr(r.error ?? 'Could not read a certificate from that address.') }
  }
  const save = async () => {
    setBusy(true); setErr(null)
    const body = { name: v.name.trim(), url: v.url.trim(), user: v.user.trim(), ...(v.pass ? { pass: v.pass } : {}), ...(!existing && cert ? { fingerprint: cert.fingerprint } : {}) }
    const r = existing
      ? await apiJson(`/api/plugins/meshcentral/connections/${encodeURIComponent(existing.id)}`, 'PUT', body)
      : await apiJson('/api/plugins/meshcentral/connections', 'POST', body)
    setBusy(false)
    if (r.code === CANCELLED_CODE) return
    if (!r.ok) return setErr(r.error ?? 'That did not save.')
    onDone()
  }
  const needsPass = !existing || v.url.trim() !== existing.url
  const ready = !!v.name.trim() && !!v.url.trim() && !!v.user.trim() && (!needsPass || !!v.pass)
  const idp = existing?.id ?? 'new'
  return (
    <div role="group" data-testid="mesh-connection-form" style={card} onKeyDown={e => { if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') { e.preventDefault(); if (ready && !busy) void save() } }} aria-label={existing ? `Edit ${existing.name}` : 'Add a server'}>
      <b style={{ fontSize: 15 }}>{existing ? `Edit ${existing.name}` : 'Add a server'}</b>
      <label style={lab} htmlFor={`mc-name-${idp}`}>Name</label>
      <input id={`mc-name-${idp}`} style={field} value={v.name} onChange={set('name')} autoComplete="off" />
      <label style={lab} htmlFor={`mc-url-${idp}`}>Public address</label>
      <input id={`mc-url-${idp}`} style={field} value={v.url} onChange={set('url')} placeholder="https://mesh-a.example.com" autoComplete="off" />
      <label style={lab} htmlFor={`mc-user-${idp}`}>Login name</label>
      <input id={`mc-user-${idp}`} style={field} value={v.user} onChange={set('user')} autoComplete="off" />
      <label style={lab} htmlFor={`mc-pass-${idp}`}>Login password or token</label>
      <input id={`mc-pass-${idp}`} style={field} type="password" value={v.pass} onChange={set('pass')} autoComplete="off"
        placeholder={existing?.hasLogin && !needsPass ? '•••••••• leave blank to keep' : ''} />
      {existing && needsPass && <p style={{ margin: '6px 0 0', fontSize: 12.5, color: 'var(--text-muted)' }}>The address changed, so type the login again. HyperProx never sends a saved login to a new address.</p>}
      {!existing && (
        <>
          <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--text-muted)' }}>Own or self-signed certificate? Show it here and pin it before saving. Otherwise the server's certificate must be a trusted one.</p>
          <TrustPanel url={v.url.trim()} busy={certBusy} cert={cert} error={certErr} onRead={() => void read()} onTrust={() => {}} trustLabel="" />
          {cert && <p role="status" style={{ margin: '6px 0 0', color: 'var(--good)', fontSize: 13 }}>This certificate will be pinned when you save.</p>}
        </>
      )}
      {err && <p role="alert" style={{ margin: '8px 0 0', color: 'var(--crit-soft)', fontSize: 13 }}>{err}</p>}
      <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
        <button type="button" className={`${s.btn} ${s.btnPri ?? ''}`} disabled={!ready || busy} onClick={() => void save()}>{busy ? 'Saving...' : existing ? 'Save and test' : 'Add and test'}</button>
        <button type="button" className={s.btn} disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  )
}

export function MeshConnections() {
  const admin = atLeast(useSession().role, 'admin')
  const [rows, setRows] = useState<ConnectionRow[] | null>(null)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [mode, setMode] = useState<null | 'add' | { edit: string } | { trust: string }>(null)
  const [testing, setTesting] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [cert, setCert] = useState<Certificate | null>(null)
  const [certErr, setCertErr] = useState<string | null>(null)
  const [certBusy, setCertBusy] = useState(false)

  const load = useCallback(async () => {
    const r = await apiJson<{ data: { connections: ConnectionRow[] } }>('/api/plugins/meshcentral/connections')
    if (r.ok && r.body?.data) { setRows(r.body.data.connections); setLoadErr(null) } else setLoadErr(r.error ?? 'The servers could not be listed.')
  }, [])
  useEffect(() => { if (admin) void load() }, [admin, load])

  if (!admin) return <p className="text-[13px]" style={{ color: 'var(--text-muted)' }}>Only an admin can change which MeshCentral servers HyperProx uses.</p>

  const retest = async (id: string) => {
    setTesting(id); setNote(null)
    await apiJson('/api/plugins/meshcentral/test', 'POST', { serverId: id })
    await load()
    setTesting(null)
  }
  const remove = async (c: ConnectionRow) => {
    setNote(null)
    const r = await apiJson(`/api/plugins/meshcentral/connections/${encodeURIComponent(c.id)}`, 'DELETE')
    if (r.code === CANCELLED_CODE) return
    setNote(r.ok ? `${c.name} was removed and its login forgotten.` : r.error ?? 'That did not work.')
    await load()
  }
  const readCert = async (c: ConnectionRow) => {
    setCertBusy(true); setCertErr(null)
    const r = await apiJson<{ data: Certificate }>('/api/plugins/meshcentral/connections/certificate', 'POST', { url: c.url })
    setCertBusy(false)
    if (r.ok && r.body?.data) setCert(r.body.data); else { setCert(null); setCertErr(r.error ?? 'Could not read a certificate from that address.') }
  }
  const trust = async (c: ConnectionRow) => {
    if (!cert) return
    setCertBusy(true); setCertErr(null)
    const r = await apiJson(`/api/plugins/meshcentral/connections/${encodeURIComponent(c.id)}/trust`, 'POST', { fingerprint: cert.fingerprint })
    setCertBusy(false)
    if (r.code === CANCELLED_CODE) return
    if (!r.ok) return setCertErr(r.error ?? 'That did not work.')
    setMode(null); setCert(null); setNote(`${c.name} now trusts only that certificate.`)
    await retest(c.id)
  }
  const fix = (c: ConnectionRow, id: FixId) => {
    setNote(null); setCert(null); setCertErr(null)
    if (id === 'retest') return void retest(c.id)
    if (id === 'trust') return setMode({ trust: c.id })
    setMode({ edit: c.id })
  }

  return (
    <div data-testid="mesh-connections" style={{ display: 'grid', gap: 12 }}>
      <p className="text-[13px]" style={{ color: 'var(--text-soft)', margin: 0 }}>
        HyperProx can use several MeshCentral servers at once. Each keeps its own login in the vault, and its machines show with its name.
      </p>
      {rows === null && !loadErr && <p role="status" style={{ margin: 0 }}>Reading the servers...</p>}
      {loadErr && <p role="alert" style={{ margin: 0, color: 'var(--crit-soft)' }}>{loadErr}</p>}
      {rows?.length === 0 && mode === null && <p style={{ margin: 0 }}>No MeshCentral server yet. Connect one automatically below, or add one by its address.</p>}
      {(rows ?? []).map(c => {
        const editing = typeof mode === 'object' && mode !== null && 'edit' in mode && mode.edit === c.id
        const trusting = typeof mode === 'object' && mode !== null && 'trust' in mode && mode.trust === c.id
        if (editing) return <ConnectionForm key={c.id} existing={c} onCancel={() => setMode(null)} onDone={() => { setMode(null); setNote(`${c.name} was saved.`); void retest(c.id) }} />
        return (
          <ConnectionCard key={c.id} c={c} busy={testing === c.id} onFix={id => fix(c, id)} onEdit={() => setMode({ edit: c.id })} onRemove={() => void remove(c)}>
            {trusting && <TrustPanel url={c.url} busy={certBusy} cert={cert} error={certErr} onRead={() => void readCert(c)} onTrust={() => void trust(c)} trustLabel="Trust this certificate" />}
            {c.status?.ok && <div style={{ marginTop: 10 }}><MeshGroupsChecklist serverId={c.id} serverName={c.name} /></div>}
          </ConnectionCard>
        )
      })}
      {note && <p role="status" style={{ margin: 0, color: 'var(--good)', fontSize: 13 }}>{note}</p>}
      {mode === 'add'
        ? <ConnectionForm onCancel={() => setMode(null)} onDone={() => { setMode(null); setNote('The server was added.'); void load() }} />
        : <div><button type="button" className={s.btn} disabled={(rows?.length ?? 0) >= 20} onClick={() => { setMode('add'); setNote(null) }}>Add a server</button></div>}
      <MeshAutoConnect onConnected={() => void load()} />
    </div>
  )
}
