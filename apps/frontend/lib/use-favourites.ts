'use client'

// The signed-in person's pinned menu pages: the browser's copy first (instant), then the server's (it follows the
// person across devices). A change is shown at once and sent to the server; if that fails the browser keeps it.

import { useCallback, useEffect, useRef, useState } from 'react'
import { favKey, parseFavs } from './favourites'

// The public demo keeps nothing on a server (every change there is refused with a dialog): favourites stay in the browser.
const DEMO = process.env.NEXT_PUBLIC_HYPERPROX_DEMO === '1'

export function useFavourites(email: string | undefined): { favs: string[]; set: (next: string[]) => void } {
  const [favs, setFavs] = useState<string[]>([])
  const mine = useRef(email)
  mine.current = email

  useEffect(() => {
    let alive = true
    try { setFavs(parseFavs(localStorage.getItem(favKey(email)))) } catch { /* private mode */ }
    if (!email || DEMO) return
    fetch('/api/auth/prefs').then(r => (r.ok ? r.json() : null)).then(j => {
      if (!alive || !j?.ok) return
      const list = parseFavs(j?.data?.favourites)
      setFavs(list)
      try { localStorage.setItem(favKey(email), JSON.stringify(list)) } catch { /* private mode */ }
    }).catch(() => { /* the browser's copy stands */ })
    return () => { alive = false }
  }, [email])

  const set = useCallback((next: string[]) => {
    setFavs(next)
    try { localStorage.setItem(favKey(mine.current), JSON.stringify(next)) } catch { /* private mode */ }
    if (DEMO) return
    fetch('/api/auth/prefs', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ favourites: next }) }).catch(() => { /* kept in this browser */ })
  }, [])

  return { favs, set }
}
