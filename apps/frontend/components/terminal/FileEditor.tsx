'use client'
// =============================================================================
//  The Deck's file editor: CodeMirror 6 (bundled, nothing from a CDN) in the panel on the right of the terminal.
//  Opened by hpx-edit, Files > Edit, or the Edit button in the viewer. Nothing is written until the person presses Save
//  (Ctrl/Cmd+S): the server writes a temp file beside the original and renames it, keeping mode and owner, and refuses
//  a file that changed on the server since it was opened unless the person chooses Overwrite.
// =============================================================================

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { EditorState, Compartment, type Extension } from '@codemirror/state'
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { syntaxHighlighting, HighlightStyle, StreamLanguage, bracketMatching, indentOnInput, foldGutter } from '@codemirror/language'
import { search, searchKeymap, highlightSelectionMatches } from '@codemirror/search'
import { tags as t } from '@lezer/highlight'
import { styles } from '@/components/visual/kit'
import { humanSize } from '@/lib/deck/files'
import { changedLines, diffWithContext, editLanguage, formatBadge, lineDiff, type EditLang, type EditLoaded } from '@/lib/deck/edit'

export interface EditTarget { hostId: string; path: string; name: string }

const url = (hostId: string, path: string) => `/api/terminal/sftp/${encodeURIComponent(hostId)}/edit${path ? `?path=${encodeURIComponent(path)}` : ''}`

async function languageExt(lang: EditLang): Promise<Extension | null> {
  switch (lang) {
    case 'javascript': return (await import('@codemirror/lang-javascript')).javascript()
    case 'typescript': return (await import('@codemirror/lang-javascript')).javascript({ typescript: true })
    case 'jsx': return (await import('@codemirror/lang-javascript')).javascript({ jsx: true })
    case 'tsx': return (await import('@codemirror/lang-javascript')).javascript({ jsx: true, typescript: true })
    case 'json': return (await import('@codemirror/lang-json')).json()
    case 'python': return (await import('@codemirror/lang-python')).python()
    case 'markdown': return (await import('@codemirror/lang-markdown')).markdown()
    case 'yaml': return (await import('@codemirror/lang-yaml')).yaml()
    case 'html': return (await import('@codemirror/lang-html')).html()
    case 'css': return (await import('@codemirror/lang-css')).css()
    case 'xml': return (await import('@codemirror/lang-xml')).xml()
    case 'sql': return (await import('@codemirror/lang-sql')).sql()
    case 'shell': return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/shell')).shell)
    case 'nginx': return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/nginx')).nginx)
    case 'toml': return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/toml')).toml)
    case 'dockerfile': return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/dockerfile')).dockerFile)
    case 'properties': return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/properties')).properties)
    case 'powershell': return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/powershell')).powerShell)
    default: return null
  }
}

// Colours from the app's own theme (its CSS variables), so the editor matches the rest of the Deck.
const palette = (c: Record<'kw' | 'str' | 'num' | 'com' | 'fn' | 'type' | 'prop' | 'tag' | 'op' | 'link' | 'bad', string>) => HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword], color: c.kw },
  { tag: [t.string, t.special(t.string), t.regexp], color: c.str },
  { tag: [t.number, t.bool, t.null, t.atom], color: c.num },
  { tag: [t.comment, t.lineComment, t.blockComment], color: c.com, fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: c.fn },
  { tag: [t.typeName, t.className, t.namespace], color: c.type },
  { tag: [t.propertyName, t.attributeName], color: c.prop },
  { tag: [t.tagName, t.heading], color: c.tag, fontWeight: '600' },
  { tag: [t.operator, t.punctuation, t.bracket], color: c.op },
  { tag: [t.link, t.url], color: c.link, textDecoration: 'underline' },
  { tag: t.invalid, color: c.bad },
])
// One palette for a dark theme and one for a light theme, each readable on its own background.
const HIGHLIGHT = {
  dark: palette({ kw: '#c792ea', str: '#a5e075', num: '#f78c6c', com: '#7d8ba1', fn: '#82aaff', type: '#ffcb6b', prop: '#2fd6e8', tag: '#ff7a8a', op: '#9fb0c6', link: '#2fd6e8', bad: '#ff5370' }),
  light: palette({ kw: '#7b2fb5', str: '#1f7a2e', num: '#b24a12', com: '#5b6b7e', fn: '#1c4fb8', type: '#8a5a00', prop: '#00707f', tag: '#b3203a', op: '#41536a', link: '#00707f', bad: '#c4152b' }),
}
const isDark = () => typeof document !== 'undefined' && (document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && window.matchMedia('(prefers-color-scheme: dark)').matches))
const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--text)', backgroundColor: 'var(--ground)', fontSize: '12.5px' },
  '.cm-scroller': { fontFamily: 'var(--font-mono, "IBM Plex Mono", monospace)', lineHeight: '1.55', overflow: 'auto' },
  '.cm-content': { caretColor: 'var(--accent)' },
  '.cm-gutters': { backgroundColor: 'var(--surface)', color: 'var(--text-dimmer)', border: 'none', borderRight: '1px solid var(--border-strong)' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--accent) 7%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'color-mix(in srgb, var(--accent) 12%, transparent)', color: 'var(--text-bright)' },
  '&.cm-focused': { outline: 'none' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'color-mix(in srgb, var(--accent) 28%, transparent)' },
  '.cm-cursor': { borderLeftColor: 'var(--accent)' },
  '.cm-panels': { backgroundColor: 'var(--surface)', color: 'var(--text-soft)', borderColor: 'var(--border-strong)' },
  '.cm-panels input, .cm-panels button': { fontSize: '12px', color: 'var(--text)', background: 'var(--surface-hi)', border: '1px solid var(--border-strong)', borderRadius: '4px' },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--warn) 30%, transparent)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'color-mix(in srgb, var(--accent) 40%, transparent)' },
})

