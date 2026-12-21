// =============================================================================
//  MeshCentral — the fleet, read through its control websocket.
//
//  Read-only: it logs in (a MeshCentral login token, or an account, sent as the
//  x-meshauth header — never in the URL), asks for the device groups and the
//  devices, and closes. The credential is read from the vault by the route and
//  handed here for one call; it is never returned, logged or put in an error.
// =============================================================================

import http from 'node:http'
import https from 'node:https'
import { randomBytes } from 'node:crypto'
import { parseFrame } from '../app-updates/net'
import { PinnedAgent, CertificateChangedError } from '../clusters/tls-pin'

export type FleetProblemId = 'not-connected' | 'unreachable' | 'auth' | 'origin' | 'protocol'

export class FleetError extends Error {
  constructor(readonly id: Exclude<FleetProblemId, 'not-connected'>, message: string) { super(message); this.name = 'FleetError' }
}

/** `fingerprint`: the one certificate this server may present (SHA-256, "AB:CD:..."); verification is otherwise on unless `insecureTLS` (legacy). */
export interface FleetConn { url: string; user: string; pass: string; insecureTLS?: boolean; fingerprint?: string; timeoutMs?: number; skipDetails?: boolean }

/** The agent that enforces a connection's pin, or undefined when it has none. */
export function pinnedAgent(c: { fingerprint?: string }): PinnedAgent | undefined {
  return c.fingerprint ? new PinnedAgent(c.fingerprint) : undefined
}

export type OsFamily = 'windows' | 'linux' | 'mac' | 'other'

export interface FleetDevice {
  /** MeshCentral's node id (node/<domain>/<hash>): what a later Desktop, Terminal or Files action names. */
  id:       string
  name:     string
  os:       string | null
  osFamily: OsFamily
  /** The agent is connected: the only state in which a session can be opened. */
  online:   boolean
  group:    string
  groupId:  string
  /** Milliseconds since the epoch of the last agent connection, when MeshCentral says; else null. */
  lastSeen: number | null
  /** The computer's own hostname as its agent reports it (MeshCentral's rname), when known. */
  hostname: string | null
  /** Network-card MAC addresses (upper case), when the login may read device details. */
  macs:     string[]
  /** MeshCentral's own user-consent flags on this device (0 when none are set). The group's flags add to these. */
  consent:  number
  /**
   * Whether the machine has a screen to show, from the agent's capabilities: 'no' for a headless server or a container
   * (the agent clears its desktop bit when there is no display), 'unknown' while the agent has not said.
   */
  desktop:  DesktopState
  /** The agent can open a terminal (MeshCentral's own), and browse files. */
  terminal: boolean
  files:    boolean
}

export type DesktopState = 'yes' | 'no' | 'unknown'

/**
 * MeshCentral's agent capability bits (node.agent.caps): 1 desktop, 2 terminal, 4 files, 8 console, 16 JavaScript.
 * Null, or none of the first three bits (the agent's core is not running yet, e.g. caps 24), means the agent has not
 * said: 'unknown', and the last answer it gave is used instead (see `capsCache`). An Intel AMT-only device (mtype 1)
 * has a hardware KVM screen.
 */
export function capabilitiesOf(caps: number | null, mtype?: unknown): { desktop: DesktopState; terminal: boolean; files: boolean } {
  if (Number(mtype) === 1) return { desktop: 'yes', terminal: true, files: false }
  if (caps === null || (caps & 7) === 0) return { desktop: 'unknown', terminal: true, files: false }
  return { desktop: caps & 1 ? 'yes' : 'no', terminal: (caps & 2) !== 0, files: (caps & 4) !== 0 }
}

/**
 * The last capability bits each device's agent reported, kept for a day: a machine whose agent is restarting (or whose
 * core has not loaded) keeps the answer it gave before rather than flipping to 'unknown'.
 */
export const capsCache = new Map<string, { caps: number; at: number }>()
const CAPS_TTL_MS = 24 * 60 * 60 * 1000
const CAPS_MAX = 5000

