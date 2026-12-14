'use client'

// A remote cluster's dashboard: the same verdict ring, dials, node tiles and storage rings as the home dashboard
// (components/dashboard/GlanceView), read from that cluster's own Proxmox. The page's path names the cluster, so
// every call here carries it (lib/api.ts) and the API answers from that cluster only. Live numbers come from polling,
// since the live feed (WebSocket) is the home cluster's.

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { apiJson } from '@/lib/api'
import { Glance, type FastData, type SlowData } from '@/components/dashboard/GlanceView'
import { Notice, BusyNote } from '@/components/vault/ui'
import { styles as vs } from '@/components/visual/kit'
import { toolsHref } from '@/lib/cluster-scope'

export function RemoteDashboard({ clusterId, clusterName }: { clusterId: string; clusterName: string }) {
  const [fast, setFast] = useState<FastData | null>(null)
  const [slow, setSlow] = useState<SlowData | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [at, setAt] = useState<Date | null>(null)

  const load = useCallback(async () => {
    const r = await apiJson<{ data: any }>('/api/proxmox/summary')
    if (!r.ok) { setErr(r.error ?? `${clusterName} did not answer.`); return }
    const d = r.body!.data
    setFast({ nodes: d.nodes, vms: d.vms, gpu: null, cluster: d.cluster, storage: d.storage ?? [], clusterName: d.clusterName ?? null })
    setSlow({ ceph: d.ceph, osds: d.osds ?? [], ha: [], services: { npm: { connected: false, state: 'not-configured' } } })
    setAt(new Date()); setErr(null)
  }, [clusterName])
  useEffect(() => { void load(); const t = setInterval(load, 15_000); return () => clearInterval(t) }, [load])

  if (!fast) return err
    ? <Notice kind="error">Could not read {clusterName}: {err} <button type="button" onClick={() => { setErr(null); void load() }} className={vs.btn}>Try again</button></Notice>
    : <BusyNote>Reading {clusterName}…</BusyNote>

  return (
    <div className={vs.page} style={{ padding: 0 }}>
      {err && <Notice kind="warn">Could not refresh ({err}). Showing the last reading.</Notice>}
      {/* The label is the one Proxmox's own cluster name: a remote that has none (a single node) uses the name it was added under. */}
      <Glance fast={fast} slow={slow} clusterLabel={clusterName} lastSync={at} alerts={[]} alertsDown={false} />
      <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
        Guests, tasks, hardware, files and server settings are under <Link href={toolsHref(clusterId)} style={{ color: 'var(--remote)', fontWeight: 600 }}>Server tools ›</Link>
        {' '}Alerts and trend lines need monitoring set up on {clusterName}.
      </p>
    </div>
  )
}
