// =============================================================================
//  HyperProx — PuTTY saved sessions from a registry export (.reg)
//
//  `reg export HKCU\Software\SimonTatham\PuTTY\Sessions` writes UTF-16LE with a BOM; other tools write UTF-8. Only SSH
//  sessions are imported; the rest are listed as skipped with the reason. PuTTY keeps no passwords, so none arrive.
// =============================================================================

import { CHARSETS, type Charset } from '../terminal-charset'
import type { ImportSession, ParsedSessions } from './types'

/** Raw bytes to text: UTF-16LE (with or without BOM) or UTF-8 (with or without BOM). */
export function decodeText(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le')
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const sw = Buffer.from(buf.subarray(2)); sw.swap16(); return sw.toString('utf16le')
  }
  // No BOM but every other byte zero: UTF-16LE all the same.
  if (buf.length >= 4 && buf[1] === 0 && buf[3] === 0 && buf[0] !== 0) return buf.toString('utf16le')
  return buf.toString('utf8').replace(/^\uFEFF/, '')
}

export function looksLikePuttyReg(text: string): boolean {
  return /^\s*(Windows Registry Editor Version 5\.00|REGEDIT4)/.test(text) || /\\SimonTatham\\PuTTY\\Sessions\\/i.test(text)
}

const SESSION_KEY = /^\[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\(.+)\]$/i

/** PuTTY's own session-name escaping: %XX for anything outside a safe set. */
function unescapeName(raw: string): string {
  try { return decodeURIComponent(raw.replace(/%(?![0-9a-f]{2})/gi, '%25')) } catch { return raw }
}

function unescapeRegString(s: string): string {
  return s.replace(/\\(.)/g, '$1')
}

/** PuTTY's LineCodePage names onto the Deck's character sets. Null: not one the Deck knows. */
export function mapPuttyCharset(raw: string): Charset | 'font' | null {
  const v = raw.trim()
  if (!v) return null
  if (/^use font encoding$/i.test(v)) return 'font'
  const head = v.split(/[\s:(]/)[0].toUpperCase()
  let name = head
  const cp = /^CP(\d+)$/.exec(head)
  if (cp && /^125\d$/.test(cp[1])) name = `WIN${cp[1]}`
  if (head === 'UTF8') name = 'UTF-8'
  return (CHARSETS as readonly string[]).find(c => c.toUpperCase() === name) as Charset ?? null
}

/** Splits "Work/Web/web01" or "Work\Web\web01" into the folder and the name. */
export function splitFolder(full: string): { name: string; folder?: string } {
  const parts = full.split(/[\\/]/).map(s => s.trim()).filter(Boolean)
  if (parts.length < 2) return { name: full.trim() }
  const name = parts.pop()!
  return { name, folder: parts.join('/').slice(0, 40) }
}

export function parsePuttyReg(buf: Buffer): ParsedSessions {
  const text = decodeText(buf)
  // Join continuation lines (a value ending in a backslash carries on, indented, on the next line).
  // Pieces are collected and joined once per logical line, so a long run of continuations stays linear.
  const lines: string[] = []
  let pieces: string[] = []
  let tail = '' // the logical line so far ends with this piece (the last non-empty one)
  const flush = () => { if (pieces.length) lines.push(pieces.join('')); pieces = []; tail = '' }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    if (pieces.length && tail.endsWith('\\') && !tail.endsWith('"')) {
      for (let i = pieces.length - 1; i >= 0; i--) if (pieces[i]) { pieces[i] = pieces[i].slice(0, -1); break }
      const more = line.trimStart()
      pieces.push(more)
      if (more) tail = more
      else { tail = ''; for (let i = pieces.length - 1; i >= 0 && !tail; i--) tail = pieces[i] }
    } else { flush(); pieces.push(line); tail = line }
  }
  flush()

  const blocks: Array<{ name: string; values: Record<string, string | number> }> = []
  let cur: (typeof blocks)[number] | null = null
  for (const line of lines) {
    if (line.startsWith('[')) {
      const m = SESSION_KEY.exec(line)
      cur = m && !m[1].includes('\\') ? { name: m[1], values: {} } : null
      if (cur) blocks.push(cur)
      continue
    }
    if (!cur) continue
    const s = /^"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"$/.exec(line)
    if (s) { cur.values[unescapeRegString(s[1])] = unescapeRegString(s[2]); continue }
    const d = /^"((?:[^"\\]|\\.)*)"=dword:([0-9a-f]{1,8})$/i.exec(line)
    if (d) cur.values[unescapeRegString(d[1])] = parseInt(d[2], 16)
  }

  const sessions: ImportSession[] = []
  const skipped: Array<{ name: string; reason: string }> = []
  const notes: string[] = []
  const unknownCharsets = new Set<string>()
  let fontEncoding = 0
  for (const b of blocks) {
    const full = unescapeName(b.name)
    if (full === 'Default Settings') continue
    const v = b.values
    const protocol = String(v.Protocol ?? 'ssh').toLowerCase()
    if (protocol !== 'ssh') { skipped.push({ name: full, reason: `${protocol} sessions are not imported (SSH only).` }); continue }
    let host = String(v.HostName ?? '').trim()
    let user = String(v.UserName ?? '').trim()
    const at = host.lastIndexOf('@')
    if (at > 0) { if (!user) user = host.slice(0, at); host = host.slice(at + 1) }
    if (!host) { skipped.push({ name: full, reason: 'No host name is saved in this session.' }); continue }
    const port = Number(v.PortNumber)
    const { name, folder } = splitFolder(full)
    const s: ImportSession = { key: `reg:${b.name}`, name, host, port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 22 }
    if (user) s.user = user
    if (folder) s.folder = folder
    if (typeof v.LineCodePage === 'string' && v.LineCodePage) {
      const cs = mapPuttyCharset(v.LineCodePage)
      if (cs === 'font') fontEncoding++
      else if (cs) s.charset = cs
      else unknownCharsets.add(v.LineCodePage)
    }
    if (typeof v.PublicKeyFile === 'string' && v.PublicKeyFile.trim()) {
      const base = v.PublicKeyFile.trim().split(/[\\/]/).pop()
      if (base) s.keyFile = base
    }
    sessions.push(s)
  }
  if (unknownCharsets.size) notes.push(`Character set${unknownCharsets.size > 1 ? 's' : ''} not available here, left as UTF-8: ${[...unknownCharsets].join(', ')}.`)
  if (fontEncoding) notes.push(`${fontEncoding} session${fontEncoding > 1 ? 's use' : ' uses'} "Use font encoding", which has no equivalent here; left as UTF-8.`)
  if (sessions.some(s => s.keyFile)) notes.push('Some sessions use a key file. Import the matching .ppk files under Keys to use them.')
  return { format: 'putty-reg', sessions, skipped, notes }
}
