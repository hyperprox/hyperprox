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
import { viewKind } from '@/lib/deck/viewer'
import { collectDropped, dirsToMake, progressText, crumbs, downloadUrl, filterRows, humanSize, joinPath, parentOf, percent, when, splitName, clampFiles, filesWidthKey, FILES_DEFAULT, FILES_NARROW, type FileRow, type Picked, type Transfer } from '@/lib/deck/files'
import { useSession } from '@/lib/session'
import { FileSearch } from './FileSearch'

const ACCENT = 'var(--accent)'
const base = (id: string) => `/api/terminal/sftp/${encodeURIComponent(id)}`
const MAX_PARALLEL = 2

interface Listing { path: string; home: string; host: string; entries: FileRow[]; truncated?: boolean }
interface Problem { text: string; code?: string }

/** A name that keeps its end: the head is cut with an ellipsis, the extension always shows. */
function Name({ name }: { name: string }) {
  const { head, tail } = splitName(name)
  return (
    <span className="flex min-w-0 font-mono text-[12.5px]" style={{ color: 'var(--text)' }}>
      <span className="min-w-0 truncate">{head}</span>{tail && <span className="flex-shrink-0 whitespace-pre">{tail}</span>}
    </span>
  )
}

function Icon({ kind }: { kind: FileRow['kind'] }) {
  const common = { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true } as const
  return kind === 'dir'
    ? <svg {...common} style={{ color: ACCENT }}><path d="M1.5 4.5a1 1 0 011-1h3.2l1.5 1.7h6.3a1 1 0 011 1v6.3a1 1 0 01-1 1h-11a1 1 0 01-1-1z" strokeLinejoin="round" /></svg>
    : <svg {...common} style={{ color: 'var(--text-dim)' }}><path d="M3.5 1.5h6l3 3v10h-9z M9.5 1.5v3h3" strokeLinejoin="round" /></svg>
}

