// =============================================================================
//  HyperProx — device identity: the other places that know a device
//
//  Reads only, and only through connections HyperProx already has:
//    - the MikroTik plug-in: the DHCP leases (host-name, client-id, class-id = option 60) and the ARP table;
//    - Home Assistant: its device-tracker entities (name, MAC, IP, host name);
//    - Plex and Tautulli: the players that have connected (name, platform, product, address).
//  Each is optional and each failure is a normal answer: the source is reported as unavailable and the others are
//  used. Answers are cached for a minute so the page's ten-second refresh does not ask a router ten times a minute.
//  Nothing here sends anything to a device.
// =============================================================================

import type { HostHit, Lease, OtherHit } from './resolve'
import { macDigits } from './oui'
import { isKind } from './kinds'

export interface SourceStatus { id: 'lease' | 'home-assistant' | 'plex' | 'cluster'; label: string; ok: boolean; count: number; note: string | null }
export interface Sources {
  leaseByMac: Map<string, Lease>
  leaseByIp: Map<string, Lease>
  haByMac: Map<string, OtherHit>
  haByIp: Map<string, OtherHit>
  plexByIp: Map<string, OtherHit>
  hostByIp: Map<string, HostHit>
  hostByMac: Map<string, HostHit>
  status: SourceStatus[]
}

type Row = Record<string, any>
export interface SourceDeps {
  /** GET /rest/ip/dhcp-server/lease on the MikroTik plug-in's router, or null when it is not set up. */
  leases: () => Promise<Row[] | null>
  /** Home Assistant /api/states, or null when there is no house. */
  haStates: () => Promise<Row[] | null>
  /** Plex /status/sessions (JSON) and Tautulli history rows, or null. */
  plexPlayers: () => Promise<Row[] | null>
  /** The cluster's own machines: Proxmox nodes and guests with their addresses, or null when there is no cluster. */
  inventory?: () => Promise<InventoryRow[] | null>
}

export interface InventoryRow { name: string; role: 'node' | 'guest'; ips: string[]; macs: string[] }

const s = (v: unknown, max = 80): string | null => (typeof v === 'string' && v.trim() ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : null)
const ipOf = (v: unknown): string | null => { const x = s(v, 45); return x && /^\d{1,3}(\.\d{1,3}){3}$/.test(x) ? x : null }

/** MikroTik lease rows -> by MAC and by IP. A lease with no name is kept: its client-id and class-id still say something. */
export function indexLeases(rows: Row[]): { byMac: Map<string, Lease>; byIp: Map<string, Lease> } {
  const byMac = new Map<string, Lease>(), byIp = new Map<string, Lease>()
  for (const r of rows) {
    const mac = macDigits(s(r['active-mac-address']) ?? s(r['mac-address']))
    const lease: Lease = { hostName: s(r['host-name']), clientId: s(r['active-client-id']) ?? s(r['client-id']), classId: s(r['class-id']), comment: s(r.comment) }
    if (mac) byMac.set(mac, { ...byMac.get(mac), ...Object.fromEntries(Object.entries(lease).filter(([, v]) => v)) })
    const ip = ipOf(r['active-address']) ?? ipOf(r.address)
    if (ip) byIp.set(ip, lease)
  }
  return { byMac, byIp }
}

/** Home Assistant states -> device trackers that carry a MAC or an IP, with the name it shows. */
export function indexHa(states: Row[]): { byMac: Map<string, OtherHit>; byIp: Map<string, OtherHit> } {
  const byMac = new Map<string, OtherHit>(), byIp = new Map<string, OtherHit>()
  for (const st of states) {
    if (typeof st?.entity_id !== 'string' || !st.entity_id.startsWith('device_tracker.')) continue
    const a = st.attributes ?? {}
    const name = s(a.friendly_name) ?? s(a.host_name)
    if (!name) continue
    const hit: OtherHit = { name }
    const mac = macDigits(s(a.mac) ?? s(a.mac_address))
    const ip = ipOf(a.ip) ?? ipOf(a.ip_address)
    if (mac) byMac.set(mac, hit)
    if (ip) byIp.set(ip, hit)
  }
  return { byMac, byIp }
}

const PLEX_KIND: Array<[RegExp, OtherHit['kind']]> = [
  [/iphone|android(?! tv)|windows phone/i, 'phone'], [/ipad|tablet/i, 'tablet'], [/roku|chromecast|apple ?tv|fire ?tv|shield|android tv|streaming/i, 'streamer'],
  [/samsung|lg|webos|tizen|bravia|vizio|\btv\b/i, 'tv'], [/playstation|xbox|nintendo/i, 'console'], [/macos|windows|chrome|firefox|safari|edge|linux/i, 'computer'],
]

