'use client'
// A machine's screen beside the Deck's terminals, through MeshCentral. HyperProx relays it: the browser only talks to
// HyperProx (/ws/desktop), never to MeshCentral, and never holds a MeshCentral login or cookie. A session starts
// view-only; "Take control" is a separate, confirmed and audited step, and the server drops keys and mouse until then.

import { useCallback, useEffect, useRef, useState } from 'react'
import { clampDock } from '@/lib/deck/dock'
import { DCMD, DesktopStream, compressionMsg, keyMsg, mouseMsg, refreshMsg, screenPoint, unicodeMsg, unpauseMsg, type DesktopMatch, type MeshDevice } from '@/lib/deck/desktop'
import { wsBase } from '@/lib/ws'
import { desktopChoices, type DesktopVia } from '@/lib/deck/console'
import { ConsoleView } from './ConsoleView'

export interface DesktopTarget {
  /** The Deck host this pane belongs to, or null for a machine picked from the MeshCentral list. */
  hostId: string | null
  hostName: string
  match: DesktopMatch
}

type State = 'opening' | 'ready' | 'closed' | 'error'

const btn = 'rounded border px-2 py-1 text-[12px] disabled:opacity-40'
const btnStyle = { borderColor: 'var(--border-strong)', color: 'var(--text-soft)' }

