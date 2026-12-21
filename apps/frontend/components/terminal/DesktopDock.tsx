'use client'
// A machine's screen beside the Deck's terminals, through MeshCentral. HyperProx relays it: the browser only talks to
// HyperProx (/ws/desktop), never to MeshCentral, and never holds a MeshCentral login or cookie. A session starts
// view-only; "Take control" is a separate, confirmed and audited step, and the server drops keys and mouse until then.

import { useCallback, useEffect, useRef, useState } from 'react'
import { clampDock } from '@/lib/deck/dock'
import { DCMD, DesktopStream, compressionMsg, keyMsg, mouseMsg, refreshMsg, screenPoint, unicodeMsg, unpauseMsg, type DesktopMatch, type MeshDevice } from '@/lib/deck/desktop'
import { typingSteps, type Scale } from '@/lib/deck/fullscreen'
import { wsBase } from '@/lib/ws'
import { NO_DESKTOP, desktopChoices, isContainerId, isProxmoxGuestId, type DesktopVia } from '@/lib/deck/console'
import { meshcentralProvider } from '@/lib/deck/remote-desktop'
import { ConsoleView } from './ConsoleView'
import { RemoteFrame, type FrameState } from './RemoteFrame'

export interface DesktopTarget {
  /** The Deck host this pane belongs to, or null for a machine picked from the MeshCentral list. */
  hostId: string | null
  hostName: string
  match: DesktopMatch
}

const btn = 'rounded border px-2 py-1 text-[12px] disabled:opacity-40'
const btnStyle = { borderColor: 'var(--border-strong)', color: 'var(--text-soft)' }

export function DesktopDock({ target, devices, width, onWidth, onClose, canControl, onLink, overlay, onTerminal }: {
  target: DesktopTarget; devices: MeshDevice[]; width: number; onWidth: (w: number) => void; onClose: () => void
  canControl: boolean; onLink: (hostId: string, deviceId: string) => Promise<void>
  /** Opens the Deck host's own terminal: what a machine with no desktop offers instead. */
  onTerminal?: (hostId: string) => void
  /** On a phone: the panel covers the screen instead of sitting beside a terminal. */
  overlay?: boolean
}) {
  const drag = useRef<{ x: number; w: number } | null>(null)
  useEffect(() => {
    const move = (e: PointerEvent) => { if (drag.current) onWidth(clampDock(drag.current.w + (drag.current.x - e.clientX), window.innerWidth)) }
    const up = () => { drag.current = null; document.body.style.cursor = '' }
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
    return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
  }, [onWidth])
  const device = target.match.device
  // A Proxmox VM: whether its display is on (vga none or serial means no screen). Asked once per open panel.
  const [display, setDisplay] = useState<{ desktop: boolean; message?: string } | null>(null)
  const askDisplay = isProxmoxGuestId(target.hostId) && !isContainerId(target.hostId)
  useEffect(() => {
    if (!askDisplay || !target.hostId) return
    let stop = false
    fetch(`/api/console/display?target=${encodeURIComponent(target.hostId)}`).then(r => r.json())
      .then(j => { if (!stop && j?.success) setDisplay(j.data) }).catch(() => {})
    return () => { stop = true }
  }, [askDisplay, target.hostId])
  const choices = desktopChoices(target.hostId, target.match, display?.desktop)
  // No screen anywhere: a container, a machine whose agent says it has none, or a VM with its display off.
  const noDesktop = choices.options.length === 0 && (isContainerId(target.hostId)
    || (!!device && device.desktop === 'no' && (!askDisplay || display?.desktop === false))
    || (askDisplay && display?.desktop === false && !(device && device.online)))
  const [via, setVia] = useState<DesktopVia | null>(choices.preferred)
  const shown = via && choices.options.includes(via) ? via : choices.preferred
  const switcher = choices.options.length > 1 ? <ViaSwitch via={shown!} onVia={setVia} /> : undefined
  return (
    <aside aria-label="Desktop panel" className={overlay ? 'fixed inset-0 z-40 flex flex-col' : 'relative hidden flex-shrink-0 flex-col border-l md:flex'}
      style={overlay ? { background: 'var(--ground)' } : { width, borderColor: 'var(--border-strong)', background: 'var(--ground)' }}>
      {!overlay && <div role="separator" aria-orientation="vertical" aria-label="Resize the desktop panel" tabIndex={0}
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize"
        onPointerDown={e => { drag.current = { x: e.clientX, w: width }; document.body.style.cursor = 'col-resize'; e.preventDefault() }}
        onKeyDown={e => { if (e.key === 'ArrowLeft') onWidth(clampDock(width + 32, window.innerWidth)); if (e.key === 'ArrowRight') onWidth(clampDock(width - 32, window.innerWidth)) }} />}
      {noDesktop
        ? <NoDesktop target={target} message={isContainerId(target.hostId) ? 'A container has no desktop — open its terminal.' : display?.desktop === false && display.message ? display.message : NO_DESKTOP} onClose={onClose} onTerminal={onTerminal} canOpen={canControl} />
        : shown === 'mesh' && device
        ? <DesktopView key={`${device.server ?? ''}|${device.id}`} device={device} canControl={canControl} onClose={onClose} switcher={switcher} />
        : shown === 'console' && target.hostId
          ? <ConsoleView key={target.hostId} guestId={target.hostId} guestName={target.hostName} canControl={canControl} onClose={onClose} switcher={switcher} />
          : <NotSetUp target={target} devices={devices} onClose={onClose} onLink={onLink} />}
    </aside>
  )
}

