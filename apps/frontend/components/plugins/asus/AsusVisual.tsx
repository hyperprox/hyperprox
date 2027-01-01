'use client'

// =============================================================================
//  HyperProx — ASUS router: the visual pieces of one router
//
//  The internet connection (state, address for operators, live down/up meters
//  with a short trail), one tile per Wi-Fi band, the health list, and the
//  connected devices with their connection, signal and online time. Every
//  piece says its reading in words as well as colour, and no label is drawn
//  over a line.
// =============================================================================

import { Fragment, useEffect, useRef, useState } from 'react'
import { Icon, duration, niceMax, type StatChip } from '@/components/visual/kit'
import a from './asus.module.css'
import { meshMixedFirmware, meshPerTier, reasonAdvice } from './logic'
import { KindIcon, NameForm, SourcesPanel, type Identity, type IdentifyInfo } from './DeviceNaming'
import { IN_PAGE } from '@/lib/confirm-bus'
import { apiJson } from '@/lib/api'
import { GhostButton, Notice } from '@/components/vault/ui'

export interface Band { unit: number; label: string; ssid: string | null; channel: string | null; widthMhz: number | null; enabled: boolean; clients: number | null }
export interface Device {
  key: string; name: string; ip: string | null; mac: string | null; vendor: string | null
  connection: 'wired' | 'wifi' | 'unknown'; band: string | null; rssi: number | null; bars: number | null; onlineSec: number | null
  node?: string | null
  identity?: Identity
}
export interface MeshNode {
  key: string; name: string; model: string | null; firmware: string | null; update: string | null; main: boolean; online: boolean
  backhaul: string | null; rssi: number | null; bars: number | null; clients: number; ip: string | null
  /** Online in the main unit's list but with no address yet: shown as "finding…", never as offline. */
  finding?: boolean
}
export interface Mode { kind: 'router' | 'ap' | 'repeater' | 'bridge' | 'node' | null; label: string | null; aimesh: 'main' | 'node' | null }
export interface Reading {
  fetchedAt: string
  /** Absent from an API older than mode detection. */
  mode?: Mode
  uplink?: { gateway: string | null } | null
  model: string | null
  firmware: { version: string | null; flavour: 'merlin' | 'stock' | null }
  update: { available: boolean | null; version: string | null }
  uptimeSec: number | null
  cpuPct: number | null; cpuCores: number | null
  mem: { totalKiB: number; usedKiB: number; pct: number } | null
  wan: { up: boolean | null; status: string | null; type: string | null; ip: string | null; gateway: string | null; unit: number | null; downBps: number | null; upBps: number | null }
  bands: Band[]
  /** An AiMesh node: the main unit its devices were taken from, or why only its own are listed. */
  devicesFrom?: string
  devicesAt?: string
  countUnknown?: boolean
  others?: 'add-main' | 'main-waiting'
  /** Absent from an API older than the mesh view. */
  mesh?: MeshNode[]
  devices: Device[]
  identify?: IdentifyInfo
  offlineKnown: number
  health: { level: 'good' | 'attention'; reasons: string[] }
  missing: string[]
}

export function mbpsText(bps: number | null): string {
  if (bps === null) return '—'
  const m = bps / 1_000_000
  return m >= 100 ? m.toFixed(0) : m >= 10 ? m.toFixed(1) : m.toFixed(2)
}

/** Only a router has a WAN of its own; everything else gets the internet from upstream. */
export const routes = (r: Reading) => !r.mode || r.mode.kind === null || r.mode.kind === 'router'

