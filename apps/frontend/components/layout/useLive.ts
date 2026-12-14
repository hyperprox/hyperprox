'use client'

import { useEffect, useState } from 'react'
import { useSession } from '@/lib/session'

/** Live while HyperProx answers (the session asks every 15 seconds); Offline when the browser is offline or it does not. */
export function useLive(): 'live' | 'offline' | 'connecting' {
  const { status, apiUp } = useSession()
  const [online, setOnline] = useState(true)
  // Ten seconds with no answer from HyperProx: show "Offline" instead of "Connecting" for ever.
  const [stalled, setStalled] = useState(false)
  useEffect(() => {
    if (status) { setStalled(false); return }
    const t = setTimeout(() => setStalled(true), 10_000)
    return () => clearTimeout(t)
  }, [status])
  useEffect(() => {
    const on = () => setOnline(navigator.onLine)
    on()
    window.addEventListener('online', on)
    window.addEventListener('offline', on)
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', on) }
  }, [])
  if (!online || apiUp === false) return 'offline'
  return status ? 'live' : stalled ? 'offline' : 'connecting'
}
