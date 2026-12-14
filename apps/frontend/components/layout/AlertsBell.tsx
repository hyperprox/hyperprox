'use client'

// The alerts bell: the number of alerts firing now, and the recent ones when it is opened. It reads the same three
// sources the Monitoring page merges (Prometheus's alerts, the website alerts, Ceph's health checks less the
// accepted ones) through the same mergeAlerts, every minute while someone is signed in, so the two counts agree.

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { PopPanel } from '@/components/Popover'
import { useSession } from '@/lib/session'
import { apiJson } from '@/lib/api'
import { alertSummary, mergeAlerts, type BellAlert } from '@/lib/shell-alerts'
import type { CephReading } from '@/lib/monitoring-title'
import { fetchSiteAlerts, siteAlertAsMonitoringAlert } from '@/components/sites/metrics/WebsitesPanel'
import s from './shell.module.css'

async function readAlerts(): Promise<BellAlert[] | null> {
  const [prom, site, ceph, accepted] = await Promise.all([
    apiJson<{ data: BellAlert[] }>('/api/prometheus/alerts'),
    fetchSiteAlerts().catch(() => []),
    apiJson<{ data: CephReading }>('/api/proxmox/ceph/status'),
    apiJson<{ data: Record<string, unknown> }>('/api/accepted-warnings'),
  ])
  return mergeAlerts<BellAlert>(
    prom.ok && Array.isArray(prom.body?.data) ? prom.body!.data : null,
    site.map(siteAlertAsMonitoringAlert),
    ceph.ok ? ceph.body?.data : null,
    accepted.ok ? accepted.body?.data : {},
  )
}

export function AlertsBell() {
  const { status } = useSession()
  const signedIn = !!status?.user && !status.locked
  const [alerts, setAlerts] = useState<BellAlert[] | null>(null)
  const [open, setOpen] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!signedIn) return
    let alive = true
    const read = () => readAlerts().then(a => { if (alive) setAlerts(a) }).catch(() => { if (alive) setAlerts(null) })
    void read()
    const t = setInterval(read, 60_000)
    return () => { alive = false; clearInterval(t) }
  }, [signedIn])
  const sum = alertSummary(alerts)
  return (
    <>
      <button ref={btn} type="button" className={s.barBtn} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(o => !o)}
        aria-label={sum.label} title={sum.label} data-tone={sum.tone}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10.3 20a2 2 0 0 0 3.4 0" /></svg>
        {sum.count > 0 && <span className={s.badge} data-tone={sum.tone} aria-hidden>{sum.count > 99 ? '99+' : sum.count}</span>}
      </button>
      {open && (
        <PopPanel anchor={btn} onClose={() => setOpen(false)} role="dialog" label="Recent alerts" className={s.pop}>
          <div className={s.popHead}>Alerts</div>
          {sum.recent.length === 0
            ? <div className={s.popEmpty}>{alerts === null ? 'Alerts are not available right now.' : 'Nothing is firing.'}</div>
            : <ul className={s.alertList}>{sum.recent.map((a, i) => (
                <li key={`${a.name}-${a.node ?? ''}-${i}`} data-tone={a.severity === 'critical' ? 'crit' : a.severity === 'warning' ? 'warn' : 'info'}>
                  <i aria-hidden />
                  <div><b>{a.name}{a.node ? ` · ${a.node}` : ''}</b>{a.summary && <span>{a.summary}</span>}</div>
                </li>))}
              </ul>}
          <Link href="/monitoring" className={s.popLink} onClick={() => setOpen(false)}>Open Monitoring</Link>
        </PopPanel>
      )}
    </>
  )
}
