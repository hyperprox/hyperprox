// =============================================================================
//  HyperProx — device identity: the reading's devices, with their best identity
//
//  Takes a router reading and gives back the same reading whose devices carry an `identity` and whose `name` is the
//  best one known. The ASUS client list's raw fields (parse.ts `raw`) are used here and then dropped: they never
//  leave the server. A failure to ask any source leaves that source out; it never fails the reading.
// =============================================================================

import type { AsusDevice, AsusReading } from './../parse'
import { identify, type Identity, type IdentifyInput, type OtherHit } from './resolve'
import { macDigits, ouiInfo } from './oui'
import type { IdentityStore, ProbeRecord } from './store'
import type { SourceStatus, Sources } from './sources'

export interface IdentifyInfo {
  total: number
  /** Devices nobody has named and no real host name was found for. */
  unnamed: number
  /** How many of those have a suggestion "accept suggested names" would save. */
  suggestions: number
  sources: SourceStatus[]
  probing: { enabled: boolean; cached: number }
  ouiEntries: number
}

export type DeviceIdentity = Pick<Identity, 'nameFrom' | 'how' | 'kind' | 'kindGuess' | 'os' | 'make' | 'privateMac' | 'needsName' | 'suggestion' | 'owner' | 'room' | 'sources' | 'line'>

const probeHit = (p: ProbeRecord | undefined): OtherHit | null => p ? { name: p.name ?? null, kind: p.kind ?? null, make: p.make ?? null, model: p.model ?? null, os: p.os ?? null, text: p.text ?? null } : null

export function identifyDevice(d: AsusDevice, src: Sources | null, store: Pick<IdentityStore, 'named' | 'probes'>, cache?: { named: ReturnType<IdentityStore['named']>; probes: Map<string, ProbeRecord> }): Identity {
  const k = macDigits(d.mac)
  const named = cache?.named ?? store.named()
  const probes = cache?.probes ?? store.probes()
  const input: IdentifyInput = {
    mac: d.mac, connection: d.connection, band: d.band, asus: d.raw ?? null,
    lease: (k && src?.leaseByMac.get(k)) || (d.ip && src?.leaseByIp.get(d.ip)) || null,
    ha: (k && src?.haByMac.get(k)) || (d.ip && src?.haByIp.get(d.ip)) || null,
    plex: (d.ip && src?.plexByIp.get(d.ip)) || null,
    host: (k && src?.hostByMac.get(k)) || (d.ip && src?.hostByIp.get(d.ip)) || null,
    probe: k ? probeHit(probes.get(k)) : null,
    user: k ? named.get(k) ?? null : null,
    meshUnit: d.meshUnit ?? null,
  }
  return identify(input)
}

const SMART_MAKER = /tuya|espressif|smart ?life|beken|tp-?link|kasa|tapo|shelly|allterco|sonoff|itead|wiz|yeelight|xiaomi|govee|meross|lifx|ikea|philips lighting|signify/i
const SMART_KINDS = new Set(['plug', 'light', 'switch', 'iot', 'sensor', 'appliance', 'camera', 'speaker'])

/** A smart-home device the router did not positively place on a wired port is on Wi-Fi: these makers ship Wi-Fi gear. */
export function settleConnection(d: AsusDevice, id: Pick<Identity, 'make' | 'kind'>): AsusDevice['connection'] {
  if (d.connection !== 'unknown') return d.connection
  return SMART_MAKER.test(`${id.make ?? ''} ${d.vendor ?? ''}`) || (id.kind && SMART_KINDS.has(id.kind)) ? 'wifi' : 'unknown'
}

export function enrichReading(r: AsusReading, src: Sources | null, store: Pick<IdentityStore, 'named' | 'probes' | 'probing'>, routerId = ''): AsusReading {
  const named = store.named(), probes = store.probes()
  let unnamed = 0, suggestions = 0
  const devices: AsusDevice[] = r.devices.map(d => {
    const id = identifyDevice(d, src, store, { named, probes })
    if (id.needsName) { unnamed++; if (id.suggestion) suggestions++ }
    const { raw: _raw, ...rest } = d
    const { name, ...identity } = id
    return { ...rest, connection: settleConnection(d, id), name, identity }
  })
  devices.sort((a, b) => a.name.localeCompare(b.name))
  return {
    ...r, devices,
    identify: { total: devices.length, unnamed, suggestions, sources: src?.status ?? [], probing: { enabled: store.probing(routerId).enabled, cached: probes.size }, ouiEntries: ouiInfo().entries },
  }
}

/** What "accept suggested names" would save for this router's devices: MAC and suggestion, for devices still unnamed. */
export function pendingSuggestions(r: AsusReading, src: Sources | null, store: Pick<IdentityStore, 'named' | 'probes'>, only?: Set<string>): Array<{ mac: string; name: string; kind: import('./kinds').Kind | null }> {
  const out: Array<{ mac: string; name: string; kind: import('./kinds').Kind | null }> = []
  const named = store.named(), probes = store.probes()
  for (const d of r.devices) {
    if (!d.mac || (only && !only.has(d.key))) continue
    const id = identifyDevice(d, src, store, { named, probes })
    if (id.needsName && id.suggestion) out.push({ mac: d.mac, name: id.suggestion.name, kind: id.suggestion.kind })
  }
  return out
}

/** A reading with the router's raw fields taken out, for the paths that do not enrich it. */
export const withoutRaw = (r: AsusReading): AsusReading => ({ ...r, devices: r.devices.map(({ raw: _raw, ...d }) => d) })
