'use client'

// The backups on a storage, grouped by guest: size, date, whether a backup server verified it, protection and notes.
// From each: restore (as a new guest or over the original, onto a chosen storage), browse single files (a backup
// server snapshot), edit the note, protect, or remove (the guest's number typed).

import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiJson } from '@/lib/api'
import { DangerButton, GhostButton, Modal, Notice, PrimaryButton } from '@/components/vault/ui'
import { Pill } from '@/components/visual/kit'
import { ago, canRestore, filterBackups, gib, groupBackups, typedId, when, type BackupRow, type Overview, type Run, type StorageView } from '@/lib/backups-view'
import { API, Card, ErrorLine, Field, Row, SEL, Small, Warnings, useBusy, write } from './ui'

interface Contents { storage: StorageView; node: string; rows: BackupRow[] }
interface Options { nodes: string[]; node: string | null; suggestion: { vmid: number; ip: string | null; note: string } | null; targets: Array<{ storage: string; content: string }>; backupStorages: string[] }

export function ContentsTab({ ov, admin, onRun }: { ov: Overview; admin: boolean; onRun: (r: Run) => void }) {
  const [storage, setStorage] = useState(ov.storages.find(s => s.pbs)?.storage ?? ov.storages[0]?.storage ?? '')
  const [data, setData] = useState<Contents | null>(null)
  const [error, setError] = useState('')
  const [q, setQ] = useState('')
  const [only, setOnly] = useState<'all' | 'gone' | 'protected' | 'failed'>('all')
  const [limit, setLimit] = useState(30)
  const [dlg, setDlg] = useState<{ kind: 'restore' | 'files' | 'notes' | 'remove'; row: BackupRow } | null>(null)
  const load = useCallback(async () => {
    if (!storage) return
    setData(null); setError('')
    const r = await apiJson<{ data: Contents }>(`${API}/storages/${encodeURIComponent(storage)}/contents`)
    if (r.ok && r.body) setData(r.body.data); else setError(r.error ?? 'Could not read that storage.')
  }, [storage])
  useEffect(() => { void load() }, [load])
  const rows = useMemo(() => filterBackups(data?.rows ?? [], { q, only }), [data, q, only])
  const groups = useMemo(() => groupBackups(rows), [rows])
  const protect = async (r: BackupRow) => { const x = await write('/contents/protect', 'POST', { storage, volid: r.volid, protected: !r.protected }); if (x.ok) void load(); else if (x.error) setError(x.error) }
  if (!ov.storages.length) return <Notice kind="warn">No storage takes backups on this cluster.</Notice>
  return (
    <div className="flex flex-col gap-3">
      <Row>
        <select style={{ ...SEL, width: 'auto', minWidth: 160 }} value={storage} onChange={e => { setStorage(e.target.value); setLimit(30) }} aria-label="Storage">{ov.storages.map(s => <option key={s.storage} value={s.storage}>{s.storage} ({s.pbs ? 'backup server' : s.type})</option>)}</select>
        <input style={{ ...SEL, flex: '1 1 160px', minWidth: 0 }} value={q} onChange={e => { setQ(e.target.value); setLimit(30) }} placeholder="Search a guest, note or date" aria-label="Search backups" />
        <select style={{ ...SEL, width: 'auto' }} value={only} onChange={e => setOnly(e.target.value as any)} aria-label="Show"><option value="all">All backups</option><option value="gone">Guest is gone</option><option value="protected">Protected</option>{data?.storage.pbs && <option value="failed">Failed verify</option>}</select>
      </Row>
      <ErrorLine error={error} />
      {!data && !error && <Small>Reading {storage}…</Small>}
      {data && <Small>{data.rows.length} backup{data.rows.length === 1 ? '' : 's'}, {gib(data.rows.reduce((a, r) => a + (r.size ?? 0), 0))}{rows.length !== data.rows.length ? ` · ${rows.length} shown` : ''}</Small>}
      {data && !rows.length && <Notice kind="info">{data.rows.length ? 'No backup matches.' : 'Nothing is backed up to this storage yet.'}</Notice>}
      {groups.slice(0, limit).map(g => (
        <details key={g.key} className="flex flex-col" style={{ border: '1px solid var(--border-strong)', borderRadius: 10, background: 'var(--ground-deep)' }}>
          <summary className="p-3" style={{ cursor: 'pointer', minHeight: 44 }}>
            <b style={{ color: 'var(--text-bright)' }}>{g.vmid === null ? g.rows[0].volid.split('/').pop() : `${g.name ?? 'guest'} (${g.vmid})`}</b>{' '}
            <Small>{g.rows.length} backup{g.rows.length === 1 ? '' : 's'} · {gib(g.size)} · newest {ago(g.newest)}</Small>{' '}
            {g.vmid !== null && !g.exists && <Pill tone="warn" title="No guest with this number exists any more">guest gone</Pill>}
          </summary>
          <div className="flex flex-col gap-2 p-3 pt-0">
            {g.rows.map(r => (
              <Card key={r.volid}>
                <Row>
                  <b style={{ color: 'var(--text-bright)' }}>{when(r.time)}</b><Small>{ago(r.time)} · {gib(r.size)}{r.format ? ` · ${r.format}` : ''}</Small>
                  {r.verify && <Pill tone={r.verify === 'ok' ? 'good' : r.verify === 'failed' ? 'warn' : undefined} title="Whether the backup server has read this backup back and checked it">{r.verify === 'ok' ? 'verified' : r.verify === 'failed' ? 'verify failed' : 'not verified'}</Pill>}
                  {r.protected && <Pill tone="accent" title="Pruning and removal skip it">protected</Pill>}
                  {r.encrypted && <Pill>encrypted</Pill>}
                </Row>
                {r.notes && <Small>{r.notes}</Small>}
                {admin && (
                  <Row>
                    {canRestore(r) && <PrimaryButton onClick={() => setDlg({ kind: 'restore', row: r })}>Restore</PrimaryButton>}
                    {canRestore(r) && data?.storage.pbs && <GhostButton onClick={() => setDlg({ kind: 'files', row: r })}>Files</GhostButton>}
                    <GhostButton onClick={() => setDlg({ kind: 'notes', row: r })}>Note</GhostButton>
                    <GhostButton onClick={() => protect(r)}>{r.protected ? 'Unprotect' : 'Protect'}</GhostButton>
                    <DangerButton disabled={r.protected} title={r.protected ? 'Turn protection off first' : undefined} onClick={() => setDlg({ kind: 'remove', row: r })}>Remove</DangerButton>
                  </Row>
                )}
              </Card>
            ))}
          </div>
        </details>
      ))}
      {groups.length > limit && <GhostButton onClick={() => setLimit(limit + 30)}>Show {Math.min(30, groups.length - limit)} more guests</GhostButton>}
      {dlg?.kind === 'notes' && <NotesDialog storage={storage} row={dlg.row} onClose={() => setDlg(null)} onSaved={() => { setDlg(null); void load() }} />}
      {dlg?.kind === 'remove' && <RemoveDialog storage={storage} row={dlg.row} onClose={() => setDlg(null)} onStarted={r => { setDlg(null); onRun(r); void load() }} />}
      {dlg?.kind === 'restore' && data && <RestoreDialog storage={storage} row={dlg.row} node={data.node} ov={ov} onClose={() => setDlg(null)} onStarted={r => { setDlg(null); onRun(r) }} />}
      {dlg?.kind === 'files' && data && <FilesDialog storage={storage} row={dlg.row} node={data.node} onClose={() => setDlg(null)} />}
    </div>
  )
}

