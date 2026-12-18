'use client'
// The frame around a remote screen in the Deck's Desktop panel, shared by the MeshCentral desktop and the Proxmox
// console: the panel header, full screen (Fullscreen API on this frame, not the page), the auto-hiding full-screen
// toolbar, Keyboard Lock while in control, and the pop-out window.
//
// The view owns the session (socket, control mode) and hands this frame one DOM element, the screen. The frame only
// moves that element between the panel, full screen and the pop-out window, so none of them reconnects: the pop-out is
// a React portal into a same-origin window, and the socket stays in this page.

import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  VIEWER_UI, canLockKeyboard, escAction, escHold, isFullscreenShortcut, popoutSize, revealsToolbar, toolbarPinned,
  viewerUi, wantKeyboardLock, type Scale,
} from '@/lib/deck/fullscreen'

export type FrameState = 'opening' | 'ready' | 'closed' | 'error'

const btn = 'rounded border px-2 py-1 text-[12px] disabled:opacity-40'
const btnStyle = { borderColor: 'var(--border-strong)', color: 'var(--text-soft)' }
const iconBtn = 'flex h-[26px] w-[26px] flex-shrink-0 items-center justify-center rounded border'

const FullIcon = () => <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" /></svg>
const PopIcon = () => <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round"><path d="M9 2h5v5M14 2L7.5 8.5M12 9.5V14H2V4h4.5" /></svg>

export interface RemoteFrameProps {
  name: string
  /** Shown before the state in the status line, e.g. "Proxmox console". */
  label?: string
  /** Shown after the state while connected, e.g. the screen size. */
  extra?: string | null
  state: FrameState
  live: boolean
  canControl: boolean
  /** The element the view draws into. It is moved, never re-created. */
  screen: HTMLElement | null
  /** What shows over the screen until it is ready. */
  waiting: string
  detail: string | null
  confirmText: React.ReactNode
  onMode: (m: 'view' | 'control') => void
  /** Null: this kind of session cannot send it; `cadNote` says why. */
  onCtrlAltDel: (() => void) | null
  cadNote?: string
  onType: (text: string) => void
  /** The machine's clipboard, when the session reports it. */
  remoteClip?: string | null
  /** After the screen moved, resized or changed scale. */
  onLayout: (scale: Scale) => void
  switcher?: React.ReactNode
  onClose: () => void
}

