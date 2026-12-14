'use client'

// =============================================================================
//  /backups — Backups and restores, cluster-wide
//
//  What the Proxmox backup pages do, in one place and at phone width: what needs attention (each problem has a fix
//  button), the guests no job covers, the jobs (make, change, turn on or off, run now, delete), and the backups on every
//  storage (restore to the same or a new number onto a chosen storage, single files from a backup server, notes,
//  protection, removal). Every change is admin and confirmed; the page shows each safety rule where it applies.
// =============================================================================

import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, atLeast } from '@/lib/api'
import { useSession } from '@/lib/session'
import { Notice } from '@/components/vault/ui'
import { HudHeader, Page, Panel } from '@/components/visual/kit'
import { formFromJob, newForm, type JobForm, type Overview, type Run } from '@/lib/backups-view'
import { API } from '@/components/backups/ui'
import { Activity, NotBackedUp, Problems } from '@/components/backups/OverviewTab'
import { JobsTab } from '@/components/backups/JobsTab'
import { ContentsTab } from '@/components/backups/ContentsTab'
import { BackupNowDialog, RunDialog } from '@/components/backups/Runs'

type Tab = 'overview' | 'jobs' | 'backups'
const TABS: Array<[Tab, string]> = [['overview', 'Overview'], ['jobs', 'Jobs'], ['backups', 'Backups']]

export default function BackupsPage() {
  const { role } = useSession()
  const admin = atLeast(role, 'admin')
  const [tab, setTab] = useState<Tab>('overview')
  const [ov, setOv] = useState<Overview | null>(null)
  const [error, setError] = useState('')
  const [edit, setEdit] = useState<JobForm | null>(null)
  const [now, setNow] = useState<number | null>(null)
  const [run, setRun] = useState<Run | null>(null)
  const [runs, setRuns] = useState<Run[]>([])
  const missingRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    const r = await apiJson<{ data: Overview }>(`${API}/overview`)
    if (r.ok && r.body) { setOv(r.body.data); setError('') }
    else setError(r.status === 409 ? 'Backups are for the home cluster for now. Open the page on that cluster.' : r.status === 403 ? 'Seeing backups needs the operator role.' : r.error ?? 'Could not read the backups.')
  }, [])
  const loadRuns = useCallback(async () => { if (!admin) return; const r = await apiJson<{ data: { jobs: Run[] } }>(`${API}/runs`); if (r.ok) setRuns(r.body!.data.jobs) }, [admin])
  useEffect(() => { void load(); void loadRuns(); const t = setInterval(load, 30_000); return () => clearInterval(t) }, [load, loadRuns])

  const started = (r: Run) => { setRun(r); setNow(null); void loadRuns() }
  const guestFor = (vmid: number) => ov?.guests.find(g => g.vmid === vmid)
  const missing = ov?.notBackedUp.length ?? 0
  const bad = ov?.problems.filter(p => p.code !== 'not_backed_up').length ?? 0

  return (
    <Page>
      <HudHeader level={1} eyebrow="Cluster · backups" title={!ov ? 'Reading the backups' : bad || missing ? 'Backups need a look' : 'Backups are in order'} label="Backups and restores overview"
        icon="storage"
        chips={ov ? [
          { label: 'jobs', value: `${ov.jobs.filter(j => j.enabled).length}/${ov.jobs.length} on` },
          { label: 'not backed up', value: missing, tone: missing ? 'warn' : 'good' },
          { label: 'problems', value: bad, tone: bad ? 'crit' : 'good' },
          { label: 'storages', value: ov.storages.length },
        ] : undefined}
        intro={<>The Proxmox backup pages in one place: the jobs that run on a schedule, every backup on every storage, backing a guest up now, and restoring. Every change asks you to confirm it and is written to the audit log.</>} />
      {error && <Notice kind="error">{error}</Notice>}
      <div role="tablist" aria-label="Backups" className="flex flex-wrap gap-2">
        {TABS.map(([k, label]) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className="px-4" style={{ height: 42, borderRadius: 9, border: '1px solid var(--border-strong)', background: tab === k ? 'var(--accent)' : 'transparent', color: tab === k ? 'var(--accent-ink)' : 'var(--text-soft)', fontWeight: 600 }}>{label}</button>)}
      </div>
      {ov && tab === 'overview' && (
        <>
          <Panel title="Needs attention" sub={`${bad} to fix`}><Problems ov={ov} admin={admin} reload={load} onEdit={id => { const j = ov.jobs.find(x => x.id === id); if (j) { setEdit(formFromJob(j)); setTab('jobs') } }} onBackup={setNow} onJump={() => missingRef.current?.scrollIntoView({ behavior: 'smooth' })} /></Panel>
          <div ref={missingRef}><Panel title="Not backed up" sub={`${missing} guest${missing === 1 ? '' : 's'}`} id="not-backed-up"><NotBackedUp ov={ov} admin={admin} reload={load} onNewJob={vmid => { setEdit(newForm({ vmids: [vmid], storage: ov.storages.find(s => s.serverVmid !== vmid)?.storage })); setTab('jobs') }} onBackup={setNow} /></Panel></div>
          {admin && <Panel title="Recent runs"><Activity runs={runs} onOpen={setRun} /></Panel>}
        </>
      )}
      {ov && tab === 'jobs' && <Panel title="Backup jobs"><JobsTab ov={ov} admin={admin} reload={load} onRun={started} edit={edit} setEdit={setEdit} /></Panel>}
      {ov && tab === 'backups' && <Panel title="Backups on a storage"><ContentsTab ov={ov} admin={admin} onRun={started} /></Panel>}
      {ov && now !== null && (() => { const g = guestFor(now); return g ? <BackupNowDialog guest={g} storages={ov.storages} onClose={() => setNow(null)} onStarted={started} /> : null })()}
      {run && <RunDialog run={run} onClose={() => { setRun(null); void load(); void loadRuns() }} />}
    </Page>
  )
}