function NotesDialog({ storage, row, onClose, onSaved }: { storage: string; row: BackupRow; onClose: () => void; onSaved: () => void }) {
  const [t, setT] = useState(row.notes)
  const b = useBusy()
  return (
    <Modal title={`Note on the backup of ${row.vmid ?? 'this file'} from ${when(row.time)}`} onClose={onClose} footer={<><GhostButton onClick={onClose}>Cancel</GhostButton><PrimaryButton disabled={b.busy} onClick={async () => { const r = await b.run(() => write('/contents/notes', 'POST', { storage, volid: row.volid, notes: t })); if (r.ok) onSaved() }}>Save note</PrimaryButton></>}>
      <textarea style={{ ...SEL, height: 120, padding: 10 }} value={t} maxLength={1000} onChange={e => setT(e.target.value)} aria-label="Note" /><ErrorLine error={b.error} />
    </Modal>
  )
}

function RemoveDialog({ storage, row, onClose, onStarted }: { storage: string; row: BackupRow; onClose: () => void; onStarted: (r: Run) => void }) {
  const [typed, setTyped] = useState('')
  const b = useBusy()
  const want = typedId(row)
  return (
    <Modal title={`Remove the backup of ${row.vmid ?? 'this file'} from ${when(row.time)}`} onClose={onClose} footer={<><GhostButton onClick={onClose}>Keep it</GhostButton><DangerButton disabled={b.busy || typed.trim() !== want} onClick={async () => { const r = await b.run(() => write<Run>('/contents/delete', 'POST', { storage, volid: row.volid, confirmId: typed.trim() })); if (r.ok && r.data) onStarted(r.data) }}>Remove it for good</DangerButton></>}>
      <div className="flex flex-col gap-3">
        <Notice kind="warn">This backup ({gib(row.size)}, {when(row.time)}) is removed from {storage} and cannot be brought back.</Notice>
        <Field label={row.vmid !== null ? `Type the guest's number (${want}) to confirm` : 'Type the word delete to confirm'}><input style={SEL} value={typed} onChange={e => setTyped(e.target.value)} inputMode={row.vmid !== null ? 'numeric' : 'text'} autoComplete="off" /></Field>
        <ErrorLine error={b.error} />
      </div>
    </Modal>
  )
}

