'use client'

// =============================================================================
//  HyperProx — the Docs plug-in page
//
//  Every documentation site made from the Docs site (Starlight) recipe, as a card with its build ring, its link health and
//  a strip of screenshot freshness. Rebuild and Re-take screenshots are admin acts, each confirmed first (the server asks
//  and says in words what it will do) and audited. Read while the page is open and visible, at a gentle pace: each read
//  walks the pages inside every site's container.
// =============================================================================

import { useCallback, useEffect, useState } from 'react'
import { apiJson, atLeast } from '@/lib/api'
import { useSession } from '@/lib/session'
import { BusyNote, Notice } from '@/components/vault/ui'
import { NotSetUp, PluginSwitcher, ReadBar, useSetupState } from '@/components/plugins/visual/plugin-kit'
import s from './docs.module.css'
import { SiteCards } from './SiteCards'
import type { Overview } from './logic'

const API = '/api/plugins/docs'
const POLL_MS = 60_000

export function DocsPage() {
  const { role } = useSession()
  const operator = atLeast(role, 'operator')
  const admin = atLeast(role, 'admin')
  const [o, setO] = useState<Overview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [readAt, setReadAt] = useState<number | null>(null)
  const setup = useSetupState('docs')
  const load = useCallback(async (fresh = false) => {
    setLoading(true)
    const r = await apiJson<{ data: Overview }>(`${API}/overview${fresh ? '?fresh=1' : ''}`)
    setLoading(false)
    if (r.ok) { setO(r.body!.data); setError(null); setReadAt(Date.now()) } else setError(r.error ?? 'Could not read the docs sites.')
  }, [])
  useEffect(() => {
    if (!operator) return
    void load()
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load() }, POLL_MS)
    return () => clearInterval(t)
  }, [operator, load])
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t) }, [])

  if (!operator) return (
    <div className={s.page}><PluginSwitcher current="docs" />
      <Notice kind="info">The Docs page needs the operator role: it shows build errors and the pages of your sites. The card on the Plug-ins page shows the totals.</Notice></div>
  )
  const sites = o?.sites ?? []
  const sum = (f: (x: Overview['sites'][number]) => number) => sites.reduce((a, x) => a + f(x), 0)
  const worst = sites.some(x => x.tone === 'bad') ? 'bad' : sites.some(x => x.tone === 'warn') ? 'warn' : 'good'
  const notSetUp = setup.configured === false && !o?.sites.length
  return (
    <div className={s.page}>
      <PluginSwitcher current="docs" />
      <div className={s.top}>
        <p className={s.sub}>Your documentation sites: whether the last build worked, broken links, search, and screenshots that no longer match the release.</p>
        <div className={s.actions}>
          {o && sites.length > 0 && <span className={`${s.badge} ${s[worst]}`}>{worst === 'good' ? 'All good' : worst === 'warn' ? 'Needs a look' : 'Needs fixing'}</span>}
          <ReadBar readAt={readAt} loading={loading} onRefresh={() => void load(true)} />
        </div>
      </div>
      {notSetUp
        ? <NotSetUp id="docs" name="Docs" needs={setup.needs} hasSettings={setup.hasSettings} installHref="/sites" installLabel="Add a docs site" />
        : error && <Notice kind="error">{error}{' '}<button type="button" onClick={() => void load(true)} disabled={loading} style={{ color: 'var(--accent)', textDecoration: 'underline' }}>Check again</button></Notice>}
      {!o && !error && setup.configured !== false && <BusyNote>Reading your docs sites…</BusyNote>}
      {o && sites.length > 0 && <>
        <div className={s.totals} aria-label="Headline numbers">
          <div className={`${s.panel} ${s.total} ${s.a}`}><span className={s.lbl}>Docs sites</span><b>{sites.length}</b><i>{sites.filter(x => x.git).length} kept in GitLab</i></div>
          <div className={`${s.panel} ${s.total}`}><span className={s.lbl}>Pages</span><b>{sum(x => x.pages ?? 0)}</b><i>across every site</i></div>
          <div className={`${s.panel} ${s.total}`}><span className={s.lbl}>Broken links</span><b>{sum(x => x.links.brokenCount)}</b><i>between pages</i></div>
          <div className={`${s.panel} ${s.total}`}><span className={s.lbl}>Old screenshots</span><b>{sum(x => x.shots.stalePages.length)}</b><i>pages to re-take</i></div>
        </div>
        <SiteCards sites={sites} now={now} admin={admin} onChanged={() => void load(true)} />
      </>}
    </div>
  )
}
