'use client'

// Infrastructure: every guest at a glance (status, resources, address, tags, GPU, VPN and HA), fast filters,
// grouping by node, a drill-down per guest with the config editor, and a Devices view per node.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter, usePathname } from 'next/navigation'
import { scopeOf } from '@/lib/cluster-scope'
import { apiJson, atLeast } from '@/lib/api'
import { useSession } from '@/lib/session'
import { infraParams, withoutCreate, PALETTE_GO_EVENT } from '@/lib/shell-nav'
import { Notice } from '@/components/vault/ui'
import { SectionBoundary } from '@/components/layout/SectionBoundary'
import { GuestTable, type BackupColumn } from '@/components/guest-config/GuestList'
import { BackupJobDialog, useBackupStatus } from '@/components/plugins/pbs/BackupChip'
import { GuestDnsNotice } from '@/components/guest-config/GuestDnsNotice'
import { GuestDrawer } from '@/components/guest-config/GuestDrawer'
import { DevicesPanel } from '@/components/guest-config/DevicesPanel'
import { CreateGuestModal } from '@/components/guest-config/CreateGuest'
import { API, type GuestRow } from '@/components/guest-config/types'
import { useHaBadges } from '@/components/ha'
import { ActionDialog } from '@/components/clusters/GuestActions'
import { useClusters } from '@/lib/clusters'
import { formatUptime, formatBytes } from '@/lib/utils'
import { loadSort, saveSort, sortGuests, nextSort, SORT_LABEL, type SortKey, type SortState } from '@/components/guest-config/sort'
import { guestMemoryOn } from '@/components/guest-config/memory'
import { gpuKinds, powerChips, type PowerChip, type PowerRow } from '@/lib/node-chips'
import { Page, Panel, HudHeader, NodeTile, NodeTiles, Pill, styles, type StatChip } from '@/components/visual/kit'

interface PVENode { node: string; status: string; maxcpu: number; maxmem: number; cpu?: number; mem?: number; disk?: number; maxdisk?: number; uptime?: number }

type StatusFilter = 'all' | 'running' | 'stopped'
type TypeFilter = 'all' | 'lxc' | 'qemu'

function Chip({ active, onClick, children, title }: { active: boolean; onClick: () => void; children: React.ReactNode; title?: string }) {
  return (
    <button onClick={onClick} title={title} aria-pressed={active} className={`${styles.btn} ${active ? styles.btnPri : ''} whitespace-nowrap`} style={{ minHeight: 34, padding: '4px 12px' }}>{children}</button>
  )
}

// One failing part (an endpoint answering in an unexpected shape, a component that throws) shows an inline card in
// its place, never the whole-page error: each section has its own boundary, and the page as a whole has one more.
export default function InfrastructurePage() {
  return <SectionBoundary what="infrastructure page"><InfrastructureView /></SectionBoundary>
}