function RestoreDialog({ storage, row, node, ov, onClose, onStarted }: { storage: string; row: BackupRow; node: string; ov: Overview; onClose: () => void; onStarted: (r: Run) => void }) {
  const exists = !!row.guest?.exists
  const guest = ov.guests.find(g => g.vmid === row.vmid)
  const [opts, setOpts] = useState<Options | null>(null)
  const [mode, setMode] = useState<'new' | 'over'>('new')
  const [n, setN] = useState(node)
  const [target, setTarget] = useState('')
  const [newId, setNewId] = useState('')
  const [start, setStart] = useState(false)
  const [disconnected, setDisconnected] = useState(true)
  const [ackClash, setAckClash] = useState(false)
  const [typed, setTyped] = useState('')
  const [safety, setSafety] = useState<'backup' | 'none'>('backup')
  const [ackNoSafety, setAckNoSafety] = useState(false)
  const [startAfter, setStartAfter] = useState(true)
  const [safetyStorage, setSafetyStorage] = useState('')
  const [acks, setAcks] = useState<string[]>([])
  const b = useBusy()
  useEffect(() => {
    let live = true
    void (async () => {
      const r = await apiJson<{ data: Options }>(`${API}/restore/options?node=${encodeURIComponent(n)}`)
      if (!live || !r.ok) return
      const d = r.body!.data
      setOpts(d)
      setNewId(x => x || String(d.suggestion?.vmid ?? ''))
      setTarget(x => (d.targets.some(t => t.storage === x) ? x : d.targets.find(t => t.storage === guest?.jobs[0]?.storage)?.storage ?? d.targets[0]?.storage ?? ''))
    })()
    return () => { live = false }
  }, [n, guest])
  const over = mode === 'over'
  useEffect(() => { if (over && guest) setN(guest.node) }, [over, guest])
  const id = row.vmid ?? 0
  const body = { storage, volid: row.volid, node: n, targetStorage: target }
  const go = async () => {
    const r = over
      ? await b.run(() => write<Run>('/restore/over', 'POST', { ...body, confirmId: typed.trim(), safety, ackNoSafety, startAfter, safetyStorage: safetyStorage || undefined }))
      : await b.run(() => write<Run>('/restore/new', 'POST', { ...body, newId: Number(newId), start, disconnected, ackClash }))
    if (r.ok && r.data) onStarted(r.data)
  }
  const valid = over ? typed.trim() === String(id) && (safety !== 'none' || ackNoSafety) : Number(newId) >= 100 && (disconnected || ackClash)
  return (
    <Modal title={`Restore the backup of ${row.guest?.name ?? 'guest'} (${id}) from ${when(row.time)}`} onClose={onClose} footer={<><GhostButton onClick={onClose}>Cancel</GhostButton>{over ? <DangerButton disabled={b.busy || !valid} onClick={go}>Replace guest {id}</DangerButton> : <PrimaryButton disabled={b.busy || !valid} onClick={go}>Restore as guest {newId || 'new'}</PrimaryButton>}</>}>
      <div className="flex flex-col gap-3">
        <fieldset style={{ border: 0, padding: 0, margin: 0 }} className="flex flex-col gap-2">
          <label className="flex items-start gap-2 text-sm"><input type="radio" name="rm" className="mt-1" checked={!over} onChange={() => setMode('new')} /><span><b>As a new guest.</b> The original is not touched. {row.type === 'ct' ? 'Its network starts disconnected unless you change that.' : 'Its network starts disconnected unless you change that.'}</span></label>
          <label className="flex items-start gap-2 text-sm" style={{ opacity: exists ? 1 : 0.5 }}><input type="radio" name="rm" className="mt-1" disabled={!exists} checked={over} onChange={() => setMode('over')} /><span><b>Over guest {id}.</b> {exists ? 'The guest is stopped, its disks are deleted and restored from this backup, and its snapshots are deleted. If a disk would be lost, you are told and nothing is changed.' : 'That guest no longer exists, so there is nothing to replace: restore it as a new guest.'}</span></label>
        </fieldset>
        <Field label="Node"><select style={SEL} value={n} disabled={over} onChange={e => setN(e.target.value)}>{(opts?.nodes ?? [n]).map(x => <option key={x}>{x}</option>)}</select></Field>
        <Field label="Put the disks on" hint={over ? 'Leave as is to put them back where they were.' : undefined}><select style={SEL} value={target} onChange={e => setTarget(e.target.value)}>{over && <option value="">Where they were</option>}{(opts?.targets ?? []).map(t => <option key={t.storage} value={t.storage}>{t.storage}</option>)}</select></Field>
        {!over && (
          <>
            <Field label="Number of the new guest" hint={opts?.suggestion?.note}><input style={SEL} inputMode="numeric" value={newId} onChange={e => setNewId(e.target.value.replace(/\D/g, '').slice(0, 9))} /></Field>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={disconnected} onChange={e => setDisconnected(e.target.checked)} />Start with the network disconnected (recommended: a copy can clash with the original)</label>
            {!disconnected && <label className="flex items-start gap-2 text-sm" style={{ color: 'var(--warn-2)' }}><input type="checkbox" className="mt-1" checked={ackClash} onChange={e => setAckClash(e.target.checked)} />With its network connected, the copy may clash with the original (the same name and possibly the same address). <b>I understand.</b></label>}
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={start} onChange={e => setStart(e.target.checked)} />Start it when the restore is done</label>
          </>
        )}
        {over && (
          <>
            <Field label="Keep the current state first"><select style={SEL} value={safety} onChange={e => setSafety(e.target.value as any)}><option value="backup">Make a backup of it first</option><option value="none">Keep nothing</option></select></Field>
            {safety === 'backup' && <Field label="Write that backup to"><select style={SEL} value={safetyStorage} onChange={e => setSafetyStorage(e.target.value)}><option value="">Automatic</option>{(opts?.backupStorages ?? []).map(s => <option key={s}>{s}</option>)}</select></Field>}
            {safety === 'none' && <label className="flex items-start gap-2 text-sm" style={{ color: 'var(--warn-2)' }}><input type="checkbox" className="mt-1" checked={ackNoSafety} onChange={e => setAckNoSafety(e.target.checked)} />Nothing of the current state is kept. <b>I understand.</b></label>}
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={startAfter} onChange={e => setStartAfter(e.target.checked)} />Start it again afterwards if it was running</label>
            <Field label={`Type the guest's number (${id}) to replace it`}><input style={SEL} inputMode="numeric" value={typed} onChange={e => setTyped(e.target.value)} autoComplete="off" /></Field>
          </>
        )}
        <Warnings extra={null} acks={acks} setAcks={setAcks} />
        <ErrorLine error={b.error} />
      </div>
    </Modal>
  )
}

