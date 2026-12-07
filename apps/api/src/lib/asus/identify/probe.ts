// =============================================================================
//  HyperProx — device identity: gentle, identification-only probes
//
//  OFF by default for every network (a per-router switch an admin turns on). When on, for a device that is new or has
//  not been asked in 24 hours, one host at a time, each probe with its own short timeout:
//    - mDNS: one unicast query on port 5353 for the services the device advertises (and the names it gives);
//    - SSDP: one unicast M-SEARCH on port 1900, then one GET of the description XML it points to (friendly name,
//      maker, model);
//    - NetBIOS: one node-status query on port 137 (the name a Windows PC or NAS calls itself);
//    - HTTP and HTTPS: one GET of "/" on 80, 8080, 443 and 8443 only, for the page title and Server header, and the
//      certificate's common name on the TLS ports.
//  Nothing logs in, nothing is changed on the device, there is no port scan, and an address that belongs to a house
//  (Home Assistant) is never probed. Results are cached by MAC for a day. The packet builders and parsers are pure
//  and tested; the sockets are thin.
// =============================================================================

import dgram from 'node:dgram'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import net from 'node:net'
import type { Kind } from './kinds'
import type { ProbeRecord } from './store'

export const PROBE_TTL_MS = 24 * 3600_000
const PER_PROBE_MS = 1500
const MAX_BODY = 64 * 1024

// ── DNS / mDNS ───────────────────────────────────────────────────────────────

export function dnsQuery(name: string, type: number, id = 0): Buffer {
  const labels = name.split('.').filter(Boolean)
  const parts: Buffer[] = [Buffer.from([id >> 8, id & 255, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0])]
  for (const l of labels) parts.push(Buffer.from([l.length]), Buffer.from(l, 'ascii'))
  parts.push(Buffer.from([0, type >> 8, type & 255, 0, 1]))
  return Buffer.concat(parts)
}

function readName(b: Buffer, off: number, depth = 0): [string, number] {
  const out: string[] = []; let p = off, next = -1
  for (let n = 0; n < 64; n++) {
    const len = b[p]
    if (len === undefined) break
    if (len === 0) { p++; break }
    if ((len & 0xc0) === 0xc0) { if (next < 0) next = p + 2; if (depth > 8) break; p = ((len & 0x3f) << 8) | b[p + 1]; depth++; continue }
    out.push(b.toString('ascii', p + 1, p + 1 + len)); p += 1 + len
  }
  return [out.join('.'), next < 0 ? p : next]
}

/** Every name in the answer, authority and additional sections of a DNS message: PTR targets, SRV targets, A names. */
export function dnsNames(b: Buffer): string[] {
  const names: string[] = []
  try {
    let p = 12
    for (let q = b.readUInt16BE(4); q > 0; q--) { p = readName(b, p)[1] + 4 }
    const rr = b.readUInt16BE(6) + b.readUInt16BE(8) + b.readUInt16BE(10)
    for (let i = 0; i < rr && p < b.length; i++) {
      const [n, after] = readName(b, p); p = after
      const type = b.readUInt16BE(p), len = b.readUInt16BE(p + 8); const data = p + 10; p = data + len
      names.push(n)
      if (type === 12) names.push(readName(b, data)[0])
      if (type === 33) names.push(readName(b, data + 6)[0])
    }
  } catch { /* a short or odd packet: what was read stands */ }
  return names
}

const SERVICE_KIND: Array<[RegExp, Kind, string | null]> = [
  [/_googlecast\._tcp/, 'streamer', 'Google'], [/_airplay\._tcp|_raop\._tcp/, 'speaker', 'Apple'], [/_homekit\._tcp|_hap\._tcp/, 'iot', null],
  [/_ipp\._tcp|_printer\._tcp|_pdl-datastream\._tcp/, 'printer', null], [/_spotify-connect\._tcp/, 'speaker', null],
  [/_companion-link\._tcp|_apple-mobdev2\._tcp|_sleep-proxy\._udp/, 'phone', 'Apple'], [/_androidtvremote2?\._tcp/, 'tv', null],
  [/_smb\._tcp|_afpovertcp\._tcp|_nfs\._tcp/, 'nas', null], [/_ssh\._tcp|_workstation\._tcp/, 'computer', null],
  [/_hue\._tcp/, 'light', 'Philips Hue'], [/_sonos\._tcp/, 'speaker', 'Sonos'], [/_esphomelib\._tcp/, 'iot', 'ESPHome'],
]

/** The services and names an mDNS answer holds, as a probe result. */
export function mdnsResult(b: Buffer): Partial<ProbeRecord> | null {
  const names = dnsNames(b)
  if (names.length === 0) return null
  const hit = SERVICE_KIND.find(([re]) => names.some(n => re.test(n)))
  const host = names.map(n => /^([^._][^.]{1,40})\.local$/i.exec(n)?.[1]).find(Boolean)
  const services = [...new Set(names.map(n => /^(_[a-z0-9-]+\._(tcp|udp))/.exec(n)?.[1]).filter(Boolean) as string[])].slice(0, 4)
  if (!hit && !host && services.length === 0) return null
  return { name: host ?? undefined, kind: hit?.[1], make: hit?.[2] ?? undefined, text: services.length ? `advertises ${services.join(', ')}` : undefined }
}

