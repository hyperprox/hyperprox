'use client'

// Resize a guest's disk as a short wizard: what to do, which disk, the new size, review, then live progress.
// Bigger works for containers and VMs; smaller is a container job HyperProx does end to end (lib/guest-shrink.ts).

import { useEffect, useState } from 'react'
import { apiJson } from '@/lib/api'
import { isUpid, taskWords, upidNode, waitForTask, type TaskStatus } from '@/lib/pve-task'
import { formatBytes } from '@/lib/utils'
import { ReconfirmModal } from '@/components/vault/ReconfirmModal'
import { BusyNote, GhostButton, INPUT, Modal, Notice, PrimaryButton } from '@/components/vault/ui'
import type { GuestRow } from './types'

const GIB = 1024 ** 3
export interface DiskRow { key: string; storage: string | null; bytes: number | null; blocked: string | null; freeBytes: number | null; usedBytes: number | null }
export interface DiskView { disks: DiskRow[]; after: string; shrinkWhy: string | null; keptJob?: Job | null; unresolved?: Job[] }
interface JobStep { id: string; label: string; state: 'pending' | 'running' | 'done' | 'failed' | 'skipped' }
export interface Job { expiresAt?: number | null; down?: boolean; id: string; state: 'running' | 'done' | 'rolled_back' | 'failed' | 'undone' | 'accepted'; message: string; note: string | null; steps: JobStep[]; hasBackup: boolean }

const gb = (b: number | null) => (b === null ? '—' : `${Math.round(b / GIB)} GB`)
/** The smallest root disk that holds `used` with the 15% margin (the server's rule, lib/guest-shrink.ts minGiB). */
export const smallestSafe = (used: number) => Math.max(1, Math.ceil(used * 1.15 / GIB))
const STEPS = ['What', 'Disk', 'Size', 'Review', 'Progress'] as const
const base = (row: GuestRow) => `/api/infra/guest-disk/${encodeURIComponent(row.node)}/${row.type}/${row.vmid}`

async function readTask(upid: string): Promise<TaskStatus | null> {
  const node = upidNode(upid); if (!node) return null
  const r = await apiJson<{ data: TaskStatus }>(`/api/infra/tasks/${encodeURIComponent(node)}/${encodeURIComponent(upid)}`)
  return r.ok ? r.body!.data : null
}