export function hudChips(r: Reading): StatChip[] {
  return [
    ...(r.mode?.label ? [{ label: 'mode', value: r.mode.label, tone: 'accent' as const }] : []),
    { label: 'health', value: r.health.level === 'good' ? 'healthy' : 'needs attention', tone: r.health.level === 'good' ? 'good' : 'warn' },
    { label: r.firmware.flavour === 'merlin' ? 'Merlin firmware' : 'firmware', value: r.firmware.version ?? '—', tone: r.update.available ? 'warn' : 'dim' },
    { label: 'uptime', value: duration(r.uptimeSec), tone: 'dim' },
    { label: r.cpuCores ? `CPU · ${r.cpuCores} cores` : 'CPU', value: r.cpuPct === null ? '—' : `${Math.round(r.cpuPct)}%`, tone: r.cpuPct !== null && r.cpuPct >= 90 ? 'crit' : 'accent' },
    { label: 'RAM', value: r.mem ? `${r.mem.pct}%` : '—', tone: r.mem && r.mem.pct >= 92 ? 'crit' : 'violet' },
  ]
}

// ── internet ─────────────────────────────────────────────────────────────────

function Rate({ dir, bps, trail }: { dir: 'down' | 'up'; bps: number | null; trail: number[] }) {
  const max = niceMax(Math.max(...trail, bps ?? 0, 1_000_000) / 1_000_000, 10) * 1_000_000
  const frac = bps === null ? 0 : Math.min(1, bps / max)
  const word = dir === 'down' ? 'Download' : 'Upload'
  return (
    <div className={a.rate} data-dir={dir} role="group" aria-label={`${word}: ${bps === null ? 'not measured yet' : `${mbpsText(bps)} megabits per second`}`}>
      <span className={a.rateHead} aria-hidden>{dir === 'down' ? '↓' : '↑'} {word}</span>
      <span className={a.rateValue} aria-hidden>{mbpsText(bps)}<small>Mbps</small></span>
      <span className={a.meter} aria-hidden><i style={{ width: `${frac * 100}%` }} /></span>
      <span className={a.trail} aria-hidden>
        {trail.slice(-24).map((v, i) => <i key={i} style={{ height: `${Math.max(2, Math.round((v / max) * 22))}px` }} />)}
      </span>
    </div>
  )
}

export function WanPanel({ r, trail }: { r: Reading; trail: { down: number[]; up: number[] } }) {
  const w = r.wan
  const word = w.up === null ? 'Unknown' : w.up ? 'Connected' : 'Down'
  return (
    <div className={a.wan}>
      <div className={a.wanState} data-up={w.up === null ? undefined : String(w.up)}>
        <span className={a.wanWord}><i aria-hidden />{word}</span>
        <dl className={a.kv}>
          {w.status && w.status.toLowerCase() !== word.toLowerCase() && <><dt>Router says</dt><dd>{w.status}</dd></>}
          {w.type && <><dt>Type</dt><dd>{w.type.toUpperCase()}</dd></>}
          {w.ip && <><dt>Address</dt><dd className="font-mono">{w.ip}</dd></>}
          {w.gateway && <><dt>Gateway</dt><dd className="font-mono">{w.gateway}</dd></>}
        </dl>
      </div>
      <div className={a.rates}>
        <Rate dir="down" bps={w.downBps} trail={trail.down} />
        <Rate dir="up" bps={w.upBps} trail={trail.up} />
      </div>
    </div>
  )
}

/** An access point, repeater, bridge or mesh node: nothing is wrong with a WAN it does not use. */
export function UplinkPanel({ r }: { r: Reading }) {
  const what = r.mode?.kind === 'node' ? 'AiMesh node' : r.mode?.kind === 'repeater' ? 'Repeater' : r.mode?.kind === 'bridge' ? 'Media bridge' : 'Access point'
  return (
    <div className={a.wanState} data-up="true">
      <span className={a.wanWord}><i aria-hidden />{what}</span>
      <p className="text-sm" style={{ color: 'var(--text-soft)', margin: 0 }}>
        The internet is handled by your main router. This unit passes it on{r.mode?.aimesh === 'main' ? ' and leads the AiMesh network' : ''}, so it has no internet connection of its own to watch.
      </p>
      {r.uplink?.gateway && <dl className={a.kv}><dt>Upstream</dt><dd className="font-mono">{r.uplink.gateway}</dd></dl>}
    </div>
  )
}

