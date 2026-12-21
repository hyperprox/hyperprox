'use client'

// =============================================================================
//  HyperProx — Deck terminal pane
//
//  xterm.js over the /ws/terminal/term socket. The session itself lives in tmux on
//  the target, so this component is only a window onto it: unmounting closes the
//  socket and leaves the work running.
// =============================================================================

import { cwdFromOsc7 } from '@/lib/deck/files'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Terminal as XTerm } from '@xterm/xterm'
import type { SearchAddon } from '@xterm/addon-search'
import { FONTS, xtermTheme, clampSize, type Appearance } from '@/lib/deck/appearance'
import '@xterm/xterm/css/xterm.css'
import { wsBase } from '@/lib/ws'
import { clipboardKey, copyText, osc52Provider, readClipboard, sanitizePaste, windowOf } from '@/lib/deck/clipboard'
import { SCROLLBACK, pageKey, pageWheel, scrollsNatively, touchSteps, type ScreenMode } from '@/lib/deck/scroll'
import type { HostKeyChange } from './HostKeyPanel'

/** 'dropped' is the connection going away under a live session (network, API restart), as opposed to the shell ending. */
export type PaneState = 'idle' | 'connecting' | 'ready' | 'closed' | 'dropped' | 'error'

export interface TerminalPaneProps {
  host:     string
  hostId:   string
  port:     number
  /** tmux session on the host. Distinct per pane, so two panes on one host do
      not attach to the same session and mirror each other. */
  session:  string
  /** False for an appliance CLI — RouterOS and friends have no shell to host
      tmux, and probing for one only wastes a round trip on every connect. */
  tmux?:    boolean
  /** Bumping this remounts the session — used by Reconnect. */
  attempt:  number
  onState:  (s: PaneState, detail?: string) => void
  onAttach: (info: { persistent: boolean; session?: string; hostKeyLearned?: boolean; fingerprint?: string }) => void
  /** The host offered a key that differs from the pinned one: the page checks it with Proxmox. */
  onHostKey?: (change: HostKeyChange) => void
  /** Every saved key was refused (the error frame says keyRefused): the page offers to add HyperProx's key. */
  onKeyRefused?: (message: string) => void
  /** Drawn over the pane instead of the error box (the host key panel, the key fix panel). */
  overlay?: ReactNode
  appearance: Appearance
  /** The pane changes a setting itself (Ctrl-wheel and Ctrl +/- zoom). */
  onAppearance?: (patch: Partial<Appearance>) => void
  /** Whether this is the pane that has the keyboard: only that one answers Ctrl-F. */
  focused?: boolean
  /** Hands the page a function that types text into this pane (the snippets panel), or null when the pane goes away. */
  registerSend?: (send: ((text: string, enter: boolean, raw?: boolean) => void) | null) => void
  /** The folder the shell reports with OSC 7, when it does. */
  onCwd?: (path: string) => void
  /** A host asked to send a file to the screen: hpx open's OSC 5113 (data is the sequence body) or iTerm2's OSC 1337 File=. */
  onFileOffer?: (kind: 'hpx' | 'iterm', data: string) => void
  /** Every typed chunk passes through this before it is sent (the touch Ctrl key, broadcast). */
  onInput?: (d: string) => string
}

const PLEX_STACK = FONTS.plex.stack

/**
 * Wait for the terminal font before measuring a character cell.
 *
 * xterm derives the whole grid from one measured cell. IBM Plex Mono arrives
 * from Google Fonts asynchronously, so fitting immediately measures the fallback
 * and then the real font swaps in underneath a grid computed for different
 * metrics — misaligned columns and a cursor that sits off the text.
 */
async function fontReady(): Promise<void> {
  const fonts = (document as any).fonts
  if (!fonts) return
  try {
    await fonts.load(`13px ${PLEX_STACK}`)
    await fonts.ready
  } catch { /* a font that never loads must not block the terminal */ }
}