export function DiskWizard({ row, onClose, onDone }: { row: GuestRow; onClose: () => void; onDone: () => void }) {
  const [view, setView] = useState<DiskView | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [mode, setMode] = useState<'grow' | 'shrink' | null>(null)
  const [diskKey, setDiskKey] = useState<string | null>(null)
  const [target, setTarget] = useState('')
  const [step, setStep] = useState(0)
  const [busy, setBusy] = useState(false)
  const [reconfirm, setReconfirm] = useState<null | (() => void)>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [job, setJob] = useState<Job | null>(null)
  const [finished, setFinished] = useState<null | { ok: boolean; text: string; after?: string }>(null)

  useEffect(() => { void (async () => {
    const r = await apiJson<{ data: DiskView }>(base(row))
    if (r.ok) { setView(r.body!.data); const k = r.body!.data.keptJob; if (k) { setMode('shrink'); setJob(k); setStep(4) } } else setErr(r.error ?? 'Could not read the disks')
  })() }, [row.node, row.type, row.vmid])   // eslint-disable-line react-hooks/exhaustive-deps

  const eligible = (view?.disks ?? []).filter(d => !d.blocked && d.bytes && (mode === 'shrink' ? d.key === 'rootfs' : true))
  const disk = view?.disks.find(d => d.key === diskKey) ?? null
  const cur = disk?.bytes ? Math.round(disk.bytes / GIB) : 0
  const used = disk?.usedBytes ?? null
  const min = mode === 'shrink' && used ? smallestSafe(used) : 1
  const free = disk?.freeBytes ?? null
  const n = /^\d{1,6}$/.test(target.trim()) ? Number(target.trim()) : NaN
  const problem = !disk ? null : Number.isNaN(n) ? 'Type a whole number of GB.'
    : mode === 'grow' ? (n <= cur ? `Make it bigger than ${cur} GB.` : free !== null && (n - cur) * GIB > free ? `${disk.storage} only has ${gb(free)} free: the most you can add is ${Math.floor(free / GIB)} GB.` : null)
    : (n >= cur ? `Make it smaller than ${cur} GB.` : n < min ? `It uses ${formatBytes(used ?? 0)}, so the smallest that works is ${min} GB.` : null)

  const pick = (m: 'grow' | 'shrink') => { setMode(m); setTarget(''); const list = (view?.disks ?? []).filter(d => !d.blocked && d.bytes && (m === 'shrink' ? d.key === 'rootfs' : true)); setDiskKey(list.length === 1 ? list[0].key : null); setStep(list.length === 1 ? 2 : 1) }
  const back = () => setStep(s => (s === 2 && eligible.length === 1 ? 0 : s - 1))
  const canNext = step === 1 ? !!diskKey : step === 2 ? !problem && !Number.isNaN(n) : true

  const post = async (path: string, body?: unknown): Promise<{ ok: boolean; data?: any; error?: string }> => {
    const r = await apiJson<{ data: any }>(path, 'POST', body)
    if (r.status === 403 && r.code === 'reconfirm_required') return new Promise(res => setReconfirm(() => () => { void post(path, body).then(res) }))
    return r.ok ? { ok: true, data: r.body!.data } : { ok: false, error: r.error ?? 'It failed' }
  }

  const poll = async (id: string) => {
    for (;;) {
      const r = await apiJson<{ data: Job }>(`/api/infra/guest-disk/jobs/${id}`)
      if (r.ok) { setJob(r.body!.data); if (r.body!.data.state !== 'running') return }
      await new Promise(res => setTimeout(res, 2000))
    }
  }
  const go = async () => {
    setStep(4); setBusy(true); setMsg(null)
    if (mode === 'grow') {
      const r = await post(`${base(row)}/resize`, { disk: diskKey, size: `+${n - cur}G` })
      if (!r.ok) { setFinished({ ok: false, text: r.error! }); setBusy(false); return }
      const upid = r.data?.task
      if (isUpid(upid)) { const o = await waitForTask(() => readTask(upid)); setFinished({ ok: o.ok, text: taskWords('Resize', o), after: o.ok ? r.data.after : undefined }) }
      else setFinished({ ok: true, text: 'Resize: done', after: r.data?.after })
    } else {
      const r = await post(`${base(row)}/shrink`, { disk: diskKey, size: `${n}G` })
      if (!r.ok) { setFinished({ ok: false, text: r.error! }); setBusy(false); return }
      setJob(r.data); await poll(r.data.id)
    }
    setBusy(false); onDone()
  }
  const jobAction = async (what: 'undo' | 'accept' | 'keep') => {
    if (!job) return
    setBusy(true); setMsg(null)
    const r = await post(`/api/infra/guest-disk/jobs/${job.id}/${what}`)
    // An undo takes as long as the shrink did: when it is not over yet, follow it.
    if (r.ok) { setJob(r.data); if (r.data?.state === 'running') await poll(job.id) } else setMsg(r.error!)
    setBusy(false); onDone()
  }

  const scale = Math.max(cur, Number.isNaN(n) ? 0 : n, 1)
  const pct = (g: number) => `${Math.min(100, (g / scale) * 100)}%`
  const sum = disk && !Number.isNaN(n) ? `${disk.key} ${cur} GB → ${n} GB · ${mode === 'shrink' ? 'offline until it is done · the original is kept until you confirm' : row.type === 'lxc' ? 'no downtime' : 'no downtime · the guest’s partition grows separately'}` : ''
  const card = (title: string, text: string, disabled: boolean, on: () => void) => (
    <button type="button" disabled={disabled} onClick={on} className="text-left rounded-md border p-4 flex-1" style={{ minWidth: 200, borderColor: 'var(--border-soft)', background: 'var(--ground-deep)', opacity: disabled ? 0.55 : 1, cursor: disabled ? 'not-allowed' : 'pointer' }}>
      <div className="font-display" style={{ fontSize: 20, color: 'var(--text-bright)' }}>{title}</div>
      <div className="text-sm mt-1" style={{ color: 'var(--text-dim)' }}>{text}</div>
    </button>)
  const running = job?.state === 'running'

  return (
    <Modal title={`Resize disk · ${row.name}`} onClose={onClose}
      footer={step >= 1 && step <= 3 ? (<div className="flex gap-2 justify-end w-full">
        <GhostButton type="button" onClick={back}>Back</GhostButton>
        {step < 3 ? <PrimaryButton type="button" disabled={!canNext} onClick={() => setStep(step + 1)}>Next</PrimaryButton>
          : <PrimaryButton type="button" disabled={busy} onClick={() => void go()}>{mode === 'shrink' ? 'Shrink it' : 'Make it bigger'}</PrimaryButton>}
      </div>) : step === 4 ? <div className="flex gap-2 justify-end w-full"><GhostButton type="button" onClick={onClose}>{running ? 'Close (it keeps running)' : 'Close'}</GhostButton></div> : undefined}>
      {reconfirm && <ReconfirmModal onClose={() => setReconfirm(null)} onDone={() => { const f = reconfirm; setReconfirm(null); f() }} />}
      <ol className="flex gap-2 flex-wrap mb-4 text-xs font-mono" aria-label="Steps" style={{ listStyle: 'none', padding: 0 }}>
        {STEPS.map((s, i) => <li key={s} aria-current={i === step ? 'step' : undefined} style={{ color: i === step ? 'var(--accent)' : i < step ? 'var(--text-dim)' : 'var(--text-dimmer)', borderBottom: `2px solid ${i === step ? 'var(--accent)' : 'transparent'}`, paddingBottom: 2 }}>{i + 1} {s}</li>)}
      </ol>
      {err && <Notice kind="error">{err}</Notice>}
      {!view && !err && <BusyNote>Reading the disks…</BusyNote>}
      {view && step === 0 && (<div className="space-y-3">
        <p className="text-sm font-medium" style={{ color: 'var(--text-bright)' }}>What would you like to do?</p>
        <div className="flex gap-3 flex-wrap">
          {card('Make it bigger', 'Add space. No downtime.', !view.disks.some(d => !d.blocked && d.bytes), () => pick('grow'))}
          {card('Make it smaller', view.shrinkWhy ?? 'HyperProx stops it, backs it up, shrinks it and checks it runs.', !!view.shrinkWhy, () => pick('shrink'))}
        </div>
        {!view.disks.some(d => !d.blocked && d.bytes) && <p className="text-[12px]" style={{ color: 'var(--text-dimmer)' }}>None of this guest’s disks can be resized from here.</p>}
      </div>)}
      {view && step === 1 && (<div className="space-y-2">
        <p className="text-sm font-medium" style={{ color: 'var(--text-bright)' }}>Which disk?</p>
        {view.disks.map(d => { const off = !eligible.some(e => e.key === d.key); return (
          <label key={d.key} className="flex items-center gap-3 rounded-md border p-3" style={{ borderColor: diskKey === d.key ? 'var(--accent)' : 'var(--border-dim)', background: 'var(--ground-deep)', opacity: off ? 0.55 : 1 }}>
            <input type="radio" name="disk" disabled={off} checked={diskKey === d.key} onChange={() => setDiskKey(d.key)} />
            <span className="font-mono text-sm" style={{ color: 'var(--text-bright)' }}>{d.key}</span>
            <span className="text-sm" style={{ color: 'var(--text-dim)' }}>{gb(d.bytes)}{d.usedBytes !== null ? ` · ${formatBytes(d.usedBytes)} used` : ''}</span>
            {d.blocked && <span className="text-[12px] ml-auto" style={{ color: 'var(--text-dimmer)' }}>{d.blocked}</span>}
          </label>) })}
      </div>)}
      {view && step === 2 && disk && (<div className="space-y-3">
        <p className="text-sm font-medium" style={{ color: 'var(--text-bright)' }}>New size</p>
        <div className="flex items-center gap-2 flex-wrap">
          <input aria-label="New size in GB" inputMode="numeric" style={{ ...INPUT, width: 120 }} value={target} placeholder={String(cur)} onChange={e => setTarget(e.target.value)} /><span className="text-sm" style={{ color: 'var(--text-dim)' }}>GB (now {cur} GB)</span>
        </div>
        <div className="flex gap-2 flex-wrap">
          {mode === 'grow' ? [10, 25, 50].map(a => <GhostButton key={a} type="button" style={{ height: 30 }} onClick={() => setTarget(String(cur + a))}>+{a} GB</GhostButton>)
            : used ? <GhostButton type="button" style={{ height: 30 }} disabled={min >= cur} onClick={() => setTarget(String(min))}>Smallest safe ({min} GB)</GhostButton> : null}
        </div>
        <div aria-label="Used, current and new size" className="relative rounded" style={{ height: 22, background: 'var(--ground-deep)', border: '1px solid var(--border-dim)' }}>
          {!Number.isNaN(n) && n > 0 && <div className="absolute inset-y-0 left-0 rounded" style={{ width: pct(n), background: 'color-mix(in srgb, var(--accent) 22%, transparent)' }} />}
          {used !== null && <div className="absolute inset-y-0 left-0 rounded" style={{ width: pct(used / GIB), background: 'var(--accent)' }} />}
          <div className="absolute inset-y-0" style={{ left: pct(cur), borderLeft: '2px solid var(--text-bright)' }} title="Now" />
        </div>
        <p className="text-[12px]" style={{ color: 'var(--text-dimmer)' }}>
          {used !== null ? `${formatBytes(used)} used · ` : ''}{cur} GB now · {Number.isNaN(n) ? 'new size?' : `${n} GB new`}{free !== null ? ` · ${gb(free)} free on ${disk.storage}` : ''}
        </p>
        {mode === 'shrink' && used !== null && <p className="text-[12px]" style={{ color: 'var(--text-dimmer)' }}>Smallest that works: {min} GB.</p>}
        {problem && target.trim() !== '' && <p role="alert" className="text-sm" style={{ color: 'var(--crit-soft)' }}>{problem}</p>}
      </div>)}
      {view && step === 3 && disk && (<div className="space-y-3">
        <p className="text-sm font-medium" style={{ color: 'var(--text-bright)' }}>Review</p>
        <p className="text-base font-mono" style={{ color: 'var(--text-bright)' }}>{sum}</p>
        {mode === 'shrink' && <p className="text-sm" style={{ color: 'var(--text-dim)' }}>HyperProx stops it first, so nothing written during the backup is lost. Then it backs it up to a backup storage with room (the cluster’s Proxmox Backup Server if there is one), restores it smaller with the same ID and address, and starts it. The backup stays until you say it looks good.</p>}
        {mode === 'shrink' && <Notice kind="warn">It is offline the whole time, the backup included: a few minutes for a small disk, an hour or more for a big one.</Notice>}
        {mode === 'grow' && row.type === 'qemu' && <p className="text-sm" style={{ color: 'var(--text-dim)' }}>The virtual disk grows now; the partition inside the VM needs growing afterwards.</p>}
        {row.ha.managed && mode === 'shrink' && <p className="text-sm" style={{ color: 'var(--text-dim)' }}>It is HA-managed, so HyperProx stops and starts it through HA.</p>}
      </div>)}
      {step === 4 && (<div className="space-y-3" aria-live="polite">
        {mode === 'shrink' && job && <ul style={{ listStyle: 'none', padding: 0 }} className="space-y-1">{job.steps.map(s => (
          <li key={s.id} className="text-sm flex gap-2" style={{ color: s.state === 'failed' ? 'var(--crit-soft)' : s.state === 'pending' ? 'var(--text-dimmer)' : 'var(--text-bright)' }}>
            <span aria-hidden style={{ width: 16 }}>{s.state === 'done' ? '✓' : s.state === 'running' ? '…' : s.state === 'failed' ? '✕' : '·'}</span>{s.label}</li>))}</ul>}
        {mode === 'shrink' && !job && !finished && <BusyNote>Starting…</BusyNote>}
        {mode === 'grow' && !finished && <BusyNote>Growing the disk…</BusyNote>}
        {finished && <Notice kind={finished.ok ? 'info' : 'error'}>{finished.text}{finished.after ? ` ${finished.after}` : ''}</Notice>}
        {job && job.state !== 'running' && <Notice kind={job.state === 'done' || job.state === 'undone' || job.state === 'accepted' ? 'info' : job.state === 'rolled_back' ? 'warn' : 'error'}>{job.message}</Notice>}
        {job?.note && <BusyNote>{job.note}…</BusyNote>}
        {msg && <Notice kind="error">{msg}</Notice>}
        {job?.state === 'done' && <div className="flex gap-2 flex-wrap">
          <PrimaryButton type="button" disabled={busy} onClick={() => void jobAction('accept')}>Looks good, remove the backup</PrimaryButton>
          <GhostButton type="button" disabled={busy} onClick={() => void jobAction('undo')}>Undo</GhostButton>
          <GhostButton type="button" disabled={busy} onClick={() => void jobAction('keep')}>Keep the backup longer</GhostButton></div>}
        {job?.state === 'done' && job.expiresAt && <p className="text-[12px]" style={{ color: 'var(--text-dimmer)' }}>The backup is removed on {new Date(job.expiresAt).toLocaleDateString()} unless you decide first; you will get a notice the day before.</p>}
      </div>)}
    </Modal>
  )
}
