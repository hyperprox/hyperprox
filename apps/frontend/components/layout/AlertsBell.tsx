'use client'

// The bell: everything that needs attention, from every cluster, and the number of items on it. The sources are the
// alerts Monitoring merges (Prometheus's, the websites', Ceph's health checks less the accepted ones, through the same
// mergeAlerts), the all-clusters lines (security updates and the like, from /api/clusters/overview) and the plug-ins
// that have a problem. Accepted warnings are in none of them. Read every minute while someone is signed in.
//
// Items can be cleared, one by one or all at once. A cleared item is hidden as it stands and comes back when it
// changes or gets worse; a critical one also comes back after 24 hours (lib/bell-dismiss.ts). The badge counts what
// is shown. Each person's cleared items are kept on the server with their preferences (/api/auth/prefs).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { PopPanel } from '@/components/Popover'
import { useSession } from '@/lib/session'
import { apiJson } from '@/lib/api'
import { mergeAlerts, type BellAlert } from '@/lib/shell-alerts'
import { bellSummary, mergeBellItems, withoutAcceptedCephAlert, type BellItem, type ClusterAttentionIn } from '@/lib/bell-items'
import { normaliseDismissed, splitCleared, withCleared, withRestored, type BellDismissal } from '@/lib/bell-dismiss'
import { usePluginReadings } from '@/lib/plugin-readings'
import type { CephReading } from '@/lib/monitoring-title'
import { fetchSiteAlerts, siteAlertAsMonitoringAlert } from '@/components/sites/metrics/WebsitesPanel'
import s from './shell.module.css'

async function readAlerts(): Promise<{ alerts: BellAlert[] | null; attention: ClusterAttentionIn[] | null; multi: boolean }> {
  const [prom, site, ceph, accepted, overview] = await Promise.all([
    apiJson<{ data: BellAlert[] }>('/api/prometheus/alerts'),
    fetchSiteAlerts().catch(() => []),
    apiJson<{ data: CephReading }>('/api/proxmox/ceph/status'),
    apiJson<{ data: Record<string, unknown> }>('/api/accepted-warnings'),
    apiJson<{ data: { panels: unknown[]; attention: ClusterAttentionIn[] } }>('/api/clusters/overview'),
  ])
  return {
    alerts: withoutAcceptedCephAlert(mergeAlerts<BellAlert>(
      prom.ok && Array.isArray(prom.body?.data) ? prom.body!.data : null,
      site.map(siteAlertAsMonitoringAlert),
      ceph.ok ? ceph.body?.data : null,
      accepted.ok ? accepted.body?.data : {},
    ) as BellAlert[] | null, ceph.ok ? ceph.body?.data : null, accepted.ok ? accepted.body?.data : {}),
    attention: overview.ok ? overview.body?.data?.attention ?? [] : null,
    multi: overview.ok ? (overview.body?.data?.panels?.length ?? 0) > 1 : false,
  }
}

// The demo keeps no preferences (its API has none), so there cleared items last only until the page is reloaded.
const DEMO = process.env.NEXT_PUBLIC_HYPERPROX_DEMO === '1'

/** This person's cleared items: read once on sign-in, saved whole on every change (the screen changes first). */
function useBellDismissed(signedIn: boolean) {
  const [list, setList] = useState<BellDismissal[]>([])
  useEffect(() => {
    if (!signedIn || DEMO) return
    let alive = true
    // The body is read even on an error answer: one left unread keeps the request open in the browser.
    fetch('/api/auth/prefs').then(r => r.json().then(j => (r.ok ? j : null))).then(j => { if (alive && j?.data) setList(normaliseDismissed(j.data.bellDismissed)) }).catch(() => {})
    return () => { alive = false }
  }, [signedIn])
  const save = useCallback((next: BellDismissal[]) => {
    setList(next)
    if (DEMO) return
    fetch('/api/auth/prefs', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bellDismissed: next }) })
      .then(r => r.text()).catch(() => { /* shown cleared here until the next reload */ })
  }, [])
  return { list, save }
}

const X = () => <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" aria-hidden><path d="M4 4l8 8M12 4l-8 8" /></svg>

