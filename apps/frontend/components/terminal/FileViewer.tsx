'use client'
// =============================================================================
//  Deck file viewer: photos, documents, text and code, video and audio, shown from a host's files without leaving the
//  terminal. Nothing in a file ever runs: documents are converted to plain HTML, sanitised, and shown in an iframe
//  with no scripts, no same origin and a CSP that allows only embedded (data:) images; text and code are text; the
//  server answers viewer requests with fixed types and a sandbox CSP. Every parsing library is bundled, never a CDN.
// =============================================================================

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { styles } from '@/components/visual/kit'
import 'highlight.js/styles/github-dark.css'
import { downloadUrl, humanSize, joinPath, parentOf } from '@/lib/deck/files'
import { MEDIA_TYPE, extOf, fetchWhileBusy, isEditableKind, languageOf, parsedInBrowser, viewKind, type ViewKind } from '@/lib/deck/viewer'

export interface ViewTarget {
  hostId: string
  /** Absolute path on the host; absent for a file that arrived inline (iTerm2 sequence). */
  path?: string
  name: string
  size: number
  /** Bytes already here (inline file). */
  blob?: Blob
}

const viewUrl = (hostId: string, path: string, text = false) => `/api/terminal/sftp/${encodeURIComponent(hostId)}/view?path=${encodeURIComponent(path)}${text ? '&text=1' : ''}`
const previewUrl = (hostId: string, path: string) => `/api/terminal/sftp/${encodeURIComponent(hostId)}/preview?path=${encodeURIComponent(path)}`

// What a document is allowed inside its frame: nothing from the network, no scripts, its own embedded images only.
const DOC_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:"
const docPage = (body: string, dark: boolean) => `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${DOC_CSP}"><style>
body{font:15px/1.6 system-ui,sans-serif;margin:0 auto;padding:28px 32px;max-width:860px;color:${dark ? '#dfe7ef' : '#1b2430'};background:${dark ? '#0f1722' : '#fff'};word-wrap:break-word}
img{max-width:100%;height:auto}table{border-collapse:collapse;margin:1em 0}td,th{border:1px solid #8885;padding:4px 8px}pre,code{font-family:ui-monospace,monospace;font-size:13px}
pre{background:#8881;padding:10px;overflow:auto;border-radius:4px}a{color:#2a9fb0}blockquote{border-left:3px solid #8886;margin-left:0;padding-left:12px;color:#8a95a3}
</style></head><body>${body}</body></html>`

/**
 * `docked`: shown in the Deck's file panel on the right of the terminal instead of over the whole page. Esc then belongs
 * to the terminal (it is not a way to close the panel), and `lead` (the panel's back button and history) goes first in
 * the bar.
 */