function InfrastructureView() {
  const scope = scopeOf(usePathname() ?? '')
  const { role } = useSession()
  const canOperate = atLeast(role, 'operator')
  const canAdmin = atLeast(role, 'admin')
  const [view, setView] = useState<'guests' | 'devices'>('guests')
  const [nodes, setNodes] = useState<PVENode[]>([])
  const [rows, setRows] = useState<GuestRow[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [lastSync, setLastSync] = useState<Date | null>(null)
  const [gpuNodes, setGpuNodes] = useState<Map<string, 'GPU' | 'iGPU'>>(new Map())
  const [nodePower, setNodePower] = useState<Record<string, PowerChip>>({})
  const [status, setStatus] = useState<StatusFilter>('all')
  const [type, setType] = useState<TypeFilter>('all')
  const [node, setNode] = useState('all')
  const [onlyGpu, setOnlyGpu] = useState(false)
  const [onlyHa, setOnlyHa] = useState(false)
  const [onlyTpl, setOnlyTpl] = useState(false)
  const [search, setSearch] = useState('')
  const [group, setGroup] = useState(false)
  const [sort, setSort] = useState<SortState | null>(null)
  useEffect(() => { setSort(loadSort()) }, [])
  const applySort = (s: SortState | null) => { setSort(s); saveSort(s) }
  const clickSort = (k: SortKey) => applySort(nextSort(sort, k))
  const [selected, setSelected] = useState<{ type: string; vmid: number } | null>(null)
  const [create, setCreate] = useState<null | 'lxc' | 'qemu'>(null)
  // The command palette links here with ?q=<guest number>, ?node=<name> or ?new=lxc|qemu (the create dialog, for an
  // admin). Read once on arrival, and again when the palette goes here while the page is already open; never on a
  // later re-render, so a filter changed since stays changed. ?new= is a one-off: it is taken out of the address
  // straight away (a reload, a shared link or Back does not open the dialog again), and waits here until the role
  // is known.
  const router = useRouter()
  const wantCreate = useRef<'lxc' | 'qemu' | null>(null)
  const [createAsk, setCreateAsk] = useState(0)
  useEffect(() => {
    const apply = (search: string) => {
      const p = infraParams(search)
      if (p.q) setSearch(p.q)
      if (p.node) setNode(p.node)
      if (p.create) {
        wantCreate.current = p.create
        setCreateAsk(n => n + 1)
        router.replace(withoutCreate('/infrastructure', search), { scroll: false })
      }
    }
    apply(window.location.search)
    const onGo = (e: Event) => {
      const href = String((e as CustomEvent<string>).detail ?? '')
      if (href.startsWith('/infrastructure?')) apply(href.slice(href.indexOf('?')))
    }
    window.addEventListener(PALETTE_GO_EVENT, onGo)
    return () => window.removeEventListener(PALETTE_GO_EVENT, onGo)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (canAdmin && wantCreate.current) { setCreate(wantCreate.current); wantCreate.current = null }
  }, [canAdmin, createAsk])
  const [msg, setMsg] = useState<string | null>(null)
  const haBadges = useHaBadges(30_000, !scope)
  // The home cluster's id, for the same backup dialog every cluster uses (read back from Proxmox when it ends).
  const { clusters } = useClusters()
  // The cluster this page is for: a remote's (the path names it), or home. Its id and name go to the same guest dialogs.
  const home = (scope ? clusters?.find(c => c.id === scope) : clusters?.find(c => c.kind === 'home')) ?? null
  const [backup, setBackup] = useState<GuestRow | null>(null)
  const [deleting, setDeleting] = useState<GuestRow | null>(null)
  // Backups: each guest's chip, a selection for a bulk add, and the add / remove dialog (the same API and rules as the backup server's page).
  const bk = useBackupStatus(!scope)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [bkDlg, setBkDlg] = useState<{ guests: GuestRow[]; mode: 'add' | 'remove' } | null>(null)
  const bkServer = bk.map ? Object.values(bk.map)[0]?.server : undefined
  const backups: BackupColumn | undefined = home && bk.map ? { map: bk.map, clusterId: home.id, selected: picked, toggle: r => setPicked(s => { const n = new Set(s); n.has(r.vmid) ? n.delete(r.vmid) : n.add(r.vmid); return n }), onJobs: (r, mode) => setBkDlg({ guests: [r], mode }) } : undefined

  useEffect(() => { try { setGroup(localStorage.getItem('infra.group') === '1') } catch { /* private mode */ } }, [])
  const toggleGroup = () => setGroup(g => { try { localStorage.setItem('infra.group', g ? '0' : '1') } catch { /* ignore */ } return !g })

  const fetchData = useCallback(async () => {
    const [n, o] = await Promise.all([apiJson<{ data: PVENode[] }>('/api/proxmox/nodes'), apiJson<{ data: GuestRow[] }>(`${API}/overview`)])
    if (n.ok) setNodes(n.body!.data ?? [])
    if (o.ok) { setRows(o.body!.data ?? []); setErr(null); setLastSync(new Date()) } else setErr(o.error ?? 'Could not read the guests')
    setLoading(false)
  }, [])
  useEffect(() => { void fetchData(); const t = setInterval(fetchData, 8000); return () => clearInterval(t) }, [fetchData])
  const backupDone = useCallback(() => { void fetchData() }, [fetchData])
  // Nodes with a detected GPU of any kind (an integrated one too), whether or not a guest uses it yet.
  useEffect(() => {
    if (scope) return   // the GPU reader and the power figures are the home cluster's
    apiJson<{ data: Array<{ node: string; gpus: Array<{ dedicated?: boolean }> }> }>('/api/gpu/all/metrics-status').then(r => { if (r.ok && Array.isArray(r.body?.data)) setGpuNodes(gpuKinds(r.body!.data)) })
  }, [])
  useEffect(() => {
    if (scope) return
    apiJson<{ data: { nodes: PowerRow[] } }>('/api/prometheus/power')
      .then(r => { if (r.ok) setNodePower(powerChips(r.body!.data.nodes)) })
  }, [lastSync?.getMinutes()])   // eslint-disable-line react-hooks/exhaustive-deps

  // A status line clears itself; the table below (refreshed every few seconds) shows what actually happened.
  useEffect(() => { if (!msg) return; const t = setTimeout(() => setMsg(null), 15_000); return () => clearTimeout(t) }, [msg])

  /** Power from the list. HA guests go through HA state; the rest use the power routes as before. */
  const power = async (g: GuestRow, action: string) => {
    const ha = action.startsWith('ha:')
    const path = ha ? `/api/infra/ha/${encodeURIComponent(`${g.type === 'qemu' ? 'vm' : 'ct'}:${g.vmid}`)}` : `/api/infra/vms/${g.node}/${g.vmid}/${g.type}/${action}`
    const r = await apiJson(path, ha ? 'PUT' : 'POST', ha ? { state: action.slice(3) } : undefined)
    setMsg(r.ok ? `${g.name}: ${ha ? `HA ${action.slice(3)}` : action} asked for; the list shows when it has happened` : `${g.name}: ${r.error ?? 'failed'}`)
    setTimeout(fetchData, 1200)
  }

  const q = search.trim().toLowerCase()
  const filtered = useMemo(() => rows
    .filter(r => onlyTpl ? r.template : !r.template)
    .filter(r => status === 'all' || (status === 'running' ? r.status === 'running' : r.status !== 'running'))
    .filter(r => type === 'all' || r.type === type)
    .filter(r => node === 'all' || r.node === node)
    .filter(r => !onlyGpu || r.gpu.vendors.length > 0 || r.gpu.toggle === 'off')
    .filter(r => !onlyHa || r.ha.managed)
    .filter(r => !q || r.name.toLowerCase().includes(q) || String(r.vmid).includes(q) || (r.ip ?? '').includes(q) || r.tags.some(t => t.includes(q)))
    .sort((a, b) => a.vmid - b.vmid), [rows, status, type, node, onlyGpu, onlyHa, onlyTpl, q])
  const ordered = useMemo(() => sortGuests(filtered, sort, r => { const b = bk.map?.[`${home?.id}:${r.vmid}`]; return b ? (b.last?.time ?? null) : undefined }), [filtered, sort, bk.map, home?.id])

  const groups = useMemo(() => {
    if (!group) return [{ node: null as string | null, rows: ordered }]
    const by = new Map<string, GuestRow[]>()
    for (const r of ordered) by.set(r.node, [...(by.get(r.node) ?? []), r])
    return [...by.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([n, rs]) => ({ node: n, rows: rs }))
  }, [ordered, group])

  const sel = selected ? rows.find(r => r.type === selected.type && r.vmid === selected.vmid) ?? null : null
  const running = rows.filter(r => r.status === 'running').length
  const sortedNodes = [...nodes].sort((a, b) => a.node.localeCompare(b.node))

  const liveRows = rows.filter(r => !r.template)
  const stopped = liveRows.length - running
  const onlineNodes = nodes.filter(n => n.status === 'online').length
  const gpuGuests = liveRows.filter(r => r.gpu.vendors.length > 0).length
  const chips: StatChip[] = [
    { label: 'running', value: running, tone: 'good' },
    { label: 'stopped', value: stopped, tone: stopped ? undefined : 'dim' },
    { label: 'nodes online', value: `${onlineNodes}/${nodes.length}`, tone: nodes.length && onlineNodes === nodes.length ? 'good' : 'crit' },
    { label: 'GPU guests', value: gpuGuests, tone: 'violet' },
  ]
  const title = loading ? 'Reading the guests…' : `${running} of ${liveRows.length} guests running`

  return (
    <Page className="infra-bright">
      <SectionBoundary what="dialog">
      {bkDlg && home && bkServer && <BackupJobDialog clusterId={home.id} server={bkServer} guests={bkDlg.guests.map(g => ({ type: g.type, vmid: g.vmid, name: g.name }))} mode={bkDlg.mode} onClose={() => setBkDlg(null)} onDone={() => { setPicked(new Set()); void bk.reload() }} />}
      {backup && home && <ActionDialog g={backup} act={{ kind: 'backup' }} clusterId={home.id} clusterName={home.name} kind={home.kind} onClose={() => setBackup(null)} onDone={backupDone} />}
      {deleting && home && <ActionDialog g={deleting} act={{ kind: 'delete' }} clusterId={home.id} clusterName={home.name} kind={home.kind} onClose={() => setDeleting(null)} onDone={() => { setSelected(null); void fetchData(); void haBadges.reload() }} />}
      {create && <CreateGuestModal type={create} nodes={nodes} viewedNode={node === 'all' ? null : node} onClose={() => { setCreate(null); void fetchData() }} />}

      </SectionBoundary>

      {canAdmin && <SectionBoundary what="DNS check"><GuestDnsNotice /></SectionBoundary>}
      <HudHeader level={2} label="Compute status" eyebrow="Compute" title={title} chips={chips}
        ring={{ value: liveRows.length ? running / liveRows.length : 0, text: `${running}/${liveRows.length}`, label: 'guests running' }}
        actions={
          <>
            <div className={styles.row} role="group" aria-label="View">
              {(['guests', 'devices'] as const).map(v => (
                <button key={v} onClick={() => setView(v)} aria-pressed={view === v} className={`${styles.btn} ${view === v ? styles.btnPri : ''}`}>{v === 'guests' ? 'Guests' : 'Devices'}</button>
              ))}
            </div>
            {canAdmin && !scope && <button onClick={() => setCreate('lxc')} className={`${styles.btn} ${styles.btnPri}`}>+ LXC</button>}
            {canAdmin && !scope && <button onClick={() => setCreate('qemu')} className={styles.btn} style={{ borderColor: 'var(--violet)', color: 'var(--violet)' }}>+ VM</button>}
          </>
        }>
        {lastSync && <p style={{ margin: 0, color: 'var(--text-soft)', fontSize: 14 }}>synced {lastSync.toLocaleTimeString()}</p>}
        {scope && canAdmin && <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 13 }}>Creating guests, high availability and backup jobs are on the home cluster only for now. Start, stop, restart, snapshots, backup now and delete work here.</p>}
      </HudHeader>

      {/* nodes: tap to filter */}
      <SectionBoundary what="node list">
      <Panel title="Nodes" sub="CPU · memory · tap to filter the list">
        <NodeTiles label="Nodes">
          {sortedNodes.map(n => {
            const nr = liveRows.filter(r => r.node === n.node)
            const on = nr.filter(r => r.status === 'running').length
            // What Proxmox's PCI list found on this node: "iGPU" when every GPU is built in, "GPU" otherwise.
            const gpu = gpuNodes.get(n.node) ?? (nr.some(r => r.gpu.vendors.length) ? 'GPU' : null)
            const pw = nodePower[n.node]
            const active = node === n.node
            const off = n.status !== 'online'
            return (
              <NodeTile key={n.node} name={n.node} state={off ? 'off' : 'ok'} cpu={Math.round((n.cpu ?? 0) * 100)} mem={n.maxmem && n.mem ? Math.round(n.mem / n.maxmem * 100) : 0}
                sub={off ? 'offline' : `${n.maxcpu} threads · disk ${n.maxdisk ? Math.round((n.disk ?? 0) / n.maxdisk * 100) : 0}% · RAM ${formatBytes(n.mem ?? 0, 0)} used, guests ${formatBytes(guestMemoryOn(nr, n.node), 0)} · up ${formatUptime(n.uptime ?? 0)} · ${on} on · ${nr.length - on} off`}>
                <div className="flex flex-wrap justify-center gap-1.5">
                  {gpu && <Pill tone="violet" title={gpu === 'iGPU' ? 'Built-in graphics (on the CPU), found in this node\'s PCI list' : 'A graphics card, found in this node\'s PCI list'}>{gpu}</Pill>}
                  {pw && <Pill tone="warn" title={pw.title}>{`${Math.round(pw.watts)} W`}</Pill>}
                </div>
                <button onClick={() => setNode(active ? 'all' : n.node)} aria-pressed={active} className={`${styles.btn} ${active ? styles.btnPri : ''}`} style={{ minHeight: 32, padding: '2px 10px', fontSize: 12 }}>
                  {active ? 'Showing only this node' : 'Show only this node'}
                </button>
              </NodeTile>
            )
          })}
        </NodeTiles>
      </Panel>
      </SectionBoundary>

      <SectionBoundary what={view === 'devices' ? 'devices view' : 'guest list'}>
      {view === 'devices' ? <DevicesPanel nodes={sortedNodes.map(n => n.node)} /> : (
        <Panel title="Guests" sub={`${filtered.length} shown`}>
          <div className="flex flex-wrap items-center gap-2 mb-4">
            <input type="search" placeholder="Search name, ID, IP or tag" value={search} onChange={e => setSearch(e.target.value)} aria-label="Search guests"
              className={`${styles.input} order-first sm:w-64`} />
            <div className="flex gap-1.5 flex-wrap">
              {(['all', 'running', 'stopped'] as const).map(s => <Chip key={s} active={status === s} onClick={() => setStatus(s)}>{s === 'all' ? 'All' : s === 'running' ? 'Running' : 'Stopped'}</Chip>)}
              {(['all', 'lxc', 'qemu'] as const).map(ty => <Chip key={ty} active={type === ty} onClick={() => setType(ty)}>{ty === 'all' ? 'Any type' : ty === 'lxc' ? 'Containers' : 'VMs'}</Chip>)}
              <Chip active={onlyGpu} onClick={() => setOnlyGpu(x => !x)}>GPU</Chip>
              <Chip active={onlyHa} onClick={() => setOnlyHa(x => !x)}>HA</Chip>
              <Chip active={onlyTpl} onClick={() => setOnlyTpl(x => !x)} title="VM templates: open one to clone it">Templates</Chip>
              <Chip active={group} onClick={toggleGroup} title="Group the list by node">By node</Chip>
            </div>
          </div>
          <div className="md:hidden flex items-center gap-2 mb-3 font-mono text-[11px] uppercase" style={{ color: 'var(--text-muted)' }}>
            <label htmlFor="infra-sort">Sort by</label>
            <select id="infra-sort" value={sort?.key ?? ''} onChange={e => applySort(e.target.value ? nextSort(null, e.target.value as SortKey) : null)} className={styles.input} style={{ width: 'auto', minHeight: 34 }}>
              <option value="">ID</option>
              {(Object.keys(SORT_LABEL) as SortKey[]).filter(k => k !== 'backup' || backups).map(k => <option key={k} value={k}>{SORT_LABEL[k]}</option>)}
            </select>
            {sort && <button type="button" className={styles.btn} style={{ minHeight: 34, padding: '4px 12px' }} onClick={() => applySort({ ...sort, dir: sort.dir === 'asc' ? 'desc' : 'asc' })} aria-label={`Order: ${sort.dir === 'asc' ? 'ascending' : 'descending'}; tap to reverse`}>{sort.dir === 'asc' ? '▲' : '▼'}</button>}
          </div>
          {msg && <div className="mb-3"><Notice kind="info">{msg}</Notice></div>}
          {backups && canAdmin && picked.size > 0 && <div className="mb-3 flex flex-wrap items-center gap-2 text-sm" style={{ color: 'var(--text)' }}><b>{picked.size} selected</b><button type="button" className={styles.btn} onClick={() => setBkDlg({ guests: rows.filter(r => picked.has(r.vmid)), mode: 'add' })}>Add to backups…</button><button type="button" className={styles.btn} onClick={() => setPicked(new Set())}>Clear</button></div>}
          {err && <div className="mb-3"><Notice kind="error">{err}</Notice></div>}
          {loading ? <p className={styles.empty} role="status">Loading infrastructure…</p> : (
            <div className="space-y-6">
              {groups.map(gr => (
                <section key={gr.node ?? 'all'} className="space-y-2">
                  {gr.node && <h3 className="font-display font-semibold" style={{ fontSize: 16, color: 'var(--text-bright)' }}>{gr.node} <span className="font-mono text-xs" style={{ color: 'var(--text-muted)' }}>{gr.rows.length}</span></h3>}
                  <GuestTable rows={gr.rows} canOperate={canOperate} canAdmin={canAdmin} onOpen={r => setSelected({ type: r.type, vmid: r.vmid })} onPower={power} onRefresh={() => { void fetchData(); void haBadges.reload() }} onBackup={home ? setBackup : undefined} ha={haBadges.get} backups={backups} sort={sort} onSort={clickSort} />
                </section>
              ))}
              {filtered.length === 0 && <p className={styles.empty}>No guests match.</p>}
            </div>
          )}
        </Panel>
      )}
      </SectionBoundary>

      {sel && <SectionBoundary what="guest panel"><GuestDrawer row={sel} nodes={nodes} canOperate={canOperate} canAdmin={canAdmin} onClose={() => setSelected(null)} onRefresh={fetchData} onDelete={home ? setDeleting : undefined} /></SectionBoundary>}
    </Page>
  )
}
