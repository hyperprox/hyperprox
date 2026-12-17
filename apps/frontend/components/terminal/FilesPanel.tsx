'use client'

// =============================================================================
//  HyperProx — the Deck's file panel (SFTP)
//
//  Browse, upload (drag and drop or the button), download, rename, make a folder, delete. It talks to the API, which
//  signs in to the host the way the terminal does; no credential reaches this page. Delete asks for a confirmation
//  (the API's, shown by the shared dialog) and every action is audited.
// =============================================================================

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { askConfirm, confirmAsked, CONFIRM_HEADER } from '@/lib/confirm-bus'
import { failureText } from '@/lib/api'
import { styles } from '@/components/visual/kit'
import { crumbs, downloadUrl, filterRows, humanSize, joinPath, parentOf, percent, when, type FileRow, type Transfer } from '@/lib/deck/files'

const ACCENT = 'var(--accent)'
const base = (id: string) => `/api/terminal/sftp/${encodeURIComponent(id)}`
const MAX_PARALLEL = 2

interface Listing { path: string; home: string; host: string; entries: FileRow[] }
interface Problem { text: string; code?: string }

function Icon({ kind }: { kind: FileRow['kind'] }) {
  const common = { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true } as const
  return kind === 'dir'
    ? <svg {...common} style={{ color: ACCENT }}><path d="M1.5 4.5a1 1 0 011-1h3.2l1.5 1.7h6.3a1 1 0 011 1v6.3a1 1 0 01-1 1h-11a1 1 0 01-1-1z" strokeLinejoin="round" /></svg>
    : <svg {...common} style={{ color: 'var(--text-dim)' }}><path d="M3.5 1.5h6l3 3v10h-9z M9.5 1.5v3h3" strokeLinejoin="round" /></svg>
}

