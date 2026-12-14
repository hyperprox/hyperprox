// =============================================================================
//  HyperProx — device identity: what people told HyperProx
//
//  Names, types, owners and rooms a person gave a device, saved by MAC address in HyperProx's own file
//  (data/asus-device-names.json, 0600, written atomically). Not the vault: nothing here is a secret. Also the
//  network-wide probing switch, off until someone turns it on, and the probe cache.
// =============================================================================

import fs from 'node:fs'
import path from 'node:path'
import { dataDir } from '../../vault/config'
import { isKind, type Kind } from './kinds'
import { macDigits } from './oui'
import type { UserNamed } from './resolve'

export interface NamedRecord { name: string; kind: Kind | null; owner: string | null; room: string | null; at: string; by: string }
export interface ProbeRecord { at: string; name?: string; text?: string; kind?: Kind; make?: string; model?: string; os?: string }
interface FileData { version: 1; devices: Record<string, NamedRecord>; probing: Record<string, { enabled: boolean; since: string | null; by: string | null }>; probes: Record<string, ProbeRecord> }

const MAX_DEVICES = 2000
const text = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null
  const s = v.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max)
  return s || null
}

export class InputError extends Error { constructor(message: string, readonly code = 'bad_input') { super(message) } }

/** Checks what a person typed. Pure, so the route and the tests share it. */
export function cleanNaming(b: { name?: unknown; kind?: unknown; owner?: unknown; room?: unknown }): { name: string; kind: Kind | null; owner: string | null; room: string | null } {
  const name = text(b.name, 60)
  if (!name) throw new InputError('Give the device a name.')
  if (/^[0-9a-f]{2}([:\-. ]?[0-9a-f]{2}){5}$/i.test(name) || /\b\d{1,3}(\.\d{1,3}){3}\b/.test(name)) throw new InputError('A name should say what the device is, not repeat its address.')
  const kind = b.kind === undefined || b.kind === null || b.kind === '' ? null : b.kind
  if (kind !== null && !isKind(kind)) throw new InputError('That type is not one HyperProx knows.')
  return { name, kind, owner: text(b.owner, 40), room: text(b.room, 40) }
}

export function defaultNamesFile(): string { return path.join(dataDir(), 'asus-device-names.json') }

export class IdentityStore {
  constructor(private readonly file: string = defaultNamesFile()) {}

  private read(): FileData {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (v && v.version === 1) return { version: 1, devices: v.devices ?? {}, probing: v.probing && typeof v.probing === 'object' && !('enabled' in v.probing) ? v.probing : {}, probes: v.probes ?? {} }
    } catch { /* missing or damaged: empty */ }
    return { version: 1, devices: {}, probing: {}, probes: {} }
  }

  private write(d: FileData): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(d, null, 1) + '\n', { mode: 0o600 })
    fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, this.file)
  }

  named(): Map<string, UserNamed> {
    const m = new Map<string, UserNamed>()
    for (const [mac, r] of Object.entries(this.read().devices)) m.set(mac, { name: r.name, kind: r.kind, owner: r.owner, room: r.room })
    return m
  }

  set(mac: string, v: { name: string; kind: Kind | null; owner: string | null; room: string | null }, by: string, now = new Date()): NamedRecord {
    const k = macDigits(mac)
    if (!k) throw new InputError('That device has no address to save a name against.')
    const d = this.read()
    if (!d.devices[k] && Object.keys(d.devices).length >= MAX_DEVICES) throw new InputError('Too many named devices.')
    return (d.devices[k] = { ...v, at: now.toISOString(), by }, this.write(d), d.devices[k])
  }

  /** Several at once (accept suggested names): one write. */
  setMany(items: Array<{ mac: string; name: string; kind: Kind | null }>, by: string, now = new Date()): number {
    const d = this.read(); let n = 0
    for (const it of items) {
      const k = macDigits(it.mac)
      if (!k || d.devices[k]) continue
      if (Object.keys(d.devices).length >= MAX_DEVICES) break
      d.devices[k] = { name: it.name, kind: it.kind, owner: null, room: null, at: now.toISOString(), by }; n++
    }
    if (n) this.write(d)
    return n
  }

  forget(mac: string): boolean {
    const k = macDigits(mac); const d = this.read()
    if (!k || !d.devices[k]) return false
    delete d.devices[k]; this.write(d); return true
  }

  /** Probing is per network: one switch for each router (each router is a network), off until someone turns it on. */
  probing(routerId: string): { enabled: boolean; since: string | null; by: string | null } { return this.read().probing[routerId] ?? { enabled: false, since: null, by: null } }
  setProbing(routerId: string, enabled: boolean, by: string, now = new Date()): void {
    const d = this.read(); d.probing[routerId] = { enabled, since: enabled ? now.toISOString() : null, by: enabled ? by : null }; this.write(d)
  }

  probes(): Map<string, ProbeRecord> { return new Map(Object.entries(this.read().probes)) }
  saveProbes(rows: Array<[string, ProbeRecord]>): void {
    const d = this.read(); for (const [mac, r] of rows) { const k = macDigits(mac); if (k) d.probes[k] = r }
    const keys = Object.keys(d.probes); if (keys.length > MAX_DEVICES) for (const k of keys.slice(0, keys.length - MAX_DEVICES)) delete d.probes[k]
    this.write(d)
  }
}
