'use client'

// =============================================================================
//  HyperProx — the CrowdSec page: the protection picture
//
//  Internet -> the proxy (one CrowdSec gate) -> the websites behind it. Each website is ONE tile, merged from every layer
//  that covers it (the proxy, and its own agent when it has one). A tile's tint says how hot it ran in the last 24 hours;
//  quiet sites fold into "+N quiet sites". A tile opens a drawer with that site's attacks, Show attacks / Edit, and the
//  technical details. Nothing technical is on the face: no machine ids, no containers. A change asks first and is audited
//  by the server (the form saves through /api/plugins/crowdsec/sites).
// =============================================================================

import { useState } from 'react'
import s from './crowdsec.module.css'
import { DomainName, SiteDrawer, LayerBadges } from './SiteDrawer'
import { ago, compact, heatLevel, heatOf, moreNamesText, realSites, type Domain, type Overview } from './logic'

function Tile({ d, max, now, byMachine, onOpen, picked }: { d: Domain; max: number; now: number; byMachine: Map<string, Overview['sites'][number]>; onOpen: () => void; picked: boolean }) {
  const heat = heatOf(d.attacks24h, max)
  return (
    <li>
      <button type="button" className={`${s.tile} ${picked ? s.picked : ''}`} data-heat={heatLevel(heat)} style={{ ['--heat' as string]: heat }} aria-haspopup="dialog"
        aria-label={`${d.domain}: ${d.attacks24h} attacks in 24 hours. Open details.`} onClick={onOpen}>
        <b className={s.tName} title={d.domain}><DomainName name={d.domain} /></b>
        <LayerBadges d={d} byMachine={byMachine} />
        <span className={s.tNum}><strong>{compact(d.attacks24h)}</strong><em>attacks · 24 h</em></span>
        <span className={s.tLine}>{compact(d.bans)} ban{d.bans === 1 ? '' : 's'}{d.top ? ` · ${d.top.label}` : ''}</span>
        <span className={s.tLast}>{d.lastAttack ? `Last attack ${ago(d.lastAttack, now)}` : 'No attacks in 24 h'}</span>
        <span className={s.heatBar} aria-hidden="true"><i style={{ width: `${Math.round(heat * 100)}%` }} /></span>
      </button>
    </li>
  )
}

export function SiteCards({ o, now, admin, filter, onFilter, onSaved }: { o: Overview; now: number; admin: boolean; filter: string | null; onFilter: (domain: string | null) => void; onSaved: () => void }) {
  const [open, setOpen] = useState<string | null>(null)
  const [quiet, setQuiet] = useState(false)
  const { domains, sites } = o
  if (domains.length === 0) return null
  const byMachine = new Map(sites.map(x => [x.machine, x]))
  const busy = domains.filter(d => d.attacks24h > 0)
  const idle = domains.filter(d => d.attacks24h === 0)
  const max = Math.max(1, ...domains.map(d => d.attacks24h))
  const hasProxy = domains.some(d => d.layers.some(l => l.kind === 'proxy'))
  const drawn = domains.find(d => d.id === open) ?? null
  const moreNames = moreNamesText(o.domainsMore)
  const named = realSites(domains).length
  return (
    <section aria-label="Protected sites" className={s.sitesBox}>
      <div className={s.hd}>
        <h2 className={s.h2}>Protected sites</h2>
        <span className={s.lbl}>{named} site{named === 1 ? '' : 's'}{hasProxy ? ' behind the proxy' : ''}{filter ? ' · feed narrowed' : ''}</span>
        {filter && <button type="button" className={`${s.btn} ${s.sm}`} onClick={() => onFilter(null)}>Show all sites</button>}
      </div>
      <div className={`${s.panel} ${s.map}`}>
        <div className={s.top2}>
          <div className={`${s.node} ${s.origin}`}>
            <svg viewBox="0 0 48 48" width="30" height="30" aria-hidden="true"><circle cx="24" cy="24" r="17" fill="none" stroke="currentColor" strokeWidth="1.6" /><ellipse cx="24" cy="24" rx="7.5" ry="17" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="M7 24h34M10 15h28M10 33h28" stroke="currentColor" strokeWidth="1.6" fill="none" /></svg>
            <span><b>Internet</b><i>{compact(o.totals.attackers24h)} flagged address{o.totals.attackers24h === 1 ? '' : 'es'}</i></span>
          </div>
          <span className={s.flow} aria-hidden="true" />
          <div className={`${s.node} ${s.gate}`} data-state={o.state}>
            <svg viewBox="0 0 48 48" width="30" height="30" aria-hidden="true"><path d="M24 5 38 10v13c0 9-6 15-14 19C16 38 10 32 10 23V10z" fill="rgba(47,214,232,.10)" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" /><path d="m17 24 5 5 9-10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
            <span><b>{hasProxy ? 'Proxy' : 'CrowdSec'}</b><span className={s.lbl}>CrowdSec firewall</span></span>
            <i>{compact(o.totals.blocksNow)} banned now{o.totals.blocklist ? ` · ${compact(o.totals.blocklist)} on the community blocklist` : ''}</i>
          </div>
        </div>
        <span className={`${s.flow} ${s.drop}`} aria-hidden="true" />
        <div className={s.rail}>
          {busy.length === 0 && <p className={s.empty}>No attacks on any site in the last 24 hours.</p>}
          <ul className={s.tiles}>
            {busy.map(d => <Tile key={d.id} d={d} max={max} now={now} byMachine={byMachine} picked={filter === d.id} onOpen={() => setOpen(d.id)} />)}
            {idle.length > 0 && <li><button type="button" className={`${s.tile} ${s.more}`} aria-expanded={quiet} onClick={() => setQuiet(v => !v)}><strong>{quiet ? 'Hide' : `+${idle.length}`}</strong><em>quiet site{idle.length === 1 ? '' : 's'}</em></button></li>}
          </ul>
          {quiet && <ul className={s.chips} aria-label="Quiet sites">{idle.map(d => <li key={d.id}><button type="button" className={s.chipBtn} onClick={() => setOpen(d.id)}>{d.domain}</button></li>)}</ul>}
          {moreNames && <p className={s.legend}>{moreNames}: the busiest are shown.</p>}
          <p className={s.legend} aria-hidden="true"><i /> Tint shows attacks in 24 h, against the busiest site</p>
        </div>
      </div>
      {drawn && <SiteDrawer d={drawn} sites={sites} feed={o.feed} now={now} admin={admin} filtered={filter === drawn.id}
        onClose={() => setOpen(null)}
        onShow={() => { onFilter(drawn.id); setOpen(null); requestAnimationFrame(() => document.getElementById('cs-feed')?.scrollIntoView({ block: 'start' })) }}
        onSaved={onSaved} />}
    </section>
  )
}
