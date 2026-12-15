'use client'

// =============================================================================
//  HyperProx — ASUS router: naming the devices on it
//
//  The kind icons, the "Name this device" form and the "where names come from" panel. A name is saved in HyperProx
//  only (never on the router or the device), by the device's address on the server, so this page only ever sends the
//  opaque key its reading carries. Operators and above may name; admins turn probing on. Every save is confirmed in
//  the page (no master password). Guesses are marked as guesses, in words and not by colour alone.
// =============================================================================

import { useState } from 'react'
import { IN_PAGE } from '@/lib/confirm-bus'
import { apiJson } from '@/lib/api'
import { GhostButton, INPUT, LABEL, Modal, Notice, PrimaryButton } from '@/components/vault/ui'
import a from './asus.module.css'

export const KINDS = ['phone', 'tablet', 'laptop', 'computer', 'tv', 'streamer', 'speaker', 'console', 'camera', 'plug', 'light', 'switch', 'printer', 'ap', 'router', 'netswitch', 'server', 'nas', 'watch', 'sensor', 'appliance', 'iot'] as const
export type Kind = typeof KINDS[number]
export const KIND_WORD: Record<Kind, string> = {
  phone: 'Phone', tablet: 'Tablet', laptop: 'Laptop', computer: 'Computer', tv: 'TV', streamer: 'Streaming box', speaker: 'Speaker', console: 'Game console',
  camera: 'Camera', plug: 'Smart plug', light: 'Smart light', switch: 'Smart switch', netswitch: 'Network switch', server: 'Server', printer: 'Printer', ap: 'Access point', router: 'Router', nas: 'Storage box', watch: 'Watch',
  sensor: 'Sensor', appliance: 'Appliance', iot: 'Smart device',
}

export interface Identity {
  nameFrom: 'you' | 'lease' | 'asus' | 'home-assistant' | 'plex' | 'cluster' | 'probe' | 'fingerprint' | 'maker' | 'private' | 'aimesh' | 'none'
  how: string; kind: Kind | null; kindGuess: boolean; os: string | null; make: string | null; privateMac: boolean; needsName: boolean
  suggestion: { name: string; kind: Kind | null } | null; owner: string | null; room: string | null
  sources: Array<{ source: string; said: string }>
  /** "TP-Link Kasa smart plug (HS105)", when the model name was recognised. */
  line?: string | null
}
export interface IdentifyInfo {
  total: number; unnamed: number; suggestions: number; ouiEntries: number
  sources: Array<{ id: string; label: string; ok: boolean; count: number; note: string | null }>
  probing: { enabled: boolean; cached: number }
}

