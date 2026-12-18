// =============================================================================
//  HyperProx — Solar-PuTTY session export (.dat)
//
//  Three shapes reach us:
//    - plain JSON (older versions, or a hand-decrypted file);
//    - a password-protected export: base64 of salt(24) | IV(24) | ciphertext, key = PBKDF2-HMAC-SHA1(password, salt,
//      1000 iterations, 24 bytes), Triple-DES CBC with PKCS#7 padding (as SolarPuttyDecrypt reads it). Triple-DES has
//      an 8-byte block, so only the first 8 bytes of the stored IV are used; the plaintext is found by looking for the
//      JSON rather than trusting the first block, since public write-ups report a few stray bytes before it;
//    - Solar-PuTTY's own data.dat, and exports saved without a password: Windows DPAPI, bound to the Windows user who
//      made it, which cannot be opened anywhere else. Those are refused with code `dpapi`.
//  Saved passwords, passphrases and key contents are never read out of the file: only names, hosts, ports, user names
//  and folders leave this module.
// =============================================================================

import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { decodeText, splitFolder } from './putty-reg'
import { ImportError, type ImportSession, type ParsedSessions } from './types'

/** The DPAPI blob header: version 1, then the provider GUID df9d8cd0-1501-11d1-8c7a-00c04fc297eb. */
const DPAPI_HEADER = Buffer.from('01000000d08c9ddf0115d1118c7a00c04fc297eb', 'hex')

function jsonFrom(text: string): any | null {
  const t = text.replace(/^\uFEFF/, '')
  const limit = Math.min(t.length, 64)
  for (let i = 0; i < limit; i++) {
    if (t[i] !== '{') continue
    try {
      const j = JSON.parse(t.slice(i).replace(/\0+$/, ''))
      if (j && typeof j === 'object') return j
    } catch { /* try the next brace */ }
  }
  return null
}

function decrypt(raw: Buffer, password: string): string {
  if (raw.length < 48 + 8 || (raw.length - 48) % 8) throw new ImportError('corrupt', 'This Solar-PuTTY file is damaged or not an export.')
  const salt = raw.subarray(0, 24), iv = raw.subarray(24, 32), data = raw.subarray(48)
  const key = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 1000, 24, 'sha1')
  try {
    const d = createDecipheriv('des-ede3-cbc', key, iv)
    return Buffer.concat([d.update(data), d.final()]).toString('utf8')
  } catch {
    throw new ImportError('wrong-password', 'The password is wrong for this Solar-PuTTY export.')
  }
}

