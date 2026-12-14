'use client'

// "You are on: <cluster>": the strip above every page that is for one remote cluster (/clusters/<id>/...), with the
// way to another cluster. It sits in the app frame, not in a page, so no page can forget it, and it is amber, the
// colour a remote cluster wears everywhere. The switcher keeps the page: Storage on one cluster goes to Storage on the next.

import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { useClusters } from '@/lib/clusters'
import { homeEquivalent, scopeOf, scopedHref } from '@/lib/cluster-scope'
import s from './shell.module.css'

export function ScopeBar() {
  const pathname = usePathname() ?? ''
  const id = scopeOf(pathname)
  const router = useRouter()
  const { clusters } = useClusters()
  if (!id) return null
  const c = clusters?.find(x => x.id === id)
  const page = homeEquivalent(pathname)
  const go = (to: string) => {
    const dest = clusters?.find(x => x.id === to)
    if (!dest) return
    router.push(dest.kind === 'home' ? (page === '/dashboard' ? '/dashboard' : page) : scopedHref(page, dest.id))
  }
  return (
    <div className={s.scope} role="status" aria-label="Which cluster this page is for">
      <span className={s.scopeTag}>You are on</span>
      <strong className={s.scopeName}>{c?.name ?? 'a remote cluster'}</strong>
      <span className={s.scopeWords}>Anything you do here happens on that cluster, not on your home cluster.</span>
      <span className={s.scopeGrow} />
      {clusters && clusters.length > 1 && (
        <label className={s.scopeSwitch}>
          <span>Switch to</span>
          <select value={id} onChange={e => go(e.target.value)} aria-label="Switch cluster">
            {clusters.map(x => <option key={x.id} value={x.id}>{x.kind === 'home' ? 'Home · ' : 'Remote · '}{x.name}</option>)}
          </select>
        </label>
      )}
      <Link href="/clusters" className={s.scopeBack}>‹ Command center</Link>
    </div>
  )
}