export function TerminalPane({ host, hostId, port, session, tmux = true, attempt, onState, onAttach, onHostKey, onKeyRefused, overlay, appearance, onAppearance, focused = true, registerSend, onCwd, onInput, onFileOffer }: TerminalPaneProps) {
  const mountRef = useRef<HTMLDivElement>(null)
  const [fatal, setFatal] = useState<string | null>(null)
  const termRef = useRef<XTerm | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const refit = useRef<() => void>(() => {})
  const appearanceRef = useRef(appearance); appearanceRef.current = appearance
  const onAppearanceRef = useRef(onAppearance); onAppearanceRef.current = onAppearance
  const focusedRef = useRef(focused); focusedRef.current = focused
  const registerSendRef = useRef(registerSend); registerSendRef.current = registerSend
  const onCwdRef = useRef(onCwd); onCwdRef.current = onCwd
  const onInputRef = useRef(onInput); onInputRef.current = onInput
  const onOfferRef = useRef(onFileOffer); onOfferRef.current = onFileOffer
  const attemptRef = useRef(attempt); attemptRef.current = attempt
  const [findOpen, setFindOpen] = useState(false)
  const [findText, setFindText] = useState('')
  const [findCase, setFindCase] = useState(false)
  const [findMiss, setFindMiss] = useState(false)
  const findInput = useRef<HTMLInputElement>(null)
  const [pasteNote, setPasteNote] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const toastTimer = useRef<number | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; canCopy: boolean } | null>(null)
  const clip = useRef<{ copy: () => void; paste: () => void }>({ copy: () => {}, paste: () => {} })

  // Keep the callbacks out of the effect's dependency list — they are recreated
  // on every parent render, and a re-run here would tear down a live session.
  const onStateRef  = useRef(onState);  onStateRef.current  = onState
  const onAttachRef = useRef(onAttach); onAttachRef.current = onAttach
  const onHostKeyRef = useRef(onHostKey); onHostKeyRef.current = onHostKey
  const onKeyRefusedRef = useRef(onKeyRefused); onKeyRefusedRef.current = onKeyRefused

  useEffect(() => {
    if (!mountRef.current) return

    let disposed = false
    let socket: WebSocket | null = null
    let cleanup: (() => void) | null = null

    ;(async () => {
      const [{ Terminal }, { FitAddon }, { SearchAddon }, { ClipboardAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
        import('@xterm/addon-search'),
        import('@xterm/addon-clipboard'),
      ])
      await fontReady()
      if (disposed || !mountRef.current) return

      const ap = appearanceRef.current
      const term = new Terminal({
        theme:            xtermTheme(ap.theme),
        fontFamily:       FONTS[ap.font].stack,
        fontSize:         ap.size,
        lineHeight:       1.35,
        cursorBlink:      true,
        cursorStyle:      ap.cursor,
        scrollback:       SCROLLBACK,
        allowProposedApi: true,
        // With tmux's mouse on, a plain drag selects in tmux (which copies with OSC 52); Shift-drag, or Option-drag
        // on a Mac, selects in the browser instead.
        macOptionClickForcesSelection: true,
      })
      const fit = new FitAddon()
      term.loadAddon(fit)
      const search = new SearchAddon()
      term.loadAddon(search)
      term.open(mountRef.current)
      termRef.current = term
      searchRef.current = search

      // A fit against a zero-height container yields a 1-row grid that never
      // recovers, so refuse to measure until the pane has been laid out.
      const safeFit = () => {
        const el = mountRef.current
        if (!el || el.clientWidth < 2 || el.clientHeight < 2) return false
        try { fit.fit() } catch { return false }
        return true
      }

      refit.current = () => { if (safeFit()) sendResize() }
      safeFit()
      // One more pass after the browser has painted: web fonts can settle a
      // frame late even once fonts.ready has resolved.
      requestAnimationFrame(() => { if (!disposed) safeFit() })

      setFatal(null)
      onStateRef.current('connecting')

      const params = new URLSearchParams({
        host, id: hostId, port: String(port), session, tmux: tmux ? '1' : '0',
        cols: String(term.cols), rows: String(term.rows), startup: attemptRef.current === 1 ? '1' : '0',
      })
      socket = new WebSocket(`${wsBase()}/terminal/term?${params}`)
      let ended = false   // the server said the session is over (shell exit or refusal), so this is not a drop

      socket.onmessage = (ev) => {
        let frame: any
        try { frame = JSON.parse(ev.data) } catch { return }

        if (frame.t === 'data') {
          term.write(frame.d)
        } else if (frame.t === 'status') {
          if (frame.state === 'ready') {
            onStateRef.current('ready')
            onAttachRef.current({
              persistent:     !!frame.persistent,
              session:        frame.session,
              hostKeyLearned: frame.hostKeyLearned,
              fingerprint:    frame.fingerprint,
            })
            // tmux paints for the size it was told about, so make sure the size
            // we reported is the one we actually have before it draws.
            sendResize()
            term.focus()
          } else if (frame.state === 'closed') {
            ended = true
            onStateRef.current('closed', frame.detail)
          }
        } else if (frame.t === 'hostkey') {
          onHostKeyRef.current?.({ host: frame.host, port: frame.port, pinned: frame.pinned, offered: frame.offered, offeredType: frame.offeredType })
        } else if (frame.t === 'error') {
          ended = true
          setFatal(frame.m)
          if (frame.keyRefused) onKeyRefusedRef.current?.(frame.m)
          onStateRef.current('error', frame.m)
        }
      }

      socket.onerror = () => {
        ended = true
        setFatal('The terminal connection failed. Check that the API is running.')
        onStateRef.current('error')
      }
      socket.onclose = () => { if (!disposed && !ended) onStateRef.current('dropped') }

      term.onData(d => {
        const out = onInputRef.current ? onInputRef.current(d) : d
        if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'data', d: out }))
      })
      // A shell that reports its folder (OSC 7) lets a drop go to where the person is.
      term.parser.registerOscHandler(7, data => { const c = cwdFromOsc7(data); if (c) onCwdRef.current?.(c); return true })
      // A host sending a file to the screen. Handled (and so never printed) whatever the page then decides to do with it.
      term.parser.registerOscHandler(5113, data => { onOfferRef.current?.('hpx', data); return true })
      term.parser.registerOscHandler(1337, data => { if (data.startsWith('File=')) { onOfferRef.current?.('iterm', data); return true } return false })

      // Copy and paste, PuTTY and Windows Terminal style. Every clipboard call goes to the window the terminal is
      // drawn in (a pop-out or full-screen window has its own), and copying falls back to execCommand on plain http.
      const win = () => windowOf(term.element ?? mountRef.current) ?? window
      const showCopied = (ok: boolean) => {
        if (toastTimer.current) win().clearTimeout(toastTimer.current)
        setToast(ok ? 'Copied' : 'The browser refused the copy. Try Ctrl-Shift-C again.')
        toastTimer.current = win().setTimeout(() => setToast(null), ok ? 1200 : 4000)
      }
      const copyNow = (text: string) => { if (text) void copyText(text, win()).then(showCopied) }
      const copy = () => copyNow(term.getSelection())
      const pasteBlocked = () => {
        setPasteNote('The browser blocked reading the clipboard. Press Ctrl-Shift-V (Cmd-V on a Mac), or allow clipboard access for this site.')
        win().setTimeout(() => setPasteNote(null), 6000)
      }
      // Every paste goes through here. term.paste wraps the text in bracketed-paste markers when the program asked for
      // them, so a multi-line paste arrives as one paste and is not run line by line; sanitizePaste first removes
      // anything that could end those markers early or arrive as a key.
      const pasteText = (text: string) => { const clean = sanitizePaste(text); if (clean) term.paste(clean) }
      const paste = async () => {
        const text = await readClipboard(win())
        if (text === null) return pasteBlocked()
        pasteText(text)
        term.focus()
      }
      clip.current = { copy, paste: () => { void paste() } }

      // Programs on the host (vim, tmux) copying with OSC 52: write only, and only while the setting allows it.
      // The addon's typings list only the provider, but 0.1.0 takes (base64, provider): undefined keeps its own base64.
      const Osc52 = ClipboardAddon as unknown as new (b64: undefined, provider: ReturnType<typeof osc52Provider>) => InstanceType<typeof ClipboardAddon>
      term.loadAddon(new Osc52(undefined, osc52Provider(() => appearanceRef.current.osc52, copyNow)))

      // Select to copy: once the mouse is let go, not on every step of the drag.
      let selected = false
      term.onSelectionChange(() => { selected = term.hasSelection() })
      // xterm settles the selection in its own mouseup handler, which may run after this one: look on the next tick.
      const onMouseUp = () => {
        win().setTimeout(() => {
          if (!selected) return
          selected = false
          if (appearanceRef.current.copyOnSelect && term.hasSelection()) copy()
        }, 0)
      }
      // Scrolling a program that takes the wheel (tmux, vim, less): see lib/deck/scroll. A synthetic wheel event on
      // xterm's element goes through xterm's own handling, so it becomes a mouse report or arrow keys as a real one would.
      const mode = (): ScreenMode => ({ alternate: term.buffer.active.type === 'alternate', tracking: term.modes.mouseTrackingMode !== 'none' })
      const wheelAt = (deltaY: number, x?: number, y?: number) => {
        const el = term.element
        if (!el) return
        const box = el.getBoundingClientRect()
        const W = (win() as any).WheelEvent ?? WheelEvent
        el.dispatchEvent(new W('wheel', { deltaY, deltaMode: 1, clientX: x ?? box.left + box.width / 2, clientY: y ?? box.top + box.height / 2, bubbles: true, cancelable: true }))
      }
      // A finger on a phone: xterm scrolls its own scrollback by touch, but sends nothing to a program, so turn the
      // drag into wheel steps of two rows' height each.
      let touchY: number | null = null
      let touchCarry = 0
      const onTouchStart = (ev: TouchEvent) => { touchY = ev.touches.length === 1 ? ev.touches[0].clientY : null; touchCarry = 0 }
      const onTouchMove = (ev: TouchEvent) => {
        if (touchY === null || ev.touches.length !== 1 || scrollsNatively(mode())) return
        const t = ev.touches[0]
        const cell = (term.element?.clientHeight ?? 0) / Math.max(1, term.rows)
        const r = touchSteps(touchCarry, touchY - t.clientY, Math.max(8, cell * 2))
        touchY = t.clientY
        touchCarry = r.carry
        ev.preventDefault()
        for (let i = 0; i < Math.abs(r.steps); i++) wheelAt(Math.sign(r.steps), t.clientX, t.clientY)
      }
      const onTouchEnd = () => { touchY = null }
      // The right button opens the Deck's menu; it is not passed on to tmux, which would open a menu of its own.
      const onRightButton = (ev: MouseEvent) => { if (ev.button === 2 && term.modes.mouseTrackingMode !== 'none') ev.stopPropagation() }

      // Ctrl-Shift-V and Cmd-V are left to the browser, which fires a paste event. It is caught on the way down, before
      // xterm's own handler (which pastes unfiltered), and goes through pasteText. If none comes (a browser without
      // that shortcut), the clipboard is read instead.
      let pastedAt = 0
      const onPasteEvent = (ev: ClipboardEvent) => {
        pastedAt = Date.now()
        ev.preventDefault()
        ev.stopPropagation()
        pasteText(ev.clipboardData?.getData('text/plain') ?? '')
      }
      term.attachCustomKeyEventHandler(ev => {
        if (ev.type !== 'keydown') return true
        const mod = ev.ctrlKey || ev.metaKey
        const k = ev.key.toLowerCase()
        const pg = pageKey(ev)
        if (pg) {
          const m = mode()
          if (scrollsNatively(m)) return true   // xterm pages through its own scrollback
          ev.preventDefault()
          for (const d of pageWheel(pg, term.rows, m)) wheelAt(d)
          return false
        }
        const act = clipboardKey(ev, term.hasSelection())
        if (act === 'copy') {
          ev.preventDefault()   // Ctrl-Shift-C would otherwise open the browser's element inspector
          copy()
          if (ev.ctrlKey && !ev.shiftKey) term.clearSelection()   // the next Ctrl-C is the interrupt again
          return false
        }
        if (act === 'paste') {
          const asked = Date.now()
          win().setTimeout(() => { if (pastedAt < asked) void paste() }, 250)
          return false
        }
        if (mod && (k === 'f') && !ev.altKey) { ev.preventDefault(); setFindOpen(true); window.setTimeout(() => findInput.current?.select(), 0); return false }
        if (mod && !ev.altKey && (ev.key === '=' || ev.key === '+' || ev.key === '-' || ev.key === '0')) {
          ev.preventDefault()
          const cur = appearanceRef.current.size
          onAppearanceRef.current?.({ size: ev.key === '0' ? 13 : clampSize(cur + (ev.key === '-' ? -1 : 1)) })
          return false
        }
        return true
      })
      const host_el = mountRef.current
      // Right click: paste straight away (PuTTY), or a small Copy / Paste menu. Shift-right-click keeps the browser's.
      const onContext = (ev: MouseEvent) => {
        if (ev.shiftKey) return
        ev.preventDefault()
        if (appearanceRef.current.rightClick === 'paste') { void paste(); return }
        const box = host_el.getBoundingClientRect()
        setMenu({ x: ev.clientX - box.left, y: ev.clientY - box.top, canCopy: term.hasSelection() })
      }
      const onWheel = (ev: WheelEvent) => {
        if (!(ev.ctrlKey || ev.metaKey)) return
        ev.preventDefault()
        onAppearanceRef.current?.({ size: clampSize(appearanceRef.current.size + (ev.deltaY < 0 ? 1 : -1)) })
      }
      const mouseDoc = host_el.ownerDocument
      mouseDoc.addEventListener('mouseup', onMouseUp)
      host_el.addEventListener('paste', onPasteEvent, true)
      host_el.addEventListener('touchstart', onTouchStart, { passive: true })
      host_el.addEventListener('touchmove', onTouchMove, { passive: false })
      host_el.addEventListener('touchend', onTouchEnd)
      host_el.addEventListener('mousedown', onRightButton, true)
      host_el.addEventListener('mouseup', onRightButton, true)
      host_el.addEventListener('contextmenu', onContext)
      host_el.addEventListener('wheel', onWheel, { passive: false })

      // Text for the pane from outside (snippets): pasted as a paste, so a multi-line one is not run line by line.
      registerSendRef.current?.((text, enter, raw) => {
        if (socket?.readyState !== WebSocket.OPEN) return
        if (raw) { socket.send(JSON.stringify({ t: 'data', d: text })); return }
        pasteText(text)
        if (enter) socket.send(JSON.stringify({ t: 'data', d: '\r' }))
        term.focus()
      })

      function sendResize() {
        if (socket?.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ t: 'resize', cols: term.cols, rows: term.rows }))
        }
      }

      // ResizeObserver fires for every intermediate width while a pane animates.
      // Refitting on each one repaints the grid dozens of times and tmux redraws
      // behind it; coalesce to one fit per frame-ish.
      let pending: number | null = null
      const onResize = () => {
        if (pending) window.clearTimeout(pending)
        pending = window.setTimeout(() => {
          pending = null
          if (safeFit()) sendResize()
        }, 60)
      }

      window.addEventListener('resize', onResize)
      const observer = new ResizeObserver(onResize)
      observer.observe(mountRef.current)

      cleanup = () => {
        if (pending) window.clearTimeout(pending)
        window.removeEventListener('resize', onResize)
        observer.disconnect()
        host_el.removeEventListener('contextmenu', onContext)
        mouseDoc.removeEventListener('mouseup', onMouseUp)
        host_el.removeEventListener('touchstart', onTouchStart)
        host_el.removeEventListener('touchmove', onTouchMove)
        host_el.removeEventListener('touchend', onTouchEnd)
        host_el.removeEventListener('mousedown', onRightButton, true)
        host_el.removeEventListener('mouseup', onRightButton, true)
        host_el.removeEventListener('paste', onPasteEvent, true)
        clip.current = { copy: () => {}, paste: () => {} }
        if (toastTimer.current) window.clearTimeout(toastTimer.current)
        host_el.removeEventListener('wheel', onWheel)
        registerSendRef.current?.(null)
        termRef.current = null
        searchRef.current = null
        refit.current = () => {}
        term.dispose()
      }
    })()

    return () => {
      disposed = true
      cleanup?.()
      socket?.close()
    }
  }, [host, hostId, port, session, attempt])

  // Appearance changes apply to the running terminal, with no reconnect.
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.theme = xtermTheme(appearance.theme)
    term.options.fontFamily = FONTS[appearance.font].stack
    term.options.fontSize = appearance.size
    term.options.cursorStyle = appearance.cursor
    window.setTimeout(() => refit.current(), 0)
  }, [appearance.theme, appearance.font, appearance.size, appearance.cursor])

  // Ctrl-F from anywhere on the page while this pane is the active one.
  useEffect(() => {
    if (!focused) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && !e.altKey && !(e.target as HTMLElement).closest?.('[role=tree], input, textarea:not(.xterm-helper-textarea)')) {
        e.preventDefault(); setFindOpen(true); window.setTimeout(() => findInput.current?.select(), 0)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [focused])

  const decorations = { matchOverviewRuler: '#2fd6e8', activeMatchColorOverviewRuler: '#f0b64a', matchBackground: '#2fd6e855', activeMatchBackground: '#f0b64acc' }
  const find = (dir: 'next' | 'prev', text = findText) => {
    const s = searchRef.current
    if (!s || !text) { setFindMiss(false); return }
    const opts = { caseSensitive: findCase, decorations }
    const hit = dir === 'next' ? s.findNext(text, opts) : s.findPrevious(text, opts)
    setFindMiss(!hit)
  }
  const closeFind = () => { setFindOpen(false); setFindMiss(false); searchRef.current?.clearDecorations(); termRef.current?.focus() }

  return (
    <div className="relative flex-1 min-h-0" style={{ background: xtermTheme(appearance.theme).background }}>
      {/* The padding lives on this wrapper, never on the element xterm mounts
          into: FitAddon subtracts the padding of the terminal element itself,
          not of its parent, so padding on the mount node is counted as usable
          space and the grid overflows by exactly that much — clipping the last
          column and row. */}
      <div className="absolute inset-0 px-3 py-2">
        <div ref={mountRef} className="h-full w-full" />
      </div>
      {findOpen && (
        <div role="search" className="absolute right-3 top-2 z-10 flex items-center gap-1 rounded-md border px-1.5 py-1 shadow-lg"
          style={{ background: 'var(--surface)', borderColor: findMiss ? 'var(--crit)' : 'var(--border-strong)' }}>
          <input ref={findInput} autoFocus value={findText} placeholder="Find in scrollback" aria-label="Find in scrollback" spellCheck={false}
            onChange={e => { setFindText(e.target.value); find('next', e.target.value) }}
            onKeyDown={e => {
              if (e.key === 'Escape') { e.preventDefault(); closeFind() }
              else if (e.key === 'Enter') { e.preventDefault(); find(e.shiftKey ? 'prev' : 'next') }
            }}
            className="w-44 bg-transparent px-1.5 py-0.5 font-mono text-[12px] outline-none sm:w-56" style={{ color: 'var(--text)' }} />
          {findMiss && <span className="px-1 font-mono text-[10.5px]" style={{ color: 'var(--crit)' }}>no match</span>}
          <button onClick={() => find('prev')} title="Previous (Shift+Enter)" aria-label="Previous match" className="flex h-6 w-6 items-center justify-center rounded hover:bg-hover" style={{ color: 'var(--text-dim)' }}>↑</button>
          <button onClick={() => find('next')} title="Next (Enter)" aria-label="Next match" className="flex h-6 w-6 items-center justify-center rounded hover:bg-hover" style={{ color: 'var(--text-dim)' }}>↓</button>
          <button onClick={() => { setFindCase(v => !v); window.setTimeout(() => find('next'), 0) }} aria-pressed={findCase} title="Match case"
            className="flex h-6 w-6 items-center justify-center rounded font-mono text-[11px] hover:bg-hover" style={{ color: findCase ? 'var(--accent)' : 'var(--text-dim)' }}>Aa</button>
          <button onClick={closeFind} title="Close (Esc)" aria-label="Close find" className="flex h-6 w-6 items-center justify-center rounded hover:bg-hover" style={{ color: 'var(--text-dim)' }}>×</button>
        </div>
      )}
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} canCopy={menu.canCopy} onClose={() => setMenu(null)}
          onCopy={() => { setMenu(null); clip.current.copy(); termRef.current?.focus() }}
          onPaste={() => { setMenu(null); clip.current.paste() }} />
      )}
      {toast && (
        <div role="status" aria-live="polite" className="pointer-events-none absolute right-3 top-2 z-20 rounded border px-2.5 py-1 font-mono text-[11.5px] shadow-lg"
          style={{ background: 'var(--surface)', borderColor: toast === 'Copied' ? 'var(--accent)' : 'var(--warn)', color: toast === 'Copied' ? 'var(--accent)' : 'var(--text-soft)' }}>{toast}</div>
      )}
      {pasteNote && (
        <div role="status" className="absolute bottom-3 left-3 right-3 rounded border px-3 py-2 text-[12.5px]" style={{ background: 'var(--surface)', borderColor: 'var(--warn)', color: 'var(--text-soft)' }}>{pasteNote}</div>
      )}
      {overlay}
      {fatal && !overlay && (
        <div
          className="absolute left-4 right-4 bottom-4 rounded-md border px-3 py-2 text-[13px] whitespace-pre-wrap"
          style={{ background: 'var(--ground)', borderColor: 'var(--crit)', color: 'var(--crit-soft)' }}
          role="alert"
        >
          {fatal}
        </div>
      )}
    </div>
  )
}

