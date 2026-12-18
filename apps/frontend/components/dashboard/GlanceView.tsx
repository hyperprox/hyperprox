'use client'

// The dashboard's top: the cluster's verdict, its three dials, its nodes, its storage and what is going on. All of it
// is read from the feed the page already has, for the cluster the page is for. The home dashboard (app/dashboard) and a
// remote cluster's (components/clusters/RemoteDashboard.tsx) both draw it.

import { summarizeStorage, serviceState, formatBinaryPair, type ServiceState } from '@/components/dashboard/summaries'
import { Verdict, Dial, NodesPanel, StorageRings, HappeningPanel, NoticeList, type NoticeFix, ReadStamp, type AcceptedRow, useNodeHistory, useNow, useScoped, glance as gl } from '@/components/dashboard/Glance'
import { clusterHealth, liveEvents, liveNotices, storageRows } from '@/lib/dashboard-glance'
import { apiJson } from '@/lib/api'
import { storageCode, STORAGE_WARN_PCT } from '@/lib/storage-accept'
import { buildAttention } from '@/components/dashboard/attention'
import { useEffect, useState } from 'react'
import { Panel as KitPanel } from '@/components/visual/kit'
import type { Accepted } from '@/lib/accepted-warnings'
import type { GPUInfoFull } from '@/components/dashboard/GpuCard'
import type { NodeGPUStatus } from '@/lib/gpu-card'

export interface PVENode { node: string; status: string; cpu: number; maxcpu: number; mem: number; maxmem: number; disk: number; maxdisk: number; uptime: number }
export interface PVEVM   { vmid: number; name: string; status: string; type: 'qemu'|'lxc'; node: string; cpus: number; cpu: number; mem: number; maxmem: number; uptime: number; hastate?: string }
export interface CephStatus { health: { status: string; checks: Record<string,any> }; osdmap: { num_osds: number; num_up_osds: number }; pgmap?: { bytes_total: number; bytes_used: number; bytes_avail: number; data_bytes: number; num_pgs: number } }
export interface CephOSD { id: string; name: string; host: string; status: string; percent_used: number; device_class: string; apply_latency_ms: number }
export interface HAEntry  { id: string; type: string; status: string; node: string; quorate?: number; crm_state?: string; request_state?: string; sid?: string }
export interface GPUInfo  { name: string; vram_total: number; vram_used: number; gpu_util: number; temp: number; power_draw: number; power_limit: number; vram_pct: number; power_pct: number }
export interface ClusterTotals { cpu_used: number; cpu_total: number; cpu_pct: number; mem_used: number; mem_total: number; mem_pct: number; disk_used: number; disk_total: number; disk_pct: number }
export interface ServiceInfo { connected: boolean; state?: ServiceState; url?: string; version?: string; message?: string; total?: number; enabled?: number; disabled?: number; ssl?: number; expiring?: number }
export interface NetworkData { nodes: any[]; ceph_io: any | null; total_in: number; total_out: number }
export interface FastData { nodes: PVENode[]; vms: PVEVM[]; gpu: GPUInfoFull|null; cluster: ClusterTotals; network?: NetworkData; gpuStatus?: NodeGPUStatus[]; storage?: any[]; clusterName?: string|null }
export interface SlowData { ceph: CephStatus|null; osds: CephOSD[]; ha: HAEntry[]; services: { npm: ServiceInfo; grafana?: ServiceInfo; prometheus?: ServiceInfo } }

export interface FiringAlert { name: string; severity: string; state: string; node: string; summary: string; description: string; firedAt?: string }

export function attentionInputOf(fast: FastData, slow: SlowData | null, alerts: FiringAlert[] | null, accepted?: Accepted | null) {
  const ha = Array.isArray(slow?.ha) ? slow!.ha : []
  const quorum = ha.find(h => h.type === 'quorum')
  const stor = summarizeStorage(fast.storage)
  const unreachable: Array<{ key: string; name: string; message?: string }> = []
  if (slow) {
    for (const [k, name] of [['npm', 'Nginx Proxy Manager'], ['grafana', 'Grafana'], ['prometheus', 'Prometheus']] as const) {
      const info = slow.services[k]
      if (info && serviceState(info) === 'unreachable') unreachable.push({ key: k, name, message: info.message })
    }
  }
  return {
    nodes: fast.nodes, quorate: quorum ? !!quorum.quorate : null, ceph: slow?.ceph?.health ?? null,
    storagePct: stor.total > 0 ? stor.pct : null, fullestStorage: stor.fullest, storages: storageRows(fast.storage).map(r => ({ name: r.name, pct: r.pct })), ha: slow?.ha ?? null, unreachable, alerts, accepted,
  }
}

