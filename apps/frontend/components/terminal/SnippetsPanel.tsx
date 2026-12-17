'use client'

// Snippets: commands you send to the open terminal. Insert puts the text at the prompt; Run also presses Enter.
// Saved per person on the server as you go. Not a place for passwords: that is what the vault is for.

import { useEffect, useMemo, useRef, useState } from 'react'
import { styles } from '@/components/visual/kit'
import { failureText } from '@/lib/api'
import { NEW_ID, filterSnippets, groupSnippets, preview, type Snippet } from '@/lib/deck/snippets'

const ACCENT = 'var(--accent)'

export function SnippetsPanel({ target, onClose }: { target: { name: string; send: (text: string, enter: boolean) => void } | null; onClose: () => void }) {
  const [list, setList] = useState<Snippet[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [edit, setEdit] = useState<Snippet | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [sentId, setSentId] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    fetch('/api/terminal/snippets').then(r => r.json()).then(r => { if (r.success) setList(r.data); else setError(r.error ?? 'Snippets could not be loaded.') }).catch(e => setError(failureText(e)))
  }, [])

  const persist = (next: Snippet[]) => {
    setList(next)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      fetch('/api/terminal/snippets', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ snippets: next }) })
        .then(r => r.json()).then(r => { if (!r.success) setNotice(`Not saved: ${r.error}`) })
        .catch(e => setNotice(`Not saved: ${failureText(e)}`))
    }, 300)
  }

  const groups = useMemo(() => groupSnippets(filterSnippets(list ?? [], q)), [list, q])
  const use = (s: Snippet, enter: boolean) => {
    if (!target) return setNotice('Open a terminal first, then send a snippet to it.')
    target.send(s.command, enter); setSentId(s.id); setTimeout(() => setSentId(null), 1200)
  }
  const save = () => {
    if (!edit) return
    const name = edit.name.trim(), command = edit.command.replace(/\r\n?/g, '\n')
    if (!name || !command.trim()) return setNotice('A snippet needs a name and a command.')
    const item = { ...edit, name, command, folder: edit.folder?.trim() || undefined }
    persist((list ?? []).some(x => x.id === item.id) ? (list ?? []).map(x => (x.id === item.id ? item : x)) : [...(list ?? []), item])
    setEdit(null); setNotice(null)
  }
  const remove = (s: Snippet) => {
    const before = list ?? []
    persist(before.filter(x => x.id !== s.id))
    setNotice(`Deleted "${s.name}".`)
    setUndo(() => () => { persist(before); setNotice(null); setUndo(null) })
  }
  const [undo, setUndo] = useState<(() => void) | null>(null)
  const field = 'w-full rounded border bg-transparent px-2 py-1.5 font-mono text-[12px] outline-none focus:border-[var(--accent)]'

  return (
    <aside aria-label="Snippets" className="flex h-full min-h-0 w-full flex-col border-l md:w-[340px]" style={{ borderColor: 'var(--border-strong)', background: 'var(--surface)' }}>
      <div className="flex flex-shrink-0 items-center gap-1 border-b px-2 py-1.5" style={{ borderColor: 'var(--border)' }}>
        <span className="font-display text-[12px] font-semibold uppercase" style={{ letterSpacing: '.14em', color: 'var(--text-muted)' }}>Snippets</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>{target ? `to ${target.name}` : 'no terminal open'}</span>
        <button onClick={onClose} aria-label="Close snippets" title="Close snippets" className="flex h-7 w-7 items-center justify-center rounded hover:bg-hover">×</button>
      </div>
      <div className="flex flex-shrink-0 items-center gap-1.5 border-b px-2 py-1.5" style={{ borderColor: 'var(--border)' }}>
        <button className={`${styles.btn} ${styles.btnPri}`} onClick={() => setEdit({ id: NEW_ID(), name: '', command: '' })}>New snippet</button>
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search" aria-label="Search snippets" spellCheck={false} className={`${field} ml-auto min-w-0 flex-1`} style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} />
      </div>
      {notice && (
        <div role="status" className="flex flex-shrink-0 items-center gap-2 border-b px-2.5 py-1.5 text-[12px]" style={{ borderColor: 'var(--border)', background: 'var(--surface-notice)', color: 'var(--text-soft)' }}>
          <span className="min-w-0 flex-1">{notice}</span>
          {undo && <button onClick={undo} className="underline" style={{ color: ACCENT }}>Undo</button>}
          <button onClick={() => { setNotice(null); setUndo(null) }} aria-label="Dismiss">×</button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {edit && (
          <form className="space-y-2 border-b p-3" style={{ borderColor: 'var(--border)' }} onSubmit={e => { e.preventDefault(); save() }}>
            <input autoFocus value={edit.name} onChange={e => setEdit({ ...edit, name: e.target.value })} placeholder="Name, such as Disk space" aria-label="Snippet name" maxLength={60} className={field} style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} />
            <textarea value={edit.command} onChange={e => setEdit({ ...edit, command: e.target.value })} placeholder="df -h" aria-label="Command" rows={4} spellCheck={false} className={field} style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}
              onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); save() } }} />
            <input value={edit.folder ?? ''} onChange={e => setEdit({ ...edit, folder: e.target.value })} placeholder="Folder (optional)" aria-label="Folder" maxLength={40} className={field} style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} />
            <p className="text-[11.5px]" style={{ color: 'var(--text-dimmer)' }}>Do not put passwords here. Ctrl+Enter saves.</p>
            <div className="flex gap-2"><button type="submit" className={`${styles.btn} ${styles.btnPri}`}>Save</button><button type="button" className={styles.btn} onClick={() => setEdit(null)}>Cancel</button></div>
          </form>
        )}
        {error && <p role="alert" className="m-3 rounded border px-3 py-2 text-[12.5px]" style={{ borderColor: 'color-mix(in srgb, var(--crit) 40%, transparent)', color: 'var(--text-soft)' }}>{error}</p>}
        {list === null && !error && <div className="space-y-1.5 px-3 py-3" role="status" aria-label="Loading snippets">{[70, 55, 62].map((w, i) => <div key={i} className="h-8 animate-pulse rounded" style={{ width: `${w}%`, background: 'var(--surface-hi)' }} />)}</div>}
        {list && !list.length && !edit && <p className="px-4 py-6 text-center text-[12.5px]" style={{ color: 'var(--text-dim)' }}>No snippets yet. Save the commands you type often, then send them with one click.</p>}
        {list && !!list.length && !groups.length && <p className="px-4 py-6 text-center text-[12.5px]" style={{ color: 'var(--text-dim)' }}>Nothing matches "{q}".</p>}
        {groups.map(g => (
          <div key={g.folder}>
            {g.folder && <div className="px-3 pb-0.5 pt-2 font-display text-[11.5px] font-semibold uppercase" style={{ letterSpacing: '.14em', color: 'var(--text-dim)' }}>{g.folder}</div>}
            {g.items.map(s => (
              <div key={s.id} className="group border-b px-3 py-2" style={{ borderColor: 'var(--border)' }}>
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-[13px]" style={{ color: 'var(--text-bright)' }}>{s.name}</span>
                  {sentId === s.id && <span className="font-mono text-[10.5px]" style={{ color: 'var(--good)' }}>sent</span>}
                </div>
                <code className="mt-0.5 block truncate font-mono text-[11.5px]" style={{ color: 'var(--text-dimmer)' }} title={s.command}>{preview(s.command)}</code>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  <button className={styles.btn} onClick={() => use(s, false)} title="Put it at the prompt without running it">Insert</button>
                  <button className={`${styles.btn} ${styles.btnPri}`} onClick={() => use(s, true)} title="Put it at the prompt and press Enter">Run</button>
                  <button className="ml-auto rounded px-2 py-1 text-[12px] hover:bg-hover" style={{ color: 'var(--text-soft)' }} onClick={() => setEdit(s)} aria-label={`Edit ${s.name}`}>Edit</button>
                  <button className="rounded px-2 py-1 text-[12px] hover:bg-hover" style={{ color: 'var(--crit)' }} onClick={() => remove(s)} aria-label={`Delete ${s.name}`}>Delete</button>
                </div>
              </div>
            ))}
          </div>
        ))}
      </div>
    </aside>
  )
}
