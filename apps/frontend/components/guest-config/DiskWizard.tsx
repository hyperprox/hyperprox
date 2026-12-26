'use client'

// Make a guest's disk bigger, as a short wizard: which disk, the new size, review, then live progress.
// A disk only ever gets bigger: Proxmox can make one smaller only by deleting the guest and restoring a backup.

import { useEffect, useState } from 'react'
import { apiJson } from '@/lib/api'
import { isUpid, taskWords, upidNode, waitForTask, type TaskStatus } from '@/lib/pve-task'
import { formatBytes } from '@/lib/utils'
import { ReconfirmModal } from '@/components/vault/ReconfirmModal'
import { BusyNote, GhostButton, INPUT, Modal, Notice, PrimaryButton } from '@/components/vault/ui'
import type { GuestRow } from './types'

const GIB = 1024 ** 3
export interface DiskRow { key: string; storage: string | null; bytes: number | null; blocked: string | null; freeBytes: number | null; usedBytes: number | null }
export interface DiskView { disks: DiskRow[]; after: string; leftovers?: string[] }

const gb = (b: number | null) => (b === null ? '—' : `${Math.round(b / GIB)} GB`)
const STEPS = ['Disk', 'Size', 'Review', 'Progress'] as const
const growable = (d: DiskRow) => !d.blocked && !!d.bytes
const base = (row: GuestRow) => `/api/infra/guest-disk/${encodeURIComponent(row.node)}/${row.type}/${row.vmid}`

async function readTask(upid: string): Promise<TaskStatus | null> {
  const node = upidNode(upid); if (!node) return null
  const r = await apiJson<{ data: TaskStatus }>(`/api/infra/tasks/${encodeURIComponent(node)}/${encodeURIComponent(upid)}`)
  return r.ok ? r.body!.data : null
}

