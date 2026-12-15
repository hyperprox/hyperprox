'use client'

// =============================================================================
//  HyperProx — the CrowdSec page: one card per protected site
//
//  A site is a machine that reports to this CrowdSec. Each card says what it is called, whether it is protected (a
//  blocking method is set), watched only, or quiet (no attacks in 7 days: that is good news, not an outage), and how
//  many attacks and bans it has. Clicking a card narrows the attack feed to that site. An admin can name a site and say
//  what protects it; the change asks first and is audited by the server.
// =============================================================================

import { useState } from 'react'
import { apiJson } from '@/lib/api'
import s from './crowdsec.module.css'
import { SITE_WORD, ago, compact, hostsText, siteNote, type Site } from './logic'

const API = '/api/plugins/crowdsec'

function NameForm({ site, onDone }: { site: Site; onDone: (saved: boolean) => void }) {
  const [name, setName] = useState(site.named ? site.name : '')
  const [guest, setGuest] = useState(site.guest ?? '')
  const [method, setMethod] = useState(site.method ?? '')
  const [hosts, setHosts] = useState(hostsText(site.labelHosts ?? []))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const id = `cs-site-${site.machine}`
  const save = async () => {
    setBusy(true); setErr(null)
    const r = await apiJson(`${API}/sites`, 'POST', { machine: site.machine, name: name.trim(), guest: guest.trim(), method: method.trim(), hosts: hosts.trim() })
    setBusy(false)
    if (r.ok) onDone(true); else if (r.error) setErr(r.error)
  }
  return (
    <div className={s.form}>
      <label className={s.lbl} htmlFor={`${id}-n`}>Site name</label>
      <input id={`${id}-n`} className={s.input} value={name} maxLength={60} placeholder="Site A" onChange={e => setName(e.target.value)} />
      <label className={s.lbl} htmlFor={`${id}-g`}>Container (node:id, optional)</label>
      <input id={`${id}-g`} className={s.input} value={guest} maxLength={60} placeholder="node1:101" onChange={e => setGuest(e.target.value.trim())} />
      <label className={s.lbl} htmlFor={`${id}-m`}>Protected by (optional)</label>
      <input id={`${id}-m`} className={s.input} value={method} maxLength={80} placeholder="nginx bouncer" onChange={e => setMethod(e.target.value)} />
      <label className={s.lbl} htmlFor={`${id}-h`}>Website names (optional, comma separated)</label>
      <input id={`${id}-h`} className={s.input} value={hosts} maxLength={400} placeholder="www.example.com, example.com" onChange={e => setHosts(e.target.value)} />
      <div className={s.fr}>
        <button type="button" className={`${s.btn} ${s.fill}`} disabled={busy || !name.trim()} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</button>
        <button type="button" className={s.btn} disabled={busy} onClick={() => onDone(false)}>Cancel</button>
      </div>
      {err && <p role="status" style={{ margin: 0, fontSize: 13, color: 'var(--warn-2)' }}>{err}</p>}
    </div>
  )
}

/** The websites behind a reverse proxy: one row each, busiest first; quiet ones are folded away. Clicking a row narrows the attack feed. */
function HostList({ site, now, hostFilter, onHost }: { site: Site; now: number; hostFilter: string | null; onHost: (h: string | null) => void }) {
  const [quiet, setQuiet] = useState(false)
  const busy = site.hosts.filter(h => h.attacks24h > 0)
  const idle = site.hosts.filter(h => h.attacks24h === 0)
  const row = (h: Site['hosts'][number]) => {
    const on = hostFilter === h.host
    return (
      <li key={h.host || '(none)'}>
        <button type="button" className={`${s.hostRow} ${on ? s.picked : ''}`} aria-pressed={on} onClick={() => onHost(on ? null : h.host)}>
          <b title={h.name}>{h.name}</b>
          <span>{compact(h.attacks24h)} attacks · {compact(h.bans)} bans</span>
          <span>{h.top ? `${h.top.label} (${h.top.count})` : 'no attacks'}{h.lastAttack ? ` · ${ago(h.lastAttack, now)}` : ''}</span>
        </button>
      </li>
    )
  }
  return (
    <div className={s.hosts}>
      <h4 className={s.lbl}>Sites behind the proxy</h4>
      {busy.length === 0 && <p className={s.siteLine}>No attacks on any site behind it in the last 24 hours.</p>}
      <ul className={s.hostList}>{busy.map(row)}</ul>
      {idle.length > 0 && <button type="button" className={`${s.btn} ${s.sm}`} aria-expanded={quiet} onClick={() => setQuiet(v => !v)}>{quiet ? 'Hide quiet sites' : `Show quiet sites (${idle.length})`}</button>}
      {quiet && <ul className={s.hostList}>{idle.map(row)}</ul>}
      {site.hostsMore > 0 && <p className={s.siteLine}>{site.hostsMore} more sites with fewer attacks are not listed.</p>}
    </div>
  )
}