/** One line icons, drawn on a 24 grid; the colour comes from the theme. */
const PATHS: Record<Kind | 'unknown', string> = {
  phone: 'M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm4 15.5h.01',
  tablet: 'M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm6 15.5h.01',
  laptop: 'M5 6h14v9H5zM3 18h18',
  computer: 'M4 4h16v11H4zM9 20h6M12 15v5',
  tv: 'M3 6h18v11H3zM8 21h8',
  streamer: 'M4 9h16v8H4zM8 13h.01M12 5.5a6 6 0 0 1 6 0',
  speaker: 'M7 3h10v18H7zM12 8h.01M12 15.5a2.5 2.5 0 1 0 0 .01',
  console: 'M6 9h12a3 3 0 0 1 3 3v2a3 3 0 0 1-3 3h-2l-2-2h-4l-2 2H6a3 3 0 0 1-3-3v-2a3 3 0 0 1 3-3zM8 11v3M6.5 12.5h3M16 12h.01M18 13.5h.01',
  camera: 'M4 8h10v8H4zM14 11l6-3v8l-6-3',
  plug: 'M9 3v5M15 3v5M6 8h12v4a6 6 0 0 1-12 0zM12 18v3',
  light: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z',
  switch: 'M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM10 7h4v5h-4zM12 15.5h.01',
  netswitch: 'M3 8h18v8H3zM6.5 12h.01M10 12h.01M13.5 12h.01M17 12h.01M6 8V6M18 8V6',
  server: 'M5 3h14v7H5zM5 14h14v7H5zM8 6.5h.01M8 17.5h.01M12 6.5h4M12 17.5h4',
  printer: 'M7 9V4h10v5M7 17H4v-7h16v7h-3M7 14h10v6H7z',
  ap: 'M12 15h.01M8.5 11.5a5 5 0 0 1 7 0M5.5 8.5a9 9 0 0 1 13 0M10 19h4',
  router: 'M4 14h16v5H4zM8 16.5h.01M12 16.5h.01M8 14V8M16 14V8',
  nas: 'M5 4h14v6H5zM5 14h14v6H5zM8 7h.01M8 17h.01',
  watch: 'M9 6l.6-3h4.8l.6 3M9 18l.6 3h4.8l.6-3M7 6h10v12H7zM12 10v2.5l1.5 1',
  sensor: 'M12 12m-2 0a2 2 0 1 0 4 0 2 2 0 1 0-4 0M7.5 7.5a6 6 0 0 0 0 9M16.5 7.5a6 6 0 0 1 0 9',
  appliance: 'M6 3h12v18H6zM6 8h12M9 5.5h.01',
  iot: 'M12 12m-3 0a3 3 0 1 0 6 0 3 3 0 1 0-6 0M12 3v3M12 18v3M3 12h3M18 12h3',
  unknown: 'M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7M12 17h.01M12 12m-9 0a9 9 0 1 0 18 0 9 9 0 1 0-18 0',
}

export function KindIcon({ kind, guess, size = 28 }: { kind: Kind | null; guess?: boolean; size?: number }) {
  const label = kind ? `${KIND_WORD[kind]}${guess ? ' (guess)' : ''}` : 'Type not known'
  return (
    <span className={a.kind} data-guess={String(!!guess || !kind)} role="img" aria-label={label} title={label} style={{ width: size, height: size }}>
      <svg viewBox="0 0 24 24" width={size - 8} height={size - 8} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d={PATHS[kind ?? 'unknown']} />
      </svg>
      {(guess || !kind) && <b aria-hidden>?</b>}
    </span>
  )
}

const FROM_WORD: Record<Identity['nameFrom'], string> = {
  you: 'named by you', lease: 'from the router', asus: 'from the ASUS router', 'home-assistant': 'from Home Assistant', plex: 'from Plex player name', cluster: 'from the cluster', probe: 'from a probe',
  fingerprint: 'guess', maker: 'guess', private: 'private address', aimesh: 'AiMesh node', none: 'unknown',
}
export const fromWord = (i: Identity) => FROM_WORD[i.nameFrom]