/** The names a Plex or Tautulli row gives to the thing being played, never to a player. */
const ITEM_TITLE_KEYS = ['title', 'grandparentTitle', 'parentTitle', 'originalTitle', 'full_title', 'grandparent_title', 'parent_title', 'media_title']

/**
 * Plex sessions (MediaContainer.Metadata[].Player) and Tautulli history rows -> players by IP.
 * A player's name is only ever the player's own: Player.title / Player.device in a session, `player` / `device` in a
 * Tautulli row. A row's own `title` is the media item (a film, an episode), so it is never read as a name, and a
 * candidate that equals any of the row's item titles is refused.
 */
export function indexPlex(rows: Row[]): Map<string, OtherHit> {
  const by = new Map<string, OtherHit>()
  for (const r of rows) {
    const hasPlayer = !!r?.Player && typeof r.Player === 'object'
    const p = hasPlayer ? r.Player : r
    const ip = ipOf(p?.address) ?? ipOf(p?.ip_address)
    if (!ip) continue
    const itemTitles = new Set(ITEM_TITLE_KEYS.map(k => s(r?.[k])?.toLowerCase()).filter((x): x is string => !!x))
    const candidates = hasPlayer ? [p.title, p.device] : [p.player, p.device]
    const name = candidates.map(c => s(c)).find(c => c && !itemTitles.has(c.toLowerCase()) && c.toLowerCase() !== 'unknown') ?? null
    const platform = s(p.platform), product = s(p.product)
    const probe = [platform, product, s(p.device), s(p.model)].filter(Boolean).join(' ')
    const kind = PLEX_KIND.find(([re]) => re.test(probe))?.[1] ?? null
    by.set(ip, { name, kind: kind && isKind(kind) ? kind : null, os: platform, text: probe || null })
  }
  return by
}

/** Cluster machines -> by address and by MAC. A machine with no name is skipped. */
export function indexInventory(rows: InventoryRow[]): { byIp: Map<string, HostHit>; byMac: Map<string, HostHit> } {
  const byIp = new Map<string, HostHit>(), byMac = new Map<string, HostHit>()
  for (const r of rows) {
    const name = s(r?.name)
    if (!name) continue
    const hit: HostHit = { name, role: r.role === 'node' ? 'node' : 'guest' }
    for (const x of r.ips ?? []) { const ip = ipOf(x); if (ip && !(byIp.get(ip)?.role === 'node')) byIp.set(ip, hit) }
    for (const x of r.macs ?? []) { const m = macDigits(s(x)); if (m) byMac.set(m, hit) }
  }
  return { byIp, byMac }
}

const TTL_MS = 60_000

export class SourceReader {
  private cache: { at: number; value: Sources } | null = null
  private inFlight: Promise<Sources> | null = null
  constructor(private readonly d: SourceDeps, private readonly now: () => number = Date.now) {}

  async read(): Promise<Sources> {
    if (this.cache && this.now() - this.cache.at < TTL_MS) return this.cache.value
    if (this.inFlight) return this.inFlight
    this.inFlight = this.readNow().then(v => { this.cache = { at: this.now(), value: v }; return v }).finally(() => { this.inFlight = null })
    return this.inFlight
  }

  private async readNow(): Promise<Sources> {
    const ask = async <T>(f: () => Promise<T | null>): Promise<{ v: T | null; note: string | null }> => {
      try { const v = await f(); return { v, note: v === null ? 'not set up' : null } } catch (e: any) { return { v: null, note: 'did not answer' } }
    }
    const [l, h, p, c] = await Promise.all([ask(this.d.leases), ask(this.d.haStates), ask(this.d.plexPlayers), ask(this.d.inventory ?? (async () => null))])
    const lease = indexLeases(l.v ?? []), ha = indexHa(h.v ?? []), plex = indexPlex(p.v ?? []), inv = indexInventory(c.v ?? [])
    return {
      leaseByMac: lease.byMac, leaseByIp: lease.byIp, haByMac: ha.byMac, haByIp: ha.byIp, plexByIp: plex, hostByIp: inv.byIp, hostByMac: inv.byMac,
      status: [
        { id: 'lease', label: 'Router DHCP leases', ok: l.v !== null, count: lease.byMac.size, note: l.note },
        { id: 'home-assistant', label: 'Home Assistant', ok: h.v !== null, count: ha.byMac.size + ha.byIp.size, note: h.note },
        { id: 'plex', label: 'Plex and Tautulli players', ok: p.v !== null, count: plex.size, note: p.note },
        ...(this.d.inventory ? [{ id: 'cluster' as const, label: 'Proxmox cluster', ok: c.v !== null, count: inv.byIp.size, note: c.note }] : []),
      ],
    }
  }
}
