'use client'
// A Proxmox guest's console in the Deck, drawn by noVNC (bundled with HyperProx, never from a CDN). HyperProx's API
// asks Proxmox for the console and signs in to it itself; the browser talks only to HyperProx (/ws/console) and never
// sees a Proxmox ticket or needs a Proxmox login. View-only until Take control, which is confirmed and audited; the
// server drops keys and mouse until then, whatever this page sends.

import { useCallback, useEffect, useRef, useState } from 'react'
import { wsBase } from '@/lib/ws'
import { vncChannel } from '@/lib/deck/console'
import { typingSteps, vncKeysym, type Scale } from '@/lib/deck/fullscreen'
import { RemoteFrame, type FrameState } from './RemoteFrame'

async function post(url: string, body?: unknown): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
  const j = await r.json().catch(() => ({}))
  if (!r.ok || !j.success) throw new Error(j.error ?? `HTTP ${r.status}`)
  return j.data
}

export function ConsoleView({ guestId, guestName, canControl, onClose, switcher }: {
  guestId: string; guestName: string; canControl: boolean; onClose: () => void; switcher?: React.ReactNode
}) {
  // noVNC draws into this element. It is made once and moved (panel, full screen, pop-out), never re-created.
  const [screen] = useState<HTMLDivElement | null>(() => {
    if (typeof document === 'undefined') return null
    const d = document.createElement('div'); d.setAttribute('aria-label', `Console of ${guestName}`); d.style.cssText = 'position:absolute;inset:0'
    return d
  })
  const rfb = useRef<any>(null)
  const sid = useRef<string | null>(null)
  const scale = useRef<Scale>('fit')
  const [state, setState] = useState<FrameState>('opening')
  const [detail, setDetail] = useState<string | null>(null)
  const [mode, setMode] = useState<'view' | 'control'>('view')
  const [remoteClip, setRemoteClip] = useState<string | null>(null)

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
          if (f.t === 'status' && f.state === 'ready' && !rfb.current && screen) {
            const { default: RFB } = await import('@novnc/novnc')
            if (gone) return
            const r = new RFB(screen, ch.channel as any, { shared: true })
            r.viewOnly = true
            r.scaleViewport = scale.current === 'fit'
            r.background = '#000'
            r.addEventListener('connect', () => setState('ready'))
            r.addEventListener('disconnect', () => setState(s0 => (s0 === 'error' ? s0 : 'closed')))
            r.addEventListener('clipboard', (e: any) => { if (typeof e?.detail?.text === 'string') setRemoteClip(e.detail.text) })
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
  }, [guestId, screen])

  const setRemoteMode = async (m: 'view' | 'control') => {
    if (!sid.current) return
    try {
      const r = await post(`/api/console/${sid.current}/mode`, { mode: m })
      setMode(r.mode)
      if (rfb.current) { rfb.current.viewOnly = r.mode !== 'control'; if (r.mode === 'control') rfb.current.focus() }
    } catch (e: any) { setDetail(e?.message ?? 'That did not work.') }
  }

  const live = mode === 'control' && state === 'ready'
  useEffect(() => { if (screen) screen.style.cursor = live ? '' : 'not-allowed' }, [screen, live])
  // Setting scaleViewport again makes noVNC measure its element afresh (after a move, a resize or a scale change).
  const onLayout = useCallback((s: Scale) => { scale.current = s; if (rfb.current) rfb.current.scaleViewport = s === 'fit' }, [])
  return (
    <RemoteFrame name={guestName} label="Proxmox console" state={state} live={live} canControl={canControl} screen={screen}
      waiting={`Opening the console of ${guestName}…`} detail={detail}
      confirmText={<>Take control of <b>{guestName}</b>’s console? Your keyboard and mouse will act on it, as whoever is signed in on that console. This is recorded in the audit log.</>}
      onMode={m => void setRemoteMode(m)}
      onCtrlAltDel={() => rfb.current?.sendCtrlAltDel()}
      onType={text => { const r = rfb.current; if (!r || !live) return; for (const st of typingSteps(text)) r.sendKey(vncKeysym(st), null) }}
      remoteClip={remoteClip} onLayout={onLayout} switcher={switcher} onClose={onClose} />
  )
}
