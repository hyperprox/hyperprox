'use client'

// The backup jobs: one card each (what, when, where, who, next run) with on/off, edit, run now and delete, and the
// form that makes or changes one. The form asks the server what each guest would do before anything is sent, so a
// refusal (the backup server into its own job, a bind mount in snapshot mode) shows as you choose, not after.

import { useEffect, useMemo, useState } from 'react'
import { apiJson } from '@/lib/api'
import { DangerButton, GhostButton, Modal, Notice, PrimaryButton } from '@/components/vault/ui'
import { Pill } from '@/components/visual/kit'
import { formBody, formFromJob, formReady, keepWords, KEEPS, newForm, scheduleWords, selectionWords, when, type JobForm, type JobView, type Overview, type Run } from '@/lib/backups-view'
import { API, Card, ErrorLine, Field, Row, SEL, Small, Warnings, useBusy, write } from './ui'

const PRESETS: Array<[string, string]> = [['Every night at 02:00', '02:00'], ['Every day at 23:30', '23:30'], ['Sundays at 01:00', 'sun 01:00'], ['Weekdays at 21:30', 'mon..fri 21:30'], ['Every 6 hours', '0/6:00']]

export function JobsTab({ ov, admin, reload, onRun, edit, setEdit }: { ov: Overview; admin: boolean; reload: () => void; onRun: (r: Run) => void; edit: JobForm | null; setEdit: (f: JobForm | null) => void }) {
  const [msg, setMsg] = useState('')
  const b = useBusy()
  const act = async (path: string, method: 'POST' | 'DELETE', done?: (r: any) => void) => {
    setMsg('')
    const r = await b.run(() => write<any>(path, method))
    if (r.ok) { if (done) done(r.data); else setMsg(r.data?.words ?? 'Done.'); reload() }
  }
  return (
    <div className="flex flex-col gap-3">
      <Row>{admin && <PrimaryButton onClick={() => setEdit(newForm({ storage: ov.storages.find(s => s.serverVmid === null)?.storage ?? ov.storages[0]?.storage }))}>New backup job</PrimaryButton>}<Small>{ov.jobs.length} job{ov.jobs.length === 1 ? '' : 's'}</Small></Row>
      {msg && <Notice kind="info">{msg}</Notice>}
      <ErrorLine error={b.error} />
      {!ov.jobs.length && <Notice kind="warn">No backup job exists. Nothing is backed up on a schedule. {admin ? 'Make one with "New backup job".' : 'An admin can make one.'}</Notice>}
      {ov.jobs.map(j => (
        <Card key={j.id} tone={j.dead.length ? 'warn' : undefined}>
          <Row>
            <b style={{ color: 'var(--text-bright)', overflowWrap: 'anywhere' }}>{j.comment || j.id}</b>
            <Pill tone={j.enabled ? 'good' : 'warn'}>{j.enabled ? 'On' : 'Off'}</Pill>
            {j.dead.length > 0 && <Pill tone="warn" title="Proxmox fails the whole job on every node because of a number that no longer exists">stale: {j.dead.join(', ')}</Pill>}
          </Row>
          <Small>{j.comment ? `${j.id} · ` : ''}{scheduleWords(j.schedule)} · {j.mode} · {j.compress === '0' ? 'no compression' : j.compress || 'default compression'} · to {j.storage}</Small>
          <Small>{selectionWords(j.selection, j.guests.length)}{j.node ? ` · only on ${j.node}` : ''}</Small>
          <Small>Keeps: {keepWords(j.keep)}{j.nextRun ? ` · next run ${when(j.nextRun)}` : ''}</Small>
          {admin && (
            <Row>
              <GhostButton onClick={() => setEdit(formFromJob(j))}>Edit</GhostButton>
              <GhostButton disabled={b.busy} onClick={() => act(`/jobs/${encodeURIComponent(j.id)}/${j.enabled ? 'disable' : 'enable'}`, 'POST')}>{j.enabled ? 'Turn off' : 'Turn on'}</GhostButton>
              <GhostButton disabled={b.busy} onClick={() => act(`/jobs/${encodeURIComponent(j.id)}/run`, 'POST', onRun)}>Run now</GhostButton>
              <DangerButton disabled={b.busy} onClick={() => act(`/jobs/${encodeURIComponent(j.id)}`, 'DELETE')}>Delete</DangerButton>
            </Row>
          )}
        </Card>
      ))}
      {edit && <JobEditor ov={ov} form={edit} onClose={() => setEdit(null)} onSaved={w => { setEdit(null); setMsg(w); reload() }} />}
    </div>
  )
}

