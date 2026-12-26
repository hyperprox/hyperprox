'use client'

// A tracked run (a restore, a backup, a removal) with live steps, and the dialog that backs one guest up now.

import { useEffect, useRef, useState } from 'react'
import { apiJson } from '@/lib/api'
import { BusyNote, GhostButton, Modal, Notice, PrimaryButton } from '@/components/vault/ui'
import type { Run, StorageView } from '@/lib/backups-view'
import { StopLooking } from './StopLooking'
import { API, ErrorLine, Field, SEL, Warnings, useBusy, write } from './ui'

export function RunView({ run, onEnd }: { run: Run; onEnd?: (r: Run) => void }) {
  const [r, setR] = useState<Run>(run)
  const ended = useRef(false)
  useEffect(() => {
    let live = true
    const tick = async () => {
      const x = await apiJson<{ data: Run }>(`${API}/runs/${run.id}`)
      if (!live || !x.ok) return
      setR(x.body!.data)
      if (x.body!.data.state !== 'running' && !ended.current) { ended.current = true; onEnd?.(x.body!.data) }
    }
    const t = setInterval(() => { if (!ended.current) void tick() }, 2000)
    void tick()
    return () => { live = false; clearInterval(t) }
  }, [run.id, onEnd])
  const tone = r.state === 'failed' ? 'var(--crit-soft)' : r.state === 'done' ? 'var(--good)' : 'var(--text)'
  return (
    <div className="flex flex-col gap-2" role="status">
      <b style={{ color: tone }}>{r.title}: {r.state === 'running' ? 'running…' : r.state === 'done' ? 'finished' : 'failed'}</b>
      <ol className="text-sm">{r.steps.map(s => <li key={s.name} style={{ color: s.state === 'failed' ? 'var(--crit-soft)' : s.state === 'done' ? 'var(--good)' : s.state === 'running' ? 'var(--text-bright)' : 'var(--text-dimmer)' }}>{s.state === 'done' ? '✓' : s.state === 'failed' ? '✕' : s.state === 'running' ? '…' : '·'} {s.name}{s.detail ? ` · ${s.detail}` : ''}</li>)}</ol>
      {r.error && <Notice kind="error">{r.error}</Notice>}
      {r.state === 'running' && r.looking && <StopLooking path={`${API}/runs/${r.id}/stop-looking`} />}
      {r.state === 'running' && <BusyNote>This keeps running on the cluster if you close the page.</BusyNote>}
    </div>
  )
}

/** A dialog that shows one run until it ends. */
export function RunDialog({ run, onClose }: { run: Run; onClose: (r?: Run) => void }) {
  const [end, setEnd] = useState<Run | null>(null)
  return <Modal title={run.title} onClose={() => onClose(end ?? undefined)} footer={<GhostButton onClick={() => onClose(end ?? undefined)}>{end ? 'Close' : 'Hide'}</GhostButton>}><RunView run={run} onEnd={setEnd} /></Modal>
}

export function BackupNowDialog({ guest, storages, onClose, onStarted }: { guest: { vmid: number; name: string; bindMounts?: boolean }; storages: StorageView[]; onClose: () => void; onStarted: (r: Run) => void }) {
  // The backup server's own guest is never offered the storage that is that server.
  const usable = storages.filter(s => s.serverVmid !== guest.vmid)
  const [storage, setStorage] = useState(usable[0]?.storage ?? '')
  const [mode, setMode] = useState<'snapshot' | 'suspend' | 'stop'>(guest.bindMounts ? 'suspend' : 'snapshot')
  const [notes, setNotes] = useState('')
  const [acks, setAcks] = useState<string[]>([])
  const [extra, setExtra] = useState<any>(null)
  const b = useBusy()
  const go = async () => {
    const r = await b.run(() => write<Run>('/backup-now', 'POST', { vmid: guest.vmid, storage, mode, notes, acks }))
    if (r.ok && r.data) onStarted(r.data)
    else if (r.code === 'warning_unacknowledged') setExtra(r.extra)
  }
  return (
    <Modal title={`Back up ${guest.name} (${guest.vmid}) now`} onClose={onClose} footer={<><GhostButton onClick={onClose}>Cancel</GhostButton><PrimaryButton disabled={b.busy || !storage} onClick={go}>Back up now</PrimaryButton></>}>
      <div className="flex flex-col gap-3">
        {!usable.length && <Notice kind="warn">There is no storage this guest can be backed up to.</Notice>}
        <Field label="Where to"><select style={SEL} value={storage} onChange={e => setStorage(e.target.value)}>{usable.map(s => <option key={s.storage} value={s.storage}>{s.storage} ({s.pbs ? 'backup server' : s.type})</option>)}</select></Field>
        <Field label="Mode" hint="Snapshot keeps it running. Suspend pauses it briefly. Stop shuts it down while it is backed up."><select style={SEL} value={mode} onChange={e => setMode(e.target.value as any)}><option value="snapshot">Snapshot</option><option value="suspend">Suspend</option><option value="stop">Stop</option></select></Field>
        <Field label="Note (optional)"><input style={SEL} value={notes} maxLength={200} onChange={e => setNotes(e.target.value)} /></Field>
        <Warnings extra={extra} acks={acks} setAcks={setAcks} />
        <ErrorLine error={b.error} />
      </div>
    </Modal>
  )
}