export function NameForm({ routerId, deviceKey, current, onClose, onSaved }: { routerId: string; deviceKey: string; current: { name: string; identity?: Identity }; onClose: () => void; onSaved: () => void }) {
  const id = current.identity
  const [f, setF] = useState({ name: id?.nameFrom === 'you' ? current.name : (id?.suggestion?.name ?? ''), kind: (id?.kind ?? '') as string, owner: id?.owner ?? '', room: id?.room ?? '' })
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const set = (k: keyof typeof f, v: string) => setF(x => ({ ...x, [k]: v }))
  const save = async () => {
    setBusy(true); setErr(null)
    const r = await apiJson(`/api/plugins/asus/instances/${routerId}/devices/name`, 'POST', { key: deviceKey, name: f.name, kind: f.kind || null, owner: f.owner || null, room: f.room || null }, IN_PAGE)
    setBusy(false)
    if (!r.ok) { setErr(r.error ?? 'That did not save.'); return }
    onSaved(); onClose()
  }
  const forget = async () => {
    setBusy(true)
    const r = await apiJson(`/api/plugins/asus/instances/${routerId}/devices/forget`, 'POST', { key: deviceKey }, IN_PAGE)
    setBusy(false)
    if (!r.ok) { setErr(r.error ?? 'That did not work.'); return }
    onSaved(); onClose()
  }
  return (
    <Modal title="Name this device" onClose={onClose}>
      <div className="flex flex-col gap-3">
        {id && <p className="text-sm" style={{ color: 'var(--text-soft)' }}>Now: <b>{current.name}</b> ({fromWord(id)}). {id.how}.</p>}
        {id?.privateMac && <Notice kind="info">This device uses a private Wi-Fi address, which the phone or laptop makes up for this network and can change. A name you give it here follows the address, so if it stops matching, name it again.</Notice>}
        <label><span style={LABEL}>Name</span><input style={INPUT} autoFocus value={f.name} maxLength={60} onChange={e => set('name', e.target.value)} placeholder="Pat's phone" /></label>
        <label><span style={LABEL}>What is it?</span>
          <select style={INPUT} value={f.kind} onChange={e => set('kind', e.target.value)}>
            <option value="">Not sure</option>
            {KINDS.map(k => <option key={k} value={k}>{KIND_WORD[k]}</option>)}
          </select></label>
        <div className="grid grid-cols-2 gap-3">
          <label><span style={LABEL}>Whose (optional)</span><input style={INPUT} value={f.owner} maxLength={40} onChange={e => set('owner', e.target.value)} /></label>
          <label><span style={LABEL}>Room (optional)</span><input style={INPUT} value={f.room} maxLength={40} onChange={e => set('room', e.target.value)} /></label>
        </div>
        <small style={{ color: 'var(--text-dimmer)' }}>Saved in HyperProx only. Nothing is changed on the router or the device.</small>
        {err && <Notice kind="error">{err}</Notice>}
        <div className="flex flex-wrap justify-end gap-2">
          {id?.nameFrom === 'you' && <GhostButton type="button" disabled={busy} onClick={() => void forget()}>Use the automatic name</GhostButton>}
          <GhostButton type="button" onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton type="button" disabled={busy || !f.name.trim()} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</PrimaryButton>
        </div>
      </div>
    </Modal>
  )
}

/** Where names come from: each source and whether it answered, and the probing switch. */
export function SourcesPanel({ info, routerId, admin, onChanged }: { info: IdentifyInfo; routerId: string; admin: boolean; onChanged: () => void }) {
  const [err, setErr] = useState<string | null>(null)
  const toggle = async () => {
    setErr(null)
    const r = await apiJson(`/api/plugins/asus/instances/${routerId}/identify-settings`, 'POST', { probing: !info.probing.enabled }, IN_PAGE)
    if (!r.ok) setErr(r.error ?? 'That did not work.'); else onChanged()
  }
  return (
    <div className={a.sources}>
      <ul aria-label="Where device names come from">
        <li data-ok="true"><span>Address block registry</span><b>{info.ouiEntries.toLocaleString()} makers, built in</b></li>
        <li data-ok="true"><span>ASUS client list</span><b>names, nicknames, type labels</b></li>
        {info.sources.map(s => <li key={s.id} data-ok={String(s.ok)}><span>{s.label}</span><b>{s.ok ? `${s.count} known` : s.note ?? 'not available'}</b></li>)}
        <li data-ok={String(info.probing.enabled)}><span>Probing</span><b>{info.probing.enabled ? `on · ${info.probing.cached} asked` : 'off'}</b></li>
      </ul>
      {!info.probing.enabled && (
        <p className="text-sm" style={{ color: 'var(--text-soft)' }}>
          With probing on, HyperProx would ask each new device for its name about once a day, one at a time: its mDNS name, its UPnP description, its NetBIOS name and the title of its web page. It logs in to nothing and changes nothing; Home Assistant is never probed.
          {admin ? <> <GhostButton type="button" onClick={() => void toggle()}>Turn probing on for this network</GhostButton></> : ' An admin can turn it on.'}
        </p>
      )}
      {info.probing.enabled && admin && <GhostButton type="button" onClick={() => void toggle()}>Turn probing off</GhostButton>}
      {err && <Notice kind="error">{err}</Notice>}
    </div>
  )
}