type Phase = { k: 'loading' } | { k: 'error'; msg: string } | { k: 'ready' }
type Conflict = { size: number; mtime: number } | null

/** The dialog that asks before unsaved edits are thrown away (closing the panel, showing another file, a new file arriving). */
export function DiscardDialog({ name, onKeep, onDiscard }: { name: string; onKeep: () => void; onDiscard: () => void }) {
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-3" style={{ background: 'color-mix(in srgb, var(--ground) 70%, transparent)' }}>
      <div role="alertdialog" aria-label="Unsaved changes" className="w-[26rem] max-w-full rounded-lg border p-4 text-[13px] shadow-2xl" style={{ borderColor: 'var(--warn)', background: 'var(--surface)', color: 'var(--text-soft)' }}>
        <p className="font-semibold" style={{ color: 'var(--text-bright)' }}>Unsaved changes in {name}</p>
        <p className="mt-1">Closing the editor throws away what you changed. Nothing has been written to the server.</p>
        <div className="mt-3 flex gap-2">
          <button className={`${styles.btn} ${styles.btnPri}`} onClick={onKeep} autoFocus>Keep editing</button>
          <button className={`${styles.btn} ml-auto`} style={{ color: 'var(--crit)', borderColor: 'var(--crit)' }} onClick={onDiscard}>Discard changes</button>
        </div>
      </div>
    </div>
  )
}