export function Glance({ fast, slow, clusterLabel, lastSync, alerts, alertsDown, accepted, acceptor }: { fast: FastData; slow: SlowData | null; clusterLabel: string; lastSync: Date | null; alerts: FiringAlert[] | null; alertsDown?: boolean; accepted?: Accepted | null
  /** Accepting is the home cluster's (its accepted-warnings list); a remote cluster's dashboard passes none and shows no button. */
  acceptor?: { accept: (code: string) => Promise<void>; unaccept: (code: string) => Promise<void>; busy: string | null; error: string | null } }) {
  const now = useNow()
  const history = useNodeHistory()
  const online = fast.nodes.filter(n => n.status === 'online').length
  const stor = summarizeStorage(fast.storage)
  const storagePct = stor.total > 0 ? stor.pct : fast.cluster.disk_pct
  const quorum = (Array.isArray(slow?.ha) ? slow!.ha : []).find(h => h.type === 'quorum')
  // The accepted warnings are left out here (tone "off"), the same as in the bell.
  const to = useScoped()
  // A link in the list stays on the cluster being looked at.
  const items = buildAttention(attentionInputOf(fast, slow, alerts, accepted))
  const rows = storageRows(fast.storage, accepted)
  const events = liveEvents(items).map(e => (e.href ? { ...e, href: to(e.href) } : e))
  const notices = liveNotices(items)
  const fix = useScrapeFixes(acceptor ? notices.map(n => n.node).join(',') : '')
  const health = clusterHealth({ nodesOnline: online, nodesTotal: fast.nodes.length, quorate: quorum ? !!quorum.quorate : null,
    cpuPct: fast.cluster.cpu_pct, memPct: fast.cluster.mem_pct, storagePct: stor.total > 0 ? stor.fullest?.pct ?? stor.pct : null, fullest: stor.total > 0 ? stor.fullest : null,
    storages: rows.map(r => ({ name: r.name, pct: r.pct, accepted: r.accepted })), acceptedOther: items.filter(x => x.accepted).length, events })
  // Storages that raise the verdict and can be accepted as full on purpose (the ones already accepted are marked on their rings).
  const acceptable = acceptor ? rows.filter(r => r.pct >= STORAGE_WARN_PCT && !r.accepted).map(r => ({ name: r.name, pct: r.pct })) : []
  // What the owner accepted and that still applies: accepted rows, and accepted storages that would otherwise be warnings.
  const acceptedRows: AcceptedRow[] = [
    ...items.filter(x => x.accepted && x.code).map(x => ({ code: x.code!, label: x.title.replace(/^Ceph: /, '') })),
    ...rows.filter(r => r.accepted && r.pct >= STORAGE_WARN_PCT).map(r => ({ code: storageCode(r.name), label: `${r.name} ${r.pct}% full` })),
  ]
  const [acceptedOpen, setAcceptedOpen] = useState(false)
  const running = fast.vms.filter(v => v.status === 'running').length
  const perNode = [...fast.nodes].sort((a, b) => a.node.localeCompare(b.node)).map(n => {
    const mine = fast.vms.filter(v => v.node === n.node)
    return { node: n.node, online: n.status === 'online', cpuPct: n.cpu * 100, memPct: n.maxmem ? (n.mem / n.maxmem) * 100 : 0,
      running: mine.filter(v => v.status === 'running').length, total: mine.length }
  })
  return (
    <div className={gl.stack}>
      <KitPanel title={clusterLabel || 'Your cluster'} sub={<ReadStamp at={lastSync?.getTime() ?? null} now={now} />}>
        <div className={gl.heroWrap}><div className={gl.hero}>
          <Verdict name={clusterLabel || 'Cluster'} level={health.level} word={health.word} reasons={health.reasons}
            nodes={{ online, total: fast.nodes.length }} guests={{ running, total: fast.vms.length }}
            accepted={acceptedRows.length} onSeeAccepted={() => { setAcceptedOpen(true); document.getElementById('dash-accepted')?.scrollIntoView({ block: 'center' }) }} acceptError={acceptor?.error}
            onAccept={acceptor && acceptable.length ? { items: acceptable, busy: acceptor.busy, run: n => void acceptor.accept(storageCode(n)) } : undefined} />
          <div className={gl.dials}>
            <Dial label="CPU" pct={fast.cluster.cpu_pct} caption={`${(fast.cluster.cpu_used ?? 0).toFixed(1)} of ${fast.cluster.cpu_total} cores`} />
            <Dial label="Memory" pct={fast.cluster.mem_pct} caption={formatBinaryPair(fast.cluster.mem_used, fast.cluster.mem_total)} />
            <Dial label="Storage" pct={storagePct} caption={stor.total > 0 ? formatBinaryPair(stor.used, stor.total) : formatBinaryPair(fast.cluster.disk_used, fast.cluster.disk_total)} />
          </div>
        </div></div>
      </KitPanel>
      <NodesPanel nodes={perNode} history={history} now={now} />
      <div className={gl.pair}>
        <StorageRings rows={rows} onUnaccept={acceptor ? n => void acceptor.unaccept(storageCode(n)) : undefined} at={lastSync?.getTime() ?? null} now={now} />
        <HappeningPanel events={events} acceptedRows={acceptedRows} open={acceptedOpen} onOpen={setAcceptedOpen}
          controls={acceptor ? { accept: c => void acceptor.accept(c), unaccept: c => void acceptor.unaccept(c), busy: acceptor.busy } : undefined} now={now} loading={alerts === null && !alertsDown}
          note={alertsDown ? 'Alerts could not be read: Prometheus is not answering.' : null}
          notices={<NoticeList notices={notices} fixFor={fix.fixFor} onFix={acceptor ? fix.run : undefined} busy={fix.busy} result={fix.result} />} />
      </div>
    </div>
  )
}

