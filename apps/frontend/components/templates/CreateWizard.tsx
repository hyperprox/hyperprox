'use client'

// =============================================================================
//  Create from template, as one guided flow: Where (node and template storage) -> Guest (everything editable, with its
//  defaults shown) -> the plan you can read -> a tracked job with live output -> the finished app (open it, its login,
//  an address). A container's first step also downloads the template when it is not on a storage yet; "Download only"
//  stops after that. The server holds the plan; Create sends only its id, and the page confirms the action first.
// =============================================================================

import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, failureText } from '@/lib/api'
import { styles } from '@/components/visual/kit'
import { ModalFrame } from '@/components/layout/ModalFrame'
import { JobView, TaskBar, type Job } from './shared'
import { InstallDone } from './InstallDone'
import { mediaLike, recall, remember, skipsDownload, sourceVolid, startStorage, type Copy, type StoreOption } from '@/lib/template-install'
import s from './templates.module.css'

interface Options {
  node: string
  recommendation: { node: string; reason: string; storage: string } | null
  nodes: Array<{ node: string; online: boolean; bridges: Array<{ iface: string; cidr?: string; gateway?: string }>; verdict: { eligible: boolean; why: string[]; notes: string[] } | null; storages: Array<{ storage: string; type: string; content: string[]; freeGb: number; shared: boolean }> }>
  proposal: { vmid: number; ip: string; gateway?: string; bridge: string; dns: string[]; vlan?: number; label: string; warnings: string[] } | null
  naming: { saved: boolean }
  backupJobs: Array<{ id: string; schedule: string; comment: string }>
  haAvailable: boolean
  vaultOpen: boolean
  /** A container: where the template can go, and where it already is. */
  templateStores: { stores: StoreOption[]; default: string | null; hidden: string[]; existing: Copy[] } | null
  size: { cores: number; memoryMb: number; diskGb: number }
  turnkey: boolean
}

