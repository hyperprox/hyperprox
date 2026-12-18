// =============================================================================
//  HyperProx — which address of a machine to try: the LAN first, then the tailnet
//
//  Shared by everything that has more than one address for the same machine and wants the one that answers from
//  here: a plug-in's address that does not answer (lib/plugin-test-reason.ts offers the tailnet one instead), and a
//  node's metrics address. Pure helpers; the probing function is passed in, so tests never touch the network.
// =============================================================================

import os from 'node:os'

function ipv4(a: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a)
  if (!m) return null
  const o = m.slice(1).map(Number)
  return o.every(x => x <= 255) ? o : null
}

/** 0 = LAN (RFC 1918), 1 = tailnet / CGNAT (100.64.0.0/10), 2 = anything else. Loopback and link-local are never candidates. */
export function addressRank(a: string): 0 | 1 | 2 | null {
  const o = ipv4(a)
  if (!o) return a.includes(':') && !/^(::1$|fe80:)/i.test(a) ? 2 : null
  if (o[0] === 127 || (o[0] === 169 && o[1] === 254) || o[0] === 0) return null
  if (o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168)) return 0
  if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return 1
  return 2
}

/** True for an address in Tailscale's range, 100.64.0.0/10. */
export const isTailnetAddress = (a: string): boolean => addressRank(a) === 1

/** The addresses worth trying, in order: LAN, then the tailnet, then others. Duplicates and unusable ones go. */
export function orderAddresses(list: Array<string | null | undefined>): string[] {
  const seen = new Set<string>()
  const out: Array<{ a: string; r: number; i: number }> = []
  list.forEach((raw, i) => {
    const a = String(raw ?? '').trim().replace(/\/\d+$/, '')
    if (!a || seen.has(a)) return
    const r = addressRank(a)
    if (r === null) return
    seen.add(a)
    out.push({ a, r, i })
  })
  return out.sort((x, y) => x.r - y.r || x.i - y.i).map(x => x.a)
}

/** The first address that answers, tried in the order given. Null when none does. */
export async function firstAnswering(candidates: string[], answers: (address: string) => Promise<boolean>): Promise<string | null> {
  for (const a of candidates) if (await answers(a).catch(() => false)) return a
  return null
}

/** HyperProx's own tailnet addresses (an interface in 100.64.0.0/10). Empty when it is not on a tailnet. */
export function ownTailnetAddresses(ifaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces()): string[] {
  const out: string[] = []
  for (const list of Object.values(ifaces)) for (const i of list ?? []) if (i.family === 'IPv4' && isTailnetAddress(i.address)) out.push(i.address)
  return out
}

/** The same URL on another host: scheme, port, path and query kept. */
export function withHost(url: string, host: string): string {
  const u = new URL(url)
  u.hostname = host.includes(':') ? `[${host}]` : host
  return u.toString().replace(/\/$/, url.endsWith('/') ? '/' : '')
}
