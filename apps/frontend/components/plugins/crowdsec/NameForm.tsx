'use client'

// The "name this site" form: what to call a machine that reports to this CrowdSec, its container, what blocks for it and the
// website names it answers to. Saved through the server (admin, confirmed, audited).

import { useState } from 'react'
import { apiJson } from '@/lib/api'
import s from './crowdsec.module.css'
import { hostsText, type Site } from './logic'

const API = '/api/plugins/crowdsec'

export function NameForm({ site, onDone }: { site: Site; onDone: (saved: boolean) => void }) {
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