export function RemoteFrame(p: RemoteFrameProps) {
  const [ui, dispatch] = useReducer(viewerUi, VIEWER_UI)
  const [popup, setPopup] = useState<Window | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [clip, setClip] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [slot, setSlot] = useState<HTMLDivElement | null>(null)
  const [locked, setLocked] = useState(false)
  const [narrow, setNarrow] = useState(false)
  const frame = useRef<HTMLDivElement | null>(null)
  const hover = useRef(false)
  const hideT = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Refs for the listeners, which are added once per window.
  const latest = useRef({ ui, locked, clip, confirm, onLayout: p.onLayout })
  latest.current = { ui, locked, clip, confirm, onLayout: p.onLayout }

  useEffect(() => {
    const m = window.matchMedia('(max-width: 639px), (pointer: coarse)')
    const f = () => setNarrow(m.matches); f(); m.addEventListener('change', f); return () => m.removeEventListener('change', f)
  }, [])

  // The screen element goes wherever the slot is now: the panel, or the pop-out window.
  useLayoutEffect(() => {
    if (slot && p.screen && p.screen.parentNode !== slot) slot.appendChild(p.screen)
    if (slot) latest.current.onLayout(latest.current.ui.scale)
  }, [slot, p.screen])
  useEffect(() => { latest.current.onLayout(ui.scale) }, [ui.scale, ui.full])
  useEffect(() => {
    if (!slot) return
    const W = (slot.ownerDocument.defaultView ?? window) as typeof window
    if (!W.ResizeObserver) return
    const ro = new W.ResizeObserver(() => latest.current.onLayout(latest.current.ui.scale))
    ro.observe(slot)
    return () => ro.disconnect()
  }, [slot])

  const frameDoc = () => frame.current?.ownerDocument ?? document

  const peek = useCallback((ms = 2500) => {
    dispatch({ t: 'toolbar', show: true })
    if (hideT.current) clearTimeout(hideT.current)
    hideT.current = setTimeout(() => {
      const l = latest.current
      if (!hover.current && !l.clip && !l.confirm) dispatch({ t: 'toolbar', show: false })
    }, ms)
  }, [])
  useEffect(() => { if (ui.full) peek(2500) }, [ui.full, peek])
  useEffect(() => () => { if (hideT.current) clearTimeout(hideT.current) }, [])

  const enterFull = useCallback(() => {
    const el = frame.current
    if (!el) return
    const d = el.ownerDocument
    if (typeof el.requestFullscreen === 'function' && d.fullscreenEnabled !== false) {
      el.requestFullscreen({ navigationUI: 'hide' }).then(() => dispatch({ t: 'enterFull', native: true }), () => dispatch({ t: 'enterFull', native: false }))
    } else dispatch({ t: 'enterFull', native: false })
  }, [])
  const exitFull = useCallback(() => {
    const d = frameDoc()
    if (latest.current.ui.full === 'native' && d.fullscreenElement) void d.exitFullscreen().catch(() => dispatch({ t: 'exitFull' }))
    else dispatch({ t: 'exitFull' })
  }, [])
  const toggleFull = useCallback(() => { if (latest.current.ui.full) exitFull(); else enterFull() }, [enterFull, exitFull])

  // The browser's own full-screen changes (Esc, F11, the browser's exit button), in whichever window holds the frame.
  useEffect(() => {
    const d = frameDoc()
    const on = () => dispatch({ t: 'fullChanged', isFull: !!frame.current && d.fullscreenElement === frame.current })
    d.addEventListener('fullscreenchange', on)
    return () => d.removeEventListener('fullscreenchange', on)
  }, [popup])

  // Ctrl+Alt+Enter, and Esc: held to exit while the keyboard is locked, or exit at once in the window-covering fallback.
  useEffect(() => {
    const win = (frameDoc().defaultView ?? window) as Window
    const hold = escHold(() => exitFull())
    const down = (e: KeyboardEvent) => {
      if (isFullscreenShortcut(e)) { e.preventDefault(); e.stopPropagation(); toggleFull(); return }
      if (e.key !== 'Escape') return
      const l = latest.current
      if (l.clip || l.confirm) { if (l.ui.full === 'css' || !l.locked) { e.preventDefault(); e.stopPropagation(); setClip(false); setConfirm(false) } return }
      const a = escAction(l.ui, l.locked)
      if (a === 'exit') { e.preventDefault(); e.stopPropagation(); exitFull() } else if (a === 'hold') hold.down(e.repeat)
    }
    const up = (e: KeyboardEvent) => { if (e.key === 'Escape') hold.up() }
    win.addEventListener('keydown', down, true); win.addEventListener('keyup', up, true)
    return () => { hold.up(); win.removeEventListener('keydown', down, true); win.removeEventListener('keyup', up, true) }
  }, [popup, exitFull, toggleFull])

  // Keyboard Lock (Chromium): Esc, Alt+Tab and the Windows key go to the machine while in control in full screen.
  const lockable = typeof navigator !== 'undefined' && canLockKeyboard(navigator)
  const wantLock = wantKeyboardLock(ui, p.live, lockable)
  useEffect(() => {
    if (!wantLock) return
    const nav = ((frameDoc().defaultView ?? window) as Window).navigator as Navigator & { keyboard?: { lock: () => Promise<void>; unlock: () => void } }
    let off = false
    nav.keyboard?.lock().then(() => { if (!off) setLocked(true) }, () => setLocked(false))
    return () => { off = true; try { nav.keyboard?.unlock() } catch { /* gone */ } setLocked(false) }
  }, [wantLock, popup])

  // The pop-out window: a same-origin window this page draws into; closing it brings the screen back to the panel.
  const popupRef = useRef<Window | null>(null)
  popupRef.current = popup
  useEffect(() => {
    if (!popup) return
    const back = () => { setPopup(null); dispatch({ t: 'popin' }) }
    popup.addEventListener('pagehide', back)
    const poll = setInterval(() => { if (popup.closed) back() }, 800)
    const mainGone = () => { try { popup.close() } catch { /* gone */ } }
    window.addEventListener('pagehide', mainGone)
    return () => { clearInterval(poll); try { popup.removeEventListener('pagehide', back) } catch { /* gone */ } window.removeEventListener('pagehide', mainGone) }
  }, [popup])
  useEffect(() => () => { try { popupRef.current?.close() } catch { /* gone */ } }, [])

  const popOut = () => {
    setNote(null)
    const { width, height } = popoutSize(window.screen?.availWidth, window.screen?.availHeight)
    const w = window.open('', `hpx-desktop-${Date.now()}`, `popup=yes,width=${width},height=${height}`)
    if (!w) { setNote('The browser blocked the new window. Allow pop-ups for HyperProx, then try again.'); return }
    try { preparePopup(w, document, `${p.name} · Desktop`) } catch {
      try { w.close() } catch { /* gone */ }
      setNote('This browser cannot show the screen in its own window.'); return
    }
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
    setPopup(w); dispatch({ t: 'popout' })
  }
  const popIn = () => {
    const w = popup
    setPopup(null); dispatch({ t: 'popin' })
    // Close after React has moved the screen back.
    setTimeout(() => { try { w?.close() } catch { /* gone */ } }, 0)
  }

  const pinned = toolbarPinned(ui)
  const showBar = pinned || (!!ui.full && (ui.toolbar || clip || confirm))
  const esc = escAction(ui, locked)
  const dot = p.state === 'ready' ? 'var(--good)' : p.state === 'opening' ? 'var(--warn)' : p.state === 'error' ? 'var(--crit)' : 'var(--text-dim)'
  const stateText = p.state === 'opening' ? 'Connecting…' : p.state === 'ready' ? (p.live ? 'You are in control' : 'View only') : p.state === 'error' ? 'Failed' : 'Disconnected'
  const status = [p.label, stateText, p.state === 'ready' ? p.extra : null].filter(Boolean).join(' · ')
  const control = (p.state === 'ready' && p.canControl) ? (p.live
    ? <button className={btn} style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }} onClick={() => p.onMode('view')}>Stop control</button>
    : <button className={btn} style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }} onClick={() => setConfirm(true)}>Take control</button>) : null

  const frameEl = (
    <div ref={frame} data-full={ui.full || undefined} className="relative flex min-h-0 flex-1 flex-col" aria-label={`Remote screen of ${p.name}`}
      style={{ background: '#000', ...(ui.full === 'css' ? { position: 'fixed', inset: 0, zIndex: 100 } : {}), ...(ui.full ? { width: '100%', height: '100%' } : {}) }}
      onPointerMove={e => { if (ui.full && frame.current && revealsToolbar(e.clientY - frame.current.getBoundingClientRect().top)) peek() }}>
      {pinned && (
        <Toolbar name={p.name} dot={dot} status={status} control={control} live={p.live} onCtrlAltDel={p.onCtrlAltDel} cadNote={p.cadNote}
          scale={ui.scale} onScale={s => dispatch({ t: 'scale', scale: s })} clip={clip} onClip={() => setClip(c => !c)}
          full={false} popout onFull={enterFull} onPopIn={popIn} esc={esc} pinned />
      )}
      <div className="relative min-h-0 flex-1" style={{ outline: p.live ? '2px solid var(--warn)' : undefined, outlineOffset: -2 }}>
        <div ref={setSlot} data-scale={ui.scale} className="absolute inset-0" style={{ overflow: ui.scale === 'native' ? 'auto' : 'hidden' }} />
        {p.state !== 'ready' && (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-[13px]" style={{ color: 'var(--text-soft)' }}>
            {p.state === 'opening' ? p.waiting : p.detail ?? 'The session ended.'}
          </div>
        )}
        {p.state === 'ready' && p.detail && <div className="absolute bottom-2 left-2 right-2 rounded px-2 py-1 text-[12px]" style={{ background: 'var(--surface)', color: 'var(--text-soft)' }}>{p.detail}</div>}
        {ui.full && (
          <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-center px-2 pt-2 transition-transform duration-200"
            style={{ transform: showBar ? 'translateY(0)' : 'translateY(calc(-100% - 8px))' }}>
            <div className="pointer-events-auto max-w-full" onPointerEnter={() => { hover.current = true }} onPointerLeave={() => { hover.current = false; peek(900) }}>
              <Toolbar name={p.name} dot={dot} status={status} control={control} live={p.live} onCtrlAltDel={p.onCtrlAltDel} cadNote={p.cadNote}
                scale={ui.scale} onScale={s => dispatch({ t: 'scale', scale: s })} clip={clip} onClip={() => setClip(c => !c)}
                full popout={ui.popout} onFull={exitFull} onPopIn={popIn} esc={esc} />
            </div>
          </div>
        )}
        {ui.full && !showBar && narrow && (
          <button aria-label="Show the toolbar" onClick={() => peek(5000)} className="absolute left-1/2 top-0 z-20 -translate-x-1/2 rounded-b-md border border-t-0 px-4 py-1"
            style={{ background: 'var(--surface)', borderColor: 'var(--border-strong)', color: 'var(--text-soft)' }}>
            <svg width="14" height="10" viewBox="0 0 14 10" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round"><path d="M2 3l5 4 5-4" /></svg>
          </button>
        )}
        {confirm && (
          <div role="dialog" aria-label="Take control" className="absolute inset-x-3 z-30 mx-auto max-w-md rounded border p-3 text-[13px] shadow-lg"
            style={{ top: ui.full || pinned ? 64 : 12, borderColor: 'var(--warn)', color: 'var(--text-soft)', background: 'var(--surface)' }}>
            <p>{p.confirmText}</p>
            <div className="mt-2 flex gap-2">
              <button className={btn} style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }} onClick={() => { setConfirm(false); p.onMode('control') }}>Take control</button>
              <button className={btn} style={btnStyle} onClick={() => setConfirm(false)}>Cancel</button>
            </div>
          </div>
        )}
        {clip && <ClipboardBox live={p.live} canControl={p.canControl} remoteClip={p.remoteClip ?? null} clipboard={clipboardFor(popup)} top={ui.full || pinned ? 64 : 12} onType={t => p.onType(t)} onClose={() => setClip(false)} />}
      </div>
    </div>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-shrink-0 items-center gap-2 border-b px-3 py-2" style={{ borderColor: 'var(--border-strong)' }}>
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-[12px]" style={{ color: 'var(--text)' }}>{p.name}</div>
          <div className="truncate text-[11px]" style={{ color: 'var(--text-dim)' }}>
            <span className="inline-flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-full" style={{ background: dot }} />{status}</span>
          </div>
        </div>
        {p.switcher}
        {!popup && control}
        {!popup && (
          <button className={iconBtn} style={btnStyle} onClick={enterFull} aria-label="Full screen" title="Full screen (Ctrl+Alt+Enter)"><FullIcon /></button>
        )}
        {!popup && !narrow && (
          <button className={iconBtn} style={btnStyle} onClick={popOut} aria-label="Pop out" title="Pop out: show the screen in its own window, same session"><PopIcon /></button>
        )}
        <button className={btn} style={btnStyle} onClick={p.onClose} aria-label="Close the desktop">Close</button>
      </div>
      {note && <p role="status" className="flex-shrink-0 px-3 py-1.5 text-[12px]" style={{ color: 'var(--warn)', background: 'var(--surface)' }}>{note}</p>}
      {popup ? (
        <>
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-[13px]" style={{ color: 'var(--text-soft)' }}>
            <p>{p.name} is showing in its own window. Closing that window brings it back here.</p>
            <div className="flex gap-2">
              <button className={btn} style={btnStyle} onClick={() => { try { popup.focus() } catch { /* gone */ } }}>Show the window</button>
              <button className={btn} style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }} onClick={popIn}>Back to the panel</button>
            </div>
          </div>
          {createPortal(frameEl, popup.document.body)}
        </>
      ) : frameEl}
    </div>
  )
}