export function DiskWizard({ row, onClose, onDone }: { row: GuestRow; onClose: () => void; onDone: () => void }) {
  const [view, setView] = useState<DiskView | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [diskKey, setDiskKey] = useState<string | null>(null)
  const [target, setTarget] = useState('')
  const [step, setStep] = useState(0)
  const [busy, setBusy] = useState(false)
  const [reconfirm, setReconfirm] = useState<null | (() => void)>(null)
  const [finished, setFinished] = useState<null | { ok: boolean; text: string; after?: string }>(null)

  useEffect(() => { void (async () => {
    const r = await apiJson<{ data: DiskView }>(base(row))
    if (r.ok) { const v = r.body!.data, can = v.disks.filter(growable); setView(v); if (can.length === 1) { setDiskKey(can[0].key); setStep(1) } } else setErr(r.error ?? 'Could not read the disks')
  })() }, [row.node, row.type, row.vmid])   // eslint-disable-line react-hooks/exhaustive-deps

  const eligible = (view?.disks ?? []).filter(growable)
  const disk = view?.disks.find(d => d.key === diskKey) ?? null
  const cur = disk?.bytes ? Math.round(disk.bytes / GIB) : 0
  const used = disk?.usedBytes ?? null
  const free = disk?.freeBytes ?? null
  const n = /^\d{1,6}$/.test(target.trim()) ? Number(target.trim()) : NaN
  const problem = !disk ? null : Number.isNaN(n) ? 'Type a whole number of GB.'
    : n <= cur ? `Make it bigger than ${cur} GB.` : free !== null && (n - cur) * GIB > free ? `${disk.storage} only has ${gb(free)} free: the most you can add is ${Math.floor(free / GIB)} GB.` : null

  const canNext = step === 0 ? !!diskKey : !problem && !Number.isNaN(n)

  const post = async (path: string, body?: unknown): Promise<{ ok: boolean; data?: any; error?: string }> => {
    const r = await apiJson<{ data: any }>(path, 'POST', body)
    if (r.status === 403 && r.code === 'reconfirm_required') return new Promise(res => setReconfirm(() => () => { void post(path, body).then(res) }))
    return r.ok ? { ok: true, data: r.body!.data } : { ok: false, error: r.error ?? 'It failed' }
  }

  const go = async () => {
    setStep(3); setBusy(true)
    const r = await post(`${base(row)}/resize`, { disk: diskKey, size: `+${n - cur}G` }), upid = r.data?.task
    if (!r.ok) setFinished({ ok: false, text: r.error! })
    else if (isUpid(upid)) { const o = await waitForTask(() => readTask(upid)); setFinished({ ok: o.ok, text: taskWords('Resize', o), after: o.ok ? r.data.after : undefined }) }
    else setFinished({ ok: true, text: 'Resize: done', after: r.data?.after })
    setBusy(false); onDone()
  }

  const scale = Math.max(cur, Number.isNaN(n) ? 0 : n, 1)
  const pct = (g: number) => `${Math.min(100, (g / scale) * 100)}%`
  const sum = disk && !Number.isNaN(n) ? `${disk.key} ${cur} GB → ${n} GB · ${row.type === 'lxc' ? 'no downtime' : 'no downtime · the guest’s partition grows separately'}` : ''

  return (
    <Modal title={`Resize disk · ${row.name}`} onClose={onClose}
      footer={step < 3 && eligible.length ? (<div className="flex gap-2 justify-end w-full">
        {step > (eligible.length === 1 ? 1 : 0) && <GhostButton type="button" onClick={() => setStep(step - 1)}>Back</GhostButton>}
        {step < 2 ? <PrimaryButton type="button" disabled={!canNext} onClick={() => setStep(step + 1)}>Next</PrimaryButton>
          : <PrimaryButton type="button" disabled={busy} onClick={() => void go()}>Make it bigger</PrimaryButton>}
      </div>) : step === 3 ? <div className="flex gap-2 justify-end w-full"><GhostButton type="button" onClick={onClose}>Close</GhostButton></div> : undefined}>
      {reconfirm && <ReconfirmModal onClose={() => setReconfirm(null)} onDone={() => { const f = reconfirm; setReconfirm(null); f() }} />}
      <ol className="flex gap-2 flex-wrap mb-4 text-xs font-mono" aria-label="Steps" style={{ listStyle: 'none', padding: 0 }}>
        {STEPS.map((s, i) => <li key={s} aria-current={i === step ? 'step' : undefined} style={{ color: i === step ? 'var(--accent)' : i < step ? 'var(--text-dim)' : 'var(--text-dimmer)', borderBottom: `2px solid ${i === step ? 'var(--accent)' : 'transparent'}`, paddingBottom: 2 }}>{i + 1} {s}</li>)}
      </ol>
      {err && <Notice kind="error">{err}</Notice>}
      {!view && !err && <BusyNote>Reading the disks…</BusyNote>}
      {view && !eligible.length && <p className="text-sm" style={{ color: 'var(--text-dim)' }}>None of this guest’s disks can be made bigger from here.</p>}
      {view && step === 0 && eligible.length > 0 && (<div className="space-y-2">
        <p className="text-sm font-medium" style={{ color: 'var(--text-bright)' }}>Which disk?</p>
        {view.disks.map(d => { const off = !eligible.some(e => e.key === d.key); return (
          <label key={d.key} className="flex items-center gap-3 rounded-md border p-3" style={{ borderColor: diskKey === d.key ? 'var(--accent)' : 'var(--border-dim)', background: 'var(--ground-deep)', opacity: off ? 0.55 : 1 }}>
            <input type="radio" name="disk" disabled={off} checked={diskKey === d.key} onChange={() => setDiskKey(d.key)} />
            <span className="font-mono text-sm" style={{ color: 'var(--text-bright)' }}>{d.key}</span>
            <span className="text-sm" style={{ color: 'var(--text-dim)' }}>{gb(d.bytes)}{d.usedBytes !== null ? ` · ${formatBytes(d.usedBytes)} used` : ''}</span>
            {d.blocked && <span className="text-[12px] ml-auto" style={{ color: 'var(--text-dimmer)' }}>{d.blocked}</span>}
          </label>) })}
      </div>)}
      {view && step === 1 && disk && (<div className="space-y-3">
        <p className="text-sm font-medium" style={{ color: 'var(--text-bright)' }}>New size</p>
        <div className="flex items-center gap-2 flex-wrap">
          <input aria-label="New size in GB" inputMode="numeric" style={{ ...INPUT, width: 120 }} value={target} placeholder={String(cur)} onChange={e => setTarget(e.target.value)} /><span className="text-sm" style={{ color: 'var(--text-dim)' }}>GB (now {cur} GB)</span>
        </div>
        <div className="flex gap-2 flex-wrap">
          {[10, 25, 50].map(a => <GhostButton key={a} type="button" style={{ height: 30 }} onClick={() => setTarget(String(cur + a))}>+{a} GB</GhostButton>)}
        </div>
        <div aria-label="Used, current and new size" className="relative rounded" style={{ height: 22, background: 'var(--ground-deep)', border: '1px solid var(--border-dim)' }}>
          {!Number.isNaN(n) && n > 0 && <div className="absolute inset-y-0 left-0 rounded" style={{ width: pct(n), background: 'color-mix(in srgb, var(--accent) 22%, transparent)' }} />}
          {used !== null && <div className="absolute inset-y-0 left-0 rounded" style={{ width: pct(used / GIB), background: 'var(--accent)' }} />}
          <div className="absolute inset-y-0" style={{ left: pct(cur), borderLeft: '2px solid var(--text-bright)' }} title="Now" />
        </div>
        <p className="text-[12px]" style={{ color: 'var(--text-dimmer)' }}>
          {used !== null ? `${formatBytes(used)} used · ` : ''}{cur} GB now · {Number.isNaN(n) ? 'new size?' : `${n} GB new`}{free !== null ? ` · ${gb(free)} free on ${disk.storage}` : ''}
        </p>
        {problem && target.trim() !== '' && <p role="alert" className="text-sm" style={{ color: 'var(--crit-soft)' }}>{problem}</p>}
      </div>)}
      {view && step === 2 && disk && (<div className="space-y-3">
        <p className="text-sm font-medium" style={{ color: 'var(--text-bright)' }}>Review</p>
        <p className="text-base font-mono" style={{ color: 'var(--text-bright)' }}>{sum}</p>
        {row.type === 'qemu' && <p className="text-sm" style={{ color: 'var(--text-dim)' }}>The virtual disk grows now; the partition inside the VM needs growing afterwards.</p>}
      </div>)}
      {step === 3 && (<div className="space-y-3" aria-live="polite">
        {!finished && <BusyNote>Growing the disk…</BusyNote>}
        {finished && <Notice kind={finished.ok ? 'info' : 'error'}>{finished.text}{finished.after ? ` ${finished.after}` : ''}</Notice>}
      </div>)}
    </Modal>
  )
}
