// =============================================================================
//  HyperProx — MikroTik: hairpin ("inside-network shortcut") rules, paired with the port forward they belong to
//
//  A port forward is usually written with a twin: a second dst-nat rule that matches the router's public address from
//  the LAN side (a dst-address or address list, an inside interface), and a srcnat masquerade so the reply goes back
//  through the router. Together they let a device on your own network use the public address. On the router they are
//  three rows; here they are one forward with a small badge. Pure and read-only: nothing here talks to the router.
// =============================================================================

import { inSubnet, ownSubnets } from '../mikrotik-lan'
import { isTrue } from './rows'
import type { Row } from './types'

export const HAIRPIN_BADGE = 'also works from inside your network'
export const STRAY_WORDS = 'inside-network shortcut with no matching forward'

export interface HairpinInfo {
  /** The twin dst-nat rule (matches the router's public address from the LAN side), or null when only a masquerade exists. */
  twin: Row | null
  /** The srcnat masquerade that sends the reply back through the router, or null. */
  masq: Row | null
  /** Another forward shares that masquerade, so it is left alone when only this forward goes. */
  masqShared: boolean
}

export interface HairpinMap {
  /** By the id of the forward (the WAN-side dst-nat rule). */
  groups: Map<string, HairpinInfo>
  /** Rows shown as part of a forward, or as a stray, and so never as a forward of their own. */
  hidden: Set<string>
  /** Hairpin rows with no forward to belong to. */
  strays: Array<{ id: string; words: string }>
}

const s = (v: unknown) => String(v ?? '').trim()
const hostOf = (v: unknown) => s(v).replace(/\/32$/, '')

interface Ctx { wan: string[]; lanNets: string[]; lanIfaces: Set<string> }

export function hairpinContext(addresses: Row[], wan: string[]): Ctx {
  const lanIfaces = new Set(addresses.map(a => s(a['actual-interface'] || a.interface)).filter(x => x && !wan.includes(x)))
  return { wan, lanNets: ownSubnets(addresses, wan), lanIfaces }
}

const scope = (r: Row) => s(r['in-interface'] || r['in-interface-list'])
const outScope = (r: Row) => s(r['out-interface'] || r['out-interface-list'])
const onWan = (r: Row, c: Ctx) => { const x = scope(r); return x !== '' && (c.wan.includes(x) || x.toUpperCase() === 'WAN') }
const isLanName = (x: string, c: Ctx) => x !== '' && (c.lanIfaces.has(x) || x.toUpperCase() === 'LAN')
const srcInLan = (r: Row, c: Ctx) => {
  const a = hostOf(String(r['src-address'] ?? '').split('/')[0])
  return !!a && c.lanNets.some(n => inSubnet(a, n))
}
/** The rule is for traffic that starts inside: an inside interface, an address list, or a source in one of your networks. */
const lanSide = (r: Row, c: Ctx) => isLanName(scope(r), c) || srcInLan(r, c) || !!s(r['src-address-list'])
/** The rule matches the router's own public address (an address, an address list, or "local"). */
const byPublicAddress = (r: Row) => !!(s(r['dst-address']) || s(r['dst-address-list']) || s(r['dst-address-type']) === 'local')

const isDstnat = (r: Row) => r.chain === 'dstnat' && r.action === 'dst-nat'
const toPortOf = (r: Row) => s(r['to-ports']) || s(r['dst-port'])

/** The twin carries the same protocol, outside port and target as the forward. */
const sameTarget = (f: Row, t: Row) =>
  s(f.protocol) === s(t.protocol) && s(f['dst-port']) === s(t['dst-port']) && s(f['to-addresses']) === s(t['to-addresses']) && toPortOf(f) === toPortOf(t)