/** The terminal's right-click menu: Copy (when text is selected) and Paste. Escape, a click elsewhere or leaving closes it. */
export function ContextMenu({ x, y, canCopy, onCopy, onPaste, onClose }: { x: number; y: number; canCopy: boolean; onCopy: () => void; onPaste: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const doc = el.ownerDocument
    el.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    const away = (e: MouseEvent) => { if (!el.contains(e.target as Node)) onClose() }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); onClose() } }
    doc.addEventListener('mousedown', away, true)
    doc.addEventListener('keydown', key, true)
    doc.defaultView?.addEventListener('blur', onClose)
    return () => { doc.removeEventListener('mousedown', away, true); doc.removeEventListener('keydown', key, true); doc.defaultView?.removeEventListener('blur', onClose) }
  }, [onClose])
  const item = 'flex w-full items-center justify-between gap-6 rounded px-2.5 py-1.5 text-left text-[13px] hover:bg-hover disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent'
  return (
    <div ref={ref} role="menu" aria-label="Terminal" className="absolute z-30 min-w-[160px] rounded border p-1 shadow-2xl"
      style={{ left: x, top: y, background: 'var(--surface)', borderColor: 'var(--border-strong)', color: 'var(--text)' }}
      onContextMenu={e => e.preventDefault()}>
      <button role="menuitem" disabled={!canCopy} onClick={onCopy} className={item}>Copy<span className="font-mono text-[11px]" style={{ color: 'var(--text-dimmer)' }}>Ctrl-Shift-C</span></button>
      <button role="menuitem" onClick={onPaste} className={item}>Paste<span className="font-mono text-[11px]" style={{ color: 'var(--text-dimmer)' }}>Ctrl-Shift-V</span></button>
    </div>
  )
}