// ── SSDP / UPnP ──────────────────────────────────────────────────────────────

export const ssdpSearch = (): Buffer => Buffer.from('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: upnp:rootdevice\r\n\r\n')

export function ssdpLocation(reply: string): string | null {
  const m = /^location:\s*(\S+)/im.exec(reply)
  if (!m) return null
  try { const u = new URL(m[1]); return u.protocol === 'http:' ? u.toString() : null } catch { return null }
}

const tag = (xml: string, t: string) => new RegExp(`<${t}>([^<]{1,80})</${t}>`, 'i').exec(xml)?.[1]?.trim() || undefined
const KIND_BY_UPNP: Array<[RegExp, Kind]> = [
  [/mediarenderer|mediaserver|dial/i, 'streamer'], [/printer/i, 'printer'], [/internetgateway|wlanaccess/i, 'router'], [/camera/i, 'camera'], [/basic|light|binary/i, 'iot'],
]

export function upnpResult(xml: string): Partial<ProbeRecord> | null {
  const name = tag(xml, 'friendlyName'), make = tag(xml, 'manufacturer'), model = tag(xml, 'modelName'), type = tag(xml, 'deviceType')
  if (!name && !make && !model) return null
  return { name, make, model, kind: type ? KIND_BY_UPNP.find(([re]) => re.test(type))?.[1] : undefined, text: [make, model].filter(Boolean).join(' ') || undefined }
}

// ── NetBIOS ──────────────────────────────────────────────────────────────────

