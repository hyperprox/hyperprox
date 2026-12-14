'use client'

import Link from 'next/link'
import { atLeast } from '@/lib/api'
import { useSession } from '@/lib/session'
import { CommandCenter, useCommandCenter } from '@/components/clusters/CommandCenter'
import { HudHeader, Page, Panel, styles as vs, type StatChip } from '@/components/visual/kit'
import { SendFilesButton } from '@/components/clusters/SendFiles'
import { CreateContainerButton } from '@/components/clusters/CreateContainer'
import { toolsHref } from '@/lib/cluster-scope'
import cc from '@/components/clusters/cards.module.css'

export default function CommandCenterPage() {
  const { role } = useSession()
  const admin = atLeast(role, 'admin')
  const { data, error } = useCommandCenter(60_000)
  const totals = data ? data.panels.reduce((a, p) => ({ nodes: a.nodes + p.nodes.total, guests: a.guests + p.guests.running }), { nodes: 0, guests: 0 }) : null
  const chips: StatChip[] = data && totals ? [
    { label: data.panels.length === 1 ? 'cluster' : 'clusters', value: data.panels.length, tone: 'accent' },
    { label: 'nodes', value: totals.nodes },
    { label: 'guests running', value: totals.guests, tone: 'good' },
  ] : []
  return (
    <Page>
      <HudHeader level={2} label="Command center" eyebrow="Command center" icon="mesh"
        title={data ? `${data.panels.length} ${data.panels.length === 1 ? 'cluster' : 'clusters'} under one roof` : error ? 'Could not read the clusters' : 'Reading your clusters…'}
        chips={chips}
        actions={atLeast(role, 'admin') ? <Link href="/clusters/add" className={`${vs.btn} ${vs.btnPri}`} style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }}>+ Add a server</Link> : undefined} />
      <CommandCenter />
      {admin && data && data.panels.some(p => p.kind === 'remote') && (
        <Panel title="Across clusters" sub="tools that work between clusters, or set a server up">
          <div className={cc.tools}>
            {data.panels.filter(p => p.kind === 'remote').map(p => (
              <div key={p.id} className={cc.tool}>
                <span className={cc.toolWhat}><b>{p.name}</b>Copy folders to it, create a container on it, install monitoring on it, or change how HyperProx reaches it.</span>
                <SendFilesButton clusterId={p.id} clusterName={p.name} compact />
                <CreateContainerButton clusterId={p.id} clusterName={p.name} compact />
                <Link href={toolsHref(p.id, 'settings')} className={`${vs.btn} ${vs.btnGhost}`} style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }}>Set up and edit</Link>
              </div>
            ))}
          </div>
        </Panel>
      )}
      <div className={vs.callout}>
        Every action on every cluster names the cluster, is checked afterwards, and deleting anything asks you to type its name.
        Secrets come only from the vault; while it is locked nothing runs. Remote servers are never joined to your cluster,
        so a bad connection to one cannot cost you quorum. The files that join a cluster together (corosync) are never touched, on any cluster.
      </div>
    </Page>
  )
}