/** True when the bytes look like a Solar-PuTTY export (JSON with Sessions, or a long base64 body). */
export function looksLikeSolarPutty(buf: Buffer, fileName?: string): boolean {
  if (fileName && /\.dat$/i.test(fileName)) return true
  const t = decodeText(buf).trim()
  if (/^\{[\s\S]*"Sessions"/.test(t)) return true
  return t.length > 80 && /^[A-Za-z0-9+/=\s]+$/.test(t)
}

export function parseSolarPutty(buf: Buffer, password?: string): ParsedSessions {
  const text = decodeText(buf).trim()
  let doc = text.startsWith('{') ? jsonFrom(text) : null
  if (!doc) {
    if (!/^[A-Za-z0-9+/=\s]+$/.test(text)) throw new ImportError('unknown-format', 'This is not a Solar-PuTTY export.')
    const raw = Buffer.from(text.replace(/\s+/g, ''), 'base64')
    if (raw.subarray(0, DPAPI_HEADER.length).equals(DPAPI_HEADER)) {
      throw new ImportError('dpapi', 'This Solar-PuTTY file is locked to the Windows account that saved it and cannot be opened here. In Solar-PuTTY, export the sessions again and set a password on the export, then import that file with the password.')
    }
    if (!password) throw new ImportError('password-required', 'This Solar-PuTTY export is protected by a password. Enter it to read the sessions.')
    doc = jsonFrom(decrypt(raw, password))
    if (!doc) throw new ImportError('wrong-password', 'The password is wrong for this Solar-PuTTY export.')
  }
  if (!Array.isArray(doc.Sessions)) throw new ImportError('unknown-format', 'This Solar-PuTTY file has no sessions in it.')
  return fromDocument(doc)
}

const isSsh = (t: unknown) => t === undefined || t === null || t === 1 || (typeof t === 'string' && /^(1|ssh)$/i.test(t.trim()))
const TYPE_NAMES: Record<string, string> = { '0': 'Telnet', '2': 'RDP', '3': 'VNC', '4': 'SCP', '5': 'SFTP' }

function groupPaths(groups: unknown): Map<string, string> {
  const out = new Map<string, string>()
  if (!Array.isArray(groups)) return out
  const byId = new Map<string, any>()
  for (const g of groups) if (g && typeof g === 'object' && g.Id != null) byId.set(String(g.Id), g)
  const nameOf = (g: any) => String(g.Name ?? g.GroupName ?? '').trim()
  for (const [id, g] of byId) {
    const parts: string[] = []
    let cur: any = g, hops = 0
    while (cur && hops++ < 16) {
      const n = nameOf(cur); if (n) parts.unshift(n)
      const parent = cur.ParentId ?? cur.ParentGroupId
      cur = parent != null ? byId.get(String(parent)) : null
    }
    if (parts.length) out.set(id, parts.join('/').slice(0, 40))
    // Some versions list the member sessions inside the group instead of a group id on the session.
    const members = g.Sessions ?? g.SessionIds ?? g.SessionsIds
    if (Array.isArray(members) && parts.length) for (const m of members) out.set(`s:${typeof m === 'object' ? m?.Id : m}`, parts.join('/').slice(0, 40))
  }
  return out
}

function fromDocument(doc: any): ParsedSessions {
  const creds = new Map<string, any>()
  for (const c of Array.isArray(doc.Credentials) ? doc.Credentials : []) if (c && c.Id != null) creds.set(String(c.Id), c)
  const groups = groupPaths(doc.Groups)
  const sessions: ImportSession[] = []
  const skipped: Array<{ name: string; reason: string }> = []
  let passwords = 0, keys = 0
  doc.Sessions.forEach((s: any, i: number) => {
    if (!s || typeof s !== 'object') return
    const full = String(s.SessionName ?? s.Name ?? s.Ip ?? `Session ${i + 1}`).trim()
    if (!isSsh(s.ConnectionType)) {
      skipped.push({ name: full, reason: `${TYPE_NAMES[String(s.ConnectionType)] ?? 'Non-SSH'} sessions are not imported (SSH only).` })
      return
    }
    const host = String(s.Ip ?? s.Host ?? '').trim()
    if (!host) { skipped.push({ name: full, reason: 'No host is saved in this session.' }); return }
    const port = Number(s.Port)
    const split = splitFolder(full)
    const cred = s.CredentialsID != null ? creds.get(String(s.CredentialsID)) : undefined
    const folder = split.folder ?? groups.get(`s:${s.Id}`) ?? (s.GroupId != null ? groups.get(String(s.GroupId)) : undefined)
      ?? (typeof s.GroupName === 'string' && s.GroupName.trim() ? s.GroupName.trim().slice(0, 40) : undefined)
    const out: ImportSession = {
      key: `solar:${s.Id ?? i}`, name: split.name, host,
      port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 22,
    }
    const user = typeof cred?.Username === 'string' ? cred.Username.trim() : ''
    if (user) out.user = user
    if (folder) out.folder = folder
    if (typeof cred?.PrivateKeyPath === 'string' && cred.PrivateKeyPath.trim()) {
      const base = cred.PrivateKeyPath.trim().split(/[\\/]/).pop()
      if (base) out.keyFile = base
    }
    if (cred?.Password) passwords++
    if (cred?.PrivateKeyContent) keys++
    sessions.push(out)
  })
  const notes: string[] = []
  if (passwords) notes.push(`${passwords} saved password${passwords > 1 ? 's were' : ' was'} not imported; sign in once to save ${passwords > 1 ? 'them' : 'it'}.`)
  if (keys) notes.push(`${keys} key${keys > 1 ? 's' : ''} stored inside the file ${keys > 1 ? 'were' : 'was'} not imported; import the key file under Keys.`)
  return { format: 'solar-putty', sessions, skipped, notes }
}