/** The masquerade that returns this forward's traffic: to the target (and port, when it names one), from your own network. */
function masqFits(m: Row, f: Row, c: Ctx): boolean {
  if (m.chain !== 'srcnat' || (m.action !== 'masquerade' && m.action !== 'src-nat') || isTrue(m.disabled)) return false
  if (hostOf(m['dst-address']) !== s(f['to-addresses'])) return false
  if (s(m.protocol) && s(m.protocol) !== s(f.protocol)) return false
  if (s(m['dst-port']) && s(m['dst-port']) !== toPortOf(f)) return false
  const out = outScope(m)
  if (out && (c.wan.includes(out) || out.toUpperCase() === 'WAN')) return false
  if (!(s(m.protocol) && s(m['dst-port'])) && !srcInLan(m, c) && !s(m['src-address-list'])) return false // too broad to be this forward's twin
  return !s(m['src-address']) || srcInLan(m, c) || !!out
}

export function pairHairpins(nat: Row[], c: Ctx): HairpinMap {
  const rows = nat.filter(r => r && s(r['.id']))
  // A forward faces the internet: on a WAN link, or (an older style) on no link at all with nothing that says "inside".
  const forwards = rows.filter(r => isDstnat(r) && (onWan(r, c) || (scope(r) === '' && !lanSide(r, c))))
  const isFwd = new Set(forwards.map(r => s(r['.id'])))
  const candidates = rows.filter(r => isDstnat(r) && !isFwd.has(s(r['.id'])) && (lanSide(r, c) || byPublicAddress(r)))
  const masqs = rows.filter(r => r.chain === 'srcnat' && (r.action === 'masquerade' || r.action === 'src-nat') && !isTrue(r.disabled))

  const groups = new Map<string, HairpinInfo>()
  const usedTwins = new Set<string>()
  for (const f of forwards) {
    const twin = candidates.find(t => !usedTwins.has(s(t['.id'])) && sameTarget(f, t)) ?? null
    const masq = masqs.find(m => masqFits(m, f, c)) ?? null
    if (!twin && !masq) continue
    if (twin) usedTwins.add(s(twin['.id']))
    // Another forward to the same host means the masquerade may serve it too: shown, but never removed.
    const otherFwd = rows.some(r => isDstnat(r) && r !== f && r !== twin && s(r['to-addresses']) === s(f['to-addresses']) && !sameTarget(f, r))
    groups.set(s(f['.id']), { twin, masq, masqShared: !!masq && otherFwd })
  }
  const users = new Map<string, number>()
  for (const g of groups.values()) if (g.masq) users.set(s(g.masq['.id']), (users.get(s(g.masq['.id'])) ?? 0) + 1)
  for (const g of groups.values()) if (g.masq && (users.get(s(g.masq['.id'])) ?? 0) > 1) g.masqShared = true

  const hidden = new Set<string>(usedTwins)
  const strays: HairpinMap['strays'] = []
  // A LAN-side rule on the router's public address with no forward behind it: said plainly, never listed as a forward.
  for (const t of candidates) {
    const id = s(t['.id'])
    if (usedTwins.has(id) || !(lanSide(t, c) && byPublicAddress(t))) continue
    hidden.add(id)
    strays.push({ id, words: `${s(t.protocol || 'any').toUpperCase()} port ${s(t['dst-port']) || 'any'} → ${s(t['to-addresses']) || '—'}${toPortOf(t) ? `:${toPortOf(t)}` : ''}: ${STRAY_WORDS}` })
  }
  // A masquerade that names one inside host and port, and belongs to no forward, is the same kind of leftover.
  const pairedMasq = new Set([...groups.values()].map(g => g.masq && s(g.masq['.id'])).filter(Boolean) as string[])
  for (const m of masqs) {
    const id = s(m['.id'])
    if (pairedMasq.has(id) || !s(m['dst-address']) || !(s(m['dst-port']) || s(m.protocol))) continue
    if (!srcInLan(m, c) || !c.lanNets.some(n => inSubnet(hostOf(m['dst-address']), n))) continue
    strays.push({ id, words: `${s(m.protocol || 'any').toUpperCase()} to ${hostOf(m['dst-address'])}${s(m['dst-port']) ? `:${s(m['dst-port'])}` : ''}: ${STRAY_WORDS}` })
  }
  return { groups, hidden, strays }
}
