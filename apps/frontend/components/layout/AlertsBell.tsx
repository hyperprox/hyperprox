'use client'

// The bell: everything that needs attention, from every cluster, and the number of items on it. The sources are the
// alerts Monitoring merges (Prometheus's, the websites', Ceph's health checks less the accepted ones, through the same
// mergeAlerts), the all-clusters lines (security updates and the like, from /api/clusters/overview) and the plug-ins
// that have a problem. Accepted warnings are in none of them. Read every minute while someone is signed in.

import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { PopPanel } from '@/components/Popover'
import { useSession } from '@/lib/session'
import { apiJson } from '@/lib/api'
import { mergeAlerts, type BellAlert } from '@/lib/shell-alerts'
import { bellSummary, mergeBellItems, withoutAcceptedCephAlert, type ClusterAttentionIn } from '@/lib/bell-items'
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

export function AlertsBell() {
  const { status } = useSession()
  const signedIn = !!status?.user && !status.locked
  const [read, setRead] = useState<Awaited<ReturnType<typeof readAlerts>> | null>(null)
  const [open, setOpen] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const plugins = usePluginReadings(signedIn)
  useEffect(() => {
    if (!signedIn) return
    let alive = true
    const go = () => readAlerts().then(a => { if (alive) setRead(a) }).catch(() => { if (alive) setRead(null) })
    void go()
    const t = setInterval(go, 60_000)
    return () => { alive = false; clearInterval(t) }
  }, [signedIn])
  // Nothing is claimed until something was read: "nothing needs attention" needs a reading behind it.
  const items = useMemo(() => read === null ? null : mergeBellItems({ alerts: read.alerts, attention: read.attention, plugins: plugins.cards, multi: read.multi }), [read, plugins.cards])
  const sum = bellSummary(items)
  return (
    <>
      <button ref={btn} type="button" className={s.barBtn} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(o => !o)}
        aria-label={sum.label} title={sum.label} data-tone={sum.tone}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10.3 20a2 2 0 0 0 3.4 0" /></svg>
        {sum.count > 0 && <span className={s.badge} data-tone={sum.tone} aria-hidden>{sum.count > 99 ? '99+' : sum.count}</span>}
      </button>
      {open && (
        <PopPanel anchor={btn} onClose={() => setOpen(false)} role="dialog" label="Needs attention" className={s.pop}>
          <div className={s.popHead}>Needs attention</div>
          {!items || items.length === 0
            ? <div className={s.popEmpty}>{items === null ? 'This is not available right now.' : 'Nothing needs attention.'}</div>
            : <ul className={s.alertList}>{items.map(a => (
                <li key={a.key} data-tone={a.tone}>
                  <i aria-hidden />
                  <div><b>{a.title}</b>{a.detail && <span>{a.detail}</span>}
                    <Link href={a.href} className={s.alertGo} onClick={() => setOpen(false)}>{a.hrefLabel} <span aria-hidden>→</span></Link></div>
                </li>))}
              </ul>}
          <Link href="/monitoring" className={s.popLink} onClick={() => setOpen(false)}>Open Monitoring</Link>
        </PopPanel>
      )}
    </>
  )
}