export function SiteCards({ sites, now, admin, filter, onFilter, hostFilter, onHostFilter, onSaved }: { sites: Site[]; now: number; admin: boolean; filter: string | null; onFilter: (m: string | null) => void; hostFilter: string | null; onHostFilter: (h: string | null) => void; onSaved: () => void }) {
  const [editing, setEditing] = useState<string | null>(null)
  if (sites.length === 0) return null
  return (
    <section aria-label="Protected sites" className={s.sitesBox}>
      <div className={s.hd}>
        <h2 className={s.h2}>Protected sites</h2>
        <span className={s.lbl}>{sites.length} site{sites.length === 1 ? '' : 's'} reporting{filter ? ' · feed narrowed' : ''}</span>
        {filter && <button type="button" className={`${s.btn} ${s.sm}`} onClick={() => { onHostFilter(null); onFilter(null) }}>Show all sites</button>}
      </div>
      <ul className={s.sites}>
        {sites.map(x => {
          const on = filter === x.machine
          const top = x.scenarios[0]
          return (
            <li key={x.machine} className={`${s.panel} ${s.site} ${on ? s.picked : ''}`} data-status={x.status}>
              <div className={s.siteTop}>
                <h3 className={s.siteName} title={x.name}>{x.name}</h3>
                <span className={`${s.badge} ${x.status === 'protected' ? s.good : x.status === 'watching' ? s.warn : s.quietChip}`}>{SITE_WORD[x.status]}</span>
              </div>
              <p className={s.siteSub} title={x.machine}>{x.local ? 'Connected site' : x.named ? 'Reports to this CrowdSec' : 'Unnamed machine'} · {x.machine}{x.guest ? ` · ${x.guest}` : ''}</p>
              <div className={s.siteNums}>
                <div><b>{compact(x.attacks24h)}</b><span className={s.lbl}>attacks 24 h</span></div>
                <div><b>{compact(x.wouldBan > 0 && x.bans === 0 ? x.wouldBan : x.bans)}</b><span className={s.lbl}>{x.wouldBan > 0 && x.bans === 0 ? 'would have banned' : 'banned now'}</span></div>
              </div>
              <p className={s.siteLine}>{top ? <>Top attack: <b>{top.label}</b> ({top.count})</> : 'No attacks in the last 24 hours.'}</p>
              <p className={s.siteLine}>{siteNote(x)}{x.lastSeen ? ` Last attack ${ago(x.lastSeen, now)}.` : ''}</p>
              {x.seenAtProxy !== null && <p className={s.siteLine}>Seen at the proxy: <b>{compact(x.seenAtProxy)}</b> attack{x.seenAtProxy === 1 ? '' : 's'}</p>}
              {x.hosts.some(h => h.host) && <HostList site={x} now={now} hostFilter={on ? hostFilter : null} onHost={h => { onFilter(h === null ? null : x.machine); onHostFilter(h) }} />}
              {editing === x.machine
                ? <NameForm site={x} onDone={saved => { setEditing(null); if (saved) onSaved() }} />
                : <div className={s.fr}>
                    <button type="button" className={`${s.btn} ${s.sm}`} aria-pressed={on} onClick={() => { onHostFilter(null); onFilter(on ? null : x.machine) }}>{on ? 'Showing its attacks' : 'Show its attacks'}</button>
                    {admin && x.machine !== 'local' && <button type="button" className={`${s.btn} ${s.sm} ${x.named ? '' : s.fill}`} onClick={() => setEditing(x.machine)}>{x.named ? 'Edit' : 'Name this site'}</button>}
                  </div>}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
