'use client'

// A page that has no remote version yet. It says so, in words, and offers the home cluster's page: nothing is
// shown that could be mistaken for the remote's own data, and nothing is sent to the remote from here.

import Link from 'next/link'
import { useParams } from 'next/navigation'
import { useClusters } from '@/lib/clusters'
import { Page, HudHeader, styles } from '@/components/visual/kit'
import { NAV } from '@/components/layout/nav'

export default function NotYetOnRemote() {
  const params = useParams<{ id: string; rest: string[] }>()
  const id = String(params?.id ?? '')
  const home = '/' + (Array.isArray(params?.rest) ? params.rest.join('/') : '')
  const { clusters } = useClusters()
  const name = clusters?.find(c => c.id === id)?.name ?? 'this cluster'
  const label = NAV.flatMap(g => g.items).find(i => i.href === home)?.label ?? 'This page'
  return (
    <Page remote>
      <HudHeader level={2} eyebrow="Not on remote clusters yet" title={`${label} works on the home cluster only for now`} label={`${label} is not available for ${name}`}>
        <p style={{ margin: 0, color: 'var(--text-soft)', fontSize: 14 }}>
          Nothing here reads or changes {name}. If you need this on {name} today, it is still done on that server itself.
        </p>
      </HudHeader>
      <div className="flex gap-2 flex-wrap">
        <Link href={`/clusters/${id}`} className={`${styles.btn} ${styles.btnPri} inline-flex items-center`}>‹ {name} dashboard</Link>
        <Link href={home} className={`${styles.btn} ${styles.btnGhost} inline-flex items-center`}>Open {label} on the home cluster ›</Link>
      </div>
    </Page>
  )
}