export function FileViewer({ target, viewMaxMB = 50, onClose, docked = false, lead, onEdit }: { target: ViewTarget; viewMaxMB?: number; onClose: () => void; docked?: boolean; lead?: ReactNode; onEdit?: (t: ViewTarget) => void }) {
  const [cur, setCur] = useState(target)
  useEffect(() => setCur(target), [target])
  const kind = viewKind(cur.name)
  const cap = viewMaxMB * 1024 * 1024
  const tooBig = parsedInBrowser(kind) && cur.size > cap && !cur.blob
  const dark = typeof document !== 'undefined' && (document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && window.matchMedia('(prefers-color-scheme: dark)').matches))
  const printRef = useRef<(() => void) | null>(null)
  printRef.current = null

  // Esc closes; the arrow keys move through a folder's photos (handled in the gallery).
  useEffect(() => {
    if (docked) return
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [onClose, docked])

  const download = () => {
    if (cur.blob) { const u = URL.createObjectURL(cur.blob); const a = document.createElement('a'); a.href = u; a.download = cur.name; a.click(); setTimeout(() => URL.revokeObjectURL(u), 5000) }
    else if (cur.path) window.location.href = downloadUrl(cur.hostId, cur.path)
  }

  let body: ReactNode
  if (tooBig) body = <Notice text={`${cur.name} is ${humanSize(cur.size)}, over the ${viewMaxMB} MB this host opens in the browser.`} action={<button className={`${styles.btn} ${styles.btnPri}`} onClick={download}>Download</button>} />
  else if (kind === 'image' || kind === 'photo') body = <Gallery target={cur} onPick={setCur} infoOpen={!docked} />
  else if (kind === 'video' || kind === 'audio') body = <Media target={cur} kind={kind} onDownload={download} autoPlay={!docked} />
  else if (kind === 'download') body = <Notice text={`The Deck does not show ${extOf(cur.name) ? `.${extOf(cur.name)}` : 'this kind of'} file. Download it, and your computer opens it in its own app.`} action={<button className={`${styles.btn} ${styles.btnPri}`} onClick={download}>Download</button>} />
  else body = <Document target={cur} kind={kind} dark={dark} registerPrint={f => { printRef.current = f }} onDownload={download} />

  return (
    <div role={docked ? 'region' : 'dialog'} aria-label={`Viewing ${cur.name}`} className={docked ? 'flex h-full min-h-0 min-w-0 flex-1 flex-col' : 'fixed inset-0 z-50 flex flex-col'} style={{ background: "var(--ground)" }}>
      <div className="flex flex-shrink-0 items-center gap-2 border-b px-3 py-1.5" style={{ borderColor: 'var(--border-strong)', background: 'var(--surface)', minHeight: docked ? 37 : undefined }}>
        {lead}
        <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" style={{ color: 'var(--text-bright)' }} title={cur.path ?? cur.name}>{cur.name}</span>
        <span className="hidden flex-shrink-0 font-mono text-[11px] sm:inline" style={{ color: 'var(--text-dimmer)' }}>{humanSize(cur.size)}</span>
        {onEdit && cur.path && !cur.blob && isEditableKind(kind) && !tooBig && <button className={styles.btn} onClick={() => onEdit(cur)} title="Edit this file">Edit</button>}
        <button className={styles.btn} onClick={download}>Download</button>
        {!docked && <button className={`${styles.btn} hidden sm:inline-flex`} onClick={() => (printRef.current ? printRef.current() : window.print())} disabled={kind === 'video' || kind === 'audio' || kind === 'download' || tooBig}>Print</button>}
        <button className={styles.btn} onClick={onClose} aria-label={docked ? 'Close the file panel' : 'Close the viewer'}>{docked ? '×' : 'Close'}</button>
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden">{body}</div>
    </div>
  )
}

function Notice({ text, action }: { text: string; action?: ReactNode }) {
  return <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-[13px]" style={{ color: 'var(--text-soft)' }}><p className="max-w-md">{text}</p>{action}</div>
}

// --- bytes ---------------------------------------------------------------------------------------------------------
function useBytes(t: ViewTarget, text: boolean): { buf: ArrayBuffer | null; error: string | null } {
  const [st, setSt] = useState<{ buf: ArrayBuffer | null; error: string | null }>({ buf: null, error: null })
  useEffect(() => {
    let live = true
    setSt({ buf: null, error: null })
    const p = t.blob ? t.blob.arrayBuffer() : fetch(viewUrl(t.hostId, t.path!, text)).then(async r => { if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `The file could not be read (${r.status}).`); return r.arrayBuffer() })
    p.then(buf => live && setSt({ buf, error: null }), (e: Error) => live && setSt({ buf: null, error: e.message }))
    return () => { live = false }
  }, [t.hostId, t.path, t.blob, text])
  return st
}

// --- photos ----------------------------------------------------------------------------------------------------------
interface Exif { size: number; camera?: string; lens?: string; taken?: string; width?: number; height?: number; exposure?: number; aperture?: number; iso?: number; focal?: number; gps?: { lat: number; lon: number } }

