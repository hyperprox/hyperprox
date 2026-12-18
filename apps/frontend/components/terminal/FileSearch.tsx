'use client'

// =============================================================================
//  HyperProx — search in the Deck's Files panel
//
//  Recursive from the folder that is open, by name (a fragment or a wildcard such as *.mkv, any case), optionally by
//  text inside files, by type, size and age. The search runs on the host (find over the panel's own connection) and
//  results arrive as they are found; Stop ends it there. Click a result to open its folder with it selected, Enter to
//  download it (or open a folder), or use its actions: open in the viewer, edit, download.
// =============================================================================

import { useEffect, useRef, useState } from 'react'
import { failureText } from '@/lib/api'
import { styles } from '@/components/visual/kit'
import { EMPTY_SEARCH, humanSize, joinPath, lineReader, searchUrl, splitName, splitRel, when, downloadUrl, type SearchEnd, type SearchForm, type SearchHit } from '@/lib/deck/files'

const ACCENT = 'var(--accent)'

const WITHIN: Array<[string, string]> = [['', 'Any time'], ['60', 'Last hour'], ['1440', 'Last day'], ['10080', 'Last week'], ['43200', 'Last 30 days'], ['525600', 'Last year']]

export function FileSearch({ hostId, root, onReveal, onView, onEdit, canView, onClose }: {
  hostId: string; root: string
  /** Open the folder a result is in, with the result selected. */
  onReveal: (path: string) => void
  onView?: (path: string, name: string, size: number) => void
  onEdit?: (path: string, name: string, size: number) => void
  canView: (name: string) => boolean
  onClose: () => void
}) {
  const [form, setForm] = useState<SearchForm>(EMPTY_SEARCH)
  const [more, setMore] = useState(false)
  const [hits, setHits] = useState<SearchHit[]>([])
  const [running, setRunning] = useState(false)
  const [end, setEnd] = useState<SearchEnd | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [took, setTook] = useState(0)
  const abort = useRef<AbortController | null>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  useEffect(() => { nameInput.current?.focus() }, [])
  useEffect(() => () => abort.current?.abort(), [])

  const set = <K extends keyof SearchForm>(k: K, v: SearchForm[K]) => setForm(f => ({ ...f, [k]: v }))

  const run = async () => {
    const url = searchUrl(hostId, root, form)
    if (typeof url !== 'string') { setProblem(url.problem); return }
    abort.current?.abort()
    const ac = new AbortController()
    abort.current = ac
    setHits([]); setEnd(null); setProblem(null); setRunning(true)
    const started = Date.now()
    // Results are gathered and drawn a few times a second, not once per line.
    let batch: SearchHit[] = []
    const flush = () => { if (batch.length) { const b = batch; batch = []; setHits(h => [...h, ...b]) } }
    const tick = setInterval(flush, 120)
    try {
      const res = await fetch(url, { signal: ac.signal })
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({}))
        setProblem(body.error ?? (res.status === 429 ? 'Too many searches in a minute. Wait a moment.' : 'The search could not start.'))
        return
      }
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      const feed = lineReader(o => {
        if (o.hit) batch.push(o.hit)
        else if (o.end) setEnd(o.end)
        else if (o.error) setProblem(o.error)
      })
      for (;;) {
        const { value, done } = await reader.read()
        if (done) { feed(dec.decode(), true); break }
        feed(dec.decode(value, { stream: true }))
      }
    } catch (e: any) {
      if (e?.name === 'AbortError') setEnd(x => x ?? { count: -1, truncated: false, timedOut: false, stopped: true, via: 'find', root })
      else setProblem(failureText(e))
    } finally {
      clearInterval(tick); flush()
      setTook(Date.now() - started)
      if (abort.current === ac) { abort.current = null; setRunning(false) }
    }
  }
  const stop = () => abort.current?.abort()

  const full = (h: SearchHit) => joinPath(root, h.path)
  const download = (h: SearchHit) => window.location.assign(downloadUrl(hostId, full(h)))
  const onKey = (e: React.KeyboardEvent, h: SearchHit) => {
    if (e.key === 'Enter') { e.preventDefault(); if (h.kind === 'dir') onReveal(full(h)); else download(h) }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const sib = (e.currentTarget as HTMLElement).closest('[data-hit]')?.[e.key === 'ArrowDown' ? 'nextElementSibling' : 'previousElementSibling'] as HTMLElement | null
      sib?.querySelector<HTMLElement>('[data-open]')?.focus()
    }
  }

  const input = 'min-w-0 rounded border bg-transparent px-1.5 py-1 font-mono text-[11.5px] outline-none focus:border-[var(--accent)]'
  const inputStyle = { borderColor: 'var(--border-strong)', color: 'var(--text)' }
  const btn = 'flex h-7 items-center justify-center rounded px-2 text-[12px] transition-colors hover:bg-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--accent)]'
  const found = hits.length

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={e => { if (e.key === 'Escape' && !running) { e.stopPropagation(); onClose() } }}>
      <form className="flex flex-shrink-0 flex-col gap-1.5 border-b px-2 py-2" style={{ borderColor: 'var(--border)' }} onSubmit={e => { e.preventDefault(); void run() }} role="search" aria-label="Search files">
        <div className="flex items-center gap-1">
          <input ref={nameInput} value={form.name} onChange={e => set('name', e.target.value)} placeholder="Name or *.mkv" aria-label="Name to search for" spellCheck={false}
            className={`${input} flex-1`} style={inputStyle} />
          {running
            ? <button type="button" className={`${styles.btn}`} onClick={stop} style={{ color: 'var(--crit)', borderColor: 'var(--crit)' }}>Stop</button>
            : <button type="submit" className={`${styles.btn} ${styles.btnPri}`}>Search</button>}
        </div>
        <label className="flex items-center gap-1.5 text-[11.5px]" style={{ color: 'var(--text-soft)' }}>
          <input type="checkbox" checked={form.withText} onChange={e => set('withText', e.target.checked)} /> Contains text
        </label>
        {form.withText && (
          <input value={form.text} onChange={e => set('text', e.target.value)} placeholder="Text inside the file (binaries skipped)" aria-label="Text the file contains" spellCheck={false}
            className={input} style={inputStyle} />
        )}
        <button type="button" className="self-start text-[11px] hover:underline" style={{ color: 'var(--text-dim)' }} onClick={() => setMore(m => !m)} aria-expanded={more}>
          {more ? 'Fewer options' : 'More options'}
        </button>
        {more && (
          <div className="grid grid-cols-2 gap-1.5 text-[11.5px]" style={{ color: 'var(--text-soft)' }}>
            <label className="flex flex-col gap-0.5">Type
              <select value={form.type} onChange={e => set('type', e.target.value as SearchForm['type'])} className={input} style={inputStyle}>
                <option value="" style={{ background: 'var(--surface)' }}>Files and folders</option>
                <option value="f" style={{ background: 'var(--surface)' }}>Files</option>
                <option value="d" style={{ background: 'var(--surface)' }}>Folders</option>
              </select>
            </label>
            <label className="flex flex-col gap-0.5">Modified
              <select value={form.within} onChange={e => set('within', e.target.value)} className={input} style={inputStyle}>
                {WITHIN.map(([v, l]) => <option key={v} value={v} style={{ background: 'var(--surface)' }}>{l}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-0.5">Larger than (MB)
              <input value={form.largerMB} onChange={e => set('largerMB', e.target.value)} inputMode="decimal" placeholder="any" className={input} style={inputStyle} />
            </label>
            <div className="flex flex-col justify-end gap-0.5">
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={form.oneFs} onChange={e => set('oneFs', e.target.checked)} /> One filesystem</label>
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={form.system} onChange={e => set('system', e.target.checked)} /> /proc, /sys, /dev</label>
            </div>
          </div>
        )}
      </form>

      <div role="status" aria-live="polite" className="flex flex-shrink-0 items-center gap-2 border-b px-2.5 py-1 font-mono text-[10.5px]" style={{ borderColor: 'var(--border)', color: 'var(--text-dimmer)' }}>
        {running && <span className="inline-block h-2 w-2 animate-pulse rounded-full" style={{ background: ACCENT }} aria-hidden />}
        <span className="min-w-0 flex-1 truncate">
          {running ? `Searching ${root} … ${found} found`
            : problem ? ''
            : end ? `${found} found${end.truncated ? ` (first ${found}; narrow the search)` : ''}${end.timedOut ? ' · time limit reached' : ''}${end.stopped ? ' · stopped' : ''} · ${(took / 1000).toFixed(1)} s${end.via === 'sftp' ? ' · no shell, searched by name' : ''}`
            : `In ${root} and below`}
        </span>
        <button className="hover:underline" onClick={onClose} style={{ color: 'var(--text-dim)' }}>Back to folder</button>
      </div>

      {problem && <p role="alert" className="m-2 rounded border px-2.5 py-2 text-[12px]" style={{ borderColor: 'color-mix(in srgb, var(--crit) 40%, transparent)', color: 'var(--text-soft)' }}>{problem}</p>}

      <div className="min-h-0 flex-1 overflow-y-auto" role="list" aria-label="Search results" aria-busy={running}>
        {!running && end && !found && !problem && <p className="px-4 py-6 text-center text-[12.5px]" style={{ color: 'var(--text-dim)' }}>Nothing found.</p>}
        {hits.map(h => {
          const { dir, name } = splitRel(h.path)
          const { head, tail } = splitName(name)
          const viewable = h.kind === 'file' && !!onView && canView(name)
          return (
            <div key={h.path} data-hit role="listitem" className="group relative">
              <button data-open onClick={() => onReveal(full(h))} onKeyDown={e => onKey(e, h)} aria-label={`${h.path}. Enter ${h.kind === 'dir' ? 'opens it' : 'downloads it'}; click shows it in its folder.`}
                className="flex w-full min-w-0 flex-col py-1 pl-3 pr-2 text-left hover:bg-hover focus-visible:bg-hover focus-visible:outline-none">
                <span className="flex min-w-0 max-w-full font-mono text-[12.5px]" style={{ color: h.kind === 'dir' ? ACCENT : 'var(--text)' }}>
                  <span className="min-w-0 truncate">{head}</span>{tail && <span className="flex-shrink-0 whitespace-pre">{tail}</span>}{h.kind === 'dir' && '/'}
                </span>
                <span className="flex min-w-0 max-w-full gap-2 font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>
                  <span className="min-w-0 truncate" dir="rtl">{`\u2066${dir || '.'}\u2069`}</span>
                  <span className="flex-shrink-0">{h.kind === 'dir' ? when(h.mtime) : `${humanSize(h.size)} · ${when(h.mtime)}`}</span>
                </span>
              </button>
              <span className="pointer-events-none absolute bottom-0.5 right-1 flex items-center rounded opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100"
                style={{ background: 'var(--surface)' }}>
                {viewable && <button className={btn} onClick={() => onView!(full(h), name, h.size)} aria-label={`Open ${name} in the viewer`} title="Open in viewer">◉</button>}
                {h.kind === 'file' && onEdit && <button className={btn} onClick={() => onEdit(full(h), name, h.size)} aria-label={`Edit ${name}`} title="Edit">✎</button>}
                {h.kind !== 'dir' && <a className={btn} href={downloadUrl(hostId, full(h))} download aria-label={`Download ${name}`} title="Download">↓</a>}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