export function nbstatQuery(): Buffer {
  return Buffer.concat([Buffer.from([0x12, 0x34, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0x20]), Buffer.from('CKAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), Buffer.from([0, 0, 0x21, 0, 1])])
}

/** The first unique workstation name in a node-status answer. */
export function nbstatName(b: Buffer): string | null {
  try {
    let p = 12
    for (let g = 0; b[p] !== 0; g++) { if (b[p] === undefined || g > 64) return null; p += b[p] + 1 }
    p += 1 + 2 + 2 + 4 + 2 // terminator, type, class, ttl, rdlength
    const n = b[p]; p += 1
    for (let i = 0; i < n; i++, p += 18) {
      const name = b.toString('ascii', p, p + 15).trim(), suffix = b[p + 15], flags = b.readUInt16BE(p + 16)
      if (suffix === 0 && !(flags & 0x8000) && name && !/^[\x00-\x1f]/.test(name)) return name.slice(0, 40)
    }
  } catch { /* short */ }
  return null
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

export function pageResult(headers: Record<string, string | string[] | undefined>, body: string): Partial<ProbeRecord> | null {
  const title = /<title[^>]*>([^<]{1,100})<\/title>/i.exec(body)?.[1]?.replace(/\s+/g, ' ').trim()
  const server = typeof headers.server === 'string' ? headers.server.slice(0, 60) : undefined
  const www = typeof headers['www-authenticate'] === 'string' ? /realm="([^"]{1,60})"/i.exec(headers['www-authenticate'])?.[1] : undefined
  const text = [title && `page “${title}”`, www && `login realm “${www}”`, server && `server ${server}`].filter(Boolean).join(', ')
  if (!text) return null
  const kind: Kind | undefined = /printer|laserjet|officejet|ink/i.test(`${title} ${www}`) ? 'printer' : /camera|ipcam|nvr|dvr|hikvision/i.test(`${title} ${www} ${server}`) ? 'camera' : /router|gateway|access point/i.test(`${title}`) ? 'router' : undefined
  return { text, kind, name: title && title.length <= 40 && !/login|sign in|index|home|welcome|web interface|404|error/i.test(title) ? title : undefined }
}

// ── the sockets ──────────────────────────────────────────────────────────────

function udp(ip: string, port: number, msg: Buffer, ms = PER_PROBE_MS): Promise<Buffer | null> {
  return new Promise(res => {
    const sock = dgram.createSocket('udp4'); let done = false
    const end = (b: Buffer | null) => { if (done) return; done = true; clearTimeout(t); try { sock.close() } catch { /* closed */ } res(b) }
    const t = setTimeout(() => end(null), ms)
    sock.on('message', (m, rinfo) => end(rinfo.address === ip && m.length <= 4096 ? m : null)); sock.on('error', () => end(null))
    sock.send(msg, port, ip, e => { if (e) end(null) })
  })
}

function getPage(ip: string, port: number, secure: boolean, ms = PER_PROBE_MS, path = '/'): Promise<{ headers: any; body: string; cn?: string } | null> {
  return new Promise(res => {
    let done = false; let cn: string | undefined
    const mod: any = secure ? https : http
    const req = mod.request({ host: ip, port, path, method: 'GET', timeout: ms, rejectUnauthorized: false, headers: { 'User-Agent': 'HyperProx-identify', Accept: 'text/html' } }, (r: http.IncomingMessage) => {
      let n = 0; const chunks: Buffer[] = []
      r.on('data', (c: Buffer) => { n += c.length; if (n <= MAX_BODY) chunks.push(c); else r.destroy() })
      r.on('end', () => { if (!done) { done = true; res({ headers: r.headers, body: Buffer.concat(chunks).toString('utf8'), cn }) } })
      r.on('error', () => { if (!done) { done = true; res(null) } })
      if (secure) { const c = (r.socket as tls.TLSSocket).getPeerCertificate?.(); cn = typeof c?.subject?.CN === 'string' ? c.subject.CN.slice(0, 60) : undefined }
    })
    const hard = setTimeout(() => req.destroy(), ms * 2); req.on('close', () => clearTimeout(hard))
    req.on('timeout', () => req.destroy()); req.on('error', () => { if (!done) { done = true; res(null) } }); req.end()
  })
}

function portOpen(ip: string, port: number, ms = 800): Promise<boolean> {
  return new Promise(res => { const s = net.connect({ host: ip, port, timeout: ms }); s.on('connect', () => { s.destroy(); res(true) }); s.on('timeout', () => { s.destroy(); res(false) }); s.on('error', () => res(false)) })
}

const merge = (a: Partial<ProbeRecord>, b: Partial<ProbeRecord> | null): Partial<ProbeRecord> => b ? {
  name: a.name ?? b.name, kind: a.kind ?? b.kind, make: a.make ?? b.make, model: a.model ?? b.model, os: a.os ?? b.os,
  text: [a.text, b.text].filter(Boolean).join('; ') || undefined,
} : a

/** Probe one host with every identification probe, one after the other. Null when nothing answered. */
export async function probeHost(ip: string): Promise<Omit<ProbeRecord, 'at'> | null> {
  if (!net.isIPv4(ip)) return null
  let r: Partial<ProbeRecord> = {}
  const m = await udp(ip, 5353, dnsQuery('_services._dns-sd._udp.local', 12))
  if (m) r = merge(r, mdnsResult(m))
  const s = await udp(ip, 1900, ssdpSearch())
  const loc = s ? ssdpLocation(s.toString('utf8')) : null
  if (loc) {
    const u = new URL(loc)
    if (u.hostname === ip && (u.port === '' || /^\d+$/.test(u.port))) {
      const port = Number(u.port || 80)
      const page = port > 0 && port < 65536 ? await getPage(ip, port, false, PER_PROBE_MS, (u.pathname + u.search).slice(0, 200)) : null
      if (page) r = merge(r, upnpResult(page.body))
    }
  }
  const n = await udp(ip, 137, nbstatQuery())
  const nb = n ? nbstatName(n) : null
  if (nb) r = merge(r, { name: nb, os: 'Windows' })
  for (const [port, secure] of [[80, false], [8080, false], [443, true], [8443, true]] as Array<[number, boolean]>) {
    if (!(await portOpen(ip, port))) continue
    const p = await getPage(ip, port, secure)
    if (p) r = merge(r, merge(pageResult(p.headers, p.body) ?? {}, p.cn ? { text: `certificate for “${p.cn}”` } : null))
    if (r.text && r.text.length > 200) break
  }
  const { name, kind, make, model, os, text } = r
  return name || kind || make || model || os || text ? { name, kind, make, model, os, text: text?.slice(0, 160) } : null
}

export interface ProbeJobDeps {
  /** True for an address that must never be probed (a house, this machine, anything not a private IPv4). */
  excluded: (ip: string) => boolean
  probe: (ip: string) => Promise<Omit<ProbeRecord, 'at'> | null>
  now?: () => number
}

/** Picks who to ask: new or stale (24 h), not excluded, at most `limit` per pass. Pure. */
export function probeTargets(devs: Array<{ mac: string | null; ip: string | null }>, cache: Map<string, ProbeRecord>, macKey: (m: string | null) => string | null, excluded: (ip: string) => boolean, now: number, limit = 12): Array<{ mac: string; ip: string }> {
  const out: Array<{ mac: string; ip: string }> = []
  for (const d of devs) {
    const k = macKey(d.mac)
    if (!k || !d.ip || !d.mac || excluded(d.ip)) continue
    const c = cache.get(k)
    if (c && now - Date.parse(c.at) < PROBE_TTL_MS) continue
    out.push({ mac: d.mac, ip: d.ip })
    if (out.length >= limit) break
  }
  return out
}

/** Probe the targets one host at a time. A failed probe is cached as "nothing" so a quiet device is not asked again today. */
export async function runProbes(targets: Array<{ mac: string; ip: string }>, d: ProbeJobDeps): Promise<Array<[string, ProbeRecord]>> {
  const out: Array<[string, ProbeRecord]> = []
  for (const t of targets) {
    if (d.excluded(t.ip)) continue
    let r: Awaited<ReturnType<ProbeJobDeps['probe']>> = null
    try { r = await d.probe(t.ip) } catch { r = null }
    out.push([t.mac, { at: new Date((d.now ?? Date.now)()).toISOString(), ...(r ?? {}) }])
  }
  return out
}
