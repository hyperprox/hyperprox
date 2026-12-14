'use client'

// What needs attention (every problem has a button that fixes it), the guests no job covers (with the jobs each could
// join, and why the others are refused), and the latest runs.

import { useState } from 'react'
import { Notice, GhostButton, PrimaryButton } from '@/components/vault/ui'
import { Pill } from '@/components/visual/kit'
import { fixFor, scheduleWords, type MissingView, type Overview, type Problem, type Run } from '@/lib/backups-view'
import { Card, ErrorLine, Row, Small, Warnings, useBusy, write } from './ui'

export function Problems({ ov, admin, reload, onEdit, onBackup, onJump }: { ov: Overview; admin: boolean; reload: () => void; onEdit: (jobId: string) => void; onBackup: (vmid: number) => void; onJump: () => void }) {
  const [msg, setMsg] = useState('')
  const [lastGuest, setLastGuest] = useState<{ job: string; vmid: number } | null>(null)
  const b = useBusy()
  const fix = async (p: Problem) => {
    const f = fixFor(p)
    if (!f) return
    setMsg(''); setLastGuest(null)
    if (f.action === 'edit_job' && p.jobId) return onEdit(p.jobId)
    if (f.action === 'backup_now' && p.vmid) return onBackup(p.vmid)
    if (f.action === 'not_backed_up') return onJump()
    if (f.action === 'dead_ids') { const r = await b.run(() => write<any>('/jobs/fix-dead', 'POST')); if (r.ok) { setMsg(r.data.words); reload() } return }
    if (f.action === 'remove_guest' && p.jobId && p.vmid) {
      const r = await b.run(() => write<any>('/jobs/remove-guest', 'POST', { job: p.jobId, vmid: p.vmid }))
      if (r.ok) { setMsg(r.data.words); reload() } else if (r.code === 'last_guest') setLastGuest({ job: p.jobId, vmid: p.vmid })
    }
  }
  const deleteToo = async () => {
    if (!lastGuest) return
    const r = await b.run(() => write<any>('/jobs/remove-guest', 'POST', { ...lastGuest, deleteIfEmpty: true }))
    if (r.ok) { setMsg(r.data.words); setLastGuest(null); reload() }
  }
  if (!ov.problems.length) return <Notice kind="info">No problems found: every job points at a storage that takes backups, no job lists a guest that is gone, and the backup server is in no job that writes to itself.</Notice>
  return (
    <div className="flex flex-col gap-2">
      {msg && <Notice kind="info">{msg}</Notice>}
      <ErrorLine error={b.error} />
      {lastGuest && <Notice kind="warn">{lastGuest.vmid} is the only guest in job {lastGuest.job}. Taking it out leaves an empty job, so the job has to be deleted too. <GhostButton disabled={b.busy} onClick={deleteToo}>Take it out and delete the job</GhostButton></Notice>}
      {ov.problems.map((p, i) => {
        const f = fixFor(p)
        return (
          <Card key={`${p.code}-${p.jobId ?? ''}-${p.vmid ?? ''}-${i}`} tone={p.code === 'self_backup' || p.code === 'storage_gone' ? 'bad' : 'warn'}>
            <span style={{ overflowWrap: 'anywhere' }}>{p.words}</span>
            {f && (admin ? <Row><PrimaryButton disabled={b.busy} onClick={() => fix(p)}>{f.label}</PrimaryButton></Row> : <Small>An admin can fix this.</Small>)}
          </Card>
        )
      })}
    </div>
  )
}

export function NotBackedUp({ ov, admin, reload, onNewJob, onBackup }: { ov: Overview; admin: boolean; reload: () => void; onNewJob: (vmid: number) => void; onBackup: (vmid: number) => void }) {
  if (!ov.notBackedUp.length) return <Notice kind="info">Every guest is in an enabled backup job.</Notice>
  return (
    <div className="flex flex-col gap-2">
      {ov.unreadable && <Notice kind="warn">{ov.unreadable}</Notice>}
      {ov.notBackedUp.map(g => <Missing key={g.vmid} g={g} admin={admin} reload={reload} onNewJob={onNewJob} onBackup={onBackup} />)}
    </div>
  )
}

function Missing({ g, admin, reload, onNewJob, onBackup }: { g: MissingView; admin: boolean; reload: () => void; onNewJob: (vmid: number) => void; onBackup: (vmid: number) => void }) {
  const [acks, setAcks] = useState<string[]>([])
  const [extra, setExtra] = useState<any>(null)
  const [pick, setPick] = useState('')
  const [done, setDone] = useState('')
  const b = useBusy()
  const add = async (job: string) => {
    setPick(job)
    const r = await b.run(() => write<any>('/jobs/add-guest', 'POST', { job, vmid: g.vmid, acks }))
    if (r.ok) { setDone(r.data.words); reload() } else if (r.code === 'warning_unacknowledged') setExtra(r.extra)
  }
  return (
    <Card>
      <Row><b style={{ color: 'var(--text-bright)' }}>{g.name}</b><Small>{g.type === 'ct' ? 'container' : 'VM'} {g.vmid} · {g.node} · {g.running ? 'running' : 'stopped'}</Small>{g.isPbsServer && <Pill tone="violet">backup server</Pill>}</Row>
      {g.note && <Small>{g.note}</Small>}
      {done && <Notice kind="info">{done}</Notice>}
      {admin && !done && (
        <div className="flex flex-col gap-2">
          {g.candidates.length > 0 ? g.candidates.map(c => (
            <div key={c.id} className="flex flex-col gap-1">
              <Row>
                <GhostButton disabled={!c.allowed || b.busy} onClick={() => add(c.id)}>Add to job {c.comment || c.id}</GhostButton>
                <Small>{scheduleWords(c.schedule)} · {c.mode} · to {c.storage}</Small>
              </Row>
              {!c.allowed && c.why && <Small>{c.why}</Small>}
            </div>
          )) : <Small>No enabled job lists guests by number, so there is nothing to add it to. Make a job for it.</Small>}
          {pick && <Warnings extra={extra} acks={acks} setAcks={setAcks} />}
          {extra && acks.length > 0 && <Row><PrimaryButton disabled={b.busy} onClick={() => add(pick)}>Add it anyway</PrimaryButton></Row>}
          <Row><PrimaryButton onClick={() => onNewJob(g.vmid)}>New job for it</PrimaryButton><GhostButton onClick={() => onBackup(g.vmid)}>Back up now</GhostButton></Row>
          {g.storages.length === 0 && <Small>No storage can take this guest.</Small>}
        </div>
      )}
      <ErrorLine error={b.error} />
    </Card>
  )
}

export function Activity({ runs, onOpen }: { runs: Run[]; onOpen: (r: Run) => void }) {
  if (!runs.length) return <Small>No restores or backups started from here yet.</Small>
  return <div className="flex flex-col gap-2">{runs.slice(0, 8).map(r => <Card key={r.id}><Row><b style={{ color: r.state === 'failed' ? 'var(--crit-soft)' : r.state === 'done' ? 'var(--good)' : 'var(--text-bright)' }}>{r.title}</b><Small>{r.state} · {new Date(r.startedAt).toLocaleString()}</Small></Row><Row><GhostButton onClick={() => onOpen(r)}>Show steps</GhostButton></Row></Card>)}</div>
}