export function AlertsBell() {
  const { status } = useSession()
  const signedIn = !!status?.user && !status.locked
  const [read, setRead] = useState<Awaited<ReturnType<typeof readAlerts>> | null>(null)
  const [open, setOpen] = useState(false)
  const [showCleared, setShowCleared] = useState(false)
  const [undo, setUndo] = useState<{ before: BellDismissal[]; n: number } | null>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const plugins = usePluginReadings(signedIn)
  const dismissed = useBellDismissed(signedIn)
  useEffect(() => {
    if (!signedIn) return
    let alive = true
    const go = () => readAlerts().then(a => { if (alive) setRead(a) }).catch(() => { if (alive) setRead(null) })
    void go()
    const t = setInterval(go, 60_000)
    return () => { alive = false; clearInterval(t) }
  }, [signedIn])
  // The Undo offer after "Clear all" lasts ten seconds.
  useEffect(() => { if (!undo) return; const t = setTimeout(() => setUndo(null), 10_000); return () => clearTimeout(t) }, [undo])
  // Nothing is claimed until something was read: "nothing needs attention" needs a reading behind it.
  const items = useMemo(() => read === null ? null : mergeBellItems({ alerts: read.alerts, attention: read.attention, plugins: plugins.cards, multi: read.multi }), [read, plugins.cards])
  const { shown, cleared } = useMemo(() => splitCleared(items, dismissed.list, Date.now()), [items, dismissed.list])
  const sum = bellSummary(shown)

  const clear = (these: BellItem[]) => { if (items) dismissed.save(withCleared(dismissed.list, these, items, Date.now())) }
  const clearAll = () => { if (!shown?.length) return; setUndo({ before: dismissed.list, n: shown.length }); clear(shown) }
  const restore = (these: BellItem[]) => dismissed.save(withRestored(dismissed.list, these))

  return (
    <>
      <button ref={btn} type="button" className={s.barBtn} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(o => !o)}
        aria-label={sum.label} title={sum.label} data-tone={sum.tone}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10.3 20a2 2 0 0 0 3.4 0" /></svg>
        {sum.count > 0 && <span className={s.badge} data-tone={sum.tone} aria-hidden>{sum.count > 99 ? '99+' : sum.count}</span>}
      </button>
      {open && (
        <PopPanel anchor={btn} onClose={() => setOpen(false)} role="dialog" label="Needs attention" className={s.pop}>
          <div className={s.popHeadRow}>
            <div className={s.popHead}>Needs attention</div>
            {!!shown?.length && (
              <button type="button" className={s.popClearAll} onClick={clearAll} title="Hide every item until it changes or gets worse">Clear all</button>
            )}
          </div>
          {!shown || shown.length === 0
            ? <div className={s.popEmpty}>{shown === null ? 'This is not available right now.' : cleared.length ? 'Nothing new needs attention.' : 'Nothing needs attention.'}</div>
            : <ul className={s.alertList}>{shown.map(a => (
                <li key={a.key} data-tone={a.tone}>
                  <i aria-hidden />
                  <div><b>{a.title}</b>{a.detail && <span>{a.detail}</span>}
                    <Link href={a.href} className={s.alertGo} onClick={() => setOpen(false)}>{a.hrefLabel} <span aria-hidden>→</span></Link></div>
                  <button type="button" className={s.alertClear} onClick={() => clear([a])} aria-label={`Clear: ${a.title}`}
                    title={a.tone === 'crit' ? 'Clear: hidden until it changes or gets worse, or for 24 hours' : 'Clear: hidden until it changes or gets worse'}><X /></button>
                </li>))}
              </ul>}
          {undo && (
            <div role="status" className={s.popUndo}>
              <span>Cleared {undo.n} item{undo.n === 1 ? '' : 's'}.</span>
              <button type="button" onClick={() => { dismissed.save(undo.before); setUndo(null) }}>Undo</button>
            </div>
          )}
          {cleared.length > 0 && (
            <div className={s.popCleared}>
              <button type="button" className={s.popClearedToggle} aria-expanded={showCleared} onClick={() => setShowCleared(v => !v)}>
                {showCleared ? 'Hide cleared' : `Show cleared (${cleared.length})`}
              </button>
              {showCleared && (
                <>
                  <ul className={`${s.alertList} ${s.alertListCleared}`}>{cleared.map(a => (
                    <li key={a.key} data-tone={a.tone}>
                      <i aria-hidden />
                      <div><b>{a.title}</b>{a.detail && <span>{a.detail}</span>}</div>
                      <button type="button" className={s.alertRestore} onClick={() => restore([a])} aria-label={`Bring back: ${a.title}`}>Bring back</button>
                    </li>))}
                  </ul>
                  <button type="button" className={s.popClearedToggle} onClick={() => { restore(cleared); setShowCleared(false) }}>Bring all back</button>
                </>
              )}
            </div>
          )}
          <Link href="/monitoring" className={s.popLink} onClick={() => setOpen(false)}>Open Monitoring</Link>
        </PopPanel>
      )}
    </>
  )
}