/**
 * Why each node's live stats cannot be read, and its fixes (admin only: the API refuses others, who then see the
 * notice without buttons). Asked only while there is a notice. `install-exporter` runs the setup checklist's
 * node-health step; `use-address` points the metrics list at the first address whose exporter answers.
 */
function useScrapeFixes(nodesKey: string) {
  const [issues, setIssues] = useState<Record<string, NoticeFix>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [result, setResult] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!nodesKey) { setIssues({}); return }
    let alive = true
    apiJson<{ data: Array<{ node: string } & NoticeFix> }>('/api/setup-checklist/node-scrapes').then(r => {
      if (!alive || !r.ok || !Array.isArray(r.body?.data)) return
      setIssues(Object.fromEntries(r.body!.data.map(i => [i.node, { words: i.words, error: i.error, fixes: i.fixes }])))
    })
    return () => { alive = false }
  }, [nodesKey, tick])
  const run = async (node: string, what: NoticeFix['fixes'][number]) => {
    setBusy(`${node}:${what}`); setResult(null)
    const r = what === 'use-address'
      ? await apiJson<{ data: { address: string } }>(`/api/setup-checklist/node-scrapes/${encodeURIComponent(node)}/use-address`, 'POST', {})
      : await apiJson('/api/setup-checklist/node-health/run', 'POST', {})
    setBusy(null)
    if (!r.ok) { setResult(r.error ?? 'That did not work.'); return }
    setResult(what === 'use-address'
      ? `${node} is now read at ${(r.body as { data?: { address?: string } } | null)?.data?.address ?? 'a new address'}. The notice clears within a few minutes, once the next scrapes answer.`
      : 'Installing the exporter (Settings, Setup checklist shows its progress). The notice clears once the node answers.')
    setTick(t => t + 1)
  }
  return { fixFor: (node: string) => issues[node], run, busy, result }
}