function knownCaps(id: string, raw: unknown, now: number): number | null {
  const n = Number(raw)
  const caps = raw !== null && raw !== undefined && Number.isInteger(n) && n >= 0 && n < 2 ** 32 ? n : null
  if (caps !== null && (caps & 7) !== 0) {
    if (!capsCache.has(id) && capsCache.size >= CAPS_MAX) capsCache.delete(capsCache.keys().next().value as string)
    capsCache.set(id, { caps, at: now })
    return caps
  }
  const hit = capsCache.get(id)
  if (hit && now - hit.at < CAPS_TTL_MS) return hit.caps
  return caps
}

export interface FleetGroup {
  id: string; name: string; total: number; online: number; consent: number
  /** MeshCentral's creatorid of the group (user/<domain>/<name>), when it says: which groups HyperProx may open by default. */
  creator: string | null
}
export interface Fleet { at: number; groups: FleetGroup[]; devices: FleetDevice[] }

const NODE_ID = /^node\/[A-Za-z0-9._-]{0,64}\/[A-Za-z0-9@$_-]{8,128}$/
const MESH_ID = /^mesh\/[A-Za-z0-9._-]{0,64}\/[A-Za-z0-9@$_-]{8,128}$/

const norm = (id: unknown) => typeof id === 'string' ? id : ''

export function osFamily(desc: unknown): OsFamily {
  const d = typeof desc === 'string' ? desc.toLowerCase() : ''
  if (/windows/.test(d)) return 'windows'
  if (/mac ?os|darwin|osx/.test(d)) return 'mac'
  if (/linux|ubuntu|debian|fedora|centos|red ?hat|alpine|arch|suse|raspbian|freebsd/.test(d)) return 'linux'
  return 'other'
}

/** A consent bit mask as MeshCentral stores it (0-65535); anything else is no flags. */
const flags = (v: unknown): number => { const n = Number(v); return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0 }

const clean = (v: unknown, max = 120) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : ''