/** MeshCentral or the Proxmox console, for a guest that has both. */
function ViaSwitch({ via, onVia }: { via: DesktopVia; onVia: (v: DesktopVia) => void }) {
  return (
    <div role="radiogroup" aria-label="Show the screen through" className="flex overflow-hidden rounded border text-[11px]" style={{ borderColor: 'var(--border-strong)' }}>
      {(['mesh', 'console'] as const).map(v => (
        <button key={v} role="radio" aria-checked={via === v} onClick={() => onVia(v)} className="px-2 py-1"
          style={via === v ? { background: 'var(--accent)', color: 'var(--ground)' } : { color: 'var(--text-soft)' }}
          title={v === 'mesh' ? 'The machine\'s own desktop, through its MeshCentral agent' : 'The guest\'s Proxmox console (noVNC)'}>
          {v === 'mesh' ? 'MeshCentral' : 'Console'}
        </button>
      ))}
    </div>
  )
}

function Bar({ title, sub, children, onClose }: { title: string; sub?: React.ReactNode; children?: React.ReactNode; onClose: () => void }) {
  return (
    <div className="flex flex-shrink-0 items-center gap-2 border-b px-3 py-2" style={{ borderColor: 'var(--border-strong)' }}>
      <div className="min-w-0 flex-1">
        <div className="truncate font-mono text-[12px]" style={{ color: 'var(--text)' }}>{title}</div>
        {sub && <div className="truncate text-[11px]" style={{ color: 'var(--text-dim)' }}>{sub}</div>}
      </div>
      {children}
      <button className={btn} style={btnStyle} onClick={onClose} aria-label="Close the desktop">Close</button>
    </div>
  )
}

/** A machine with no screen: the one-line reason, and its terminal instead (the Deck's, or MeshCentral's). */
export function NoDesktop({ target, message, onClose, onTerminal, canOpen }: {
  target: DesktopTarget; message: string; onClose: () => void; onTerminal?: (hostId: string) => void; canOpen: boolean
}) {
  const [err, setErr] = useState<string | null>(null)
  const device = target.match.device
  const deck = target.hostId && onTerminal ? () => { onTerminal(target.hostId!); onClose() } : null
  const mesh = !deck && device && device.terminal !== false
    ? () => { setErr(null); meshcentralProvider.openTerminal(device).catch((e: any) => setErr(e?.message ?? 'MeshCentral\'s terminal could not be opened.')) }
    : null
  const go = deck ?? mesh
  return (
    <div className="flex min-h-0 flex-1 flex-col" role="region" aria-label="No desktop">
      <Bar title={target.hostName} sub="Desktop: none on this machine" onClose={onClose} />
      <div className="space-y-3 p-4 text-[13px]" style={{ color: 'var(--text-soft)' }}>
        <p role="status">{message}</p>
        {go && <button className={btn} style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }} disabled={!canOpen && !deck}
          title={!canOpen && !deck ? 'Opening MeshCentral\'s terminal needs the operator role' : deck ? 'Its terminal in the Deck' : 'Its terminal in MeshCentral, in a new tab'}
          onClick={go}>Open terminal</button>}
        {err && <p className="text-[12px]" style={{ color: 'var(--crit)' }}>{err}</p>}
      </div>
    </div>
  )
}