export function CreateWizard({ kind, source, sourceName, fit, mode = 'install', onClose }: { kind: 'ct' | 'vm'; source: string; sourceName: string; fit?: { href: string; label: string; status: 'now' | 'later'; generic: boolean }; mode?: 'install' | 'download'; onClose: (created?: boolean) => void }) {
  const [opt, setOpt] = useState<Options | null>(null)
  const [err, setErr] = useState('')
  const [f, setF] = useState({
    node: '', name: '', vmid: '', cores: kind === 'ct' ? '1' : '2', memoryMb: kind === 'ct' ? '512' : '2048', diskGb: kind === 'ct' ? '8' : '', storage: '', bridge: '', ip: 'dhcp', gateway: '', dns: '', vlan: '',
    namingConfirm: '', access: 'ssh-key', ciUser: '', publicKey: '', start: true, ha: false, backupJob: '', linked: false,
    tplStorage: '', unprivileged: true, onboot: false, appEmail: 'admin@example.com', appDomain: '', securityUpdates: true,
  })
  const [step, setStep] = useState<'where' | 'form' | 'plan' | 'run'>(kind === 'ct' ? 'where' : 'form')
  const [dl, setDl] = useState<{ node: string; upid: string; storage: string } | null>(null)
  const [dlDone, setDlDone] = useState<'' | 'ok' | 'failed'>('')
  const [job, setJob] = useState<Job | null>(null)
  const [cleaned, setCleaned] = useState<string[]>([])
  const [plan, setPlan] = useState<{ planId: string; lines: string[]; warnings: string[]; vault: string | null } | null>(null)
  const [problems, setProblems] = useState<string[]>([])
  const [jobId, setJobId] = useState('')
  const [busy, setBusy] = useState(false)
  const [ended, setEnded] = useState<'done' | 'failed' | ''>('')
  const seq = useRef(0)
  const sized = useRef(false)
  const set = (k: string, v: string | boolean) => { if (['cores', 'memoryMb', 'diskGb'].includes(k)) sized.current = true; setF(x => ({ ...x, [k]: v })) }

  const load = useCallback(async (node?: string) => {
    const n = ++seq.current
    const q = new URLSearchParams({ kind, ...(kind === 'ct' ? { template: source } : { cores: f.cores || '1', memoryMb: f.memoryMb || '512', diskGb: f.diskGb || '8' }), ...(node ? { node } : {}) })
    const r = await apiJson(`/api/templates/create/options?${q}`)
    if (n !== seq.current) return
    if (!r.ok) { setErr(failureText(r.body?.error ?? 'HyperProx could not read the cluster.')); return }
    const o: Options = r.body.data
    setErr(''); setOpt(o)
    const nd = o.nodes.find(x => x.node === o.node)
    const ts = o.templateStores
    setF(x => ({
      ...x, node: o.node,
      ...(kind === 'ct' ? { tplStorage: startStorage(ts?.stores ?? [], ts?.default ?? null, x.tplStorage ? { storage: x.tplStorage } : recall(typeof window === 'undefined' ? null : window.localStorage)),
        // The size comes from the template (its recommendation or the Catalogue standard); once the person edits it, it stays theirs.
        ...(sized.current || !o.size ? {} : { cores: String(o.size.cores), memoryMb: String(o.size.memoryMb), diskGb: String(o.size.diskGb) }),
        appDomain: x.appDomain || (o.proposal?.ip && o.proposal.ip !== 'dhcp' ? o.proposal.ip.split('/')[0] : 'DEFAULT'),
        // A TurnKey appliance needs a root password at first boot, so its login is a password.
        ...(o.turnkey && x.access === 'ssh-key' ? { access: 'password' } : {}) } : {}),
      vmid: String(o.proposal?.vmid ?? x.vmid), ip: o.proposal?.ip ?? 'dhcp', gateway: o.proposal?.gateway ?? '', dns: o.proposal?.dns?.join(' ') ?? '',
      bridge: o.proposal?.bridge ?? nd?.bridges[0]?.iface ?? '', vlan: o.proposal?.vlan ? String(o.proposal.vlan) : '',
      storage: nd?.storages.find(st => st.storage === (o.recommendation?.node === o.node ? o.recommendation.storage : ''))?.storage ?? nd?.storages.find(st => st.content.includes(kind === 'ct' ? 'rootdir' : 'images'))?.storage ?? '',
      namingConfirm: '',
    }))
  }, [kind]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load() }, [load])

  const node = opt?.nodes.find(n => n.node === f.node)
  const stores = (node?.storages ?? []).filter(st => st.content.includes(kind === 'ct' ? 'rootdir' : 'images') && !(kind === 'ct' && mediaLike(st.storage)))
  const ts = opt?.templateStores ?? null
  const existing = ts?.existing ?? []
  const volid = kind === 'ct' ? sourceVolid(source, existing, f.tplStorage) : source
  const isTk = Boolean(opt?.turnkey)
  const picked = ts?.stores.find(x => x.storage === f.tplStorage)

  // Where -> Guest. A template that is already downloaded goes straight on; otherwise the chosen storage is remembered.
  const toGuest = () => { remember(typeof window === 'undefined' ? null : window.localStorage, { node: f.node, storage: skipsDownload(existing) ? existing[0].storage : f.tplStorage }); setStep('form') }
  const downloadOnly = async () => {
    setBusy(true); setProblems([])
    remember(typeof window === 'undefined' ? null : window.localStorage, { node: f.node, storage: f.tplStorage })
    const r = await apiJson('/api/templates/ct/download', 'POST', { node: f.node, storage: f.tplStorage, template: source })
    setBusy(false)
    if (r.ok) { setDl({ node: r.body.data.node, upid: r.body.data.upid, storage: f.tplStorage }); setDlDone('') }
    else if (r.code !== 'confirm_cancelled') setProblems([failureText(r.body?.error ?? 'The download could not be started.')])
  }

  const review = async () => {
    setBusy(true); setProblems([])
    const r = await apiJson('/api/templates/create/plan', 'POST', {
      kind, ...f, source: volid, ...(kind === 'ct' && isTk ? { turnkey: { appEmail: f.appEmail, appDomain: f.appDomain || 'DEFAULT', securityUpdates: f.securityUpdates } } : {}), vmid: Number(f.vmid), cores: Number(f.cores), memoryMb: Number(f.memoryMb), diskGb: f.diskGb ? Number(f.diskGb) : undefined, vlan: f.vlan ? Number(f.vlan) : undefined,
      access: f.access,
    })
    setBusy(false)
    if (r.ok) { setPlan(r.body.data); setStep('plan') }
    else setProblems(r.body?.problems ?? [failureText(r.body?.error ?? 'The plan could not be checked.')])
  }
  const cleanUp = async () => {
    if (!jobId) return
    setBusy(true); setProblems([])
    const r = await apiJson(`/api/templates/jobs/${encodeURIComponent(jobId)}/cleanup`, 'POST', {})
    setBusy(false)
    if (r.ok) { setCleaned(r.body.data.done); setJob(j => (j ? { ...j, made: { ...j.made!, removed: true } } : j)) }
    else if (r.code !== 'confirm_cancelled') setProblems([failureText(r.body?.error ?? 'The clean-up could not finish.')])
  }
  const create = async () => {
    if (!plan) return
    setBusy(true)
    const r = await apiJson('/api/templates/create/apply', 'POST', { planId: plan.planId })
    setBusy(false)
    if (r.ok) { setJobId(r.body.data.jobId); setStep('run') }
    else if (r.code !== 'confirm_cancelled') setProblems([failureText(r.body?.error ?? 'It could not be started.')])
  }

  const input = (k: string, label: string, p: { type?: string; placeholder?: string; wide?: boolean; hint?: string } = {}) => (
    <div className={`${s.field} ${p.wide ? s.wide : ''}`}>
      <label htmlFor={`cw-${k}`}>{label}</label>
      <input id={`cw-${k}`} className={s.input} type={p.type ?? 'text'} value={(f as any)[k]} placeholder={p.placeholder} onChange={e => set(k, e.target.value)} autoCapitalize="off" spellCheck={false} />
      {p.hint && <span className={s.note}>{p.hint}</span>}
    </div>
  )

  return (
    <ModalFrame label={`Create from ${sourceName}`} onClose={() => onClose(ended === 'done')} width="sm:max-w-3xl"
      header={<div style={{ padding: '14px 20px' }}><h2 className="font-display" style={{ margin: 0, fontSize: 22, color: 'var(--text-bright)' }}>{kind === 'ct' ? (mode === 'download' && step === 'where' ? `Download ${sourceName}` : `Install ${sourceName}`) : `Create a VM from ${sourceName}`}</h2>{kind === 'ct' && <p className={s.note} style={{ margin: '4px 0 0' }}>{(['where', 'form', 'plan', 'run'] as const).map((k, n) => <span key={k} style={{ fontWeight: step === k ? 700 : 400, color: step === k ? 'var(--text-bright)' : undefined }}>{n ? '  ›  ' : ''}{k === 'where' ? 'Where' : k === 'form' ? 'Guest' : k === 'plan' ? 'Review' : 'Install'}</span>)}</p>}</div>}
      footer={<div className={s.chips} style={{ padding: '12px 20px', justifyContent: 'flex-end' }}>
        {step === 'where' && mode === 'download' && !dl && <><button type="button" className={styles.btn} onClick={() => onClose()}>Cancel</button>{!skipsDownload(existing) && <button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={busy || !opt || !f.tplStorage} onClick={downloadOnly}>{busy ? 'Starting…' : 'Download'}</button>}</>}
        {step === 'where' && mode === 'download' && dl && <><button type="button" className={styles.btn} onClick={() => onClose(dlDone === 'ok')}>Close</button>{dlDone === 'ok' && <button type="button" className={`${styles.btn} ${styles.btnPri}`} onClick={() => { setDl(null); void load(f.node); setStep('form') }}>Install it now</button>}</>}
        {step === 'where' && mode === 'install' && <><button type="button" className={styles.btn} onClick={() => onClose()}>Cancel</button><button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={!opt || (!skipsDownload(existing) && !f.tplStorage)} onClick={toGuest}>Next: the guest</button></>}
        {step === 'form' && <>{kind === 'ct' ? <button type="button" className={styles.btn} onClick={() => setStep('where')}>Back</button> : <button type="button" className={styles.btn} onClick={() => onClose()}>Cancel</button>}<button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={busy || !opt} onClick={review}>{busy ? 'Checking…' : 'Review the plan'}</button></>}
        {step === 'plan' && <><button type="button" className={styles.btn} onClick={() => setStep('form')}>Back</button><button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={busy} onClick={create}>{kind === 'ct' ? 'Install' : 'Create'}</button></>}
        {step === 'run' && <>{ended === 'failed' && job?.made && !job.made.removed && (job.made.created || job.made.vault) && <button type="button" className={styles.btn} disabled={busy} onClick={cleanUp}>Remove what it made</button>}<button type="button" className={`${styles.btn} ${styles.btnPri}`} onClick={() => onClose(ended === 'done')}>{ended ? 'Close' : 'Close (it keeps running)'}</button></>}
      </div>}>
      {err && <p className={s.bad} role="alert">{err}</p>}
      {!opt && !err && <p className={s.note}>Reading the cluster…</p>}
      {opt && step === 'where' && kind === 'ct' && (
        <div style={{ display: 'grid', gap: 14 }}>
          <div className={s.form}>
            <div className={s.field}><label htmlFor="cw-node">Node</label>
              <select id="cw-node" className={s.input} value={f.node} onChange={e => void load(e.target.value)}>{opt.nodes.filter(n => n.online).map(n => <option key={n.node} value={n.node}>{n.node}{n.node === opt.recommendation?.node ? ' (suggested)' : ''}</option>)}</select>
              {opt.recommendation && <span className={s.note}>{opt.recommendation.node}: {opt.recommendation.reason.replace(/^[^:]+: /, '')}.</span>}</div>
            {skipsDownload(existing) ? (
              <div className={s.field}><span className={s.lbl}>Template</span>
                <p className={s.good} style={{ margin: 0 }} role="status">Already downloaded on {existing.map(c => `${c.storage}${c.ctime ? ` (${new Date(c.ctime * 1000).toLocaleDateString()})` : ''}`).join(', ')}. It is used as it is; nothing is downloaded.</p></div>
            ) : (
              <div className={s.field}><label htmlFor="cw-tpl">Download the template to</label>
                <select id="cw-tpl" className={s.input} value={f.tplStorage} onChange={e => set('tplStorage', e.target.value)} disabled={!!dl}>
                  {!ts?.stores.length && <option value="">No template storage</option>}
                  {ts?.stores.map(st => <option key={st.storage} value={st.storage}>{st.storage}{st.shared ? ' (shared)' : ` on ${st.node}`} · {st.freeGb} GB free{st.discouraged ? ' · not recommended' : ''}</option>)}
                </select>
                {picked && <span className={s.note}>{picked.why}.</span>}
                {picked?.discouraged && <span className={s.warn}>This is Ceph data. A plain template storage is a better home for a template.</span>}</div>
            )}
          </div>
          {!skipsDownload(existing) && !ts?.stores.length && <p className={s.warn}>No storage on {f.node} is set up for container templates (media and backup storages are not offered). In Proxmox, open Datacenter, Storage, pick a plain one and tick "Container template" under Content.</p>}
          {!!ts?.hidden.length && <p className={s.note}>Not offered because they look like media or backup storage: {ts.hidden.join(', ')}.</p>}
          {!skipsDownload(existing) && mode === 'install' && <p className={s.note}>The template is downloaded first (from Proxmox's own list, checksum checked), then the container is made from it.</p>}
          {problems.length > 0 && <ul className={s.bad} role="alert" style={{ margin: 0, paddingLeft: 24 }}>{problems.map(p => <li key={p}>{p}</li>)}</ul>}
          {dl && <TaskBar node={dl.node} upid={dl.upid} label={`${sourceName} to ${dl.storage}`} onDone={ok => { setDlDone(ok ? 'ok' : 'failed'); void load(f.node) }} />}
          {dlDone === 'ok' && <p className={s.good} role="status">Downloaded. Install it now, or close this.</p>}
        </div>
      )}
      {opt && step === 'form' && (
        <div style={{ display: 'grid', gap: 16 }}>
          {opt.recommendation && <p className={s.good}>HyperProx suggests <strong>{opt.recommendation.node}</strong>: {opt.recommendation.reason.replace(/^[^:]+: /, '')}.</p>}
          <div className={s.form}>
            <div className={s.field}><label htmlFor="cw-node2">Node</label>
              <select id="cw-node2" className={s.input} value={f.node} onChange={e => load(e.target.value)}>{opt.nodes.filter(n => n.online).map(n => <option key={n.node} value={n.node}>{n.node}{n.node === opt.recommendation?.node ? ' (suggested)' : ''}{n.verdict && !n.verdict.eligible ? ' - tight' : ''}</option>)}</select>
              {node?.verdict && !node.verdict.eligible && <span className={s.note}>{node.verdict.why.join(' ')}</span>}</div>
            {input('name', 'Name', { placeholder: 'web-1' })}
            {input('vmid', 'ID', { type: 'number', hint: opt.proposal ? `Suggested by ${opt.proposal.label}.` : undefined })}
            {input('cores', 'Cores', { type: 'number', ...(kind === 'ct' && opt.size ? { hint: `Default ${opt.size.cores}.` } : {}) })}
            {input('memoryMb', 'Memory (MB)', { type: 'number', ...(kind === 'ct' && opt.size ? { hint: `Default ${opt.size.memoryMb}.` } : {}) })}
            {input('diskGb', kind === 'ct' ? 'Disk (GB)' : 'Grow disk to (GB, optional)', { type: 'number', ...(kind === 'ct' && opt.size ? { hint: `Default ${opt.size.diskGb}.` } : {}) })}
            <div className={s.field}><label htmlFor="cw-storage">{kind === 'ct' ? 'Disk storage' : 'Storage'}</label>
              <select id="cw-storage" className={s.input} value={f.storage} onChange={e => set('storage', e.target.value)}><option value="">{kind === 'vm' ? 'Same as the template' : 'Pick one'}</option>{stores.map(st => <option key={st.storage} value={st.storage}>{st.storage} · {st.freeGb} GB free</option>)}</select></div>
            <div className={s.field}><label htmlFor="cw-bridge">Network bridge</label>
              <select id="cw-bridge" className={s.input} value={f.bridge} onChange={e => set('bridge', e.target.value)}>{(node?.bridges ?? []).map(b => <option key={b.iface} value={b.iface}>{b.iface}{b.cidr ? ` (${b.cidr})` : ''}</option>)}</select></div>
            {input('ip', 'Address', { placeholder: 'dhcp or 192.0.2.10/24', hint: opt.naming.saved ? 'From your naming settings.' : 'No naming rule is saved, so the next free ID is used. Set one in Settings, Naming and addresses.' })}
            {input('gateway', 'Gateway')}
            {input('dns', 'DNS servers')}
            {input('vlan', 'VLAN tag (optional)', { type: 'number' })}
            {input('namingConfirm', 'Type DHCP or the address to go outside your naming rule', { wide: true })}
          </div>
          {opt.proposal?.warnings.map(w => <p key={w} className={s.warn}>{w}</p>)}
          {kind === 'ct' && isTk && (
            <fieldset style={{ border: '1px solid var(--border-dim)', borderRadius: 10, padding: 12, display: 'grid', gap: 12 }}>
              <legend className={s.lbl}>First boot (answered for you)</legend>
              <p className={s.note} style={{ margin: 0 }}>A TurnKey appliance normally asks these on its console. HyperProx answers them in advance, with new passwords it keeps in the vault.</p>
              <div className={s.form}>
                {input('appEmail', 'Admin email', { type: 'email', placeholder: 'admin@example.com' })}
                {input('appDomain', 'Domain or address', { placeholder: 'app.example.com or its IP', hint: 'DEFAULT leaves the appliance\'s own.' })}
                <label className={s.step}><input type="checkbox" checked={f.securityUpdates} onChange={e => set('securityUpdates', e.target.checked)} style={{ width: 20, height: 20 }} /> Install security updates at first boot (slower first start)</label>
              </div>
            </fieldset>
          )}
          <fieldset style={{ border: '1px solid var(--border-dim)', borderRadius: 10, padding: 12, display: 'grid', gap: 12 }}>
            <legend className={s.lbl}>Login</legend>
            <div className={s.form}>
              <div className={s.field}><label htmlFor="cw-access">How you will sign in</label>
                <select id="cw-access" className={s.input} value={f.access} onChange={e => set('access', e.target.value)}>
                  <option value="ssh-key">SSH key (made for you and kept in the vault)</option><option value="password">Password (made for you and kept in the vault)</option><option value="both">Both</option><option value="none">Leave the login as it is</option></select></div>
              {kind === 'vm' && input('ciUser', 'User name (cloud-init)', { placeholder: 'debian' })}
              {f.access !== 'password' && f.access !== 'none' && input('publicKey', 'Use my own public key instead (optional)', { wide: true, placeholder: 'ssh-ed25519 AAAA…' })}
            </div>
            {!opt.vaultOpen && f.access !== 'none' && <p className={s.warn}>The vault is locked. Sign in again to unlock it, or the plan will be refused.</p>}
          </fieldset>
          <div className={s.form}>
            <label className={s.step}><input type="checkbox" checked={f.start} onChange={e => set('start', e.target.checked)} style={{ width: 20, height: 20 }} /> Start it when created</label>
            {opt.haAvailable && <label className={s.step}><input type="checkbox" checked={f.ha} onChange={e => set('ha', e.target.checked)} style={{ width: 20, height: 20 }} /> Add to high availability</label>}
            {kind === 'ct' && <label className={s.step}><input type="checkbox" checked={f.unprivileged} onChange={e => set('unprivileged', e.target.checked)} style={{ width: 20, height: 20 }} /> Unprivileged container (safer; the default)</label>}
            {kind === 'ct' && <label className={s.step}><input type="checkbox" checked={f.onboot} onChange={e => set('onboot', e.target.checked)} style={{ width: 20, height: 20 }} /> Start it when the node boots</label>}
            {kind === 'vm' && <label className={s.step}><input type="checkbox" checked={f.linked} onChange={e => set('linked', e.target.checked)} style={{ width: 20, height: 20 }} /> Linked clone (fast, shares the template's disk)</label>}
            {opt.backupJobs.length > 0 && <div className={s.field}><label htmlFor="cw-bk">Add to a backup job</label><select id="cw-bk" className={s.input} value={f.backupJob} onChange={e => set('backupJob', e.target.value)}><option value="">No</option>{opt.backupJobs.map(j => <option key={j.id} value={j.id}>{j.comment || j.id} {j.schedule && `(${j.schedule})`}</option>)}</select></div>}
          </div>
          {problems.length > 0 && <ul className={s.bad} role="alert" style={{ margin: 0, paddingLeft: 24 }}>{problems.map(p => <li key={p}>{p}</li>)}</ul>}
        </div>
      )}
      {step === 'plan' && plan && (
        <div style={{ display: 'grid', gap: 12 }}>
          <p className={s.note}>Nothing has been done yet. This is exactly what Create will do:</p>
          <ol className={s.plan}>{plan.lines.map(l => <li key={l}>{l}</li>)}</ol>
          {plan.warnings.map(w => <p key={w} className={s.warn}>{w}</p>)}
          {problems.length > 0 && <ul className={s.bad} role="alert" style={{ margin: 0, paddingLeft: 24 }}>{problems.map(p => <li key={p}>{p}</li>)}</ul>}
        </div>
      )}
      {step === 'run' && jobId && <JobView id={jobId} onEnd={j => { setJob(j); setEnded(j.status === 'done' ? 'done' : 'failed') }} />}
      {step === 'run' && cleaned.length > 0 && <ul className={s.good} style={{ margin: '12px 0 0', paddingLeft: 24 }}>{cleaned.map(l => <li key={l}>{l}</li>)}</ul>}
      {step === 'run' && problems.length > 0 && <ul className={s.bad} role="alert" style={{ margin: '12px 0 0', paddingLeft: 24 }}>{problems.map(p => <li key={p}>{p}</li>)}</ul>}
      {step === 'run' && ended === 'failed' && job?.made && !job.made.removed && (job.made.created || job.made.vault) && <p className={s.note} style={{ marginTop: 12 }}>It stopped part-way. "Remove what it made" undoes only what this install made (the container, its vault login, any public name); or leave it as it is and look in Proxmox.</p>}
      {step === 'run' && ended === 'done' && job && <div style={{ marginTop: 12 }}><InstallDone job={job} appName={sourceName} fit={fit} /></div>}
    </ModalFrame>
  )
}
