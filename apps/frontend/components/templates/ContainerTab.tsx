'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiJson, failureText } from '@/lib/api'
import { Pill, styles } from '@/components/visual/kit'
import { type Category, type Target, type Tile, type Volume } from '@/lib/templates'
import { DownloadedBadges, TileCard } from './shared'
import { RequestButton } from '@/components/catalogue/RequestButton'
import { byDemand, requestFor, type RequestsView } from '@/lib/plugin-requests'

const tkId = (template: string) => /turnkey-([a-z0-9-]+?)_\d/i.exec(template)?.[1]?.toLowerCase() ?? template
import s from './templates.module.css'

type Section = Tile['section']

/** Proxmox's container templates as tiles. `only` picks which kinds this list shows (the Catalogue shows base systems and
 *  TurnKey apart); managing the downloaded files (deleting, space) is on the Storage page. Install opens the guided flow
 *  (where, guest, progress, the finished app); Download only opens the same first step and stops after the download. */
export function ContainerTab({ onCreate, canWrite, only, requests }: { onCreate: (tile: Tile, mode: 'install' | 'download') => void; canWrite: boolean; only?: Section[]; requests?: RequestsView | null }) {
  const [data, setData] = useState<{ node: string; tiles: Tile[]; categories: Category[]; targets: Target[]; downloaded: Volume[] } | null>(null)
  const [err, setErr] = useState('')
  const [q, setQ] = useState('')
  const [cat, setCat] = useState('all')
  const [onlyHave, setOnlyHave] = useState(false)

  const load = useCallback(async () => {
    const r = await apiJson('/api/templates/ct')
    if (!r.ok) { setErr(failureText(r.body?.error ?? 'The template list could not be read.')); return }
    setErr(''); setData(r.body.data)
  }, [])
  useEffect(() => { load() }, [load])

  const targets = data?.targets ?? []
  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean)
    const list = (data?.tiles ?? []).filter(t => (!only || only.includes(t.section)) && (cat === 'all' || t.category === cat) && (!onlyHave || t.downloadedOn.length) &&
      words.every(w => `${t.name} ${t.headline} ${t.description} ${t.template}`.toLowerCase().includes(w)))
    return only?.includes("turnkey") && requests ? byDemand(list, t => requestFor(requests.requests, tkId(t.template), t.name)?.votes ?? 0) : list
  }, [data, q, cat, onlyHave, only, requests])

  const scoped = useMemo(() => (data?.tiles ?? []).filter(t => !only || only.includes(t.section)), [data, only])
  const cats = useMemo(() => (data?.categories ?? []).map(c => ({ ...c, count: scoped.filter(t => t.category === c.id).length })).filter(c => c.count > 0), [data, scoped])

  if (err) return <p className={s.bad} role="alert">{err}</p>
  if (!data) return <p className={s.note}>Reading Proxmox's template list…</p>
  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <div className={s.chips}>
        <input className={s.search} type="search" placeholder="Search templates (debian, wordpress, nextcloud…)" value={q} onChange={e => setQ(e.target.value)} aria-label="Search templates" />
      </div>
      {targets.length === 0 && <p className={s.warn}>No storage on this cluster is set up for container templates. In Proxmox, open Datacenter, Storage, pick one and tick "Container template" under Content.</p>}
      <div className={s.chips} role="group" aria-label="Categories">
        {[{ id: 'all', label: 'All', count: scoped.length }, ...cats].map(c => (
          <button key={c.id} type="button" aria-pressed={cat === c.id} className={`${styles.btn} ${cat === c.id ? styles.btnPri : ''}`} onClick={() => setCat(c.id)}>{c.label} <span className="font-mono" style={{ fontSize: 11, opacity: 0.75 }}>{c.count}</span></button>
        ))}
        <button type="button" aria-pressed={onlyHave} className={`${styles.btn} ${onlyHave ? styles.btnPri : ''}`} onClick={() => setOnlyHave(v => !v)}>Downloaded</button>
      </div>
      {shown.length === 0 ? <p className={s.note}>Nothing matches.</p> : (
        <ul className={s.grid} style={{ margin: 0, padding: 0 }}>
          {shown.map(t => {
            const have = t.downloadedOn[0]
            return (
              <TileCard key={t.template} initials={t.initials} hue={t.hue} name={t.name} sub={t.template} desc={t.headline === t.name ? t.description : t.headline} on={Boolean(have)}
                badges={<><Pill tone={t.section === 'turnkey' ? 'accent' : undefined}>{t.section === 'turnkey' ? 'TurnKey' : t.section === 'mail' ? 'Appliance' : 'System'}</Pill><DownloadedBadges on={t.downloadedOn} /></>}>
                {canWrite && <button type="button" className={`${styles.btn} ${styles.btnPri}`} onClick={() => onCreate(t, 'install')}>Install</button>}
                {canWrite && !have && <button type="button" className={styles.btn} onClick={() => onCreate(t, 'download')}>Download only</button>}
                {t.section === 'turnkey' && (t.fit?.generic || t.fit?.status === 'later') && <RequestButton view={requests ?? null} id={tkId(t.template)} app={t.name} turnkey />}
                {t.fit && !t.fit.generic && <a className={styles.btn} href={t.fit.href} style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }} title={t.fit.status === 'later' ? 'Not shipped yet' : 'Connected automatically after the install'}>{t.fit.label}{t.fit.status === 'later' ? ' (soon)' : ''}</a>}
                {t.infopage && <a className={styles.btn} href={t.infopage} target="_blank" rel="noreferrer" style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }}>About</a>}
              </TileCard>
            )
          })}
        </ul>
      )}
      <p className={s.note}>Install downloads the template if it is not on a storage yet, then creates the container. Downloaded templates are managed on the Storage page, under Templates &amp; ISOs.</p>
    </div>
  )
}