/** The two replies, shaped for the page. Tolerant: a node or group that does not look right is skipped, not guessed at. */
export function parseFleet(meshes: unknown, nodes: unknown, now = Date.now()): Fleet {
  const groupName = new Map<string, string>()
  const groupConsent = new Map<string, number>()
  const groupCreator = new Map<string, string | null>()
  if (Array.isArray(meshes)) for (const m of meshes) {
    const id = norm((m as any)?._id)
    if (MESH_ID.test(id)) { groupName.set(id, clean((m as any).name) || 'Unnamed group'); groupConsent.set(id, flags((m as any).consent)); groupCreator.set(id, clean((m as any).creatorid, 200) || null) }
  }
  const devices: FleetDevice[] = []
  if (nodes && typeof nodes === 'object') for (const [meshId, list] of Object.entries(nodes as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue
    const groupId = norm(meshId)
    for (const n of list) {
      const id = norm((n as any)?._id)
      if (!NODE_ID.test(id)) continue
      const conn = Number((n as any).conn)
      const last = Number((n as any).lastconnect)
      const os = clean((n as any).osdesc) || null
      devices.push({
        id, name: clean((n as any).name) || 'Unnamed device', os, osFamily: osFamily(os),
        online: Number.isFinite(conn) && (conn & 1) === 1,
        group: groupName.get(groupId) ?? 'Devices', groupId,
        lastSeen: Number.isFinite(last) && last > 0 ? last : null,
        hostname: clean((n as any).rname, 64) || null,
        macs: [],
        consent: flags((n as any).consent),
        ...capabilitiesOf(knownCaps(id, (n as any).agent?.caps, now), (n as any).mtype),
      })
    }
  }
  devices.sort((a, b) => a.group.localeCompare(b.group) || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
  const byGroup = new Map<string, FleetGroup>()
  for (const [id, name] of groupName) byGroup.set(id, { id, name, total: 0, online: 0, consent: groupConsent.get(id) ?? 0, creator: groupCreator.get(id) ?? null })
  for (const d of devices) {
    const g = byGroup.get(d.groupId) ?? { id: d.groupId, name: d.group, total: 0, online: 0, consent: 0, creator: null }
    g.total++; if (d.online) g.online++
    byGroup.set(d.groupId, g)
  }
  return { at: now, groups: [...byGroup.values()], devices }
}

const MAC = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i

/** The MAC addresses in a getnetworkinfo reply (netif2: { name: [{ mac }] }), upper case; the all-zero MAC skipped. */
export function macsOf(netif2: unknown): string[] {
  const out = new Set<string>()
  if (netif2 && typeof netif2 === 'object') for (const list of Object.values(netif2 as Record<string, unknown>)) {
    if (Array.isArray(list)) for (const a of list) {
      const m = typeof (a as any)?.mac === 'string' ? (a as any).mac : ''
      if (MAC.test(m) && m !== '00:00:00:00:00:00') out.add(m.toUpperCase())
    }
  }
  return [...out]
}

/** How long to wait for device details after the list arrived; a slow or refused reply just means no MACs. */
const DETAILS_WAIT_MS = 3000
const DETAILS_MAX = 200

const wsFrame = (text: string): Buffer => {
  const body = Buffer.from(text)
  const mask = randomBytes(4)
  const head = body.length < 126 ? Buffer.from([0x81, 0x80 | body.length]) : Buffer.from([0x81, 0x80 | 126, body.length >> 8, body.length & 255])
  const m = Buffer.from(body)
  for (let i = 0; i < m.length; i++) m[i] ^= mask[i % 4]
  return Buffer.concat([head, mask, m])
}

/** A MeshCentral login rejected, in the words a person needs. */
const AUTH_TEXT = 'MeshCentral refused the login. The token may have been revoked or may have expired: create a new login token in MeshCentral and save it here.'

export function fleetUrl(base: string): URL {
  const u = new URL(base)
  if (!u.pathname.endsWith('/')) u.pathname += '/'
  return new URL('control.ashx', u)
}

/** Log in, read the groups and the devices, close. Rejects with a FleetError whose id is the problem to show. */
export function readFleet(c: FleetConn): Promise<Fleet> {
  return new Promise((resolve, reject) => {
    let u: URL
    try { u = fleetUrl(c.url) } catch { return reject(new FleetError('unreachable', 'The MeshCentral address is not a valid web address.')) }
    const secure = u.protocol === 'https:'
    if (!secure && u.protocol !== 'http:') return reject(new FleetError('unreachable', 'The MeshCentral address must start with https:// or http://.'))
    const auth = `${Buffer.from(c.user).toString('base64')},${Buffer.from(c.pass).toString('base64')}`
    const timeoutMs = c.timeoutMs ?? 20_000
    let done = false
    let meshes: unknown, nodes: unknown, gotMeshes = false, gotNodes = false
    let fleet: Fleet | null = null, waiting = 0
    let buf = Buffer.alloc(0), frag: Buffer[] = []
    let upgraded: import('node:stream').Duplex | null = null
    const finish = (err: FleetError | null, f?: Fleet) => {
      if (done) return
      done = true; clearTimeout(timer)
      try { req.destroy() } catch { /* gone */ }
      // The upgraded socket is not the request's any more: close it too, or every read leaves a session open.
      try { upgraded?.destroy() } catch { /* gone */ }
      if (err) reject(err); else resolve(f!)
    }
    const req = (secure ? https : http).request(u, {
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        'x-meshauth': auth, 'User-Agent': 'HyperProx',
      },
      ...(secure ? (c.fingerprint ? { agent: pinnedAgent(c) } : { rejectUnauthorized: !c.insecureTLS }) : {}),
    })
    const timer = setTimeout(() => finish(new FleetError('unreachable', `MeshCentral did not answer within ${Math.round(timeoutMs / 1000)} seconds.`)), timeoutMs)
    req.on('response', res => {
      res.resume()
      const s = res.statusCode ?? 0
      finish(s === 401 || s === 403 ? new FleetError('auth', AUTH_TEXT) : new FleetError('protocol', `MeshCentral answered HTTP ${s} instead of opening its control channel. Is this the MeshCentral address?`))
    })
    req.on('error', (e: any) => {
      if (e instanceof CertificateChangedError) return finish(new FleetError('unreachable', 'MeshCentral\'s certificate changed: it is not the one you trusted, so HyperProx sent it nothing. Check the server, then trust the new certificate in the plug-in\'s settings.'))
      const m = `${e?.code ?? ''} ${e?.message ?? ''}`
      finish(new FleetError('unreachable', /CERT|SELF_SIGNED|certificate/i.test(m)
        ? 'MeshCentral uses a certificate HyperProx does not trust. Turn on "Accept a self-signed certificate" if you run it yourself.'
        : /ENOTFOUND|EAI_AGAIN/.test(m) ? 'The MeshCentral address could not be found.'
        : /ECONNREFUSED/.test(m) ? 'Nothing is accepting connections at the MeshCentral address.'
        : 'MeshCentral could not be reached.'))
    })
    req.on('upgrade', (_res, socket, head) => {
      upgraded = socket
      if (done) { socket.destroy(); return }
      buf = Buffer.from(head)
      const handle = (text: string) => {
        let m: any
        try { m = JSON.parse(text) } catch { return }
        if (m?.action === 'close' || m?.action === 'noauth') {
          const why = String(m.cause ?? m.msg ?? '')
          return finish(/origin/i.test(why) ? new FleetError('origin', 'MeshCentral refused this origin. Add HyperProx to allowedOrigin in its config.json.') : new FleetError('auth', AUTH_TEXT))
        }
        if (m?.action === 'serverinfo' && !gotMeshes) {
          socket.write(wsFrame(JSON.stringify({ action: 'meshes', responseid: 'hp-meshes' })))
          socket.write(wsFrame(JSON.stringify({ action: 'nodes', responseid: 'hp-nodes' })))
        } else if (m?.action === 'meshes') { meshes = m.meshes; gotMeshes = true }
        else if (m?.action === 'nodes') { nodes = m.nodes; gotNodes = true }
        else if (m?.action === 'getnetworkinfo' && fleet) {
          const d = fleet.devices.find(x => x.id === m.nodeid)
          if (d && !m.noinfo) d.macs = macsOf(m.netif2)
          if (--waiting <= 0) finish(null, fleet)
          return
        }
        if (gotMeshes && gotNodes && !fleet) {
          try { fleet = parseFleet(meshes, nodes) } catch { return finish(new FleetError('protocol', 'MeshCentral sent a device list HyperProx could not read.')) }
          // Device details (MAC addresses) for matching Deck hosts; asked for each device, waited for briefly.
          const ask = fleet.devices.slice(0, DETAILS_MAX)
          if (!ask.length || c.skipDetails) return finish(null, fleet)
          waiting = ask.length
          for (const d of ask) socket.write(wsFrame(JSON.stringify({ action: 'getnetworkinfo', nodeid: d.id })))
          setTimeout(() => finish(null, fleet!), DETAILS_WAIT_MS)
        }
      }
      const take = () => {
        for (;;) {
          const f = parseFrame(buf)
          if (!f) return
          buf = buf.subarray(f.length)
          if (f.opcode === 0x8) return finish(new FleetError('auth', AUTH_TEXT))
          if (f.opcode === 0x9) continue
          if (f.opcode === 0x1 || f.opcode === 0x0) {
            frag.push(f.payload)
            if (f.fin) { const t = Buffer.concat(frag).toString('utf8'); frag = []; handle(t) }
            if (frag.reduce((n, b) => n + b.length, 0) > 16 * 1024 * 1024) return finish(new FleetError('protocol', 'MeshCentral sent more than 16 MB.'))
          }
        }
      }
      socket.on('data', (d: Buffer) => { buf = Buffer.concat([buf, d]); take() })
      socket.on('close', () => finish(new FleetError('protocol', 'MeshCentral closed the control channel before sending the device list.')))
      socket.on('error', () => finish(new FleetError('unreachable', 'The connection to MeshCentral dropped.')))
      take()
    })
    req.end()
  })
}