function Gallery({ target, onPick, infoOpen = true }: { target: ViewTarget; onPick: (t: ViewTarget) => void; infoOpen?: boolean }) {
  const [list, setList] = useState<{ name: string; size: number }[]>([])
  const [zoom, setZoom] = useState<'fit' | number>('fit')
  const [rot, setRot] = useState(0)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [exif, setExif] = useState<Exif | null>(null)
  const [info, setInfo] = useState(infoOpen) // in the narrow side panel the photo comes first; Info opens the details
  const [hideGps, setHideGps] = useState(() => typeof localStorage !== 'undefined' && localStorage.getItem('hpx.deck.hideGps') === '1')
  const [err, setErr] = useState<string | null>(null)
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null)
  const dir = target.path ? parentOf(target.path) : null
  const isPhoto = viewKind(target.name) === 'photo'
  const src = target.blob || isPhoto ? null : viewUrl(target.hostId, target.path!)
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  useEffect(() => { if (!target.blob) return; const u = URL.createObjectURL(target.blob); setBlobUrl(u); return () => URL.revokeObjectURL(u) }, [target.blob])
  // A converted photo is fetched here, not by <img>: the server converts two at a time and says 429 when busy, so this
  // waits and tries again while a placeholder shows.
  const [photoUrl, setPhotoUrl] = useState<string | null>(null)
  useEffect(() => {
    setPhotoUrl(null)
    if (target.blob || !isPhoto || !target.path) return
    const ac = new AbortController()
    let u: string | null = null
    fetchWhileBusy(previewUrl(target.hostId, target.path), { signal: ac.signal }).then(async r => {
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? 'This photo could not be converted for the browser. Download it to open it in your photo app.')
      u = URL.createObjectURL(await r.blob()); setPhotoUrl(u)
    }).catch(e => { if (!ac.signal.aborted) setErr(String(e?.message ?? e)) })
    return () => { ac.abort(); if (u) URL.revokeObjectURL(u) }
  }, [target.blob, isPhoto, target.hostId, target.path])

  useEffect(() => {
    if (!dir) return
    let live = true
    fetch(`/api/terminal/sftp/${encodeURIComponent(target.hostId)}/list?path=${encodeURIComponent(dir)}`).then(r => r.json()).then(r => {
      if (live && r.success) setList(r.data.entries.filter((e: any) => e.kind === 'file' && ['image', 'photo'].includes(viewKind(e.name))).map((e: any) => ({ name: e.name, size: e.size })))
    }).catch(() => {})
    return () => { live = false }
  }, [dir, target.hostId])
  useEffect(() => {
    setZoom('fit'); setRot(0); setPan({ x: 0, y: 0 }); setExif(null); setErr(null)
    if (!target.path || /\.svg$/i.test(target.name)) return
    let live = true
    fetch(`/api/terminal/sftp/${encodeURIComponent(target.hostId)}/exif?path=${encodeURIComponent(target.path)}`).then(r => r.json()).then(r => { if (live && r.success) setExif(r.data) }).catch(() => {})
    return () => { live = false }
  }, [target.hostId, target.path, target.name])

  const idx = list.findIndex(f => f.name === target.name)
  const go = useCallback((d: number) => {
    if (!dir || idx < 0 || !list.length) return
    const n = list[(idx + d + list.length) % list.length]
    onPick({ hostId: target.hostId, path: joinPath(dir, n.name), name: n.name, size: n.size })
  }, [dir, idx, list, onPick, target.hostId])
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'ArrowRight') go(1); else if (e.key === 'ArrowLeft') go(-1) }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [go])

  const scale = zoom === 'fit' ? 1 : zoom
  const imgStyle: React.CSSProperties = zoom === 'fit'
    ? { maxWidth: '100%', maxHeight: '100%', transform: `rotate(${rot}deg)` }
    : { maxWidth: 'none', transform: `translate(${pan.x}px, ${pan.y}px) rotate(${rot}deg) scale(${scale})`, cursor: 'grab' }
  const toggleGps = () => { const v = !hideGps; setHideGps(v); localStorage.setItem('hpx.deck.hideGps', v ? '1' : '0') }
  // A HEIC/RAW thumbnail is the small one in the file's EXIF, never a full conversion; without one, a placeholder.
  const thumbUrl = (n: string) => (viewKind(n) === 'photo' ? `${previewUrl(target.hostId, joinPath(dir!, n))}&thumb=1` : viewUrl(target.hostId, joinPath(dir!, n)))

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1" style={{ borderColor: 'var(--border)' }} role="toolbar" aria-label="Photo">
        <button className={styles.btn} onClick={() => go(-1)} disabled={list.length < 2} aria-label="Previous photo">‹</button>
        <span className="px-1 font-mono text-[11px]" style={{ color: 'var(--text-dim)' }}>{idx >= 0 ? `${idx + 1} / ${list.length}` : ''}</span>
        <button className={styles.btn} onClick={() => go(1)} disabled={list.length < 2} aria-label="Next photo">›</button>
        <span className="mx-1 h-4 w-px" style={{ background: 'var(--border)' }} />
        <button className={styles.btn} onClick={() => setZoom(z => Math.max(0.1, (z === 'fit' ? 1 : z) / 1.25))} aria-label="Zoom out">−</button>
        <button className={styles.btn} onClick={() => setZoom(z => Math.min(8, (z === 'fit' ? 1 : z) * 1.25))} aria-label="Zoom in">+</button>
        <button className={styles.btn} onClick={() => { setZoom('fit'); setPan({ x: 0, y: 0 }) }} aria-pressed={zoom === 'fit'}>Fit</button>
        <button className={styles.btn} onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }) }} aria-pressed={zoom === 1}>100%</button>
        <button className={styles.btn} onClick={() => setRot(r => (r + 90) % 360)} aria-label="Rotate">⟳</button>
        <button className={`${styles.btn} ml-auto`} onClick={() => setInfo(v => !v)} aria-pressed={info}>Info</button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden" style={{ background: '#0a0d12' }}
          onWheel={e => { if (e.ctrlKey || zoom !== 'fit') { e.preventDefault(); setZoom(z => Math.min(8, Math.max(0.1, (z === 'fit' ? 1 : z) * (e.deltaY < 0 ? 1.1 : 0.9)))) } }}
          onPointerDown={e => { if (zoom !== 'fit') { drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y }; (e.target as HTMLElement).setPointerCapture?.(e.pointerId) } }}
          onPointerMove={e => { const d = drag.current; if (d) setPan({ x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y }) }}
          onPointerUp={() => { drag.current = null }}>
          {err ? <Notice text={err} /> : isPhoto && !target.blob && !photoUrl ? <Notice text="Converting the photo…" /> : (
            // eslint-disable-next-line @next/next/no-img-element -- bytes from the host, shown as an image only (an SVG in <img> cannot run script)
            <img key={src ?? photoUrl ?? blobUrl ?? ''} src={src ?? photoUrl ?? blobUrl ?? undefined} alt={target.name} draggable={false} style={imgStyle} className="select-none object-contain transition-transform"
              onError={() => setErr(isPhoto ? 'This photo could not be converted for the browser. Download it to open it in your photo app.' : 'The browser could not show this picture. Download it to open it in your own app.')} />
          )}
        </div>
        {info && (
          <aside aria-label="Photo details" className="flex-shrink-0 overflow-y-auto border-t p-3 text-[12px] md:w-64 md:border-l md:border-t-0" style={{ borderColor: 'var(--border)', color: 'var(--text-soft)' }}>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <Row k="File" v={target.name} />
              <Row k="Size" v={humanSize(target.size)} />
              {exif?.width && exif.height ? <Row k="Pixels" v={`${exif.width} × ${exif.height}`} /> : null}
              {exif?.camera && <Row k="Camera" v={exif.camera} />}
              {exif?.lens && <Row k="Lens" v={exif.lens} />}
              {exif?.taken && <Row k="Taken" v={new Date(exif.taken).toLocaleString()} />}
              {exif && (exif.exposure || exif.aperture || exif.iso) ? <Row k="Exposure" v={[exif.exposure ? (exif.exposure < 1 ? `1/${Math.round(1 / exif.exposure)} s` : `${exif.exposure} s`) : '', exif.aperture ? `f/${exif.aperture}` : '', exif.iso ? `ISO ${exif.iso}` : '', exif.focal ? `${exif.focal} mm` : ''].filter(Boolean).join(' · ')} /> : null}
              {exif?.gps && <Row k="Location" v={hideGps ? 'hidden' : `${exif.gps.lat}, ${exif.gps.lon}`} />}
            </dl>
            {exif?.gps && <button className={`${styles.btn} mt-2`} onClick={toggleGps} aria-pressed={hideGps}>{hideGps ? 'Show location' : 'Hide location'}</button>}
            {isPhoto && <p className="mt-2 text-[11px]" style={{ color: 'var(--text-dimmer)' }}>A preview converted on the server. Download for the original.</p>}
          </aside>
        )}
      </div>
      {list.length > 1 && dir && (
        <div className="flex flex-shrink-0 gap-1.5 overflow-x-auto border-t p-1.5" style={{ borderColor: 'var(--border)' }} aria-label="Photos in this folder">
          {list.map(f => (
            <button key={f.name} onClick={() => onPick({ hostId: target.hostId, path: joinPath(dir, f.name), name: f.name, size: f.size })} title={f.name}
              className="h-14 w-20 flex-shrink-0 overflow-hidden rounded border" style={{ borderColor: f.name === target.name ? 'var(--accent)' : 'var(--border)', borderWidth: f.name === target.name ? 2 : 1 }}>
              <Thumb src={thumbUrl(f.name)} />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
function Thumb({ src }: { src: string }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [src])
  if (failed) return <span className="flex h-full w-full items-center justify-center text-lg" style={{ color: 'var(--text-dimmer)' }} aria-hidden>🖼</span>
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="" loading="lazy" className="h-full w-full object-cover" onError={() => setFailed(true)} />
}
const Row = ({ k, v }: { k: string; v: string }) => <><dt style={{ color: 'var(--text-dimmer)' }}>{k}</dt><dd className="min-w-0 break-words font-mono text-[11.5px]">{v}</dd></>

// --- video and audio -------------------------------------------------------------------------------------------------
function Media({ target, kind, onDownload, autoPlay = true }: { target: ViewTarget; kind: 'video' | 'audio'; onDownload: () => void; autoPlay?: boolean }) {
  const [bad, setBad] = useState(false)
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  useEffect(() => { if (!target.blob) return; const u = URL.createObjectURL(target.blob); setBlobUrl(u); return () => URL.revokeObjectURL(u) }, [target.blob])
  const type = MEDIA_TYPE[extOf(target.name)] ?? ''
  const can = useMemo(() => (typeof document === 'undefined' ? true : !!document.createElement(kind).canPlayType(type)), [kind, type])
  const src = blobUrl ?? (target.path ? viewUrl(target.hostId, target.path) : undefined)
  if (!can || bad) return <Notice text="This browser cannot play this file (its codec or container). Download it, and your computer plays it in its own player." action={<button className={`${styles.btn} ${styles.btnPri}`} onClick={onDownload}>Download</button>} />
  return (
    <div className="flex h-full items-center justify-center p-3" style={{ background: '#05070a' }}>
      {kind === 'video'
        ? <video controls autoPlay={autoPlay} playsInline preload="metadata" src={src} onError={() => setBad(true)} className="max-h-full max-w-full" aria-label={target.name} />
        : <audio controls autoPlay={autoPlay} preload="metadata" src={src} onError={() => setBad(true)} className="w-full max-w-xl" aria-label={target.name} />}
    </div>
  )
}

// --- documents, text and code ---------------------------------------------------------------------------------------
function Document({ target, kind, dark, registerPrint, onDownload }: { target: ViewTarget; kind: ViewKind; dark: boolean; registerPrint: (f: () => void) => void; onDownload: () => void }) {
  const textual = kind === 'markdown' || kind === 'json' || kind === 'yaml' || kind === 'code' || kind === 'text' || extOf(target.name) === 'csv' || extOf(target.name) === 'tsv'
  const { buf, error } = useBytes(target, textual)
  if (error) return <Notice text={error} action={<button className={styles.btn} onClick={onDownload}>Download</button>} />
  if (!buf) return <Notice text="Opening…" />
  if (kind === 'pdf') return <Pdf buf={buf} registerPrint={registerPrint} />
  if (kind === 'docx') return <Converted buf={buf} how="docx" dark={dark} registerPrint={registerPrint} onDownload={onDownload} />
  if (kind === 'markdown') return <Converted buf={buf} how="markdown" dark={dark} registerPrint={registerPrint} onDownload={onDownload} />
  if (kind === 'sheet') return <Sheet buf={buf} name={target.name} onDownload={onDownload} />
  return <Code buf={buf} name={target.name} kind={kind} registerPrint={registerPrint} />
}

function printFrame(build: (doc: globalThis.Document) => void) {
  const f = document.createElement('iframe')
  f.setAttribute('sandbox', 'allow-modals allow-same-origin')
  f.style.cssText = 'position:fixed;width:0;height:0;border:0;left:-9999px'
  document.body.appendChild(f)
  const d = f.contentDocument!
  d.open(); d.write(`<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${DOC_CSP.replace('img-src data:', 'img-src data: blob:')}"></head><body></body></html>`); d.close()
  build(d)
  setTimeout(() => { f.contentWindow?.print(); setTimeout(() => f.remove(), 60_000) }, 300)
}

function Converted({ buf, how, dark, registerPrint, onDownload }: { buf: ArrayBuffer; how: 'docx' | 'markdown'; dark: boolean; registerPrint: (f: () => void) => void; onDownload: () => void }) {
  const [html, setHtml] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    ;(async () => {
      const { default: DOMPurify } = await import('dompurify')
      let raw: string
      if (how === 'docx') {
        const mammoth = (await import('mammoth')).default ?? (await import('mammoth'))
        // Word's own pictures come along as data: URLs; nothing is fetched from anywhere.
        raw = (await mammoth.convertToHtml({ arrayBuffer: buf })).value
      } else {
        const { marked } = await import('marked')
        raw = await marked.parse(new TextDecoder().decode(buf), { async: true, gfm: true })
      }
      // Sanitised, and images limited to data: so a document cannot make the browser reach out (no tracking pixels).
      const clean = DOMPurify.sanitize(raw, { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'object', 'embed', 'link', 'meta', 'base'], ALLOWED_URI_REGEXP: /^(?:data:image\/(?:png|jpe?g|gif|webp|bmp);|https?:|mailto:|#)/i })
      // An inert document (DOMParser loads nothing), so a remote image is never requested, even while being removed.
      const doc = new DOMParser().parseFromString(clean, 'text/html')
      doc.querySelectorAll('img').forEach(i => { if (!/^data:image\//i.test(i.getAttribute('src') ?? '')) i.replaceWith(doc.createTextNode(`[image not loaded: ${i.getAttribute('alt') || 'remote'}]`)) })
      if (live) setHtml(doc.body.innerHTML)
    })().catch(e => live && setErr(`This document could not be read here (${String(e?.message ?? e).slice(0, 120)}). Download it to open it in its own app.`))
    return () => { live = false }
  }, [buf, how])
  useEffect(() => { if (html !== null) registerPrint(() => printFrame(d => { d.body.innerHTML = html })) })
  if (err) return <Notice text={err} action={<button className={styles.btn} onClick={onDownload}>Download</button>} />
  if (html === null) return <Notice text="Converting…" />
  // No allow-scripts and no allow-same-origin: whatever survived sanitising still cannot run or reach this page.
  return <iframe title="Document" sandbox="" srcDoc={docPage(html, dark)} className="h-full w-full border-0" referrerPolicy="no-referrer" />
}

function Sheet({ buf, name, onDownload }: { buf: ArrayBuffer; name: string; onDownload: () => void }) {
  const [book, setBook] = useState<{ names: string[]; rows: (sheet: string) => unknown[][] } | null>(null)
  const [tab, setTab] = useState(0)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    import('xlsx').then(XLSX => {
      const ext = extOf(name)
      const wb = ext === 'csv' || ext === 'tsv'
        ? XLSX.read(new TextDecoder().decode(buf), { type: 'string', FS: ext === 'tsv' ? '\t' : undefined, raw: true })
        : XLSX.read(new Uint8Array(buf), { type: 'array', cellFormula: false, cellHTML: false, bookVBA: false })
      if (live) setBook({ names: wb.SheetNames, rows: s => XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[s], { header: 1, raw: false, defval: '' }) })
    }).catch(e => live && setErr(`This spreadsheet could not be read here (${String(e?.message ?? e).slice(0, 120)}).`))
    return () => { live = false }
  }, [buf, name])
  const rows = useMemo(() => (book ? book.rows(book.names[tab]) : []), [book, tab])
  if (err) return <Notice text={err} action={<button className={styles.btn} onClick={onDownload}>Download</button>} />
  if (!book) return <Notice text="Reading…" />
  const shown = rows.slice(0, 5000)
  const cols = shown.reduce((n, r) => Math.max(n, r.length), 0)
  const colName = (i: number) => { let s = ''; for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s }
  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="border-collapse font-mono text-[12px]" style={{ color: 'var(--text)' }}>
          <thead className="sticky top-0" style={{ background: 'var(--surface-hi)' }}>
            <tr><th className="border px-2 py-1" style={{ borderColor: 'var(--border)' }} />{Array.from({ length: cols }, (_, i) => <th key={i} className="border px-2 py-1 font-normal" style={{ borderColor: 'var(--border)', color: 'var(--text-dim)' }}>{colName(i)}</th>)}</tr>
          </thead>
          <tbody>{shown.map((r, i) => (
            <tr key={i}><td className="border px-2 py-0.5 text-right" style={{ borderColor: 'var(--border)', color: 'var(--text-dimmer)', background: 'var(--surface)' }}>{i + 1}</td>
              {Array.from({ length: cols }, (_, j) => <td key={j} className="max-w-[24rem] truncate whitespace-pre border px-2 py-0.5" style={{ borderColor: 'var(--border)' }}>{String(r[j] ?? '')}</td>)}</tr>
          ))}</tbody>
        </table>
        {rows.length > shown.length && <p className="p-2 text-[12px]" style={{ color: 'var(--text-dimmer)' }}>Showing the first 5,000 of {rows.length.toLocaleString()} rows. Download for the rest.</p>}
      </div>
      {book.names.length > 1 && (
        <div role="tablist" aria-label="Sheets" className="flex flex-shrink-0 gap-1 overflow-x-auto border-t px-2 py-1" style={{ borderColor: 'var(--border)' }}>
          {book.names.map((n, i) => <button key={n} role="tab" aria-selected={i === tab} onClick={() => setTab(i)} className={styles.btn} style={i === tab ? { color: 'var(--accent)', borderColor: 'var(--accent)' } : undefined}>{n}</button>)}
        </div>
      )}
    </div>
  )
}

const HIGHLIGHT_MAX = 1024 * 1024

function Code({ buf, name, kind, registerPrint }: { buf: ArrayBuffer; name: string; kind: ViewKind; registerPrint: (f: () => void) => void }) {
  const [wrap, setWrap] = useState(false)
  const [pretty, setPretty] = useState(kind === 'json')
  const raw = useMemo(() => new TextDecoder().decode(buf), [buf])
  const text = useMemo(() => {
    if (kind === 'json' && pretty) { try { return JSON.stringify(JSON.parse(raw), null, 2) } catch { return raw } }
    return raw
  }, [raw, kind, pretty])
  const [html, setHtml] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setHtml(null)
    if (text.length > HIGHLIGHT_MAX || kind === 'text') return
    import('highlight.js/lib/common').then(({ default: hljs }) => {
      const lang = kind === 'json' ? 'json' : kind === 'yaml' ? 'yaml' : languageOf(name)
      // highlight.js escapes the text it is given: the result is spans around escaped text, nothing else.
      const out = hljs.getLanguage(lang) ? hljs.highlight(text, { language: lang, ignoreIllegals: true }).value : null
      if (live) setHtml(out)
    }).catch(() => {})
    return () => { live = false }
  }, [text, kind, name])
  useEffect(() => { registerPrint(() => printFrame(d => { const pre = d.createElement('pre'); pre.style.cssText = 'white-space:pre-wrap;font:11px monospace'; pre.textContent = text; d.body.appendChild(pre) })) })
  const lines = useMemo(() => text.split('\n').length, [text])
  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-shrink-0 items-center gap-1 border-b px-2 py-1 text-[11.5px]" style={{ borderColor: 'var(--border)', color: 'var(--text-dim)' }}>
        <span className="font-mono">{lines.toLocaleString()} lines{kind !== 'text' ? ` · ${kind === 'json' ? 'JSON' : kind === 'yaml' ? 'YAML' : languageOf(name)}` : ''}</span>
        {kind === 'json' && <button className={`${styles.btn} ml-2`} onClick={() => setPretty(v => !v)} aria-pressed={pretty}>Pretty</button>}
        <button className={`${styles.btn} ml-auto`} onClick={() => setWrap(v => !v)} aria-pressed={wrap}>Wrap</button>
      </div>
      <div className="hpx-code min-h-0 flex-1 overflow-auto" style={{ background: 'var(--term-bg, #0b1118)' }}>
        <div className="flex min-w-fit font-mono text-[12.5px] leading-[1.55]">
          <pre aria-hidden className="sticky left-0 select-none border-r px-2 py-2 text-right" style={{ color: '#5b6b7c', borderColor: '#1d2a38', background: 'var(--term-bg, #0b1118)' }}>{Array.from({ length: lines }, (_, i) => i + 1).join('\n')}</pre>
          {html !== null
            ? <pre className={`hljs flex-1 px-3 py-2 ${wrap ? 'whitespace-pre-wrap break-all' : ''}`} style={{ color: '#d6e2ee', background: 'transparent' }} dangerouslySetInnerHTML={{ __html: html }} />
            : <pre className={`flex-1 px-3 py-2 ${wrap ? 'whitespace-pre-wrap break-all' : ''}`} style={{ color: '#d6e2ee' }}>{text}</pre>}
        </div>
      </div>
    </div>
  )
}