// ── wi-fi ────────────────────────────────────────────────────────────────────

function Waves() {
  return (
    <svg className={a.waves} width="34" height="26" viewBox="0 0 34 26" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden>
      <path d="M13 17a6 6 0 0 1 8 0" /><path d="M9 13a12 12 0 0 1 16 0" /><path d="M5 9a18 18 0 0 1 24 0" />
      <circle cx="17" cy="21" r="1.8" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function BandTiles({ bands }: { bands: Band[] }) {
  if (!bands.length) return <p className="text-sm" style={{ color: 'var(--text-muted)' }}>The router reported no radios.</p>
  return (
    <ul className={a.bands} aria-label="Wi-Fi bands" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
      {bands.map(b => (
        <li key={b.unit} className={a.band} data-on={String(b.enabled)}
          aria-label={`${b.label}: ${b.enabled ? `${b.ssid ?? 'no name'}, channel ${b.channel ?? 'not reported'}, ${b.clients === null ? 'clients not known' : `${b.clients} client${b.clients === 1 ? '' : 's'}`}` : 'radio off'}`}>
          <span className={a.bandTop}><span className={a.bandName}>{b.label}</span><Waves /></span>
          <span className={a.ssid}>{b.ssid ?? 'No network name'}</span>
          <span className={a.bandRow}><span>channel</span><b>{b.enabled ? (b.channel ?? '—') : 'off'}</b></span>
          <span className={a.bandRow}><span>width</span><b>{b.widthMhz ? `${b.widthMhz} MHz` : '—'}</b></span>
          <span className={a.clients}><b>{b.enabled ? b.clients ?? '?' : '—'}</b><span>{!b.enabled ? 'radio off' : b.clients === null ? 'clients not known' : `client${b.clients === 1 ? '' : 's'}`}</span></span>
        </li>
      ))}
    </ul>
  )
}

// ── health ───────────────────────────────────────────────────────────────────

export function HealthList({ r }: { r: Reading }) {
  if (r.health.level === 'good') {
    return <p className={a.allGood}><Icon name="check" size={18} /> Nothing needs attention.</p>
  }
  return (
    <ul className={a.health} aria-label="Needs attention">
      {r.health.reasons.map(x => { const next = reasonAdvice(x); return <li key={x}><Icon name="warn" size={16} />{next ? <span>{x}<small style={{ display: 'block', color: 'var(--text-muted)' }}>{next}</small></span> : x}</li> })}
    </ul>
  )
}

// ── devices ──────────────────────────────────────────────────────────────────

function Signal({ d }: { d: { bars: number | null; rssi: number | null } }) {
  if (d.bars === null) return null
  const tone = d.bars >= 3 ? 'good' : d.bars === 2 ? 'warn' : 'bad'
  const word = ['very weak', 'weak', 'fair', 'good', 'excellent'][d.bars]
  return (
    <span className={a.signal}>
      <span className={a.bars} data-tone={tone} aria-hidden>{[1, 2, 3, 4].map(i => <i key={i} data-on={String(i <= d.bars!)} />)}</span>
      <span>{d.rssi !== null ? `${d.rssi} dBm` : ''} · {word}</span>
    </span>
  )
}

/** The time of a kept list, with its date when that is not today. */
function listTime(iso: string): string {
  const at = new Date(iso)
  return at.toDateString() === new Date().toDateString() ? at.toLocaleTimeString() : at.toLocaleString()
}

export function DeviceList({ devices, bands, offline, others, devicesAt, countUnknown, info, routerId, operator, admin, onChanged }: { devices: Device[]; bands: Band[]; offline: number; others?: Reading['others']; devicesAt?: string; countUnknown?: boolean; info?: IdentifyInfo; routerId?: string; operator?: boolean; admin?: boolean; onChanged?: () => void }) {
  const [filter, setFilter] = useState<string>('all')
  const [naming, setNaming] = useState<Device | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null)
  const unnamed = devices.filter(d => d.identity?.needsName)
  const kinds = ['all', ...(info ? ['unnamed'] : []), 'wired', ...bands.map(b => b.label)]
  const count = (k: string) => (k === 'all' ? devices.length : k === 'unnamed' ? unnamed.length : k === 'wired' ? devices.filter(d => d.connection === 'wired').length : devices.filter(d => d.band === k).length)
  const shown = devices.filter(d => filter === 'all' || (filter === 'unnamed' ? d.identity?.needsName : filter === 'wired' ? d.connection === 'wired' : d.band === filter))
  const canName = !!operator && !!routerId
  const acceptAll = async () => {
    const r = await apiJson<{ data: { saved: number } }>(`/api/plugins/asus/instances/${routerId}/devices/accept`, 'POST', { keys: shown.filter(d => d.identity?.needsName && d.identity.suggestion).map(d => d.key) }, IN_PAGE)
    setNote(r.ok ? { text: `Saved ${r.body!.data.saved} suggested name${r.body!.data.saved === 1 ? '' : 's'}. Rename any of them from its card.`, ok: true } : { text: r.error ?? 'That did not work.', ok: false })
    if (r.ok) onChanged?.()
  }
  const suggestible = shown.filter(d => d.identity?.needsName && d.identity.suggestion).length
  return (
    <>
      <div className={a.filters} role="group" aria-label="Show devices">
        {kinds.filter(k => k === 'all' || k === 'unnamed' || count(k) > 0).map(k => (
          <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}>{k === 'all' ? 'All' : k === 'unnamed' ? 'Unnamed devices' : k === 'wired' ? 'Wired' : k} {k === 'unnamed' ? `(${count(k)})` : count(k)}</button>
        ))}
      </div>
      {note && <Notice kind={note.ok ? 'info' : 'error'}>{note.text}</Notice>}
      {canName && filter === 'unnamed' && suggestible > 0 && (
        <p className="mb-3 text-sm" style={{ color: 'var(--text-soft)' }}>
          {suggestible} of these {suggestible === 1 ? 'has' : 'have'} a suggested name (a guess from what the device and its maker say). <GhostButton type="button" onClick={() => void acceptAll()}>Accept suggested names ({suggestible})</GhostButton>
        </p>
      )}
      {shown.length === 0 ? <p className="text-sm" style={{ color: 'var(--text-muted)' }}>{filter === 'unnamed' ? 'Every device has a name. Nothing to do here.' : 'No devices here right now.'}</p> : (
        <ul className={a.devices} aria-label="Connected devices">
          {shown.map(d => {
            const id = d.identity
            const guessed = !!id && (id.nameFrom === 'fingerprint' || id.nameFrom === 'maker' || id.nameFrom === 'private')
            return (
              <li key={d.key} className={a.device} data-unnamed={String(!!id?.needsName)}>
                <span className={a.devHead}>
                  <KindIcon kind={id?.kind ?? null} guess={id ? id.kindGuess : true} />
                  <span className={a.devTitle}>
                    <span className={a.devName}>{d.name}{guessed && <small className={a.guess}> guess</small>}</span>
                    {id?.line && id.line !== d.name && <span className={a.how}>{id.line}{id.kindGuess ? ' (guess)' : ''}</span>}
                    {id && <span className={a.how}>{id.how}</span>}
                  </span>
                </span>
                <span className={a.via} data-wired={String(d.connection === 'wired')}>{d.connection === 'wired' ? 'wired' : d.connection === 'unknown' ? 'unknown' : d.band ?? 'Wi-Fi'}</span>
                <span className={a.devMeta}>
                  {id?.nameFrom === 'aimesh' && <span className={a.unitTag}>AiMesh node</span>}
                  <Signal d={d} />
                  {d.node && <span>on {d.node}</span>}
                  {d.onlineSec !== null && <span>online {duration(d.onlineSec)}</span>}
                  {id?.room && <span>{id.room}</span>}
                  {id?.owner && <span>{id.owner}</span>}
                  {id?.os && <span>{id.os}</span>}
                  {d.ip && <span>{d.ip}</span>}
                  {d.mac && <span>{d.mac}</span>}
                  {d.vendor && d.vendor !== d.name && <span>{d.vendor}</span>}
                </span>
                {id && (
                  <span className={a.devActions}>
                    {canName && id.nameFrom !== 'aimesh' && <button type="button" className={a.nameBtn} onClick={() => setNaming(d)}>{id.nameFrom === 'you' ? 'Rename' : id.needsName ? 'Name this device' : 'Rename'}</button>}
                    <button type="button" className={a.moreBtn} aria-expanded={open === d.key} onClick={() => setOpen(open === d.key ? null : d.key)}>How we know</button>
                  </span>
                )}
                {id && open === d.key && (
                  <ul className={a.evidence} aria-label={`What each source said about ${d.name}`}>
                    {id.sources.length === 0 ? <li>Nothing the router or HyperProx can see identifies it.</li> : id.sources.map((s, i) => <li key={i}><b>{s.source}</b> {s.said}</li>)}
                    {id.needsName && !canName && <li>An operator can name it.</li>}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {others && <p className="mt-3 text-sm" style={{ color: 'var(--text-soft)' }}>
        {devicesAt ? `The main unit has not answered yet. ${countUnknown ? `Its list from ${listTime(devicesAt)} is too old to show.` : `These are the devices it listed at ${listTime(devicesAt)}.`}`
          : `Other devices in the home are not listed here: this unit does not know how they are connected. ${others === 'add-main' ? 'Add the main unit to see them.' : 'The main unit has not answered yet.'}`}
      </p>}
      {offline > 0 && <p className="mt-3 text-sm" style={{ color: 'var(--text-dimmer)' }}>The router also remembers {offline} device{offline === 1 ? '' : 's'} that {offline === 1 ? 'is' : 'are'} not online now.</p>}
      {info && routerId && <SourcesPanel info={info} routerId={routerId} admin={!!admin} onChanged={() => onChanged?.()} />}
      {naming && routerId && <NameForm routerId={routerId} deviceKey={naming.key} current={{ name: naming.name, identity: naming.identity }} onClose={() => setNaming(null)} onSaved={() => onChanged?.()} />}
    </>
  )
}

// ── AiMesh ───────────────────────────────────────────────────────────────────

/** A wireless backhaul at or below this (dBm) is flagged; the same line the API's health reasons use. */
const WEAK_DBM = -75

/** What is wrong with a node, in plain words, and what to do about it. Null when nothing is. */
export function meshProblem(n: MeshNode): { text: string; hint: string } | null {
  if (n.main) return null
  if (!n.online) return { text: 'offline', hint: 'Check its power and cable, then give it a minute to rejoin.' }
  if (n.backhaul && n.backhaul !== 'wired' && n.rssi !== null && n.rssi <= WEAK_DBM) return { text: 'weak link', hint: 'Move it closer to the main unit or give it a wired link.' }
  return null
}

export interface MeshActions {
  /** Node key -> the HyperProx device that is that node, for nodes already managed. */
  managed: Record<string, string>
  /** Whether this person may add a node as a device (admins). */
  canAdd: boolean
  busyKey: string | null
  onOpen: (id: string) => void
  onAdopt: (n: MeshNode) => void
}

function MeshRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return <span className={a.row}><span>{label}</span><b className={mono ? 'font-mono' : undefined} title={value}>{value}</b></span>
}

function MeshCard({ n, act, tier }: { n: MeshNode; act?: MeshActions; tier?: boolean }) {
  const via = n.main ? 'main unit' : n.backhaul === 'wired' ? 'wired backhaul' : n.backhaul ? `${n.backhaul} backhaul` : 'backhaul not reported'
  const problem = meshProblem(n)
  const mine = act?.managed[n.key]
  return (
    <li className={tier ? a.meshKid : undefined}>
    <div className={a.meshNode} role="group" data-main={String(n.main)} data-online={String(n.online)} data-problem={String(!!problem)}
      aria-label={`${n.name}${n.model ? `, ${n.model}` : ''}: ${n.online ? 'online' : 'offline'}, ${via}${n.rssi !== null ? `, ${n.rssi} dBm` : ''}, ${n.clients} client${n.clients === 1 ? '' : 's'}${problem ? `, ${problem.text}` : ''}`}>
      <span className={a.meshTop}><span className={a.meshName}>{n.name}</span>{n.main && <span className={a.meshBadge}>main</span>}</span>
      <span className={a.ssid}>{n.model ?? 'ASUS unit'}{n.online ? '' : ' · offline'}</span>
      {!n.main && <MeshRow label="link" value={n.backhaul === 'wired' ? 'wired' : n.backhaul ?? '—'} />}
      {!n.main && n.bars !== null && <span className={a.row}><span>signal</span><b><Signal d={n} /></b></span>}
      <span className={a.row}><span>firmware</span><b title={n.firmware ?? undefined}>{n.firmware ?? '—'}{n.update && <span className={a.chip} title={`Newer firmware: ${n.update}`}>update available</span>}</b></span>
      {n.ip ? <MeshRow label="address" value={n.ip} mono /> : n.finding ? <MeshRow label="address" value="finding…" /> : null}
      <span className={a.clients}><b>{n.clients}</b><span>client{n.clients === 1 ? '' : 's'}</span></span>
      {problem && <span className={a.meshProblem} title={problem.hint}><b>{problem.text}</b></span>}
      {act && !n.main && (
        <span className={a.meshActions}>
          {mine
            ? <button type="button" className={a.meshBtn} title="Load, uptime and reboot" onClick={() => act.onOpen(mine)}>Details</button>
            : <button type="button" className={a.meshBtn} title={act.canAdd && n.ip ? 'Manage this node: load, uptime and reboot' : n.ip ? 'An admin can manage this node' : 'Finding this node’s address'}
                disabled={!act.canAdd || !n.ip || act.busyKey === n.key} onClick={() => act.onAdopt(n)}>{act.busyKey === n.key ? 'Opening…' : 'Details'}</button>}
          {n.update && n.ip && <a className={a.meshBtn} href={`http://${n.ip}/Advanced_FirmwareUpgrade_Content.asp`} target="_blank" rel="noopener noreferrer">Open update page</a>}
        </span>
      )}
    </div>
    </li>
  )
}

/** The mesh as one picture: the main unit centred over its nodes, each tier joined by a bus from the first node's centre to the last. */
export function MeshView({ nodes, act }: { nodes: MeshNode[]; act?: MeshActions }) {
  const main = nodes.filter(n => n.main), rest = nodes.filter(n => !n.main)
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(1e5)
  useEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(([e]) => setWidth(Math.round(e.contentRect.width)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const per = meshPerTier(rest.length, width)
  const tiers: MeshNode[][] = []
  for (let i = 0; i < rest.length; i += per) tiers.push(rest.slice(i, i + per))
  return (
    <div className={a.mesh} ref={box}>
      <ul className={a.meshRow} aria-label="AiMesh main unit">{main.map(n => <MeshCard key={n.key} n={n} act={act} />)}</ul>
      {tiers.map((t, i) => (
        <Fragment key={i}>
          <span className={a.meshTrunk} aria-hidden />
          <ul className={a.meshTier} aria-label={tiers.length > 1 ? `AiMesh nodes, row ${i + 1}` : 'AiMesh nodes'}>{t.map(n => <MeshCard key={n.key} n={n} act={act} tier />)}</ul>
        </Fragment>
      ))}
    </div>
  )
}
