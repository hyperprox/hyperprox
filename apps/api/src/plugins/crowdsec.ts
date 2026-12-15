// =============================================================================
//  Plug-in — CrowdSec
//
//  A watchdog for the websites that report to one CrowdSec: what attackers tried in the last day (WordPress login brute force, known-exploit probes,
//  secret-file hunting), who is blocked right now with the time left, and how large CrowdSec's free community blocklist
//  is. Block, unblock and allow-list buttons live on the plug-in's page (routes/crowdsec.ts: admin only, confirmed,
//  audited). The machine login lives in the vault and is only ever sent to the address saved beside it
//  (lib/crowdsec/client.ts). This card reads the alert list only; the page reads the rest.
// =============================================================================

import type { Plugin, PluginContext, PluginDetail, PluginTileData } from '../lib/plugin-host'
import { realConnection } from '../lib/crowdsec/client'
import { readOverview, type Overview } from '../lib/crowdsec/service'

const n = (v: number) => v.toLocaleString('en-US')
const plural = (v: number, one: string, many = `${one}s`) => `${n(v)} ${v === 1 ? one : many}`

export function tileOf(o: Overview): PluginTileData {
  const tone = o.state === 'attack' ? 'bad' : o.state === 'probing' ? 'warn' : 'good'
  return {
    headline: o.state === 'attack' ? 'Under attack, and blocking it' : o.totals.attacks24h ? `${plural(o.totals.attacks24h, 'attack')} caught today` : 'Quiet: nothing caught today',
    rows: [
      { label: 'Caught in 24 hours', value: n(o.totals.attacks24h) },
      { label: 'Attackers', value: n(o.totals.attackers24h) },
      { label: 'Blocked now', value: n(o.totals.blocksNow), ...(o.totals.blocksNow ? { tone: 'warn' as const } : {}) },
      { label: 'Community blocklist', value: o.totals.blocklist === null ? 'unknown' : `${n(o.totals.blocklist)} addresses`, tone: o.totals.blocklist ? 'good' as const : 'warn' as const },
    ],
    tone,
  }
}

export function detailOf(o: Overview): PluginDetail {
  return {
    stats: [
      { label: 'Caught in 24 hours', value: n(o.totals.attacks24h) },
      { label: 'Attackers', value: n(o.totals.attackers24h) },
      { label: 'Blocked now', value: n(o.totals.blocksNow) },
      { label: 'Community blocklist', value: o.totals.blocklist === null ? '—' : n(o.totals.blocklist), tone: o.totals.blocklist ? 'good' : 'warn' },
    ],
    tables: [{
      title: 'Latest attacks', empty: 'Nothing caught in the last 24 hours.',
      columns: [{ key: 'at', label: 'Time' }, { key: 'ip', label: 'Address' }, { key: 'country', label: 'Country' }, { key: 'label', label: 'What it tried' }],
      rows: o.feed.slice(0, 20).map(a => ({ at: a.at, ip: a.ip, country: a.countryName, label: a.label })),
    }],
  }
}

export const crowdsecPlugin: Plugin = {
  manifest: {
    id: 'crowdsec',
    name: 'CrowdSec',
    about: 'Watches your websites for attacks: login guessing, known-exploit probes and bad bots. It shows what was caught, who is blocked and for how long, and lets you block, unblock or allow-list an address. Optional: HyperProx can also install CrowdSec on a website container of yours.',
    description: 'Attack feed for a website protected by CrowdSec: what was caught, who is blocked and for how long, the community blocklist, top countries and attack types; block, unblock and allow-list behind the confirm step.',
    kind: 'device',
    icon: '🛡️',
    baseUrlSetting: 'url',
    // The login is a machine name and a password; this makes the settings guard hold the password when the address moves.
    auth: { kind: 'basic', userSetting: 'machine', passSetting: 'password' },
    settings: [
      { key: 'url', label: 'CrowdSec address', type: 'url', required: true, webAddress: true, hint: 'The Local API of the container CrowdSec runs in, such as http://site.example.lan:8080. "Protect a website" on this page fills it in.' },
      { key: 'machine', label: 'Machine login', type: 'text', required: true, hint: 'The name of the login HyperProx uses (made by "Protect a website", or by "cscli machines add").' },
      { key: 'password', label: 'Machine password', type: 'secret', required: true, hint: 'Kept in the vault, never shown.' },
      { key: 'sites', label: 'Site names (JSON)', type: 'text', required: false, hint: 'Names for the sites that report here, as {"machine-id": {"name": "Site A", "guest": "node1:101", "method": "nginx bouncer"}}. Easier from "Name this site" on this page.' },
      { key: 'guest', label: 'Container (node:id)', type: 'text', required: false, hint: 'Which container CrowdSec runs in, such as node1:101. Only needed for the allow-list button; "Protect a website" fills it in.' },
    ],
  },
  async load(_ctx: PluginContext): Promise<PluginTileData> { return tileOf(await overview()) },
  async detail(_ctx: PluginContext): Promise<PluginDetail> { return detailOf(await overview()) },
  async summary() {
    const o = await overview()
    return {
      title: 'CrowdSec',
      lines: [
        `${plural(o.totals.attacks24h, 'attack')} caught in 24 hours from ${plural(o.totals.attackers24h, 'address', 'addresses')}; ${n(o.totals.blocksNow)} blocked now`,
        `Community blocklist: ${o.totals.blocklist === null ? 'unknown' : `${n(o.totals.blocklist)} addresses`}`,
        ...o.problems.map(p => p.title),
      ],
    }
  },
}

async function overview(): Promise<Overview> {
  const c = await realConnection()
  if (!c) throw new Error('CrowdSec is not connected yet.')
  return readOverview(c.client, { allowlist: !!c.guest })
}
