// =============================================================================
//  HyperProx — device identity: the vendor of a MAC address
//
//  The whole IEEE registry (MA-L 24-bit, MA-M 28-bit, MA-S 36-bit blocks) is bundled in oui-data.ts, so a lookup
//  never leaves the machine. A locally administered address (the "private Wi-Fi address" phones and laptops make up
//  per network) belongs to nobody's block: it has no vendor, and the lookup says so instead of guessing.
// =============================================================================

import zlib from 'node:zlib'
import { OUI_GZ_B64, OUI_COUNT, OUI_DATE } from './oui-data'

let table: Map<string, string> | null = null

function load(): Map<string, string> {
  if (table) return table
  const m = new Map<string, string>()
  for (const line of zlib.gunzipSync(Buffer.from(OUI_GZ_B64, 'base64')).toString('utf8').split('\n')) {
    const i = line.indexOf('\t')
    if (i > 0) m.set(line.slice(0, i), line.slice(i + 1))
  }
  return (table = m)
}

/** A MAC as 12 upper-case hex digits, or null. Accepts ":", "-", "." or no separator. */
export function macDigits(mac: string | null | undefined): string | null {
  if (!mac) return null
  const d = mac.replace(/[^0-9a-f]/gi, '')
  return d.length === 12 && /^[0-9a-f]{12}$/i.test(d) ? d.toUpperCase() : null
}

/** The "locally administered" bit: set on the random addresses phones, tablets and laptops use per Wi-Fi network. */
export function isPrivateMac(mac: string | null | undefined): boolean {
  const d = macDigits(mac)
  return d !== null && (parseInt(d.slice(0, 2), 16) & 0x02) !== 0
}

/** The registered owner of the address block, as the IEEE lists it; null for a private address or an unlisted block. */
export function lookupVendor(mac: string | null | undefined): string | null {
  const d = macDigits(mac)
  if (!d || isPrivateMac(d)) return null
  const t = load()
  return t.get(d.slice(0, 9)) ?? t.get(d.slice(0, 7)) ?? t.get(d.slice(0, 6)) ?? null
}

const TRAILING = new Set(['inc', 'incorporated', 'corp', 'corporation', 'co', 'ltd', 'limited', 'llc', 'gmbh', 'sa', 'srl', 'bv', 'ag', 'oy', 'ab', 'plc', 'pte', 'pty', 'kg', 'kk',
  'technologies', 'technology', 'tech', 'electronics', 'electronic', 'communications', 'communication', 'international', 'intl', 'group', 'holdings', 'industries', 'industrial', 'systems', 'solutions', 'company', 'trading', 'products', 'devices'])
const LEADING = new Set(['shenzhen', 'shanghai', 'beijing', 'guangdong', 'dongguan', 'hangzhou', 'zhejiang', 'hong', 'kong', 'taiwan'])

/** "Samsung Electronics Co.,Ltd" -> "Samsung": the name a person would say. */
export function shortVendor(name: string | null | undefined): string | null {
  if (!name) return null
  const words = name.replace(/\(.*?\)/g, ' ').replace(/[.,;]+/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)
  while (words.length > 1 && LEADING.has(words[0].toLowerCase())) words.shift()
  while (words.length > 1 && TRAILING.has(words[words.length - 1].toLowerCase())) words.pop()
  const out = (words.length > 3 ? words.slice(0, 2) : words).join(' ')
  return out.slice(0, 40) || name.slice(0, 40)
}

export const ouiInfo = () => ({ entries: OUI_COUNT, date: OUI_DATE })
