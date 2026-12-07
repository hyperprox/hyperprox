// =============================================================================
//  HyperProx — ASUS router: who is each device (production wiring)
//
//  Connects lib/asus/identify to the places that know a device: the MikroTik plug-in's DHCP leases, Home Assistant's
//  device trackers, Plex and Tautulli's players. All reads, all through connections HyperProx already holds; each
//  is optional. The probe (lib/asus/identify/probe.ts) is only ever started for a router whose probing switch an admin
//  turned on, and never for an address that belongs to a house.
// =============================================================================

import dns from 'node:dns/promises'
import net from 'node:net'
import { findPlugin } from '../plugins'
import { pluginEndpointClient } from '../lib/plugin-host'
import { haControlService } from './ha-control'
import type { AsusReading } from '../lib/asus/parse'
import { enrichReading } from '../lib/asus/identify/enrich'
import { SourceReader, type SourceDeps } from '../lib/asus/identify/sources'
import { IdentityStore } from '../lib/asus/identify/store'
import { macDigits } from '../lib/asus/identify/oui'
import { probeHost, probeTargets, runProbes } from '../lib/asus/identify/probe'

const isPrivateV4 = (ip: string) => net.isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)

async function client(id: string, key = 'default') {
  const p = findPlugin(id)
  return p ? pluginEndpointClient(p, key) : null
}

export function productionSourceDeps(): SourceDeps {
  return {
    leases: async () => {
      const c = await client('mikrotik')
      if (!c) return null
      const rows = await c.get('/rest/ip/dhcp-server/lease', 15_000)
      return Array.isArray(rows) ? rows : []
    },
    haStates: async () => (await haControlService().deviceTrackers()) as any[] | null,
    plexPlayers: async () => {
      const rows: any[] = []
      let any = false
      const plex = await client('plex')
      if (plex) {
        any = true
        const s: any = await plex.get('/status/sessions', 5000).catch(() => null)
        const md = s?.MediaContainer?.Metadata
        if (Array.isArray(md)) rows.push(...md)
      }
      const tau = await client('plex', 'tautulli')
      if (tau) {
        any = true
        const h: any = await tau.get('/api/v2?cmd=get_history&length=300', 8000).catch(() => null)
        const data = h?.response?.data?.data
        if (Array.isArray(data)) rows.push(...data)
      }
      return any ? rows : null
    },
  }
}

export class IdentityKit {
  readonly store: IdentityStore
  readonly sources: SourceReader
  private probing = false
  constructor(store = new IdentityStore(), sources = new SourceReader(productionSourceDeps())) { this.store = store; this.sources = sources }

  async enrich(r: AsusReading, routerId: string): Promise<AsusReading> {
    const src = await this.sources.read().catch(() => null)
    const out = enrichReading(r, src, this.store, routerId)
    this.maybeProbe(r, routerId)
    return out
  }

  /** Fire and forget: the reading never waits for a probe, and only one pass runs at a time. */
  private maybeProbe(r: AsusReading, routerId: string): void {
    if (this.probing || !this.store.probing(routerId).enabled) return
    this.probing = true
    void (async () => {
      try {
        const houses = new Set<string>()
        for (const h of await haControlService().houseHosts().catch(() => [] as string[])) {
          if (net.isIP(h)) houses.add(h)
          else for (const a of await dns.lookup(h, { all: true }).catch(() => [])) houses.add(a.address)
        }
        const excluded = (ip: string) => !isPrivateV4(ip) || houses.has(ip)
        const targets = probeTargets(r.devices, this.store.probes(), macDigits, excluded, Date.now())
        if (targets.length) this.store.saveProbes(await runProbes(targets, { excluded, probe: probeHost }))
      } catch { /* a probe pass is best effort */ } finally { this.probing = false }
    })()
  }
}

let kit: IdentityKit | null = null
export const identityKit = (): IdentityKit => kit ?? (kit = new IdentityKit())
export function setIdentityKit(k: IdentityKit | null): void { kit = k }