export function FilesPanel({ hostId, hostName, initialPath, onPath, onClose }: {
  hostId: string; hostName: string; initialPath?: string; onPath: (p: string) => void; onClose: () => void
}) {
  const [list, setList] = useState<Listing | null>(null)
  const [loading, setLoading] = useState(true)
  const [problem, setProblem] = useState<Problem | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [sel, setSel] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<{ name: string; text: string } | null>(null)
  const [making, setMaking] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const [transfers, setTransfers] = useState<Transfer[]>([])
  const [editPath, setEditPath] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const dragDepth = useRef(0)
  const xhrs = useRef(new Map<number, XMLHttpRequest>())
  const files = useRef(new Map<number, File>())
  const seq = useRef(0)
  const current = useRef<string>('')
  current.current = list?.path ?? initialPath ?? ''

  const load = useCallback(async (path?: string) => {
    setLoading(true); setProblem(null)
    try {
      const q = path ? `?path=${encodeURIComponent(path)}` : ''
      const res = await fetch(`${base(hostId)}/list${q}`).then(r => r.json())
      if (!res.success) { setProblem({ text: res.error ?? 'The folder could not be read.', code: res.code }); return }
      setList(res.data); onPath(res.data.path); setSel(null); setFilter('')
    } catch (e: any) { setProblem({ text: failureText(e) }) }
    finally { setLoading(false) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId])

  useEffect(() => { void load(initialPath) }, [load]) // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => filterRows(list?.entries ?? [], filter), [list, filter])
  const here = list?.path ?? ''

  const post = async (op: string, body: unknown) => {
    const res = await fetch(`${base(hostId)}/${op}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json())
    return res as { success: boolean; error?: string; code?: string; data?: any }
  }

  const open = (r: FileRow) => { if (r.kind === 'dir') void load(joinPath(here, r.name)); else window.location.assign(downloadUrl(hostId, joinPath(here, r.name))) }

  const doRename = async () => {
    if (!renaming) return
    const { name, text } = renaming
    setRenaming(null)
    const to = text.trim()
    if (!to || to === name) return
    if (to.includes('/')) return setNotice('A name cannot contain a slash.')
    const res = await post('rename', { from: joinPath(here, name), to: joinPath(here, to) })
    if (!res.success) return setNotice(res.error ?? 'It could not be renamed.')
    setNotice(`Renamed to ${to}.`); await load(here)
  }

  const doMkdir = async () => {
    const name = (making ?? '').trim()
    setMaking(null)
    if (!name) return
    if (name.includes('/')) return setNotice('A name cannot contain a slash.')
    const res = await post('mkdir', { path: joinPath(here, name) })
    if (!res.success) return setNotice(res.error ?? 'The folder could not be made.')
    await load(here)
  }

  const doDelete = async (r: FileRow) => {
    const res = await post('delete', { path: joinPath(here, r.name) })
    if (res.code === 'confirm_cancelled') return
    if (!res.success) return setNotice(res.error ?? 'It could not be deleted.')
    setNotice(`Deleted ${r.name}.`); await load(here)
  }

  // -- Uploads ----------------------------------------------------------------
  const patchT = (id: number, p: Partial<Transfer>) => setTransfers(prev => prev.map(t => (t.id === id ? { ...t, ...p } : t)))

  const send = useCallback((id: number, file: File, dir: string, overwrite: boolean, token?: string) => {
    const xhr = new XMLHttpRequest()
    xhrs.current.set(id, xhr)
    xhr.open('POST', `${base(hostId)}/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(file.name)}${overwrite ? '&overwrite=1' : ''}`)
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    if (token) xhr.setRequestHeader(CONFIRM_HEADER, token)
    xhr.upload.onprogress = e => patchT(id, { sent: e.loaded, size: e.total || file.size })
    xhr.onload = async () => {
      xhrs.current.delete(id)
      let body: any = {}
      try { body = JSON.parse(xhr.responseText) } catch { /* not JSON */ }
      if (xhr.status === 200 && body.success) { patchT(id, { state: 'done', sent: file.size }); if (current.current === dir) void load(dir); return }
      // The name is taken: ask to replace it. The server then asks for the page's confirmation of that exact replace.
      if (xhr.status === 409 && body.code === 'exists') { patchT(id, { state: 'sending', sent: 0, error: undefined }); return send(id, file, dir, true) }
      const ask = confirmAsked(xhr.status, body)
      if (ask) {
        if (await askConfirm({ summary: ask.summary })) { patchT(id, { state: 'sending', sent: 0, error: undefined }); return send(id, file, dir, true, ask.token) }
        return patchT(id, { state: 'cancelled', error: 'Not replaced.' })
      }
      patchT(id, { state: 'failed', error: body.error ?? (xhr.status === 403 ? 'You are not allowed to upload here.' : 'The upload did not finish.') })
    }
    xhr.onerror = () => { xhrs.current.delete(id); patchT(id, { state: 'failed', error: 'The connection dropped during the upload.' }) }
    xhr.onabort = () => { xhrs.current.delete(id); patchT(id, { state: 'cancelled', error: 'Cancelled.' }) }
    xhr.send(file)
  }, [hostId, load])

  // Start queued transfers, MAX_PARALLEL at a time.
  useEffect(() => {
    const running = transfers.filter(t => t.state === 'sending').length
    const next = transfers.filter(t => t.state === 'queued').slice(0, Math.max(0, MAX_PARALLEL - running))
    for (const t of next) { const f = files.current.get(t.id); if (f) { patchT(t.id, { state: 'sending' }); send(t.id, f, t.dir, false) } }
  }, [transfers, send])

  const enqueue = (list: FileList | File[]) => {
    const dir = current.current
    if (!dir) return
    const added: Transfer[] = []
    for (const f of Array.from(list)) {
      const id = ++seq.current
      files.current.set(id, f)
      added.push({ id, name: f.name, dir, size: f.size, sent: 0, state: 'queued' })
    }
    setTransfers(prev => [...prev, ...added])
  }
  const cancel = (id: number) => { const x = xhrs.current.get(id); if (x) x.abort(); else patchT(id, { state: 'cancelled', error: 'Cancelled.' }) }
  const retry = (t: Transfer) => { patchT(t.id, { state: 'queued', sent: 0, error: undefined }) }
  const clearDone = () => setTransfers(prev => prev.filter(t => t.state === 'queued' || t.state === 'sending'))
  useEffect(() => () => { xhrs.current.forEach(x => x.abort()) }, [])

  const onKey = (e: React.KeyboardEvent, r: FileRow) => {
    if (renaming) return
    if (e.key === 'Enter') { e.preventDefault(); open(r) }
    else if (e.key === 'F2') { e.preventDefault(); setRenaming({ name: r.name, text: r.name }) }
    else if (e.key === 'Delete') { e.preventDefault(); void doDelete(r) }
    else if (e.key === 'Backspace') { e.preventDefault(); void load(parentOf(here)) }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const sib = (e.currentTarget as HTMLElement).closest('[data-row]')?.[e.key === 'ArrowDown' ? 'nextElementSibling' : 'previousElementSibling'] as HTMLElement | null
      sib?.querySelector<HTMLElement>('[data-open]')?.focus()
    }
  }

  const active = transfers.filter(t => t.state === 'queued' || t.state === 'sending').length
  const btn = 'flex h-7 items-center justify-center rounded px-2 text-[12px] transition-colors hover:bg-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--accent)] disabled:opacity-40'

  return (
    <aside aria-label={`Files on ${hostName}`} className="relative flex h-full min-h-0 w-full flex-col border-l md:w-[340px]"
      style={{ borderColor: 'var(--border-strong)', background: 'var(--surface)' }}
      onDragEnter={e => { if (e.dataTransfer.types.includes('Files')) { dragDepth.current++; setDragging(true) } }}
      onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false) }}
      onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }}
      onDrop={e => { e.preventDefault(); dragDepth.current = 0; setDragging(false); if (e.dataTransfer.files.length) enqueue(e.dataTransfer.files) }}>
      <div className="flex flex-shrink-0 items-center gap-1 border-b px-2 py-1.5" style={{ borderColor: 'var(--border)' }}>
        <span className="font-display text-[12px] font-semibold uppercase" style={{ letterSpacing: '.14em', color: 'var(--text-muted)' }}>Files</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>{hostName}</span>
        <button className={btn} onClick={() => void load(here || undefined)} title="Refresh" aria-label="Refresh">↻</button>
        <button className={btn} onClick={onClose} title="Close files" aria-label="Close files">×</button>
      </div>

      {list && (
        <div className="flex flex-shrink-0 items-center gap-0.5 border-b px-2 py-1" style={{ borderColor: 'var(--border)' }}>
          <button className={btn} onClick={() => void load(parentOf(here))} disabled={here === '/'} title="Up one folder (Backspace)" aria-label="Up one folder">↑</button>
          <button className={btn} onClick={() => void load(list.home)} title="Home folder" aria-label="Home folder">⌂</button>
          {editPath === null ? (
            <nav aria-label="Folder path" className="flex min-w-0 flex-1 items-center overflow-x-auto whitespace-nowrap font-mono text-[11.5px]" onDoubleClick={() => setEditPath(here)}>
              {crumbs(here).map((c, i) => (
                <span key={c.path} className="flex items-center">
                  {i > 1 && <span style={{ color: 'var(--text-faint)' }}>/</span>}
                  <button onClick={() => void load(c.path)} className="rounded px-1 py-0.5 hover:bg-hover" style={{ color: c.path === here ? ACCENT : 'var(--text-soft)' }}>{c.name}</button>
                </span>
              ))}
              <button onClick={() => setEditPath(here)} className="ml-auto flex-shrink-0 px-1 text-[10.5px] hover:underline" style={{ color: 'var(--text-dimmer)' }} title="Type a path">edit</button>
            </nav>
          ) : (
            <input autoFocus value={editPath} onChange={e => setEditPath(e.target.value)} aria-label="Folder path" spellCheck={false}
              onKeyDown={e => { if (e.key === 'Enter') { void load(editPath.trim() || undefined); setEditPath(null) } else if (e.key === 'Escape') setEditPath(null) }}
              onBlur={() => setEditPath(null)}
              className="min-w-0 flex-1 rounded border bg-transparent px-1.5 py-0.5 font-mono text-[11.5px] outline-none focus:border-[var(--accent)]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} />
          )}
        </div>
      )}

      <div className="flex flex-shrink-0 items-center gap-1 border-b px-2 py-1.5" style={{ borderColor: 'var(--border)' }}>
        <button className={`${styles.btn} ${styles.btnPri}`} onClick={() => fileInput.current?.click()} disabled={!list}>Upload</button>
        <input ref={fileInput} type="file" multiple hidden onChange={e => { if (e.target.files?.length) enqueue(e.target.files); e.target.value = '' }} />
        <button className={styles.btn} onClick={() => setMaking('')} disabled={!list}>New folder</button>
        <input value={filter} onChange={e => setFilter(e.target.value)} placeholder="Filter" aria-label="Filter this folder" spellCheck={false}
          className="ml-auto w-20 min-w-0 flex-1 rounded border bg-transparent px-1.5 py-1 font-mono text-[11.5px] outline-none focus:border-[var(--accent)]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} />
      </div>

      {notice && (
        <div role="status" className="flex flex-shrink-0 items-center gap-2 border-b px-2.5 py-1.5 text-[12px]" style={{ borderColor: 'var(--border)', background: 'var(--surface-notice)', color: 'var(--text-soft)' }}>
          <span className="min-w-0 flex-1">{notice}</span><button onClick={() => setNotice(null)} aria-label="Dismiss" style={{ color: 'var(--text-dim)' }}>×</button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto" role="list" aria-busy={loading}>
        {loading && !list && (
          <div className="space-y-1.5 px-3 py-3" role="status" aria-label="Loading files">
            {[80, 60, 72, 50, 66].map((w, i) => <div key={i} className="h-5 animate-pulse rounded" style={{ width: `${w}%`, background: 'var(--surface-hi)' }} />)}
          </div>
        )}
        {problem && (
          <div className="m-3 rounded border px-3 py-2.5 text-[12.5px]" role="alert" style={{ borderColor: 'color-mix(in srgb, var(--crit) 40%, transparent)', color: 'var(--text-soft)' }}>
            {problem.text}
            <div className="mt-2 flex gap-2">
              <button className={styles.btn} onClick={() => void load(list?.path ?? initialPath)}>Try again</button>
              {list && <button className={styles.btn} onClick={() => void load(list.home)}>Go to home</button>}
            </div>
          </div>
        )}
        {making !== null && (
          <div className="flex items-center gap-2 px-3 py-1.5"><Icon kind="dir" />
            <input autoFocus value={making} onChange={e => setMaking(e.target.value)} placeholder="Folder name" aria-label="New folder name"
              onKeyDown={e => { if (e.key === 'Enter') void doMkdir(); else if (e.key === 'Escape') setMaking(null) }} onBlur={() => void doMkdir()}
              className="min-w-0 flex-1 rounded border bg-transparent px-1.5 py-0.5 font-mono text-[12px] outline-none focus:border-[var(--accent)]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} />
          </div>
        )}
        {list && !rows.length && !problem && (
          <p className="px-4 py-6 text-center text-[12.5px]" style={{ color: 'var(--text-dim)' }}>
            {filter ? `Nothing here matches "${filter}".` : 'This folder is empty. Drop files here to upload them.'}
          </p>
        )}
        {rows.map(r => (
          <div key={r.name} data-row role="listitem" className="group relative flex items-center" style={sel === r.name ? { background: 'color-mix(in srgb, var(--accent) 9%, transparent)' } : undefined}>
            {renaming?.name === r.name ? (
              <div className="flex w-full items-center gap-2 px-3 py-1.5"><Icon kind={r.kind} />
                <input autoFocus value={renaming.text} onChange={e => setRenaming({ name: r.name, text: e.target.value })} aria-label={`New name for ${r.name}`}
                  onFocus={e => e.currentTarget.select()}
                  onKeyDown={e => { if (e.key === 'Enter') void doRename(); else if (e.key === 'Escape') setRenaming(null) }} onBlur={() => void doRename()}
                  className="min-w-0 flex-1 rounded border bg-transparent px-1.5 py-0.5 font-mono text-[12px] outline-none focus:border-[var(--accent)]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} />
              </div>
            ) : (
              <>
                <button data-open onClick={() => setSel(r.name)} onDoubleClick={() => open(r)} onKeyDown={e => onKey(e, r)}
                  className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-3 pr-1 text-left focus-visible:bg-hover focus-visible:outline-none" title={`${r.name}   (Enter ${r.kind === 'dir' ? 'opens' : 'downloads'}, F2 renames, Delete deletes)`}>
                  <Icon kind={r.kind} />
                  <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" style={{ color: 'var(--text)' }}>{r.name}</span>
                  <span className="flex-shrink-0 font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>{r.kind === 'dir' ? when(r.mtime) : `${humanSize(r.size)} · ${when(r.mtime)}`}</span>
                </button>
                <span className="flex flex-shrink-0 items-center pr-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
                  {r.kind !== 'dir' && <a href={downloadUrl(hostId, joinPath(here, r.name))} download className={btn} title="Download" aria-label={`Download ${r.name}`}>↓</a>}
                  <button className={btn} onClick={() => setRenaming({ name: r.name, text: r.name })} title="Rename (F2)" aria-label={`Rename ${r.name}`}>✎</button>
                  <button className={btn} onClick={() => void doDelete(r)} title="Delete (Delete)" aria-label={`Delete ${r.name}`} style={{ color: 'var(--crit)' }}>🗑</button>
                </span>
              </>
            )}
          </div>
        ))}
      </div>

      {transfers.length > 0 && (
        <div className="max-h-[38%] flex-shrink-0 overflow-y-auto border-t" style={{ borderColor: 'var(--border-strong)' }} aria-label="Transfers">
          <div className="flex items-center px-3 py-1 font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>
            {active ? `${active} sending` : 'Transfers'}
            <button className="ml-auto hover:underline" onClick={clearDone} style={{ color: 'var(--text-dim)' }}>Clear finished</button>
          </div>
          {transfers.map(t => (
            <div key={t.id} className="px-3 pb-2">
              <div className="flex items-center gap-2 text-[12px]">
                <span className="min-w-0 flex-1 truncate font-mono" style={{ color: t.state === 'failed' ? 'var(--crit)' : 'var(--text)' }}>{t.name}</span>
                <span className="font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>
                  {t.state === 'done' ? 'done' : t.state === 'queued' ? 'waiting' : t.state === 'sending' ? `${percent(t)}% of ${humanSize(t.size)}` : t.state}
                </span>
                {(t.state === 'queued' || t.state === 'sending') && <button onClick={() => cancel(t.id)} aria-label={`Cancel ${t.name}`} style={{ color: 'var(--text-dim)' }}>×</button>}
                {(t.state === 'failed' || t.state === 'cancelled') && <button onClick={() => retry(t)} className="text-[11px] underline" style={{ color: ACCENT }}>Retry</button>}
              </div>
              {(t.state === 'sending' || t.state === 'queued' || t.state === 'done') && (
                <div role="progressbar" aria-valuenow={percent(t)} aria-valuemin={0} aria-valuemax={100} aria-label={`Uploading ${t.name}`} className="mt-1 h-1 overflow-hidden rounded" style={{ background: 'var(--surface-hi)' }}>
                  <div className="h-full" style={{ width: `${percent(t)}%`, background: t.state === 'done' ? 'var(--good)' : ACCENT, transition: 'width .15s' }} />
                </div>
              )}
              {t.error && <p className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-dim)' }}>{t.error}</p>}
            </div>
          ))}
        </div>
      )}

      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4 text-center" style={{ background: 'color-mix(in srgb, var(--ground) 82%, transparent)', outline: `2px dashed ${ACCENT}`, outlineOffset: -6 }}>
          <div><p className="font-display text-[18px] font-semibold uppercase" style={{ color: ACCENT, letterSpacing: '.08em' }}>Drop to upload</p>
            <p className="mt-1 font-mono text-[11.5px]" style={{ color: 'var(--text-soft)' }}>to {here}</p></div>
        </div>
      )}
    </aside>
  )
}