export function FileEditor({ target, lead, onClose, onDirty }: { target: EditTarget; lead?: ReactNode; onClose: () => void; onDirty?: (dirty: boolean) => void }) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const lang = useRef(new Compartment())
  const loaded = useRef<EditLoaded | null>(null)
  const savedText = useRef('')
  const [phase, setPhase] = useState<Phase>({ k: 'loading' })
  const [info, setInfo] = useState<EditLoaded | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [conflict, setConflict] = useState<Conflict>(null)
  const [diff, setDiff] = useState<{ theirs: string } | null>(null)
  const saveRef = useRef<(overwrite?: boolean) => Promise<void>>(async () => {})
  const dirtyRef = useRef(false)
  const setDirtyBoth = useCallback((d: boolean) => { if (dirtyRef.current !== d) { dirtyRef.current = d; setDirty(d); onDirty?.(d) } }, [onDirty])

  const begin = useCallback(async (): Promise<EditLoaded | null> => {
    setPhase({ k: 'loading' })
    const r = await fetch(url(target.hostId, target.path)).then(x => x.json()).catch(() => null)
    if (!r?.success) { setPhase({ k: 'error', msg: r?.error ?? 'The file could not be opened for editing.' }); return null }
    const d: EditLoaded = r.data
    loaded.current = d; savedText.current = d.text; setInfo(d)
    return d
  }, [target.hostId, target.path])

  // Open once per file: read it, then build the editor around its text.
  useEffect(() => {
    let dead = false
    ;(async () => {
      const d = await begin()
      if (!d || dead || !host.current) return
      const ext = await languageExt(editLanguage(target.name)).catch(() => null)
      if (dead || !host.current) return
      const keys = keymap.of([
        { key: 'Mod-s', preventDefault: true, run: () => { void saveRef.current(); return true } },
        ...searchKeymap, ...historyKeymap, indentWithTab, ...defaultKeymap,
      ])
      view.current = new EditorView({
        parent: host.current,
        state: EditorState.create({
          doc: d.text,
          extensions: [
            lineNumbers(), foldGutter(), highlightActiveLineGutter(), history(), drawSelection(), indentOnInput(), bracketMatching(),
            highlightActiveLine(), highlightSelectionMatches(), search({ top: true }), syntaxHighlighting(isDark() ? HIGHLIGHT.dark : HIGHLIGHT.light), theme,
            lang.current.of(ext ?? []), keys,
            EditorView.contentAttributes.of({ 'aria-label': `Editing ${target.name}` }),
            EditorView.updateListener.of(u => { if (u.docChanged) setDirtyBoth(u.state.doc.toString() !== savedText.current) }),
          ],
        }),
      })
      setPhase({ k: 'ready' })
      view.current.focus()
    })()
    return () => { dead = true; view.current?.destroy(); view.current = null }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.hostId, target.path])

  // A tab or window closed with unsaved edits asks first.
  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => { if (dirtyRef.current) { e.preventDefault(); e.returnValue = '' } }
    window.addEventListener('beforeunload', h)
    return () => { window.removeEventListener('beforeunload', h); onDirty?.(false) }
  }, [onDirty])

  const save = useCallback(async (overwrite = false) => {
    const v = view.current, l = loaded.current
    if (!v || !l || saving) return
    const text = v.state.doc.toString()
    if (!overwrite && text === savedText.current && !dirtyRef.current) { setNote({ ok: true, text: 'No changes to save.' }); return }
    setSaving(true); setNote(null)
    try {
      const r = await fetch(url(target.hostId, ''), { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: target.path, text, encoding: l.encoding, eol: l.eol, bom: l.bom, base: l.base, overwrite, editToken: l.editToken }) }).then(x => x.json())
      if (r.code === 'changed') { setConflict(r.current ?? { size: 0, mtime: 0 }); return }
      if (r.code === 'confirm_cancelled') return
      if (!r.success) { setNote({ ok: false, text: r.error ?? 'It could not be saved.' }); return }
      loaded.current = { ...l, base: { size: r.data.size, mtime: r.data.mtime, hash: r.data.hash } }
      savedText.current = text; setConflict(null); setDiff(null); setDirtyBoth(v.state.doc.toString() !== text)
      setNote({ ok: true, text: `Saved ${target.name} (${humanSize(r.data.size)}).` })
    } catch { setNote({ ok: false, text: 'It could not be saved: the connection to HyperProx failed.' }) } finally { setSaving(false) }
  }, [saving, target.hostId, target.path, target.name, setDirtyBoth])
  saveRef.current = save

  // Reload: what is on the server now replaces the editor's text (the person chose this in the conflict dialog).
  const reload = async () => {
    const d = await begin()
    const v = view.current
    if (!d || !v) return
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: d.text } })
    savedText.current = d.text; setDirtyBoth(false); setConflict(null); setDiff(null); setPhase({ k: 'ready' })
    setNote({ ok: true, text: 'Reloaded from the server.' })
  }
  const showDiff = async () => {
    const r = await fetch(url(target.hostId, target.path)).then(x => x.json()).catch(() => null)
    if (!r?.success) return setNote({ ok: false, text: r?.error ?? 'The server\'s copy could not be read.' })
    setDiff({ theirs: r.data.text })
  }
  const shownDiff = useMemo(() => (diff && view.current ? diffWithContext(lineDiff(diff.theirs, view.current.state.doc.toString())) : []), [diff])
  const nDiff = useMemo(() => (diff && view.current ? changedLines(lineDiff(diff.theirs, view.current.state.doc.toString())) : 0), [diff])

  return (
    <div role="region" aria-label={`Editing ${target.name}`} className="flex h-full min-h-0 min-w-0 flex-1 flex-col" style={{ background: 'var(--ground)' }}>
      <div className="flex flex-shrink-0 items-center gap-2 border-b px-3 py-1.5" style={{ borderColor: 'var(--border-strong)', background: 'var(--surface)', minHeight: 37 }}>
        {lead}
        <span className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-[12.5px]" style={{ color: 'var(--text-bright)' }} title={target.path}>
          {dirty && <span role="img" aria-label="Unsaved changes" title="Unsaved changes" className="inline-block h-2 w-2 flex-shrink-0 rounded-full" style={{ background: 'var(--warn)' }} />}
          <span className="truncate">{target.name}</span>
        </span>
        {info && <span className="hidden flex-shrink-0 font-mono text-[11px] sm:inline" style={{ color: 'var(--text-dimmer)' }}>{formatBadge(info)}</span>}
        <button className={`${styles.btn} ${dirty ? styles.btnPri : ''}`} onClick={() => void save()} disabled={phase.k !== 'ready' || saving} title="Save (Ctrl/Cmd+S)">{saving ? 'Saving…' : 'Save'}</button>
        <button className={styles.btn} onClick={onClose} aria-label="Close the editor">×</button>
      </div>
      {note && <p role="status" className="flex-shrink-0 border-b px-3 py-1 text-[12px]" style={{ borderColor: 'var(--border-strong)', color: note.ok ? 'var(--ok)' : 'var(--crit)' }}>{note.text}</p>}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div ref={host} className="h-full" aria-hidden={phase.k !== 'ready'} />
        {phase.k === 'loading' && <p className="absolute inset-0 flex items-center justify-center text-[13px]" style={{ color: 'var(--text-dim)' }}>Opening {target.name}…</p>}
        {phase.k === 'error' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center text-[13px]" style={{ background: 'var(--ground)', color: 'var(--text-soft)' }}>
            <p role="alert" className="max-w-md">{phase.msg}</p>
            <button className={styles.btn} onClick={onClose}>Close</button>
          </div>
        )}
        {conflict && (
          <div className="absolute inset-0 z-10 flex items-start justify-center overflow-auto p-4" style={{ background: 'color-mix(in srgb, var(--ground) 78%, transparent)' }}>
            <div role="alertdialog" aria-label="Changed on the server" className="w-full max-w-xl rounded-lg border p-4 text-[13px] shadow-2xl" style={{ borderColor: 'var(--warn)', background: 'var(--surface)', color: 'var(--text-soft)' }}>
              <p className="text-[15px] font-semibold" style={{ color: 'var(--text-bright)' }}>Changed on the server since you opened it</p>
              <p className="mt-1">Someone or something wrote <span className="font-mono">{target.name}</span> after you opened it
                {conflict.size ? <> (now {humanSize(conflict.size)}, was {humanSize(loaded.current?.base.size ?? 0)})</> : null}. Nothing has been saved.</p>
              {diff && (
                <div className="mt-2">
                  <p className="text-[12px]" style={{ color: 'var(--text-dim)' }}>{nDiff ? `${nDiff} line${nDiff === 1 ? '' : 's'} differ. Red: on the server now. Green: in your editor.` : 'The text is the same as yours.'}</p>
                  <pre aria-label="Differences" className="mt-1 max-h-64 overflow-auto rounded border p-2 font-mono text-[12px] leading-[1.5]" style={{ borderColor: 'var(--border-strong)', background: 'var(--ground)' }}>
                    {shownDiff.map((d, i) => d.t === '…'
                      ? <div key={i} style={{ color: 'var(--text-dimmer)' }}>…</div>
                      : <div key={i} style={{ color: d.t === '+' ? 'var(--ok)' : d.t === '-' ? 'var(--crit)' : 'var(--text-dim)', background: d.t === ' ' ? undefined : `color-mix(in srgb, ${d.t === '+' ? 'var(--ok)' : 'var(--crit)'} 12%, transparent)`, whiteSpace: 'pre-wrap' }}>{d.t} {(d as { s: string }).s}</div>)}
                  </pre>
                </div>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                <button className={`${styles.btn} ${styles.btnPri}`} onClick={() => void reload()}>Reload</button>
                <button className={styles.btn} onClick={() => void showDiff()}>Show diff</button>
                <button className={`${styles.btn} ml-auto`} style={{ color: 'var(--crit)', borderColor: 'var(--crit)' }} onClick={() => void save(true)} disabled={saving}>Overwrite</button>
                <button className={styles.btn} onClick={() => { setConflict(null); setDiff(null) }}>Keep editing</button>
              </div>
              <p className="mt-2 text-[11.5px]" style={{ color: 'var(--text-dimmer)' }}>Reload discards your edits and shows the server&apos;s copy. Overwrite replaces the server&apos;s copy with yours.</p>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
