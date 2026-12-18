'use client'

// The side drawer for one website: its numbers, its latest attacks, Show attacks / Edit, and the technical details
// (container, protection, machine id) folded away. Escape or a click outside closes it; focus stays inside while open.

import { useEffect, useRef, useState } from 'react'
import s from './crowdsec.module.css'
import { NameForm } from './NameForm'
import { SITE_WORD, ago, compact, domainParts, forDomain, guardWord, layerName, siteNote, type Attack, type Domain, type Site } from './logic'

/** A website name that wraps after a dot. */
export function DomainName({ name }: { name: string }) {
  return <>{domainParts(name).map((p, i) => <span key={i}>{p}<wbr /></span>)}</>
}

const LAYER_WORD = { proxy: 'Proxy', own: 'Own guard' } as const

export function LayerBadges({ d, byMachine }: { d: Domain; byMachine: Map<string, Site> }) {
  const own = d.layers.find(l => l.kind === 'own')
  return (
    <span className={s.layers}>
      {d.layers.some(l => l.kind === 'proxy') && <span className={s.layer} data-k="proxy">Proxy</span>}
      {own && <span className={s.layer} data-k="own">Own guard: {guardWord(byMachine.get(own.machine)?.method ?? null)}</span>}
    </span>
  )
}

export function SiteDrawer({ d, sites, feed, now, admin, filtered, onClose, onShow, onSaved }: {
  d: Domain; sites: Site[]; feed: Attack[]; now: number; admin: boolean; filtered: boolean; onClose: () => void; onShow: () => void; onSaved: () => void
}) {
  const byMachine = new Map(sites.map(x => [x.machine, x]))
  const [editing, setEditing] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const closeBtn = useRef<HTMLButtonElement>(null)
  const rows = forDomain(feed, d).slice(0, 6)
  const primary = d.layers.find(l => l.kind === 'own') ?? d.layers[0]
  const editable = (m: string) => admin && m !== 'local' && byMachine.has(m)
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    closeBtn.current?.focus()
    return () => before?.focus?.()
  }, [])
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.stopPropagation(); onClose(); return }
    if (e.key !== 'Tab' || !box.current) return
    const f = [...box.current.querySelectorAll<HTMLElement>('button:not(:disabled), summary, input, a[href]')].filter(x => x.offsetParent !== null)
    if (f.length === 0) return
    const first = f[0], last = f[f.length - 1]
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
  }
  const editSite = editing ? byMachine.get(editing) : undefined
  return (
    <div className={s.scrim} onMouseDown={e => { if (e.target === e.currentTarget) onClose() }} onKeyDown={onKey}>
      <div ref={box} className={s.drawer} role="dialog" aria-modal="true" aria-label={`${d.domain}, protection details`}>
        <div className={s.dHead}>
          <div>
            <h2 className={s.dTitle}><DomainName name={d.domain} /></h2>
            <LayerBadges d={d} byMachine={byMachine} />
          </div>
          <button ref={closeBtn} type="button" className={`${s.btn} ${s.sm}`} onClick={onClose} aria-label="Close">Close</button>
        </div>

        <div className={s.dNums}>
          <div><b>{compact(d.attacks24h)}</b><span className={s.lbl}>attacks · 24 h</span></div>
          <div><b>{compact(d.bans)}</b><span className={s.lbl}>bans</span></div>
          <div><b className={s.when2}>{d.lastAttack ? ago(d.lastAttack, now) : '--'}</b><span className={s.lbl}>last attack</span></div>
        </div>
        <p className={s.siteLine}>{d.top ? <>Top attack: <b>{d.top.label}</b> ({compact(d.top.count)}).</> : 'No attacks in the last 24 hours.'}
          {d.countries.length > 0 && <> Mostly from {d.countries.map(c => `${c.label} (${c.count})`).join(', ')}.</>}</p>

        {editSite
          ? <NameForm site={editSite} onDone={saved => { setEditing(null); if (saved) onSaved() }} />
          : <div className={s.fr}>
              <button type="button" className={`${s.btn} ${s.fill}`} aria-pressed={filtered} onClick={onShow}>{filtered ? 'Showing its attacks' : 'Show attacks'}</button>
              {editable(primary.machine) && <button type="button" className={s.btn} onClick={() => setEditing(primary.machine)}>{byMachine.get(primary.machine)?.named ? 'Edit' : 'Name this site'}</button>}
            </div>}

        <h3 className={s.dSub}>Latest attacks</h3>
        {rows.length === 0 ? <p className={s.empty}>Nothing aimed at it in the latest attacks.</p> : (
          <ul className={s.dList}>{rows.map((a, i) => (
            <li key={`${a.id}-${i}`}>
              <span className={s.when}>{ago(a.at, now)}</span>
              <span className={s.who}><b>{a.ip}</b><span>{a.label}{a.events > 1 ? ` · ${a.events} requests` : ''}</span></span>
              <span>{a.blocked ? <span className={`${s.chip} ${s.stop}`}>blocked</span> : a.country ? <span className={`${s.chip} ${s.cc}`}>{a.country}</span> : null}</span>
            </li>))}
          </ul>)}

        <details className={s.tech}>
          <summary>Technical details</summary>
          {d.layers.map(l => {
            const x = byMachine.get(l.machine)
            return (
              <div key={`${l.machine}|${l.host}`} className={s.techBox}>
                <h4 className={s.lbl}>{LAYER_WORD[l.kind]}{l.kind === 'proxy' ? ' (CrowdSec firewall)' : ''}</h4>
                <dl>
                  <dt>Site</dt><dd>{layerName(x)}</dd>
                  {x?.guest && <><dt>Container</dt><dd>{x.guest}</dd></>}
                  <dt>Status</dt><dd>{x ? `${SITE_WORD[x.status]}. ${siteNote(x)}` : '--'}</dd>
                  <dt>Saw</dt><dd>{compact(l.attacks24h)} attack{l.attacks24h === 1 ? '' : 's'} · {compact(l.bans)} ban{l.bans === 1 ? '' : 's'} in 24 h</dd>
                  {x && x.labelHosts.length > 0 && <><dt>Website names</dt><dd>{x.labelHosts.join(', ')}</dd></>}
                </dl>
                {x && <MachineId id={x.machine} />}
                {l !== primary && editable(l.machine) && editing !== l.machine && <button type="button" className={`${s.btn} ${s.sm}`} onClick={() => setEditing(l.machine)}>Edit this {l.kind === 'proxy' ? 'proxy' : 'site'}</button>}
              </div>
            )
          })}
        </details>
      </div>
    </div>
  )
}

function MachineId({ id }: { id: string }) {
  return (
    <details className={s.idBox}>
      <summary>Details</summary>
      <p>Machine id <code>{id}</code></p>
    </details>
  )
}