// --- PDF (pdf.js, no scripting, no eval) ----------------------------------------------------------------------------
function Pdf({ buf, registerPrint }: { buf: ArrayBuffer; registerPrint: (f: () => void) => void }) {
  const [doc, setDoc] = useState<any>(null)
  const [err, setErr] = useState<string | null>(null)
  const [scale, setScale] = useState(1.25)
  const [page, setPage] = useState(1)
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<number[] | null>(null)
  const pages = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let live = true, d: any
    ;(async () => {
      const pdfjs = await import('pdfjs-dist')
      pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString()
      d = await pdfjs.getDocument({ data: new Uint8Array(buf.slice(0)), isEvalSupported: false, enableXfa: false, disableAutoFetch: true }).promise
      if (live) setDoc(d)
    })().catch(e => live && setErr(`This PDF could not be read here (${String(e?.message ?? e).slice(0, 120)}). Download it to open it in your PDF app.`))
    return () => { live = false; d?.destroy?.() }
  }, [buf])
  useEffect(() => {
    registerPrint(() => {
      const u = URL.createObjectURL(new Blob([buf], { type: 'application/pdf' }))
      const f = document.createElement('iframe'); f.style.cssText = 'position:fixed;width:0;height:0;border:0;left:-9999px'; f.src = u
      f.onload = () => setTimeout(() => f.contentWindow?.print(), 200)
      document.body.appendChild(f); setTimeout(() => { f.remove(); URL.revokeObjectURL(u) }, 120_000)
    })
  })
  const search = async () => {
    if (!doc || !q.trim()) return setHits(null)
    const found: number[] = []
    for (let i = 1; i <= doc.numPages; i++) {
      const tc = await (await doc.getPage(i)).getTextContent()
      if (tc.items.map((it: any) => it.str).join(' ').toLowerCase().includes(q.trim().toLowerCase())) found.push(i)
    }
    setHits(found)
    if (found.length) goTo(found[0])
  }
  const goTo = (n: number) => { setPage(n); pages.current?.querySelector(`[data-page="${n}"]`)?.scrollIntoView({ block: 'start' }) }
  if (err) return <Notice text={err} />
  if (!doc) return <Notice text="Opening the PDF…" />
  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1 text-[11.5px]" style={{ borderColor: 'var(--border)', color: 'var(--text-dim)' }} role="toolbar" aria-label="PDF">
        <span className="font-mono">Page {page} of {doc.numPages}</span>
        <button className={`${styles.btn} ml-2`} onClick={() => setScale(s => Math.max(0.5, s / 1.2))} aria-label="Zoom out">−</button>
        <span className="w-10 text-center font-mono">{Math.round(scale * 80)}%</span>
        <button className={styles.btn} onClick={() => setScale(s => Math.min(4, s * 1.2))} aria-label="Zoom in">+</button>
        <form className="ml-auto flex items-center gap-1" onSubmit={e => { e.preventDefault(); void search() }}>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Find in PDF" aria-label="Find in PDF" className="w-32 rounded border bg-transparent px-2 py-0.5 text-[12px] outline-none sm:w-44" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} />
          {hits && <span className="font-mono">{hits.length ? `on page${hits.length > 1 ? 's' : ''} ${hits.slice(0, 6).join(', ')}${hits.length > 6 ? '…' : ''}` : 'not found'}</span>}
        </form>
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="hidden w-28 flex-shrink-0 overflow-y-auto border-r p-2 md:block" style={{ borderColor: 'var(--border)' }} aria-label="Pages">
          {Array.from({ length: doc.numPages }, (_, i) => (
            <button key={i} onClick={() => goTo(i + 1)} className="mb-2 block w-full rounded border p-0.5" style={{ borderColor: page === i + 1 ? 'var(--accent)' : 'var(--border)', outline: hits?.includes(i + 1) ? '2px solid var(--warn)' : 'none' }}>
              <PdfPage doc={doc} n={i + 1} scale={0.18} />
              <span className="font-mono text-[10px]" style={{ color: 'var(--text-dim)' }}>{i + 1}</span>
            </button>
          ))}
        </div>
        <div ref={pages} className="min-h-0 flex-1 overflow-auto p-3" style={{ background: '#525659' }}
          onScroll={e => { const el = e.currentTarget; const kids = [...el.querySelectorAll<HTMLElement>('[data-page]')]; const top = el.scrollTop + 40; const cur = kids.filter(k => k.offsetTop <= top).pop(); if (cur) setPage(Number(cur.dataset.page)) }}>
          {Array.from({ length: doc.numPages }, (_, i) => <div key={i} data-page={i + 1} className="mx-auto mb-3 w-fit shadow-lg"><PdfPage doc={doc} n={i + 1} scale={scale} lazy /></div>)}
        </div>
      </div>
    </div>
  )
}

function PdfPage({ doc, n, scale, lazy = false }: { doc: any; n: number; scale: number; lazy?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const [seen, setSeen] = useState(!lazy)
  useEffect(() => {
    if (!lazy || seen || !ref.current) return
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { setSeen(true); io.disconnect() } }, { rootMargin: '600px' })
    io.observe(ref.current)
    return () => io.disconnect()
  }, [lazy, seen])
  useEffect(() => {
    let live = true, task: any
    doc.getPage(n).then((p: any) => {
      const vp = p.getViewport({ scale })
      if (!live) return
      setSize({ w: vp.width, h: vp.height })
      if (!seen || !ref.current) return
      const c = ref.current, dpr = window.devicePixelRatio || 1
      c.width = Math.floor(vp.width * dpr); c.height = Math.floor(vp.height * dpr)
      task = p.render({ canvasContext: c.getContext('2d')!, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined })
      task.promise.catch(() => {})
    })
    return () => { live = false; task?.cancel?.() }
  }, [doc, n, scale, seen])
  return <canvas ref={ref} style={{ width: size?.w ?? 120, height: size?.h ?? 160, background: '#fff', display: 'block' }} aria-label={`Page ${n}`} />
}