/** No MeshCentral machine for this host (yet): say why and how, and let the person link one by hand. */
function NotSetUp({ target, devices, onClose, onLink }: { target: DesktopTarget; devices: MeshDevice[]; onClose: () => void; onLink: (hostId: string, deviceId: string) => Promise<void> }) {
  const m = target.match
  const [pick, setPick] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const list = m.by === 'ambiguous' && m.candidates?.length ? m.candidates : devices
  const why = m.device && !m.device.online ? `${m.device.name} is known to MeshCentral but its agent is offline. Start the machine, or check that the Mesh Agent service is running.`
    : m.by === 'ambiguous' ? 'More than one MeshCentral machine has this name. Pick the right one below.'
    : m.by === 'missing' ? 'The machine linked to this host is no longer in MeshCentral. Link another, or reinstall the agent.'
    : m.by === 'off' ? 'The desktop is turned off for this host. Link a machine below to turn it back on.'
    : 'MeshCentral has no agent on this host, so there is no screen to show yet.'
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Bar title={target.hostName} sub="Desktop: not set up" onClose={onClose} />
      <div className="space-y-4 overflow-auto p-4 text-[13px]" style={{ color: 'var(--text-soft)' }}>
        <p>{why}</p>
        {!(m.device && !m.device.online) && (
          <div>
            <div className="mb-1 font-mono text-[11px] uppercase tracking-wide" style={{ color: 'var(--text-dim)' }}>Install the agent</div>
            <ol className="list-decimal space-y-1 pl-5">
              <li>Sign in to MeshCentral and open the device group HyperProx uses.</li>
              <li>Choose <b>Add Agent</b>, pick this machine’s system, and run the installer on it once (Windows and Mac: download and run; Linux: paste the one-line command as root).</li>
              <li>Within a minute the machine appears here and the Desktop button opens its screen. A machine with the same name as this host, or the same network card, is found by itself.</li>
            </ol>
          </div>
        )}
        {target.hostId && list.length > 0 && (
          <div>
            <div className="mb-1 font-mono text-[11px] uppercase tracking-wide" style={{ color: 'var(--text-dim)' }}>Or link a machine by hand</div>
            <div className="flex gap-2">
              <select aria-label="MeshCentral machine" value={pick} onChange={e => setPick(e.target.value)} className="min-w-0 flex-1 rounded border bg-transparent px-2 py-1 text-[12px]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}>
                <option value="" style={{ background: 'var(--surface)' }}>Choose a machine…</option>
                {list.map(d => <option key={`${d.server ?? ''}|${d.id}`} value={d.id} style={{ background: 'var(--surface)' }}>{d.name} · {d.group}{d.serverName && new Set(list.map(x => x.server)).size > 1 ? ` · ${d.serverName}` : ''}{d.online ? '' : ' (offline)'}</option>)}
              </select>
              <button className={btn} style={btnStyle} disabled={!pick || busy} onClick={async () => {
                setBusy(true); setErr(null)
                try { await onLink(target.hostId!, pick) } catch (e: any) { setErr(e?.message ?? 'The link could not be saved.') } finally { setBusy(false) }
              }}>Link</button>
            </div>
            {err && <p className="mt-1 text-[12px]" style={{ color: 'var(--crit)' }}>{err}</p>}
          </div>
        )}
      </div>
    </div>
  )
}

async function post(url: string, body?: unknown): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
  const j = await r.json().catch(() => ({}))
  if (!r.ok || !j.success) throw new Error(j.error ?? `HTTP ${r.status}`)
  return j.data
}

