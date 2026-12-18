'use client'

// The host picker's login check: asks the API to sign in to each host's saved login and back out, and fills the
// answers in as they stream back (POST /api/terminal/login-check, one NDJSON line per host). Runs once when the
// picker opens and its host list is known; "Check again" asks for fresh answers. A viewer may not run it (403):
// every flag then stays "not checked", with no button.

import { useCallback, useEffect, useRef, useState } from 'react'
import { ndjsonReader, statusFromLine, type LoginStatus } from '@/lib/deck/login-status'

export function useLoginStatus(ids: string[]) {
  const [statuses, setStatuses] = useState<Record<string, LoginStatus>>({})
  const [checking, setChecking] = useState(false)
  const [allowed,  setAllowed]  = useState(true)
  const [notice,   setNotice]   = useState<string | null>(null)
  const abort = useRef<AbortController | null>(null)
  const key = [...ids].sort().join(',')

  const run = useCallback(async (fresh: boolean) => {
    const list = key ? key.split(',') : []
    if (!list.length) return
    abort.current?.abort()
    const ctl = new AbortController()
    abort.current = ctl
    setChecking(true); setNotice(null)
    if (fresh) setStatuses(s => { const n = { ...s }; for (const id of list) delete n[id]; return n })
    try {
      const res = await fetch('/api/terminal/login-check', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: list, fresh }), signal: ctl.signal,
      })
      if (res.status === 403) { setAllowed(false); return }
      if (res.status === 429) { setNotice('Checked a moment ago. Try again in a minute.'); return }
      if (!res.ok || !res.body) { setNotice('The login check did not run.'); return }
      const read = ndjsonReader()
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      const take = (lines: any[]) => {
        const got = lines.map(statusFromLine).filter((x): x is NonNullable<typeof x> => !!x)
        if (got.length) setStatuses(s => { const n = { ...s }; for (const g of got) n[g.id] = g.status; return n })
        if (lines.some(l => l?.t === 'error')) setNotice('The login check stopped part-way.')
      }
      for (;;) {
        const { value, done } = await reader.read()
        if (done) { take(read(dec.decode(), true)); break }
        take(read(dec.decode(value, { stream: true })))
      }
    } catch (e: any) {
      if (e?.name !== 'AbortError') setNotice('The login check did not run.')
    } finally {
      if (abort.current === ctl) { abort.current = null; setChecking(false) }
    }
  }, [key])

  useEffect(() => { void run(false) }, [run])
  useEffect(() => () => abort.current?.abort(), [])

  return { statuses, checking, allowed, notice, recheck: () => run(true) }
}
