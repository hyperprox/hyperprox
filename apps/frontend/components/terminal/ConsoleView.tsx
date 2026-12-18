'use client'
// A Proxmox guest's console in the Deck, drawn by noVNC (bundled with HyperProx, never from a CDN). HyperProx's API
// asks Proxmox for the console and signs in to it itself; the browser talks only to HyperProx (/ws/console) and never
// sees a Proxmox ticket or needs a Proxmox login. View-only until Take control, which is confirmed and audited; the
// server drops keys and mouse until then, whatever this page sends.

import { useEffect, useRef, useState } from 'react'
import { wsBase } from '@/lib/ws'
import { vncChannel } from '@/lib/deck/console'

type State = 'opening' | 'ready' | 'closed' | 'error'

const btn = 'rounded border px-2 py-1 text-[12px] disabled:opacity-40'
const btnStyle = { borderColor: 'var(--border-strong)', color: 'var(--text-soft)' }

async function post(url: string, body?: unknown): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
  const j = await r.json().catch(() => ({}))
  if (!r.ok || !j.success) throw new Error(j.error ?? `HTTP ${r.status}`)
  return j.data
}

export function ConsoleView({ guestId, guestName, canControl, onClose, switcher }: {
  guestId: string; guestName: string; canControl: boolean; onClose: () => void; switcher?: React.ReactNode
}) {
  const screen = useRef<HTMLDivElement>(null)
  const rfb = useRef<any>(null)
  const sid = useRef<string | null>(null)
  const [state, setState] = useState<State>('opening')
  const [detail, setDetail] = useState<string | null>(null)
  const [mode, setMode] = useState<'view' | 'control'>('view')
  const [confirm, setConfirm] = useState(false)

  useEffect(() => {
    let gone = false
    let ws: WebSocket | null = null
    ;(async () => {
      try {
        const s = await post('/api/console/open', { target: guestId })
        if (gone) { void post(`/api/console/${s.id}/close`).catch(() => {}); return }
        sid.current = s.id
        const sock = new WebSocket(`${wsBase()}/console/connect?id=${encodeURIComponent(s.id)}`)
        sock.binaryType = 'arraybuffer'
        ws = sock
        const ch = vncChannel(d => { if (sock.readyState === WebSocket.OPEN) sock.send(d) }, () => sock.close())
        sock.onmessage = async ev => {
          if (typeof ev.data !== 'string') { ch.deliver(ev.data as ArrayBuffer); return }
          let f: any
          try { f = JSON.parse(ev.data) } catch { return }
          if (f.t === 'status' && f.state === 'ready' && !rfb.current && screen.current) {
            const { default: RFB } = await import('@novnc/novnc')
            if (gone || !screen.current) return
            const r = new RFB(screen.current, ch.channel as any, { shared: true })
            r.viewOnly = true
            r.scaleViewport = true
            r.background = '#000'
            r.addEventListener('connect', () => setState('ready'))
            r.addEventListener('disconnect', () => setState(s0 => (s0 === 'error' ? s0 : 'closed')))
            rfb.current = r
            sock.send(JSON.stringify({ t: 'start' }))
          } else if (f.t === 'status' && f.state === 'closed') {
            setState(s0 => (s0 === 'opening' ? 'error' : 'closed')); setDetail(f.detail ?? null)
          } else if (f.t === 'mode') {
            setMode(f.mode); if (rfb.current) rfb.current.viewOnly = f.mode !== 'control'
            if (f.detail) setDetail(f.detail)
          }
        }
        sock.onclose = e => { ch.closed({ code: e.code, reason: e.reason, wasClean: e.wasClean }); setState(s0 => (s0 === 'error' ? s0 : 'closed')); setMode('view') }
      } catch (e: any) {
        if (!gone) { setState('error'); setDetail(e?.message ?? 'The console could not be opened.') }
      }
    })()
    return () => {
      gone = true
      try { rfb.current?.disconnect() } catch { /* gone */ }
      rfb.current = null
      try { ws?.close() } catch { /* gone */ }
      if (sid.current) void post(`/api/console/${sid.current}/close`).catch(() => {})
    }
  }, [guestId])

  const setRemoteMode = async (m: 'view' | 'control') => {
    if (!sid.current) return
    try {
      const r = await post(`/api/console/${sid.current}/mode`, { mode: m })
      setMode(r.mode)
      if (rfb.current) { rfb.current.viewOnly = r.mode !== 'control'; if (r.mode === 'control') rfb.current.focus() }
    } catch (e: any) { setDetail(e?.message ?? 'That did not work.') }
  }

  const live = mode === 'control' && state === 'ready'
  const dot = state === 'ready' ? 'var(--good)' : state === 'opening' ? 'var(--warn)' : state === 'error' ? 'var(--crit)' : 'var(--text-dim)'
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-shrink-0 items-center gap-2 border-b px-3 py-2" style={{ borderColor: 'var(--border-strong)' }}>
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-[12px]" style={{ color: 'var(--text)' }}>{guestName}</div>
          <div className="truncate text-[11px]" style={{ color: 'var(--text-dim)' }}>
            <span className="inline-flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-full" style={{ background: dot }} />
              Proxmox console · {state === 'opening' ? 'Connecting…' : state === 'ready' ? (live ? 'You are in control' : 'View only') : state === 'error' ? 'Failed' : 'Disconnected'}</span>
          </div>
        </div>
        {switcher}
        {state === 'ready' && canControl && (live
          ? <button className={btn} style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }} onClick={() => void setRemoteMode('view')}>Stop control</button>
          : <button className={btn} style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }} onClick={() => setConfirm(true)}>Take control</button>)}
        <button className={btn} style={btnStyle} onClick={onClose} aria-label="Close the desktop">Close</button>
      </div>
      {confirm && (
        <div role="dialog" aria-label="Take control" className="m-3 rounded border p-3 text-[13px]" style={{ borderColor: 'var(--warn)', color: 'var(--text-soft)', background: 'var(--surface)' }}>
          <p>Take control of <b>{guestName}</b>’s console? Your keyboard and mouse will act on it, as whoever is signed in on that console. This is recorded in the audit log.</p>
          <div className="mt-2 flex gap-2">
            <button className={btn} style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }} onClick={() => { setConfirm(false); void setRemoteMode('control') }}>Take control</button>
            <button className={btn} style={btnStyle} onClick={() => setConfirm(false)}>Cancel</button>
          </div>
        </div>
      )}
      <div className="relative min-h-0 flex-1" style={{ background: '#000', outline: live ? '2px solid var(--warn)' : undefined, outlineOffset: -2 }}>
        <div ref={screen} aria-label={`Console of ${guestName}`} className="absolute inset-0" style={{ cursor: live ? undefined : 'not-allowed' }} />
        {state !== 'ready' && (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-[13px]" style={{ color: 'var(--text-soft)' }}>
            {state === 'opening' ? `Opening the console of ${guestName}…` : detail ?? 'The console session ended.'}
          </div>
        )}
        {state === 'ready' && detail && <div className="absolute bottom-2 left-2 right-2 rounded px-2 py-1 text-[12px]" style={{ background: 'var(--surface)', color: 'var(--text-soft)' }}>{detail}</div>}
      </div>
    </div>
  )
}