function DesktopView({ device, canControl, onClose, switcher }: { device: MeshDevice; canControl: boolean; onClose: () => void; switcher?: React.ReactNode }) {
  // The machine's screen is drawn into this canvas. It is made once and moved (panel, full screen, pop-out), never
  // re-created, so the session and what is on screen survive the move.
  const [canvas] = useState<HTMLCanvasElement | null>(() => (typeof document === 'undefined' ? null : document.createElement('canvas')))
  const ws = useRef<WebSocket | null>(null)
  const sid = useRef<string | null>(null)
  const size = useRef({ w: 0, h: 0 })
  const scale = useRef<Scale>('fit')
  const [state, setState] = useState<FrameState>('opening')
  const [detail, setDetail] = useState<string | null>(null)
  const [mode, setMode] = useState<'view' | 'control'>('view')
  const [screen, setScreen] = useState<string | null>(null)

  const send = useCallback((m: Uint8Array) => { if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(m) }, [])

  // Fit: the whole screen, aspect kept. 1:1: actual pixels; the frame scrolls.
  const styleCanvas = useCallback(() => {
    if (!canvas) return
    const { w, h } = size.current
    canvas.style.display = 'block'
    if (scale.current === 'native' && w && h) { canvas.style.width = `${w}px`; canvas.style.height = `${h}px`; canvas.style.objectFit = '' }
    else { canvas.style.width = '100%'; canvas.style.height = '100%'; canvas.style.objectFit = 'contain' }
  }, [canvas])
  const doc = useRef<Document | null>(null)
  const onLayout = useCallback((s: Scale) => {
    scale.current = s; styleCanvas()
    // Moved to another window: ask for a full picture rather than trust the copied one.
    if (canvas && doc.current && canvas.ownerDocument !== doc.current) send(refreshMsg())
    if (canvas) doc.current = canvas.ownerDocument
  }, [canvas, styleCanvas, send])

  useEffect(() => {
    let gone = false
    const stream = new DesktopStream()
    let draw: Promise<void> = Promise.resolve()
    ;(async () => {
      try {
        const s = await post('/api/plugins/meshcentral/desktop/open', { deviceId: device.id, ...(device.server ? { serverId: device.server } : {}) })
        if (gone) { void post(`/api/plugins/meshcentral/desktop/${s.id}/close`).catch(() => {}); return }
        sid.current = s.id
        const sock = new WebSocket(`${wsBase()}/desktop/connect?id=${encodeURIComponent(s.id)}`)
        sock.binaryType = 'arraybuffer'
        ws.current = sock
        sock.onmessage = ev => {
          if (typeof ev.data === 'string') {
            let f: any
            try { f = JSON.parse(ev.data) } catch { return }
            if (f.t === 'status') {
              if (f.state === 'ready') { setState('ready'); sock.send(compressionMsg(50, 100)); sock.send(unpauseMsg()); sock.send(refreshMsg()) }
              if (f.state === 'closed') { setState(s0 => (s0 === 'opening' ? 'error' : 'closed')); setDetail(f.detail ?? null) }
              if (f.mode) setMode(f.mode)
            } else if (f.t === 'mode') { setMode(f.mode); if (f.detail) setDetail(f.detail) }
            else if (f.t === 'notice' && typeof f.detail === 'string') setDetail(f.detail)
            return
          }
          for (const c of stream.push(ev.data as ArrayBuffer)) {
            const cv = canvas
            if (!cv) continue
            if (c.cmd === DCMD.SCREEN && 'width' in c) {
              size.current = { w: c.width, h: c.height }
              cv.width = c.width; cv.height = c.height
              styleCanvas()
              setScreen(`${c.width} × ${c.height}`)
            } else if (c.cmd === DCMD.TILE && 'image' in c) {
              const blob = new Blob([c.image.slice()], { type: 'image/jpeg' })
              const { x, y } = c
              draw = draw.then(() => createImageBitmap(blob)).then(bmp => { cv.getContext('2d')?.drawImage(bmp, x, y); bmp.close() }).catch(() => {})
            }
          }
        }
        sock.onclose = () => { setState(s0 => (s0 === 'error' ? s0 : 'closed')); setMode('view') }
      } catch (e: any) {
        if (!gone) { setState('error'); setDetail(e?.message ?? 'The desktop could not be opened.') }
      }
    })()
    return () => {
      gone = true
      try { ws.current?.close() } catch { /* gone */ }
      if (sid.current) void post(`/api/plugins/meshcentral/desktop/${sid.current}/close`).catch(() => {})
    }
  }, [device.id, device.server, canvas, styleCanvas])

  const setRemoteMode = async (m: 'view' | 'control') => {
    if (!sid.current) return
    try { const r = await post(`/api/plugins/meshcentral/desktop/${sid.current}/mode`, { mode: m }); setMode(r.mode); if (r.mode === 'control') canvas?.focus() }
    catch (e: any) { setDetail(e?.message ?? 'That did not work.') }
  }

  // Input reaches the machine only in control mode; the server enforces the same rule.
  const live = mode === 'control' && state === 'ready'
  const liveRef = useRef(live)
  liveRef.current = live
  useEffect(() => {
    if (!canvas) return
    canvas.tabIndex = live ? 0 : -1
    canvas.setAttribute('aria-label', `Screen of ${device.name}`)
    canvas.style.cursor = live ? 'default' : 'not-allowed'
    canvas.style.outline = 'none'
  }, [canvas, live, device.name])
  // Native listeners on the canvas itself, so they keep working when it moves to the pop-out window.
  useEffect(() => {
    if (!canvas) return
    let lastMove = 0
    const at = (e: { clientX: number; clientY: number }) => screenPoint(e.clientX, e.clientY, canvas.getBoundingClientRect(), size.current.w, size.current.h)
    const buttonOf = (b: number) => (b === 2 ? 'right' : b === 1 ? 'middle' : 'left') as 'left' | 'right' | 'middle'
    const plain = (e: KeyboardEvent) => e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey
    const on: Record<string, (e: any) => void> = {
      contextmenu: (e: MouseEvent) => { if (liveRef.current) e.preventDefault() },
      pointermove: (e: PointerEvent) => { if (!liveRef.current) return; const t = performance.now(); if (t - lastMove < 33) return; lastMove = t; const p = at(e); if (p) send(mouseMsg('move', p.x, p.y)) },
      pointerdown: (e: PointerEvent) => { if (!liveRef.current) return; canvas.focus(); const p = at(e); if (p) send(mouseMsg('down', p.x, p.y, buttonOf(e.button))) },
      pointerup: (e: PointerEvent) => { if (!liveRef.current) return; const p = at(e); if (p) send(mouseMsg('up', p.x, p.y, buttonOf(e.button))) },
      wheel: (e: WheelEvent) => { if (!liveRef.current) return; const p = at(e); if (p) send(mouseMsg('wheel', p.x, p.y, 'left', -Math.sign(e.deltaY) * 120)) },
      keydown: (e: KeyboardEvent) => { if (!liveRef.current) return; e.preventDefault(); send(plain(e) ? unicodeMsg(false, e.key.charCodeAt(0)) : keyMsg(false, e.keyCode)) },
      keyup: (e: KeyboardEvent) => { if (!liveRef.current) return; e.preventDefault(); send(plain(e) ? unicodeMsg(true, e.key.charCodeAt(0)) : keyMsg(true, e.keyCode)) },
    }
    for (const [k, f] of Object.entries(on)) canvas.addEventListener(k, f)
    return () => { for (const [k, f] of Object.entries(on)) canvas.removeEventListener(k, f) }
  }, [canvas, send])

  const typeText = (text: string) => {
    if (!live) return
    for (const st of typingSteps(text)) {
      if ('key' in st) { const k = st.key === 'Enter' ? 13 : 9; send(keyMsg(false, k)); send(keyMsg(true, k)) }
      else if (st.cp <= 0xffff) { send(unicodeMsg(false, st.cp)); send(unicodeMsg(true, st.cp)) }
    }
  }

  return (
    <RemoteFrame name={device.name} extra={screen} state={state} live={live} canControl={canControl} screen={canvas}
      waiting={`Connecting to ${device.name}…`} detail={detail}
      confirmText={<>Take control of <b>{device.name}</b>? Your mouse and keyboard will act on that machine, as whoever is signed in there. This is recorded in the audit log.</>}
      onMode={m => void setRemoteMode(m)}
      onCtrlAltDel={null} cadNote="Not over MeshCentral: HyperProx's relay never passes Ctrl+Alt+Del to the machine."
      onType={typeText} onLayout={onLayout} switcher={switcher} onClose={onClose} />
  )
}