/** The toolbar in full screen (auto-hiding) and in the pop-out window (always there). */
export function Toolbar({ name, dot, status, control, live, onCtrlAltDel, cadNote, scale, onScale, clip, onClip, full, popout, onFull, onPopIn, esc, pinned }: {
  name: string; dot: string; status: string; control: React.ReactNode; live: boolean
  onCtrlAltDel: (() => void) | null; cadNote?: string; scale: Scale; onScale: (s: Scale) => void
  clip: boolean; onClip: () => void; full: boolean; popout: boolean; onFull: () => void; onPopIn: () => void
  esc: 'hold' | 'exit' | 'browser' | 'none'; pinned?: boolean
}) {
  const hint = esc === 'hold' ? 'Hold Esc to exit' : esc === 'none' ? null : 'Esc exits'
  return (
    <div role="toolbar" aria-label={`${name} toolbar`}
      className={`flex flex-wrap items-center gap-1.5 px-2 py-1.5 text-[12px] ${pinned ? 'flex-shrink-0 border-b' : 'rounded-md border shadow-lg'}`}
      style={{ background: 'var(--surface)', borderColor: 'var(--border-strong)', color: 'var(--text-soft)' }}>
      <span className="inline-flex min-w-0 max-w-[14rem] items-center gap-1.5 px-1" title={status}>
        <span className="inline-block h-2 w-2 flex-shrink-0 rounded-full" style={{ background: dot }} />
        <span className="truncate font-mono" style={{ color: 'var(--text)' }}>{name}</span>
      </span>
      {control}
      <button className={btn} style={btnStyle} disabled={!live || !onCtrlAltDel} onClick={() => onCtrlAltDel?.()}
        title={!onCtrlAltDel ? cadNote : live ? 'Send Ctrl+Alt+Del to the machine' : 'Take control first'}>Ctrl+Alt+Del</button>
      <div role="radiogroup" aria-label="Scale" className="flex overflow-hidden rounded border" style={{ borderColor: 'var(--border-strong)' }}>
        {(['fit', 'native'] as const).map(s => (
          <button key={s} role="radio" aria-checked={scale === s} onClick={() => onScale(s)} className="px-2 py-1"
            title={s === 'fit' ? 'Fit the screen to the window' : 'Actual size, scroll to move around'}
            style={scale === s ? { background: 'var(--accent)', color: 'var(--ground)' } : undefined}>{s === 'fit' ? 'Fit' : '1:1'}</button>
        ))}
      </div>
      <button className={btn} style={clip ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : btnStyle} aria-pressed={clip} onClick={onClip}>Clipboard</button>
      {full
        ? <button className={btn} style={btnStyle} onClick={onFull}>Exit full screen</button>
        : <button className={btn} style={btnStyle} onClick={onFull} title="Full screen (Ctrl+Alt+Enter)">Full screen</button>}
      {popout && <button className={btn} style={btnStyle} onClick={onPopIn}>Back to the panel</button>}
      {hint && <span className="px-1 text-[11px]" style={{ color: esc === 'hold' ? 'var(--warn)' : 'var(--text-dim)' }}>{hint}</span>}
    </div>
  )
}