export function DesktopDock({ target, devices, width, onWidth, onClose, canControl, onLink }: {
  target: DesktopTarget; devices: MeshDevice[]; width: number; onWidth: (w: number) => void; onClose: () => void
  canControl: boolean; onLink: (hostId: string, deviceId: string) => Promise<void>
}) {
  const drag = useRef<{ x: number; w: number } | null>(null)
  useEffect(() => {
    const move = (e: PointerEvent) => { if (drag.current) onWidth(clampDock(drag.current.w + (drag.current.x - e.clientX), window.innerWidth)) }
    const up = () => { drag.current = null; document.body.style.cursor = '' }
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
    return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
  }, [onWidth])
  const device = target.match.device
  const choices = desktopChoices(target.hostId, target.match)
  const [via, setVia] = useState<DesktopVia | null>(choices.preferred)
  const shown = via && choices.options.includes(via) ? via : choices.preferred
  const switcher = choices.options.length > 1 ? <ViaSwitch via={shown!} onVia={setVia} /> : undefined
  return (
    <aside aria-label="Desktop panel" className="relative hidden flex-shrink-0 flex-col border-l md:flex" style={{ width, borderColor: 'var(--border-strong)', background: 'var(--ground)' }}>
      <div role="separator" aria-orientation="vertical" aria-label="Resize the desktop panel" tabIndex={0}
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize"
        onPointerDown={e => { drag.current = { x: e.clientX, w: width }; document.body.style.cursor = 'col-resize'; e.preventDefault() }}
        onKeyDown={e => { if (e.key === 'ArrowLeft') onWidth(clampDock(width + 32, window.innerWidth)); if (e.key === 'ArrowRight') onWidth(clampDock(width - 32, window.innerWidth)) }} />
      {shown === 'mesh' && device
        ? <DesktopView key={device.id} device={device} canControl={canControl} onClose={onClose} switcher={switcher} />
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
                {list.map(d => <option key={d.id} value={d.id} style={{ background: 'var(--surface)' }}>{d.name} · {d.group}{d.online ? '' : ' (offline)'}</option>)}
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
  const canvas = useRef<HTMLCanvasElement>(null)
  const ws = useRef<WebSocket | null>(null)
  const sid = useRef<string | null>(null)
  const size = useRef({ w: 0, h: 0 })
  const [state, setState] = useState<State>('opening')
  const [detail, setDetail] = useState<string | null>(null)
  const [mode, setMode] = useState<'view' | 'control'>('view')
  const [confirm, setConfirm] = useState(false)
  const [screen, setScreen] = useState<string | null>(null)

  const send = useCallback((m: Uint8Array) => { if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(m) }, [])

  useEffect(() => {
    let gone = false
    const stream = new DesktopStream()
    let draw: Promise<void> = Promise.resolve()
    ;(async () => {
      try {
        const s = await post('/api/plugins/meshcentral/desktop/open', { deviceId: device.id })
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
            const cv = canvas.current
            if (!cv) continue
            if (c.cmd === DCMD.SCREEN && 'width' in c) {
              size.current = { w: c.width, h: c.height }
              cv.width = c.width; cv.height = c.height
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
  }, [device.id])

  const setRemoteMode = async (m: 'view' | 'control') => {
    if (!sid.current) return
    try { const r = await post(`/api/plugins/meshcentral/desktop/${sid.current}/mode`, { mode: m }); setMode(r.mode); if (r.mode === 'control') canvas.current?.focus() }
    catch (e: any) { setDetail(e?.message ?? 'That did not work.') }
  }

  // Input reaches the machine only in control mode; the server enforces the same rule.
  const live = mode === 'control' && state === 'ready'
  const lastMove = useRef(0)
  const at = (e: { clientX: number; clientY: number }) => canvas.current ? screenPoint(e.clientX, e.clientY, canvas.current.getBoundingClientRect(), size.current.w, size.current.h) : null
  const buttonOf = (b: number) => (b === 2 ? 'right' : b === 1 ? 'middle' : 'left') as 'left' | 'right' | 'middle'

  const dot = state === 'ready' ? 'var(--good)' : state === 'opening' ? 'var(--warn)' : state === 'error' ? 'var(--crit)' : 'var(--text-dim)'
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Bar title={device.name} onClose={onClose}
        sub={<span className="inline-flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-full" style={{ background: dot }} />
          {state === 'opening' ? 'Connecting…' : state === 'ready' ? (live ? 'You are in control' : 'View only') : state === 'error' ? 'Failed' : 'Disconnected'}
          {screen && state === 'ready' ? ` · ${screen}` : ''}</span>}>
        {switcher}
        {state === 'ready' && canControl && (live
          ? <button className={btn} style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }} onClick={() => void setRemoteMode('view')}>Stop control</button>
          : <button className={btn} style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }} onClick={() => setConfirm(true)}>Take control</button>)}
      </Bar>
      {confirm && (
        <div role="dialog" aria-label="Take control" className="m-3 rounded border p-3 text-[13px]" style={{ borderColor: 'var(--warn)', color: 'var(--text-soft)', background: 'var(--surface)' }}>
          <p>Take control of <b>{device.name}</b>? Your mouse and keyboard will act on that machine, as whoever is signed in there. This is recorded in the audit log.</p>
          <div className="mt-2 flex gap-2">
            <button className={btn} style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }} onClick={() => { setConfirm(false); void setRemoteMode('control') }}>Take control</button>
            <button className={btn} style={btnStyle} onClick={() => setConfirm(false)}>Cancel</button>
          </div>
        </div>
      )}
      <div className="relative min-h-0 flex-1" style={{ background: '#000' }}>
        <canvas ref={canvas} tabIndex={live ? 0 : -1} aria-label={`Screen of ${device.name}`}
          className="h-full w-full object-contain outline-none" style={{ cursor: live ? 'default' : 'not-allowed', outline: live ? '2px solid var(--warn)' : undefined, outlineOffset: -2 }}
          onContextMenu={e => { if (live) e.preventDefault() }}
          onPointerMove={e => { if (!live) return; const t = performance.now(); if (t - lastMove.current < 33) return; lastMove.current = t; const p = at(e); if (p) send(mouseMsg('move', p.x, p.y)) }}
          onPointerDown={e => { if (!live) return; canvas.current?.focus(); const p = at(e); if (p) send(mouseMsg('down', p.x, p.y, buttonOf(e.button))) }}
          onPointerUp={e => { if (!live) return; const p = at(e); if (p) send(mouseMsg('up', p.x, p.y, buttonOf(e.button))) }}
          onWheel={e => { if (!live) return; const p = at(e); if (p) send(mouseMsg('wheel', p.x, p.y, 'left', -Math.sign(e.deltaY) * 120)) }}
          onKeyDown={e => {
            if (!live) return
            e.preventDefault()
            if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) send(unicodeMsg(false, e.key.charCodeAt(0)))
            else send(keyMsg(false, e.keyCode))
          }}
          onKeyUp={e => {
            if (!live) return
            e.preventDefault()
            if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) send(unicodeMsg(true, e.key.charCodeAt(0)))
            else send(keyMsg(true, e.keyCode))
          }} />
        {state !== 'ready' && (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-[13px]" style={{ color: 'var(--text-soft)' }}>
            {state === 'opening' ? `Connecting to ${device.name}…` : detail ?? 'The desktop session ended.'}
          </div>
        )}
        {state === 'ready' && detail && <div className="absolute bottom-2 left-2 right-2 rounded px-2 py-1 text-[12px]" style={{ background: 'var(--surface)', color: 'var(--text-soft)' }}>{detail}</div>}
      </div>
    </div>
  )
}