export function FilesPanel({ hostId, hostName, initialPath, onPath, onClose, incoming, onIncomingTaken, onView, onEdit }: {
  hostId: string; hostName: string; initialPath?: string; onPath: (p: string) => void; onClose: () => void
  /** Files dropped on the terminal: held until the person has seen where they will go. */
  incoming?: { id: number; picked: Promise<Picked[]>; dir?: string } | null
  /** Called once the dropped files have been taken, so reopening the panel does not ask again. */
  onIncomingTaken?: () => void
  /** Show a file in the Deck's viewer (photos, documents, text, media). Without it, opening a file downloads it. */
  onView?: (path: string, name: string, size: number) => void
  /** Edit a text file in the Deck's editor (right-click > Edit). Without it the menu has no Edit. */
  onEdit?: (path: string, name: string, size: number) => void
}) {
  const [overFolder, setOverFolder] = useState<string | null>(null)
  const [pending, setPending] = useState<{ picked: Picked[]; dir: string; shellDir: boolean } | null>(null)
  const [, setTick] = useState(0)
  const [list, setList] = useState<Listing | null>(null)
  const [loading, setLoading] = useState(true)
  const [problem, setProblem] = useState<Problem | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [sel, setSel] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ name: string; x: number; y: number } | null>(null)
  const [searching, setSearching] = useState(false)
  // The full name of the row under the pointer (or focused), in a styled tooltip after a short pause.
  const [tip, setTip] = useState<{ name: string; hint: string; x: number; y: number } | null>(null)
  const tipTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const showTip = (el: HTMLElement, name: string, hint: string, now = false) => {
    if (tipTimer.current) clearTimeout(tipTimer.current)
    const go = () => { const r = el.getBoundingClientRect(); setTip({ name, hint, x: Math.max(8, Math.min(r.left + 12, window.innerWidth - 328)), y: r.bottom + 4 }) }
    if (now) go(); else tipTimer.current = setTimeout(go, 450)
  }
  const hideTip = () => { if (tipTimer.current) clearTimeout(tipTimer.current); tipTimer.current = null; setTip(null) }
  useEffect(() => () => { if (tipTimer.current) clearTimeout(tipTimer.current) }, [])
  // The panel's width: dragged at its left edge, remembered per person on this browser. Narrow: size and date go under the name.
  const { email } = useSession()
  const [width, setWidth] = useState(FILES_DEFAULT)
  useEffect(() => { setWidth(clampFiles(Number(localStorage.getItem(filesWidthKey(email))) || FILES_DEFAULT, window.innerWidth)) }, [email])
  const saveWidth = (w: number) => { const c = clampFiles(w, window.innerWidth); setWidth(c); try { localStorage.setItem(filesWidthKey(email), String(c)) } catch { /* private mode */ } }
  const drag = useRef<{ x: number; w: number } | null>(null)
  useEffect(() => {
    const move = (e: PointerEvent) => { if (drag.current) setWidth(clampFiles(drag.current.w + (drag.current.x - e.clientX), window.innerWidth)) }
    const up = () => { if (!drag.current) return; drag.current = null; document.body.style.cursor = ''; setWidth(w => { try { localStorage.setItem(filesWidthKey(email), String(w)) } catch { /* private mode */ } return w }) }
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
    return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
  }, [email])
  const aside = useRef<HTMLElement>(null)
  const [shown, setShown] = useState(FILES_DEFAULT)
  useEffect(() => {
    const el = aside.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(([e]) => setShown(e.contentRect.width))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const narrow = shown < FILES_NARROW
  // A search result opened in its folder: selected (and scrolled to) once the folder has loaded.
  const reveal = useRef<string | null>(null)
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('click', close); window.addEventListener('keydown', esc); window.addEventListener('blur', close)
    return () => { window.removeEventListener('click', close); window.removeEventListener('keydown', esc); window.removeEventListener('blur', close) }
  }, [menu])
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
      setList(res.data); onPath(res.data.path); setSel(reveal.current); reveal.current = null; setFilter('')
    } catch (e: any) { setProblem({ text: failureText(e) }) }
    finally { setLoading(false) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId])

  useEffect(() => { void load(initialPath) }, [load]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!sel || !list) return
    const el = aside.current?.querySelector<HTMLElement>(`[data-row][data-name="${CSS.escape(sel)}"] [data-open]`)
    if (el && document.activeElement !== el && !el.matches(':hover')) { el.scrollIntoView({ block: 'nearest' }); el.focus({ preventScroll: true }) }
  }, [list]) // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => filterRows(list?.entries ?? [], filter), [list, filter])
  const here = list?.path ?? ''

  const post = async (op: string, body: unknown) => {
    const res = await fetch(`${base(hostId)}/${op}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json())
    return res as { success: boolean; error?: string; code?: string; data?: any }
  }

  const canView = (r: FileRow) => !!onView && r.kind === 'file' && viewKind(r.name) !== 'download'
  const open = (r: FileRow) => { if (r.kind === 'dir') void load(joinPath(here, r.name)); else if (canView(r)) onView!(joinPath(here, r.name), r.name, r.size); else window.location.assign(downloadUrl(hostId, joinPath(here, r.name))) }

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
      if (xhr.status === 409 && body.code === 'exists') { patchT(id, { state: 'sending', sent: 0, error: undefined, startedAt: Date.now() }); return send(id, file, dir, true) }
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
    for (const t of next) { const f = files.current.get(t.id); if (f) { patchT(t.id, { state: 'sending', startedAt: Date.now() }); send(t.id, f, t.dir, false) } }
  }, [transfers, send])

  // Files (and folders, with their insides) go to `dir`; the folders inside a dropped folder are made first.
  const enqueue = async (input: FileList | File[] | Picked[], into?: string) => {
    const dir = into ?? current.current
    if (!dir) return
    const picked: Picked[] = Array.from(input as any).map((x: any) => ('file' in x && 'rel' in x ? x : { file: x as File, rel: '' }))
    for (const rel of dirsToMake(picked)) {
      const r = await post('mkdir', { path: joinPath(dir, rel) })
      if (!r.success && !/exists|could not do that/i.test(r.error ?? '')) { setNotice(r.error ?? `The folder ${rel} could not be made.`); return }
    }
    const added: Transfer[] = []
    for (const { file, rel } of picked) {
      const id = ++seq.current
      files.current.set(id, file)
      added.push({ id, name: rel ? `${rel}/${file.name}` : file.name, dir: rel ? joinPath(dir, rel) : dir, size: file.size, sent: 0, state: 'queued' })
    }
    setTransfers(prev => [...prev, ...added])
  }
  const dropOn = (e: React.DragEvent, into?: string) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault(); e.stopPropagation(); dragDepth.current = 0; setDragging(false); setOverFolder(null)
    void collectDropped(e.dataTransfer).then(p => { if (p.length) void enqueue(p, into) })
  }
  // Files dropped on the terminal arrive here: show the target and wait for a yes.
  useEffect(() => {
    if (!incoming) return
    let live = true
    void incoming.picked.then(p => { if (!live) return; onIncomingTaken?.(); if (p.length) setPending({ picked: p, dir: incoming.dir ?? current.current, shellDir: !!incoming.dir }) })
    return () => { live = false }
  }, [incoming?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  // The transfer speed moves while a file is sending.
  const sendingNow = transfers.some(t => t.state === 'sending')
  useEffect(() => { if (!sendingNow) return; const t = setInterval(() => setTick(n => n + 1), 700); return () => clearInterval(t) }, [sendingNow])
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
    <aside ref={aside} aria-label={`Files on ${hostName}`} className="relative flex h-full min-h-0 w-full flex-col border-l md:w-[var(--files-w)]"
      style={{ borderColor: 'var(--border-strong)', background: 'var(--surface)', ['--files-w' as any]: `${width}px` }}
      onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); setSearching(true) } }}
      onDragEnter={e => { if (e.dataTransfer.types.includes('Files')) { dragDepth.current++; setDragging(true) } }}
      onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false) }}
      onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }}
      onDrop={e => dropOn(e)}>
      <div role="separator" aria-orientation="vertical" aria-label="Resize the Files panel" aria-valuenow={width} tabIndex={0}
        className="absolute inset-y-0 -left-1 z-20 hidden w-2 cursor-col-resize hover:bg-[color-mix(in_srgb,var(--accent)_35%,transparent)] md:block"
        onPointerDown={e => { drag.current = { x: e.clientX, w: width }; document.body.style.cursor = 'col-resize'; e.preventDefault() }}
        onDoubleClick={() => saveWidth(FILES_DEFAULT)}
        onKeyDown={e => { if (e.key === 'ArrowLeft') { e.preventDefault(); saveWidth(width + 32) } if (e.key === 'ArrowRight') { e.preventDefault(); saveWidth(width - 32) } }} />
      <div className="flex flex-shrink-0 items-center gap-1 border-b px-2 py-1.5" style={{ borderColor: 'var(--border)' }}>
        <span className="font-display text-[12px] font-semibold uppercase" style={{ letterSpacing: '.14em', color: 'var(--text-muted)' }}>Files</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>{hostName}</span>
        <button className={btn} onClick={() => setSearching(v => !v)} aria-pressed={searching} title="Search (Ctrl+Shift+F)" aria-label="Search files" style={searching ? { color: ACCENT } : undefined}>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} aria-hidden><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" strokeLinecap="round" /></svg>
        </button>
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

      {searching && list ? (
        <FileSearch hostId={hostId} root={here} canView={name => !!onView && viewKind(name) !== 'download'} onView={onView} onEdit={onEdit}
          onClose={() => setSearching(false)}
          onReveal={p => { reveal.current = p.slice(parentOf(p).length).replace(/^\//, ''); setSearching(false); void load(parentOf(p)) }} />
      ) : <>
      <div className="flex flex-shrink-0 items-center gap-1 border-b px-2 py-1.5" style={{ borderColor: 'var(--border)' }}>
        <button className={`${styles.btn} ${styles.btnPri}`} onClick={() => fileInput.current?.click()} disabled={!list}>Upload</button>
        <input ref={fileInput} type="file" multiple hidden onChange={e => { if (e.target.files?.length) void enqueue(e.target.files); e.target.value = '' }} />
        <button className={styles.btn} onClick={() => setMaking('')} disabled={!list}>New folder</button>
        <input value={filter} onChange={e => setFilter(e.target.value)} placeholder="Filter" aria-label="Filter this folder" spellCheck={false}
          className="ml-auto w-20 min-w-0 flex-1 rounded border bg-transparent px-1.5 py-1 font-mono text-[11.5px] outline-none focus:border-[var(--accent)]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} />
      </div>

      <div data-dropzone className="mx-2 my-1.5 flex flex-shrink-0 items-center gap-2 rounded border border-dashed px-2.5 py-1.5 text-[11.5px] transition-colors"
        style={dragging ? { borderColor: ACCENT, background: 'color-mix(in srgb, var(--accent) 12%, transparent)', color: ACCENT } : { borderColor: 'var(--border-strong)', color: 'var(--text-dim)' }}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden><path d="M8 11V2.5M4.5 6L8 2.5 11.5 6M2.5 10.5v2a1 1 0 001 1h9a1 1 0 001-1v-2" strokeLinecap="round" strokeLinejoin="round" /></svg>
        <span className="min-w-0 flex-1 truncate">{dragging ? `Release to upload to ${overFolder ? joinPath(here, overFolder) : here}` : <>Drop files to upload <span className="font-mono">to {here || '…'}</span> · or drag onto a folder</>}</span>
      </div>

      {pending && (
        <div role="alertdialog" aria-label="Upload dropped files" className="flex-shrink-0 border-b px-3 py-2 text-[12.5px]" style={{ borderColor: 'var(--border)', background: 'var(--surface-notice)', color: 'var(--text-soft)' }}>
          Upload {pending.picked.length} file{pending.picked.length === 1 ? '' : 's'} ({humanSize(pending.picked.reduce((n, p) => n + p.file.size, 0))}) to <span className="font-mono" style={{ color: 'var(--text)' }}>{pending.dir}</span>
          {pending.shellDir ? ' (where the shell is)' : ' (the folder open here; the shell did not say where it is)'}?
          <div className="mt-1.5 flex gap-2">
            <button className={`${styles.btn} ${styles.btnPri}`} autoFocus onClick={() => { const p = pending; setPending(null); void enqueue(p.picked, p.dir) }}>Upload</button>
            <button className={styles.btn} onClick={() => setPending(null)}>Cancel</button>
          </div>
        </div>
      )}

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
        {list?.truncated && (
          <p role="note" className="px-3 py-1.5 text-[12px]" style={{ color: 'var(--warn)' }}>
            This folder is very large: showing first 20,000. Use the terminal to see the rest.
          </p>
        )}
        {rows.map(r => (
          <div key={r.name} data-row data-name={r.name} role="listitem" className="group relative flex items-center"
            onContextMenu={e => { e.preventDefault(); hideTip(); setSel(r.name); setMenu({ name: r.name, x: Math.min(e.clientX, window.innerWidth - 180), y: Math.min(e.clientY, window.innerHeight - 190) }) }}
            draggable={r.kind === 'file'}
            onDragStart={e => { hideTip(); if (r.kind === 'file') e.dataTransfer.setData('DownloadURL', `application/octet-stream:${r.name}:${window.location.origin}${downloadUrl(hostId, joinPath(here, r.name))}`) }}
            onDragOver={e => { if (r.kind === 'dir' && e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.stopPropagation(); setOverFolder(r.name) } }}
            onDragLeave={() => { if (overFolder === r.name) setOverFolder(null) }}
            onDrop={e => { if (r.kind === 'dir') dropOn(e, joinPath(here, r.name)) }}
            style={overFolder === r.name ? { background: 'color-mix(in srgb, var(--accent) 18%, transparent)', outline: `1px dashed ${ACCENT}`, outlineOffset: -1 } : sel === r.name ? { background: 'color-mix(in srgb, var(--accent) 9%, transparent)' } : undefined}>
            {renaming?.name === r.name ? (
              <div className="flex w-full items-center gap-2 px-3 py-1.5"><Icon kind={r.kind} />
                <input autoFocus value={renaming.text} onChange={e => setRenaming({ name: r.name, text: e.target.value })} aria-label={`New name for ${r.name}`}
                  onFocus={e => e.currentTarget.select()}
                  onKeyDown={e => { if (e.key === 'Enter') void doRename(); else if (e.key === 'Escape') setRenaming(null) }} onBlur={() => void doRename()}
                  className="min-w-0 flex-1 rounded border bg-transparent px-1.5 py-0.5 font-mono text-[12px] outline-none focus:border-[var(--accent)]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} />
              </div>
            ) : (() => {
              const meta = r.kind === 'dir' ? when(r.mtime) : `${humanSize(r.size)} · ${when(r.mtime)}`
              const hint = `Enter ${r.kind === 'dir' || canView(r) ? 'opens' : 'downloads'} · F2 rename · Del delete`
              const act = `${btn} !h-6 !px-1.5`
              return (
              <>
                <button data-open onClick={() => setSel(r.name)} onDoubleClick={() => open(r)} onKeyDown={e => onKey(e, r)}
                  onMouseEnter={e => showTip(e.currentTarget, r.name, hint)} onMouseLeave={hideTip} onFocus={e => { if (e.currentTarget.matches(':focus-visible')) showTip(e.currentTarget, r.name, hint) }} onBlur={hideTip}
                  aria-label={`${r.name}, ${r.kind === 'dir' ? 'folder' : 'file'}, ${meta}`} aria-describedby={tip?.name === r.name ? 'hpx-files-tip' : undefined}
                  className={`flex min-w-0 flex-1 items-center gap-2 pl-3 pr-2 text-left focus-visible:bg-hover focus-visible:outline-none ${narrow ? 'py-1' : 'py-1.5'}`}>
                  <Icon kind={r.kind} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <Name name={r.name} />
                    {narrow && <span className="truncate font-mono text-[10px] leading-tight" style={{ color: 'var(--text-dimmer)' }}>{meta}</span>}
                  </span>
                  {!narrow && <span className="flex-shrink-0 font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>{meta}</span>}
                </button>
                {/* Over the size and date, not beside them: shown on hover, focus or selection, taking no width from the name. */}
                <span className={`absolute right-1 flex items-center rounded transition-opacity ${narrow ? 'bottom-0' : 'top-1/2 -translate-y-1/2'} ${sel === r.name ? 'opacity-100' : 'pointer-events-none opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100'}`}
                  style={{ background: 'var(--surface)', boxShadow: '-10px 0 8px -2px var(--surface)' }}>
                  {canView(r) && <button onClick={() => open(r)} className={act} aria-label={`Open ${r.name}`}>◉</button>}
                  {r.kind !== 'dir' && <a href={downloadUrl(hostId, joinPath(here, r.name))} download className={act} aria-label={`Download ${r.name}`}>↓</a>}
                  <button className={act} onClick={() => setRenaming({ name: r.name, text: r.name })} aria-label={`Rename ${r.name}`}>✎</button>
                  <button className={act} onClick={() => void doDelete(r)} aria-label={`Delete ${r.name}`} style={{ color: 'var(--crit)' }}>🗑</button>
                </span>
              </>
              )
            })()}
          </div>
        ))}
      </div>
      </>}

      {transfers.length > 0 && (
        <div className="max-h-[38%] flex-shrink-0 overflow-y-auto border-t pb-14 md:pb-0" style={{ borderColor: 'var(--border-strong)' }} aria-label="Transfers">
          <div className="flex items-center px-3 py-1 font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>
            {active ? `${transfers.filter(t => t.state === 'sending').length} sending${transfers.some(t => t.state === 'queued') ? ` · ${transfers.filter(t => t.state === 'queued').length} waiting` : ''}` : 'Transfers'}
            <button className="ml-auto hover:underline" onClick={clearDone} style={{ color: 'var(--text-dim)' }}>Clear finished</button>
          </div>
          {transfers.map(t => (
            <div key={t.id} className="px-3 pb-2">
              <div className="flex items-center gap-2 text-[12px]">
                <span className="min-w-0 flex-1 truncate font-mono" style={{ color: t.state === 'failed' ? 'var(--crit)' : 'var(--text)' }}>{t.name}</span>
                <span className="font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>
                  {t.state === 'done' ? 'done' : t.state === 'queued' ? 'waiting' : t.state === 'sending' ? `${percent(t)}%` : t.state}
                </span>
                {(t.state === 'queued' || t.state === 'sending') && <button onClick={() => cancel(t.id)} aria-label={`Cancel ${t.name}`} style={{ color: 'var(--text-dim)' }}>×</button>}
                {(t.state === 'failed' || t.state === 'cancelled') && <button onClick={() => retry(t)} className="text-[11px] underline" style={{ color: ACCENT }}>Retry</button>}
              </div>
              {t.state === 'sending' && <p className="font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>{progressText(t, t.startedAt)}</p>}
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

      {menu && (() => {
        const r = rows.find(x => x.name === menu.name)
        if (!r) return null
        const item = 'block w-full px-3 py-1.5 text-left hover:bg-[var(--surface-hi)] focus-visible:bg-[var(--surface-hi)] focus-visible:outline-none'
        return (
          <div role="menu" aria-label={`Actions for ${r.name}`} className="fixed z-[70] w-44 overflow-hidden rounded-md border py-1 text-[12.5px] shadow-xl"
            style={{ left: menu.x, top: menu.y, borderColor: 'var(--border-strong)', background: 'var(--surface-raised, var(--surface))', color: 'var(--text-soft)' }}>
            <button role="menuitem" className={item} onClick={() => open(r)}>{r.kind === 'dir' ? 'Open folder' : canView(r) ? 'Open' : 'Download'}</button>
            {r.kind === 'file' && onEdit && <button role="menuitem" className={item} onClick={() => onEdit(joinPath(here, r.name), r.name, r.size)}>Edit</button>}
            {r.kind === 'file' && <button role="menuitem" className={item} onClick={() => window.location.assign(downloadUrl(hostId, joinPath(here, r.name)))}>Download</button>}
            <button role="menuitem" className={item} onClick={() => setRenaming({ name: r.name, text: r.name })}>Rename</button>
            <button role="menuitem" className={item} style={{ color: 'var(--crit)' }} onClick={() => void doDelete(r)}>Delete</button>
          </div>
        )
      })()}

      {tip && !menu && !dragging && (
        <div id="hpx-files-tip" role="tooltip" className="pointer-events-none fixed z-[80] max-w-[320px] rounded-md border px-2.5 py-1.5 shadow-xl"
          style={{ left: tip.x, top: tip.y, borderColor: 'var(--border-strong)', background: 'var(--surface-raised, var(--surface))' }}>
          <p className="break-all font-mono text-[12px] leading-snug" style={{ color: 'var(--text)' }}>{tip.name}</p>
          <p className="mt-0.5 text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>{tip.hint}</p>
        </div>
      )}

      {dragging && (
        // A frame, not a veil: the folder rows stay visible so a drop can aim at one.
        <div className="pointer-events-none absolute inset-0 z-10 flex items-end justify-center p-3" style={{ outline: `2px dashed ${ACCENT}`, outlineOffset: -4 }}>
          <p className="max-w-full truncate rounded px-2.5 py-1 font-mono text-[11.5px] shadow" style={{ background: ACCENT, color: 'var(--ground)' }}>
            Drop to upload to {overFolder ? joinPath(here, overFolder) : here}</p>
        </div>
      )}
    </aside>
  )
}