interface FileRow { name: string; path: string; type: 'dir' | 'file' | 'link' | 'other'; size: number | null }

function FilesDialog({ storage, row, node, onClose }: { storage: string; row: BackupRow; node: string; onClose: () => void }) {
  const [path, setPath] = useState('/')
  const [files, setFiles] = useState<FileRow[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setFiles(null); setError('')
    void (async () => {
      const q = new URLSearchParams({ storage, volid: row.volid, node, path })
      const r = await apiJson<{ data: FileRow[] }>(`${API}/files?${q}`)
      if (!live) return
      if (r.ok) setFiles(r.body!.data); else setError(r.error ?? 'Could not list that folder.')
    })()
    return () => { live = false }
  }, [storage, row.volid, node, path])
  const download = async (f: FileRow, tar: boolean) => {
    const r = await write<{ link: string }>('/files/download', 'POST', { storage, volid: row.volid, node, path: f.path, tar })
    if (r.ok && r.data) window.location.assign(r.data.link); else if (r.error) setError(r.error)
  }
  const up = path.replace(/\/[^/]*$/, '') || '/'
  return (
    <Modal title={`Files in the backup from ${when(row.time)}`} onClose={onClose} footer={<GhostButton onClick={onClose}>Close</GhostButton>}>
      <div className="flex flex-col gap-2">
        <Small>Beta: Proxmox starts a helper to open the backup, which can take a minute. {path}</Small>
        {path !== '/' && <GhostButton onClick={() => setPath(up)}>Up one folder</GhostButton>}
        <ErrorLine error={error} />
        {!files && !error && <Small>Opening the backup…</Small>}
        {files?.map(f => (
          <Row key={f.path}>
            {f.type === 'dir' ? <GhostButton onClick={() => setPath(f.path)}>📁 {f.name}</GhostButton> : <span style={{ overflowWrap: 'anywhere' }}>{f.name}</span>}
            {f.type === 'file' && <Small>{f.size !== null ? gib(f.size) : ''}</Small>}
            {(f.type === 'file' || f.type === 'dir') && <GhostButton onClick={() => download(f, f.type === 'dir')}>{f.type === 'dir' ? 'Download folder' : 'Download'}</GhostButton>}
          </Row>
        ))}
        {files && !files.length && <Small>This folder is empty.</Small>}
      </div>
    </Modal>
  )
}