interface Verdict { vmid: number; name: string; allowed: boolean; refusal: { code: string; words: string } | null; warnings: Array<{ code: string; words: string }> }

export function JobEditor({ ov, form, onClose, onSaved }: { ov: Overview; form: JobForm; onClose: () => void; onSaved: (words: string) => void }) {
  const [f, setF] = useState<JobForm>(form)
  const set = (p: Partial<JobForm>) => setF(x => ({ ...x, ...p }))
  const [pre, setPre] = useState<{ errors: string[]; verdicts: Verdict[]; dropped: number[] } | null>(null)
  const [acks, setAcks] = useState<string[]>([])
  const [q, setQ] = useState('')
  const b = useBusy()
  const body = useMemo(() => formBody(f), [f])
  const ready = formReady(f)
  // Ask the server what the form would do, a moment after the last change.
  useEffect(() => {
    if (!ready) { setPre(null); return }
    let live = true
    const t = setTimeout(async () => {
      const r = await apiJson<{ data: { errors: string[]; verdicts: Verdict[]; dropped: number[] } }>(`${API}/jobs/preview`, 'POST', { job: body, id: f.id ?? undefined })
      if (live && r.ok) setPre(r.body!.data)
    }, 350)
    return () => { live = false; clearTimeout(t) }
  }, [body, ready, f.id])
  const warnings = useMemo(() => [...new Map((pre?.verdicts ?? []).flatMap(v => v.warnings).map(w => [w.code, w])).values()], [pre])
  const refused = (pre?.verdicts ?? []).filter(v => !v.allowed)
  const guests = ov.guests.filter(g => !g.template)
  const shown = guests.filter(g => !q || `${g.vmid} ${g.name}`.toLowerCase().includes(q.toLowerCase()))
  const list = f.kind === 'all' ? f.exclude : f.vmids
  const toggle = (id: number) => set(f.kind === 'all' ? { exclude: f.exclude.includes(id) ? f.exclude.filter(x => x !== id) : [...f.exclude, id] } : { vmids: f.vmids.includes(id) ? f.vmids.filter(x => x !== id) : [...f.vmids, id] })
  const save = async () => {
    const r = f.id ? await b.run(() => write<{ words: string }>(`/jobs/${encodeURIComponent(f.id!)}`, 'PUT', { job: body, acks })) : await b.run(() => write<{ words: string }>('/jobs', 'POST', { job: body, acks }))
    if (r.ok) onSaved(r.data?.words ?? 'Saved.')
  }
  return (
    <Modal title={f.id ? `Edit backup job ${f.id}` : 'New backup job'} onClose={onClose} footer={<><GhostButton onClick={onClose}>Cancel</GhostButton><PrimaryButton disabled={b.busy || !ready || !!pre?.errors.length} onClick={save}>{f.id ? 'Save changes' : 'Create job'}</PrimaryButton></>}>
      <div className="flex flex-col gap-3">
        <Field label="Name or note"><input style={SEL} value={f.comment} maxLength={100} onChange={e => set({ comment: e.target.value })} placeholder="Nightly, all services" /></Field>
        <Field label="When" hint={`${scheduleWords(f.schedule)}. Proxmox calendar words work: "02:00", "sun 01:00", "mon..fri 21:30".`}>
          <input style={SEL} value={f.schedule} onChange={e => set({ schedule: e.target.value })} list="hpx-sched" />
          <datalist id="hpx-sched">{PRESETS.map(([n, v]) => <option key={v} value={v}>{n}</option>)}</datalist>
        </Field>
        <Field label="Where to"><select style={SEL} value={f.storage} onChange={e => set({ storage: e.target.value })}><option value="">Choose a storage</option>{ov.storages.map(s => <option key={s.storage} value={s.storage}>{s.storage} ({s.pbs ? 'backup server' : s.type})</option>)}</select></Field>
        <Row>
          <Field label="Mode"><select style={SEL} value={f.mode} onChange={e => set({ mode: e.target.value as any })}><option value="snapshot">Snapshot</option><option value="suspend">Suspend</option><option value="stop">Stop</option></select></Field>
          <Field label="Compression"><select style={SEL} value={f.compress} onChange={e => set({ compress: e.target.value })}><option value="zstd">zstd</option><option value="gzip">gzip</option><option value="lzo">lzo</option><option value="0">none</option></select></Field>
        </Row>
        <fieldset className="flex flex-col gap-2" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.12em', color: 'var(--text-muted)' }}>Which guests</legend>
          <Row>{(['listed', 'all', 'pool'] as const).map(k => <label key={k} className="flex items-center gap-1 text-sm"><input type="radio" name="sel" checked={f.kind === k} onChange={() => set({ kind: k })} />{k === 'listed' ? 'Chosen guests' : k === 'all' ? 'All guests' : 'A pool'}</label>)}</Row>
          {f.kind === 'pool' && <select style={SEL} value={f.pool} onChange={e => set({ pool: e.target.value })}><option value="">Choose a pool</option>{ov.pools.map(p => <option key={p}>{p}</option>)}</select>}
          {f.kind !== 'pool' && (
            <>
              <Small>{f.kind === 'all' ? 'Tick the guests to leave out.' : 'Tick the guests to back up.'} {list.length} ticked.</Small>
              <input style={SEL} value={q} onChange={e => setQ(e.target.value)} placeholder="Search by name or number" aria-label="Search guests" />
              <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid var(--border-strong)', borderRadius: 9, padding: 8 }}>
                {shown.map(g => <label key={g.vmid} className="flex items-center gap-2 text-sm py-1"><input type="checkbox" checked={list.includes(g.vmid)} onChange={() => toggle(g.vmid)} /><span style={{ overflowWrap: 'anywhere' }}>{g.vmid} · {g.name}{g.isPbsServer ? ' · backup server' : ''}</span></label>)}
                {f.id && list.filter(id => !guests.some(g => g.vmid === id)).map(id => <label key={id} className="flex items-center gap-2 text-sm py-1" style={{ color: 'var(--warn-2)' }}><input type="checkbox" checked onChange={() => toggle(id)} />{id} · no longer exists (left out when you save)</label>)}
              </div>
            </>
          )}
        </fieldset>
        {pre?.errors.length ? <Notice kind="error">{[...new Set(pre.errors)].join(' ')}</Notice> : null}
        {!pre?.errors.length && refused.map(v => <Notice key={v.vmid} kind="error">{v.refusal?.words}</Notice>)}
        {pre && pre.dropped.length > 0 && <Notice kind="info">{pre.dropped.join(', ')} no longer exist{pre.dropped.length === 1 ? 's' : ''} and will be left out, so Proxmox stops failing this job.</Notice>}
        <Warnings extra={{ warnings }} acks={acks} setAcks={setAcks} />
        <details>
          <summary style={{ cursor: 'pointer', minHeight: 36 }}>More: retention, notifications, node, notes</summary>
          <div className="flex flex-col gap-3 pt-2">
            <Small>Keep how many of each. Leave all empty to keep everything (the storage may prune on its own).</Small>
            <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))' }}>
              {KEEPS.map(k => <Field key={k} label={k.replace('keep-', '')}><input style={SEL} inputMode="numeric" value={f.keep[k] ?? ''} onChange={e => set({ keep: { ...f.keep, [k]: e.target.value.replace(/\D/g, '').slice(0, 4) } })} /></Field>)}
            </div>
            <Field label="Notifications"><select style={SEL} value={f.notificationMode} onChange={e => set({ notificationMode: e.target.value })}><option value="auto">Automatic</option><option value="notification-system">Notification system</option><option value="legacy-sendmail">Mail</option></select></Field>
            {f.notificationMode === 'legacy-sendmail' && <Field label="Mail address"><input style={SEL} value={f.mailto} onChange={e => set({ mailto: e.target.value })} /></Field>}
            <Field label="Only on this node (optional)"><select style={SEL} value={f.node} onChange={e => set({ node: e.target.value })}><option value="">Any node</option>{ov.nodes.map(n => <option key={n.node}>{n.node}</option>)}</select></Field>
            <Field label="Note on each backup (optional)" hint="{{guestname}}, {{node}}, {{vmid}} and {{cluster}} are filled in."><input style={SEL} value={f.notesTemplate} onChange={e => set({ notesTemplate: e.target.value })} /></Field>
          </div>
        </details>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.enabled} onChange={e => set({ enabled: e.target.checked })} />The job is on</label>
        <ErrorLine error={b.error} />
      </div>
    </Modal>
  )
}
