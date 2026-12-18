// =============================================================================
//  HyperProx — the tailnet, as a plug-in test sees it (production side of lib/plugin-test-reason.ts)
//
//  Which machines are on the tailnet: the local Tailscale client's own list first (no key needed), then the
//  Remote access page's Tailscale API key when one is stored. The plug-in's address is matched by name: its host
//  name, or the guest that runs it (lib/guest-resolve.ts). A candidate is probed with a plain GET and no credential:
//  any HTTP answer means the address is reachable from HyperProx.
// =============================================================================

import { execFile } from 'node:child_process'
import { resolveGuest } from './guest-resolve'
import { providerFromVault } from './remote/providers'
import { ownTailnetAddresses } from './reachable-address'
import type { TailnetDeps, TailnetPeer } from './plugin-test-reason'

/** `tailscale status --json`'s peers (and Self), as TailnetPeer. Empty when there is no client here. */
export function peersFromStatus(json: string): TailnetPeer[] {
  let j: any
  try { j = JSON.parse(json) } catch { return [] }
  const out: TailnetPeer[] = []
  for (const p of [j?.Self, ...Object.values(j?.Peer ?? {})]) {
    if (!p || !Array.isArray(p.TailscaleIPs)) continue
    out.push({ hostname: p.HostName, dnsName: p.DNSName, addresses: p.TailscaleIPs.map(String), online: p.Online !== false })
  }
  return out
}

function localStatus(): Promise<TailnetPeer[]> {
  return new Promise(resolve => {
    execFile('tailscale', ['status', '--json'], { timeout: 4000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? [] : peersFromStatus(String(stdout))))
  })
}

async function apiDevices(): Promise<TailnetPeer[]> {
  const p = await providerFromVault('tailscale').catch(() => null)
  if (!p) return []
  const list = await p.listDevices()
  return list.map(d => ({ name: d.name, hostname: d.hostname, dnsName: d.dnsName ?? null, addresses: d.addresses, online: d.online }))
}

/** Any HTTP answer within the time (a 401 included): the address is reachable. No credential is sent. */
export async function anyAnswer(url: string, timeoutMs = 3000): Promise<boolean> {
  try {
    await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    return true
  } catch { return false }
}

export function productionTailnet(pluginId: string, url: string): TailnetDeps {
  return {
    own: () => ownTailnetAddresses(),
    peers: async () => {
      const local = await localStatus()
      return local.length ? local : apiDevices().catch(() => [])
    },
    names: async host => {
      const r = await resolveGuest(url, pluginId).catch(() => null)
      return [host, r?.guest?.name].filter((x): x is string => !!x)
    },
    answers: u => anyAnswer(u),
  }
}
