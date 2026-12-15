// =============================================================================
//  HyperProx — ASUS router: where a unit is now, found by its MAC
//
//  A unit is identified by its MAC, never by an address. When DHCP moves it, the
//  new address is looked up, in this order, from what already knows it:
//    1. the AiMesh lists the managed units have read (a unit is in its main's list);
//    2. the Router plug-in's DHCP leases and ARP table, when one is set up (HyperProx
//       is usually on another network than the units, so its own ARP table cannot see them);
//    3. this host's own ARP table.
//  Every lookup is a read. Nothing here changes a router.
// =============================================================================

import type { AsusReading } from './parse'

export type MacTable = Map<string, string>

const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i
const IP_RE = /^\d{1,3}(\.\d{1,3}){3}$/

/**
 * MAC (upper case) -> address, from DHCP lease rows and ARP rows as RouterOS reports them. A MAC that the rows put at
 * more than one address is dropped: it cannot be said where that unit is. Pure.
 */
export function macsFromRouterRows(leases: Array<Record<string, any>>, arp: Array<Record<string, any>>): MacTable {
  const out: MacTable = new Map(), clash = new Set<string>()
  const put = (mac: unknown, ip: unknown) => {
    const m = String(mac ?? '').toUpperCase(), a = String(ip ?? '')
    if (!MAC_RE.test(m) || !IP_RE.test(a)) return
    if (out.has(m) && out.get(m) !== a) clash.add(m)
    else out.set(m, a)
  }
  for (const l of leases) if (!l.disabled || l.disabled === 'false') if (String(l.status ?? 'bound') === 'bound') put(l['active-mac-address'] || l['mac-address'], l['active-address'] || l.address)
  for (const r of arp) if (String(r.complete ?? 'true') !== 'false' && String(r.disabled ?? 'false') !== 'true') put(r['mac-address'], r.address)
  for (const m of clash) out.delete(m)
  return out
}

/** MAC -> address for every unit in the AiMesh lists of these readings. Pure. */
export function macsFromMeshes(readings: Iterable<AsusReading>): MacTable {
  const out: MacTable = new Map()
  for (const r of readings) for (const n of r.mesh) if (n.ip && n.mac && !out.has(n.mac.toUpperCase())) out.set(n.mac.toUpperCase(), n.ip)
  return out
}

/** The Router plug-in's DHCP leases and ARP table. Empty when the plug-in is not set up or does not answer. */
export async function readRouterTables(): Promise<MacTable> {
  try {
    // Loaded when needed: the plug-in registry imports this plug-in.
    const { findPlugin } = await import('../../plugins')
    const { pluginEndpointClient } = await import('../plugin-host')
    const p = findPlugin('mikrotik')
    const router = p ? await pluginEndpointClient(p, 'default', { strict: true }) as { get(path: string, timeoutMs?: number): Promise<any> } | null : null
    if (!router) return new Map()
    const rows = async (path: string) => { const v = await router.get(`/rest${path}`, 10_000).catch(() => []); return Array.isArray(v) ? v : [] }
    return macsFromRouterRows(await rows('/ip/dhcp-server/lease'), await rows('/ip/arp'))
  } catch { return new Map() }
}

/** Is there an ASUS web page at this address? Asked with no login and no cookie. The model is read from the page when it shows one. */
export async function probeUnit(url: string): Promise<{ model: string | null } | null> {
  const { probeGet, asusLoginPage } = await import('./detect')
  const r = await probeGet(`${url.replace(/\/+$/, '')}/Main_Login.asp`).catch(() => null)
  return r ? asusLoginPage(r.status, r.body) : null
}
