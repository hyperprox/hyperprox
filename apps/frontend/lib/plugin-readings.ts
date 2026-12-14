'use client'

// One shared reader of the plug-ins' live readings (GET /api/plugins, then each set-up plug-in's /data). The dashboard's
// plug-in grid and the bell both use it, so a page with both asks each plug-in once, not twice. It reads every 30 seconds
// while anyone is listening and the tab is visible, and keeps the last good reading when a try fails (`stale`).
import { useEffect, useState } from 'react'
import { failureText } from './api'

export interface PluginReadingCard {
  id: string; name: string; icon: string; hasDetail: boolean
  headline?: string; loading?: boolean; tone?: 'good' | 'warn' | 'bad'; code?: string
  rows?: Array<{ label: string; value: string; tone?: 'good' | 'warn' | 'bad' }>
  error?: string; off?: boolean
}
export interface PluginReadings { cards: PluginReadingCard[] | null; stale: boolean; at: number | null }

let state: PluginReadings = { cards: null, stale: false, at: null }
const listeners = new Set<(s: PluginReadings) => void>()
let timer: ReturnType<typeof setInterval> | null = null
let busy = false
const set = (next: PluginReadings) => { state = next; listeners.forEach(l => l(state)) }

async function load(): Promise<void> {
  if (busy) return
  busy = true
  try {
    const list = await fetch('/api/plugins').then(r => r.json())
    if (!list.success) { set({ ...state, stale: true }); return }
    const next = await Promise.all((list.data as any[]).map(async (p): Promise<PluginReadingCard> => {
      const base = { id: p.id, name: p.name, icon: p.icon, hasDetail: p.hasDetail }
      if (!p.configured) return { ...base, off: true }
      try {
        const d = await fetch(`/api/plugins/${p.id}/data`).then(r => r.json())
        const data = d?.data ?? {}
        return data.ok
          ? { ...base, headline: data.headline, tone: data.tone, rows: data.rows }
          : data.loading ? { ...base, headline: 'Reading…', loading: true } : { ...base, error: data.error, code: data.code }
      } catch (e: any) { return { ...base, error: failureText(e) } }
    }))
    set({ cards: next, stale: false, at: Date.now() })
    // A card the server is still reading asks again in a few seconds, not at the next 30 s turn.
    if (next.some(c => c.loading)) setTimeout(() => { if (listeners.size && !document.hidden) void load() }, 3000)
  } catch { set({ ...state, stale: true }) }
  finally { busy = false }
}

function start() {
  if (timer) return
  void load()
  timer = setInterval(() => { if (!document.hidden) void load() }, 30_000)
  document.addEventListener('visibilitychange', onShow)
}
const onShow = () => { if (!document.hidden && listeners.size) void load() }
function stop() {
  if (timer) clearInterval(timer)
  timer = null
  document.removeEventListener('visibilitychange', onShow)
}

export function usePluginReadings(enabled = true): PluginReadings {
  const [s, setS] = useState<PluginReadings>(state)
  useEffect(() => {
    if (!enabled) return
    listeners.add(setS)
    setS(state)
    start()
    return () => { listeners.delete(setS); if (!listeners.size) stop() }
  }, [enabled])
  return s
}