/** The clipboard "Copy to this computer" writes to: the pop-out window's own while the screen is in it (the user's
 *  focus is there, and the opener's clipboard refuses writes from an unfocused page), otherwise this page's. */
export function clipboardFor(popup: Window | null, main: Window | undefined = typeof window === 'undefined' ? undefined : window): Clipboard | null {
  try { return (popup ?? main)?.navigator?.clipboard ?? null } catch { return null }
}

/** Type text into the machine (works for any session, as key presses), and show the machine's clipboard when known.
 *  The machine's clipboard is shown only to someone allowed to control it. */
export function ClipboardBox({ live, canControl, remoteClip, clipboard, top, onType, onClose }: {
  live: boolean; canControl: boolean; remoteClip: string | null; clipboard: Clipboard | null; top: number
  onType: (t: string) => void; onClose: () => void
}) {
  const [text, setText] = useState('')
  const [sent, setSent] = useState(false)
  return (
    <div role="dialog" aria-label="Clipboard" className="absolute inset-x-3 z-30 mx-auto max-w-md rounded border p-3 text-[12.5px] shadow-lg"
      style={{ top, borderColor: 'var(--border-strong)', background: 'var(--surface)', color: 'var(--text-soft)' }}>
      <label className="block">
        <span className="mb-1 block text-[12px]" style={{ color: 'var(--text-dim)' }}>Text to type on the machine</span>
        <textarea value={text} onChange={e => { setText(e.target.value); setSent(false) }} rows={3} maxLength={2000} spellCheck={false}
          className="w-full rounded border bg-transparent px-2 py-1 font-mono text-[12px] outline-none" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} />
      </label>
      {!live && <p className="mt-1 text-[11.5px]" style={{ color: 'var(--text-dimmer)' }}>Take control first: the text is typed as key presses.</p>}
      {canControl && remoteClip && (
        <div className="mt-2">
          <div className="text-[12px]" style={{ color: 'var(--text-dim)' }}>Copied on the machine</div>
          <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap rounded border px-2 py-1 font-mono text-[12px]" style={{ borderColor: 'var(--border)', color: 'var(--text)' }}>{remoteClip}</pre>
          <button className={`${btn} mt-1`} style={btnStyle} onClick={() => { void clipboard?.writeText(remoteClip).catch(() => {}) }}>Copy to this computer</button>
        </div>
      )}
      <div className="mt-2 flex items-center gap-2">
        <button className={btn} style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }} disabled={!live || !text} onClick={() => { onType(text); setSent(true) }}>Type it</button>
        <button className={btn} style={btnStyle} onClick={onClose}>Close</button>
        {sent && <span role="status" className="text-[11.5px]" style={{ color: 'var(--text-dim)' }}>Typed.</span>}
      </div>
    </div>
  )
}

/** Make a blank same-origin window look like HyperProx: its styles, theme and fonts, and an empty body to draw into. */
function preparePopup(w: Window, src: Document, title: string) {
  const d = w.document
  d.open(); d.write('<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body></body></html>'); d.close()
  d.title = title
  for (const a of Array.from(src.documentElement.attributes)) d.documentElement.setAttribute(a.name, a.value)
  for (const n of Array.from(src.querySelectorAll('link[rel="stylesheet"], style'))) {
    const c = n.cloneNode(true) as HTMLElement
    if (n instanceof HTMLLinkElement) (c as HTMLLinkElement).href = n.href
    d.head.appendChild(c)
  }
  d.body.className = src.body.className
  d.body.style.cssText = 'margin:0;height:100vh;display:flex;flex-direction:column;overflow:hidden;background:#000'
}
