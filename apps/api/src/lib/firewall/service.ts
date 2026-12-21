// =============================================================================
//  HyperProx — Firewall (datacenter, nodes, guests, security groups), wired to a cluster through its Proxmox API
//
//  A change is checked first (preview): what it does in plain words, and whether it would cut HyperProx, the cluster or
//  you off (simulate.ts). Applying re-reads the file, re-checks, takes a snapshot, arms a second undo on the node itself,
//  writes through the Proxmox API, and then starts a countdown. Unless someone presses Keep, the server puts the snapshot
//  back when the countdown ends, and the node's own timer does it if HyperProx cannot. The countdown is on the server,
//  so closing the browser does not stop it, and it survives a restart.
//
//  Every change is admin, never an API token, one at a time per cluster, rate limited and audited whether it worked or not.
// =============================================================================

import { hasRole } from '../roles'
import { auditBy } from '../http/request-actor'
import { seg, type Pve } from '../pbs/guest-backups/context'
import type { Actor } from '../pbs/guest-backups/service'
import {
  FwRefusal, NODE_RE, PHRASE, applyOps, cleanLevel, cleanOps, describeOp, describeRule, scopeLevel, turnsClusterOn, withDigest, basePath, EDITABLE,
  type CheckResult, type GroupView, type Level, type LevelView, type Names, type Op, type OutcomeView, type OverviewView, type PendingAnswer, type PendingView, type PreviewView, type Problem,
  type Rule, type RuleView, type Scope, type ScopeState, type ApplyView,
} from './model'
import { netOf, simulate, worldWith, type GuestInfo, type NodeInfo, type World } from './simulate'
import { opCalls, readState, restoreCalls, runCalls, isDigestConflict, StateConflict, type DigestChain } from './pveops'
import { publish, type NotifyEventInput } from '../notify'
import { appLog } from '../log-once'

export interface PendingRec {
  id: string; scope: Scope; level: Level; summary: string[]; by: string; at: number; deadline: number
  state: 'armed' | 'reverting' | 'revert_failed' | 'conflict'; tries: number
  snapshot: ScopeState
  /** The digest of the file as HyperProx left it after applying. The undo puts the snapshot back only while the file still has it; otherwise somebody changed it since and the undo would erase their edit. */
  appliedDigest?: string
  /** True once an undo has written its first step: the file then is neither the applied one nor the snapshot, so that is not a conflict. */
  restoreStarted?: boolean
  /** Proxmox's digest of the file after the undo's last write. A retry goes on only while the file still has it; otherwise somebody changed it in between. */
  restoreDigest?: string
  /** Plain words, set with state 'conflict'. */
  conflict?: string
  /** Soft check ids ticked, and 'no-undo-timer' when applied without the undo on the node. */
  overrides: string[]
  fallback: { node: string; token: string } | null; fallbackWhy: string | null
}
export interface FwStore { load(): { pending: PendingRec | null; last: OutcomeView | null }; save(v: { pending: PendingRec | null; last: OutcomeView | null }): void }
export interface ExecOut { code: number; output: string }
export interface FirewallDeps {
  pve: Pve
  audit(action: string, resource: string, details: Record<string, unknown>): Promise<void>
  /** Runs a script on a node over its stored login; null when there is no login. */
  nodeExec: ((node: string, script: string, timeoutMs?: number) => Promise<ExecOut | null>) | null
  /** HyperProx's own address as `node` sees it, and how that was found. */
  selfAddress(node: string | null): Promise<{ address: string | null; how: string }>
  /** The MAC addresses and host name of the machine HyperProx runs on: they find its own guest when the address alone does not (DHCP). */
  selfIdentity?: () => { macs: string[]; hostname: string | null }
  store: FwStore
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (h: unknown) => void
  revertSeconds?: number
  retryMs?: number
  /** Sends an alert (the notifications of lib/notify by default). */
  alert?: (e: NotifyEventInput) => Promise<void>
  clusterId?: string
  newId?: () => string
}
/**
 * Who is asking: the browser's address and the port of the page they are on; and, when the request reached HyperProx through a
 * proxy (a hop that forwarded it), that hop's own address and the port HyperProx really listens on, which is the traffic its
 * guest's firewall actually sees.
 */
export interface ReqCtx { adminIp?: string | null; webPort?: number; proxyIp?: string | null; listenPort?: number }

interface Plan { id: string; sid: string; expires: number; scope: Scope; level: Level; ops: Op[]; digest: string; lines: string[]; enable: boolean; check: CheckResult | null }
/** The override that lets a change go ahead although the undo on the node itself could not be armed. */
export const NO_UNDO_TIMER = 'no-undo-timer'

const FIREWALL_DIR = '/var/lib/hyperprox/fw-revert'
/** The file a scope lives in on a node. These are the only /etc/pve paths these scripts name (lib/clusters/script-guard.ts allows exactly these). */
export function fwFile(scope: Scope): string {
  if (scope === 'cluster') return '/etc/pve/firewall/cluster.fw'
  if (scope.startsWith('node:')) { const n = scope.slice(5); if (!NODE_RE.test(n)) throw new Error('bad node'); return `/etc/pve/nodes/${n}/host.fw` }
  const v = Number(scope.slice(6)); if (!Number.isInteger(v)) throw new Error('bad guest'); return `/etc/pve/firewall/${v}.fw`
}
const TOKEN_RE = /^[a-f0-9]{16}$/
/** The on-node undo: copies the file, writes a restore script and starts a timer that runs it a minute after the countdown ends. */
export function armScript(token: string, scope: Scope, seconds: number): string {
  if (!TOKEN_RE.test(token) || !Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error('bad arm')
  const f = fwFile(scope), d = `${FIREWALL_DIR}/${token}`
  return `set -e
umask 077
D=${d}
F=${f}
mkdir -p "$D"
if [ -f "$F" ]; then cp -- "$F" "$D/orig"; else : > "$D/orig"; fi
sha256sum "$D/orig" | cut -d' ' -f1 > "$D/orig.sha"
cat > "$D/restore.sh" <<'HPXEOF'
#!/bin/sh
D=${d}
F=${f}
cur=$(sha256sum "$F" 2>/dev/null | cut -d' ' -f1)
if [ -f "$D/applied.sha" ]; then
  if [ "$cur" != "$(cat "$D/applied.sha")" ]; then logger -t hyperprox-firewall "left $F alone: it changed after HyperProx's change"; rm -rf "$D"; exit 0; fi
else
  if [ "$cur" = "$(cat "$D/orig.sha")" ]; then rm -rf "$D"; exit 0; fi
fi
cp -- "$D/orig" "$F.hpxtmp" && mv -- "$F.hpxtmp" "$F" && logger -t hyperprox-firewall "put $F back as it was"
rm -rf "$D"
HPXEOF
chmod 700 "$D/restore.sh"
systemd-run --quiet --unit=hpx-fw-revert-${token} --on-active=${seconds}s /bin/sh "$D/restore.sh"
echo armed
`
}
export function appliedScript(token: string, scope: Scope): string {
  if (!TOKEN_RE.test(token)) throw new Error('bad token')
  return `D=${FIREWALL_DIR}/${token}\nsha256sum ${fwFile(scope)} | cut -d' ' -f1 > "$D/applied.sha"\necho ok\n`
}
/** After a revert that stopped half way the file is neither the original nor the applied one, so the on-node undo must no longer treat it as "changed by someone else": it puts the original back. */
export function forceScript(token: string): string {
  if (!TOKEN_RE.test(token)) throw new Error('bad token')
  return `D=${FIREWALL_DIR}/${token}\nrm -f "$D/applied.sha"\necho ok\n`
}
export function disarmScript(token: string): string {
  if (!TOKEN_RE.test(token)) throw new Error('bad token')
  return `T=hpx-fw-revert-${token}
systemctl stop "$T.timer" 2>/dev/null || true
systemctl stop "$T.service" 2>/dev/null || true
if systemctl is-active --quiet "$T.timer"; then echo "still armed"; exit 1; fi
rm -rf ${FIREWALL_DIR}/${token}
echo disarmed
`
}

const limited = async <T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> => {
  const out: R[] = new Array(items.length); let i = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]) } }))
  return out
}
const firstSentence = (w: string): string => w.split(/\.\s/)[0].replace(/\.$/, '')
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16) + ' UTC'
const NEEDED = 'Sys.Modify on / (datacenter and node firewalls), VM.Config.Network (guest firewalls) and Sys.Audit (reading)'
export function permissionRefusal(e: unknown): FwRefusal | null {
  const m = /Permission check failed \(([^)]*)\)/.exec(String((e as any)?.message ?? ''))
  if (!m) return null
  return new FwRefusal('proxmox_permission', `HyperProx's Proxmox token needs ${NEEDED} for the firewall. HyperProx does not grant it. On a Proxmox node, as root: pveum role add HyperProxFirewall --privs "Sys.Audit Sys.Modify VM.Config.Network" && pveum acl modify / --tokens '<the token HyperProx uses, user@realm!name>' --roles HyperProxFirewall`, 403, { needs: m[1] })
}
const wordsOf = (e: any) => String(e?.message ?? e ?? '').replace(/\s+/g, ' ').slice(0, 200)

type GuestRow = { vmid: number; name: string; node: string; type: 'lxc' | 'qemu'; config: Record<string, any> | null; status?: string }
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/
const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/
/** A guest's static IPv4 address, from its network cards (LXC) or cloud-init (VMs). */
function staticAddr(c: Record<string, any> | null): string | null {
  if (!c) return null
  for (const [k, v] of Object.entries(c)) if (/^(net|ipconfig)\d+$/.test(k)) { const m = /(?:^|,)ip=(\d{1,3}(?:\.\d{1,3}){3})(?:\/\d+)?(?:,|$)/.exec(String(v)); if (m) return m[1] }
  return null
}
/** The MAC addresses of a guest's network cards: `hwaddr=` on a container, `<model>=` on a VM. */
function macsOf(c: Record<string, any> | null): string[] {
  if (!c) return []
  const out: string[] = []
  for (const [k, v] of Object.entries(c)) if (/^net\d+$/.test(k)) { const m = /(?:^|,)[a-z0-9-]+=([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})(?:,|$)/.exec(String(v)); if (m) out.push(m[1].toLowerCase()) }
  return out
}
const nicFirewall = (c: Record<string, any> | null) => !!c && Object.entries(c).some(([k, v]) => /^net\d+$/.test(k) && /(?:^|,)firewall=1(?:,|$)/.test(String(v)))

export class FirewallArea {
  private plans = new Map<string, Plan>()
  private pending: PendingRec | null = null
  private last: OutcomeView | null = null
  private timer: unknown = null
  private applying = false
  private reverting = false
  private keeping = false
  private hits = new Map<string, number[]>()
  private selfCache: { at: number; v: { address: string | null; how: string } } | null = null
  /** HyperProx's own guest when it was found by the address it really has (DHCP), so the guests are not all asked on every page. */
  private hpxCache: { at: number; self: string; vmid: number } | null = null
  constructor(private d: FirewallDeps) {
    const s = d.store.load(); this.pending = s.pending; this.last = s.last
  }
  private now() { return this.d.now ? this.d.now() : Date.now() }
  private get secs() { return this.d.revertSeconds ?? 180 }
  private res() { return `firewall:${this.d.clusterId ?? 'home'}` }

  // ── guards, audit ───────────────────────────────────────────────────────────

  private guard(actor: Actor): void {
    if (actor.token) throw new FwRefusal('token_forbidden', 'API tokens can never change the firewall: a signed-in person confirms it on the page.', 403)
    if (!hasRole(actor.role, 'admin')) throw new FwRefusal('forbidden', 'Changing the firewall needs the admin role.', 403)
  }
  private limit(actor: Actor, bucket: string, per: number): void {
    const key = `${actor.sid}:${bucket}`, t = this.now()
    const recent = (this.hits.get(key) ?? []).filter(x => t - x < 60_000)
    if (recent.length >= per) { this.hits.set(key, recent); throw new FwRefusal('rate_limited', 'Too many of these in a minute; wait a moment.', 429) }
    recent.push(t); this.hits.set(key, recent)
  }
  private async audit(actor: Actor | null, d: Record<string, unknown>): Promise<void> {
    try { await this.d.audit('firewall', this.res(), { ...auditBy(actor ? actor.email : 'system'), ...(actor?.token ? { via: `api:${actor.token}` } : {}), ...d }) } catch { /* the audit store being down must not undo a revert */ }
  }
  private save() { try { this.d.store.save({ pending: this.pending, last: this.last }) } catch (e) { appLog.error(`[firewall] could not save the pending change: ${wordsOf(e)}`) } }

  // ── reading the cluster ─────────────────────────────────────────────────────

  private async apiNode(nodes: NodeInfo[]): Promise<string | null> { return nodes.find(n => n.online)?.node ?? nodes[0]?.node ?? null }

  private async self(nodes: NodeInfo[]) {
    if (this.selfCache && this.now() - this.selfCache.at < 300_000 && this.selfCache.v.address) return this.selfCache.v
    const v = await this.d.selfAddress(await this.apiNode(nodes)).catch(() => ({ address: null, how: 'not found' }))
    this.selfCache = { at: this.now(), v }
    return v
  }

  private async nodeInfos(): Promise<{ nodes: NodeInfo[]; clusterName: string | null; unreadable: string[] }> {
    const unreadable: string[] = []
    let statusErr: string | null = null
    const st = await this.d.pve.fetchStrict<any[]>('/cluster/status').catch((e): any[] => { statusErr = wordsOf(e); return [] })
    const rows = (Array.isArray(st) ? st : [])
    if (statusErr) unreadable.push(`HyperProx could not read the list of nodes from Proxmox (${statusErr})`)
    else if (!rows.some(r => r?.type === 'node' && NODE_RE.test(String(r.name)))) unreadable.push('Proxmox gave no list of nodes')
    const clusterName = rows.find(r => r?.type === 'cluster')?.name ?? null
    const nodes = await limited(rows.filter(r => r?.type === 'node' && NODE_RE.test(String(r.name))), 5, async (r): Promise<NodeInfo> => {
      const address = typeof r.ip === 'string' && r.ip ? r.ip : null
      let iface: string | null = null, netCidr: string | null = null, tailscale: NodeInfo['tailscale'] = null
      try {
        const nets = await this.d.pve.fetchStrict<any[]>(`/nodes/${seg(String(r.name))}/network`, 'GET', undefined, 8000)
        for (const n of Array.isArray(nets) ? nets : []) {
          const ifn = String(n?.iface ?? '')
          if (ifn.startsWith('tailscale')) tailscale = { iface: ifn, address: typeof n.address === 'string' ? n.address : null }
          const cidr = typeof n?.cidr === 'string' ? n.cidr : typeof n?.address === 'string' && n?.netmask ? `${n.address}/${n.netmask}` : null
          if (address && cidr && cidr.split('/')[0] === address && !ifn.startsWith('tailscale')) {
            const bits = Number(cidr.split('/')[1])
            iface = ifn; if (Number.isInteger(bits) && bits >= 0 && bits <= 32) netCidr = netOf(address, bits)
          }
        }
      } catch (e) { if (Number(r.online) === 1) unreadable.push(`reading the network of node ${String(r.name)} failed (${wordsOf(e)})`) }
      if (!address) unreadable.push(`Proxmox gave no address for node ${String(r.name)}`)
      return { node: String(r.name), address, online: Number(r.online) === 1, netCidr, iface, tailscale }
    })
    return { nodes, clusterName, unreadable }
  }

  private async guestRows(): Promise<GuestRow[]> {
    const res = await this.d.pve.fetchStrict<any[]>('/cluster/resources?type=vm')
    const rows = (Array.isArray(res) ? res : []).filter(r => (r?.type === 'lxc' || r?.type === 'qemu') && Number.isInteger(Number(r.vmid)) && NODE_RE.test(String(r.node)) && Number(r.template) !== 1)
    return limited(rows, 6, async r => {
      let config: Record<string, any> | null = null
      try { config = await this.d.pve.fetchStrict<any>(`/nodes/${seg(String(r.node))}/${r.type}/${Number(r.vmid)}/config`, 'GET', undefined, 8000) } catch { /* unreadable */ }
      return { vmid: Number(r.vmid), name: String(r.name ?? r.vmid).slice(0, 64), node: String(r.node), type: r.type as 'lxc' | 'qemu', config, ...(typeof r.status === 'string' ? { status: r.status } : {}) }
    })
  }

  /** The IPv4 addresses a running guest really has, from LXC's interface list or a VM's guest agent; null when they cannot be read. */
  private async liveAddresses(g: GuestRow): Promise<string[] | null> {
    try {
      if (g.type === 'lxc') {
        const r = await this.d.pve.fetchStrict<any[]>(`/nodes/${seg(g.node)}/lxc/${g.vmid}/interfaces`, 'GET', undefined, 5000)
        const out = (Array.isArray(r) ? r : []).flatMap(i => [i?.inet, ...(Array.isArray(i?.['ip-addresses']) ? i['ip-addresses'].map((a: any) => a?.['ip-address']) : [])]).map(x => String(x ?? '').split('/')[0]).filter(x => IPV4.test(x))
        return out
      }
      if (!/(?:^|,)(?:enabled=)?1(?:,|$)/.test(String(g.config?.agent ?? ''))) return null   // no guest agent configured: nothing to ask
      const r = await this.d.pve.fetchStrict<any>(`/nodes/${seg(g.node)}/qemu/${g.vmid}/agent/network-get-interfaces`, 'GET', undefined, 5000)
      const list = Array.isArray(r?.result) ? r.result : Array.isArray(r) ? r : []
      return list.flatMap((i: any) => (Array.isArray(i?.['ip-addresses']) ? i['ip-addresses'] : []).filter((a: any) => a?.['ip-address-type'] === 'ipv4').map((a: any) => String(a['ip-address']))).filter((x: string) => IPV4.test(x))
    } catch { return null }
  }

  /**
   * Which guest HyperProx itself runs in. Its static address first; then the MAC address of one of its own network cards;
   * then, for guests with no static address (DHCP), the addresses they really have now; last, a single running guest
   * named like this machine whose address cannot be read. `unknown` lists the running guests that could be HyperProx
   * but whose address could not be read: while any remain and nothing matched, HyperProx cannot tell where it runs.
   * `ask` is false for the pages: the guests are then not asked, and only a match already made is used.
   */
  private async findSelfGuest(guests: GuestRow[], self: string | null, ask: boolean): Promise<{ guest: GuestRow | null; address: string | null; how: string; unknown: number[] }> {
    const running = guests.filter(g => g.status === undefined || g.status === 'running')
    if (self) { const g = running.find(x => staticAddr(x.config) === self) ?? guests.find(x => staticAddr(x.config) === self); if (g) return { guest: g, address: self, how: 'its static address', unknown: [] } }
    const id = (() => { try { return this.d.selfIdentity?.() ?? null } catch { return null } })()
    const macs = new Set((id?.macs ?? []).map(m => m.toLowerCase()).filter(m => MAC_RE.test(m) && m !== '00:00:00:00:00:00'))
    if (macs.size) {
      const byMac = running.filter(g => macsOf(g.config).some(m => macs.has(m)))
      if (byMac.length === 1) return { guest: byMac[0], address: self, how: 'the MAC address of its network card', unknown: [] }
    }
    // A guest with a static address that is not ours is not us. The others are asked what address they have now.
    const open = running.filter(g => !g.config || !staticAddr(g.config))
    const cache = this.hpxCache
    if (self && cache && cache.self === self && this.now() - cache.at < 300_000) { const g = open.find(x => x.vmid === cache.vmid); if (g) return { guest: g, address: self, how: 'the address it really has (DHCP)', unknown: [] } }
    // Asking every guest costs a call each, so only a check or an apply does it (the pages do not need HyperProx's guest).
    // Without its own address, no guest can be ruled out.
    const pool = self ? open : running
    const live = self && ask ? await limited(pool, 4, async g => ({ g, a: await this.liveAddresses(g) })) : pool.map(g => ({ g, a: null as string[] | null }))
    const hit = live.filter(x => x.a?.includes(self!))
    if (hit.length === 1) { this.hpxCache = { at: this.now(), self: self!, vmid: hit[0].g.vmid }; return { guest: hit[0].g, address: self, how: 'the address it really has (DHCP)', unknown: [] } }
    const unknown = live.filter(x => x.a === null).map(x => x.g.vmid)
    const host = (id?.hostname ?? '').toLowerCase().split('.')[0]
    if (host) {
      const named = running.filter(g => g.name.toLowerCase() === host)
      if (named.length === 1 && unknown.includes(named[0].vmid)) return { guest: named[0], address: self, how: 'its host name', unknown: [] }
    }
    return { guest: null, address: null, how: 'not found', unknown }
  }

  /** Everything the lock-out check and the pages need. The datacenter and node files always; guests only the ones asked for. */
  private async world(ctx: ReqCtx, needGuests: number[] = [], strict = false): Promise<{ w: World; guests: GuestRow[]; clusterName: string | null; selfHow: string }> {
    const { nodes, clusterName, unreadable } = await this.nodeInfos()
    // A check made without knowing every node's address, or the cluster's node list at all, would call a cut "fine". Checking and applying refuse instead.
    const refuse = () => { throw new FwRefusal('cluster_unreadable', `The lock-out check cannot be made, so nothing was changed: ${unreadable.join('; ')}. Fix that, or try again in a moment.`, 503, { unreadable }) }
    if (strict && unreadable.length) refuse()
    const cluster = await readState(this.d.pve, { kind: 'cluster' })
    const hosts: World['hosts'] = {}
    await limited(nodes, 4, async n => {
      try { hosts[n.node] = await readState(this.d.pve, { kind: 'node', node: n.node }) }
      catch (e) { if (n.online) throw e; hosts[n.node] = withDigest({ scope: `node:${n.node}`, options: {}, rules: [], aliases: [], ipsets: [], groups: [] }) }
    })
    const ceph = await this.d.pve.fetchStrict('/cluster/ceph/status', 'GET', undefined, 5000).then(() => true, () => false)
    const s = await this.self(nodes)
    // The guest list is what HyperProx's own guest is found in. A check that could not read it would skip that guest's firewall
    // and call a rule that locks the admin out of HyperProx "fine", so checking and applying refuse instead.
    let guestsErr: string | null = null
    const guests = await this.guestRows().catch((e): GuestRow[] => { guestsErr = wordsOf(e); return [] })
    const found = guestsErr ? { guest: null, address: null, how: 'not found', unknown: [] as number[] } : await this.findSelfGuest(guests, s.address, strict)
    const hpx = found.guest
    if (guestsErr) unreadable.push(`HyperProx could not read the list of guests from Proxmox (${guestsErr}), so it cannot find and check its own guest's firewall`)
    else if (!hpx && found.unknown.length) unreadable.push(`HyperProx could not tell which guest it runs in, so it cannot check that guest's own firewall: ${s.address ? `no guest has its address ${s.address} as a static address, and the address of guest${found.unknown.length === 1 ? '' : 's'} ${found.unknown.slice(0, 8).join(', ')} could not be read (give it a static address, or start the guest agent)` : `it could not work out its own address, and guest${found.unknown.length === 1 ? '' : 's'} ${found.unknown.slice(0, 8).join(', ')} could be it`}`)
    if (strict && unreadable.length) refuse()
    const gmap: World['guests'] = {}
    for (const id of new Set([...needGuests, ...(hpx ? [hpx.vmid] : [])])) {
      const g = guests.find(x => x.vmid === id); if (!g) continue
      const info: GuestInfo = { vmid: g.vmid, node: g.node, type: g.type, nicFirewall: nicFirewall(g.config), address: staticAddr(g.config) ?? (g === hpx ? found.address : null), state: await readState(this.d.pve, { kind: 'guest', node: g.node, vmid: g.vmid, type: g.type }) }
      gmap[id] = info
    }
    const v4 = (x: string | null | undefined): x is string => !!x && IPV4.test(x)
    const admin = v4(ctx.adminIp) && !ctx.adminIp.startsWith('127.') && ctx.adminIp !== s.address ? ctx.adminIp : null
    const proxy = v4(ctx.proxyIp) && !ctx.proxyIp.startsWith('127.') && ctx.proxyIp !== s.address ? ctx.proxyIp : null
    const listenPort = Number.isInteger(ctx.listenPort) && ctx.listenPort! > 0 && ctx.listenPort! < 65536 ? ctx.listenPort! : null
    return { w: { cluster, hosts, nodes, guests: gmap, self: s.address, admin, ceph, hpxGuest: hpx?.vmid ?? null, webPort: ctx.webPort ?? 443, ...(proxy && listenPort && (proxy !== admin || listenPort !== (ctx.webPort ?? 443)) ? { proxy: { address: proxy, port: listenPort } } : {}) }, guests, clusterName, selfHow: s.how }
  }

  private async resolveLevel(level: Level, guests?: GuestRow[]): Promise<Level> {
    if (level.kind === 'guest') {
      const g = (guests ?? await this.guestRows()).find(x => x.vmid === level.vmid)
      if (!g) throw new FwRefusal('no_such_guest', `There is no guest ${level.vmid}.`, 404)
      return { kind: 'guest', node: g.node, vmid: g.vmid, type: g.type }
    }
    return level
  }

  private names(s: ScopeState, dc: ScopeState): Names { return { aliases: s.aliases, clusterAliases: dc.aliases } }
  private view(rs: Rule[], kind: Level['kind'], n: Names): RuleView[] { return rs.map(r => ({ ...r, words: describeRule(r, kind, n) })) }
  private groupsView(dc: ScopeState): GroupView[] { return dc.groups.map(g => ({ group: g.group, ...(g.comment ? { comment: g.comment } : {}), rules: this.view(g.rules, 'group', { clusterAliases: dc.aliases, aliases: dc.aliases }) })) }

  private pendingView(p: PendingRec | null = this.pending): PendingView | null {
    return p ? { id: p.id, scope: p.scope, level: p.level, summary: p.summary, by: p.by, at: p.at, deadline: p.deadline, state: p.state, tries: p.tries, ...(p.conflict ? { conflict: p.conflict } : {}), overrides: p.overrides ?? [], fallback: { armed: !!p.fallback, ...(p.fallback ? { node: p.fallback.node } : {}), ...(p.fallbackWhy ? { why: p.fallbackWhy } : {}) }, now: this.now() } : null
  }

  async pendingAnswer(): Promise<PendingAnswer> { return { pending: this.pendingView(), last: this.last } }

  async overview(): Promise<OverviewView> {
    const { w, guests, clusterName, selfHow } = await this.world({})
    const names = this.names(w.cluster, w.cluster)
    const on = Number(w.cluster.options.enable ?? 0) === 1
    const gs = await limited(guests, 6, async g => {
      let enabled = false, ruleCount: number | null = null
      try {
        const st = await readState(this.d.pve, { kind: 'guest', node: g.node, vmid: g.vmid, type: g.type })
        enabled = Number(st.options.enable ?? 0) === 1; ruleCount = st.rules.length
        return { st, g }
      } catch { return { st: null, g } }
    })
    const nic = (c: Record<string, any> | null) => !!c && Object.entries(c).some(([k, v]) => /^net\d+$/.test(k) && /(?:^|,)firewall=1(?:,|$)/.test(String(v)))
    const guestsOut: OverviewView['guests'] = gs.map(({ st, g }) => ({ vmid: g.vmid, name: g.name, node: g.node, type: g.type, enabled: !!st && Number(st.options.enable ?? 0) === 1, nicFirewall: nic(g.config), ruleCount: st ? st.rules.length : null })).sort((a, b) => a.vmid - b.vmid)
    const problems: Problem[] = []
    if (!on) problems.push({ code: 'cluster_off', words: 'The datacenter firewall is off, so no firewall rule applies anywhere. Turning it on is a change like any other: it is checked first and undone on its own unless you keep it.', fix: { kind: 'enable_cluster' } })
    for (const n of w.nodes) if (on && Number(w.hosts[n.node]?.options.enable ?? 1) === 0) problems.push({ code: 'node_off', words: `The firewall of node ${n.node} is switched off, so the datacenter rules do not protect it.`, fix: { kind: 'open_level', level: { kind: 'node', node: n.node } } })
    for (const g of guestsOut) {
      if (g.ruleCount && g.ruleCount > 0 && !g.nicFirewall) problems.push({ code: 'guest_nic_off', words: `Guest ${g.vmid} (${g.name}) has ${g.ruleCount} firewall rule${g.ruleCount === 1 ? '' : 's'}, but its network card has the firewall box unticked, so they do nothing. Tick it in the guest's network settings.`, fix: { kind: 'guest_config', vmid: g.vmid, node: g.node } })
      else if (g.ruleCount && g.ruleCount > 0 && !g.enabled) problems.push({ code: 'guest_fw_off', words: `Guest ${g.vmid} (${g.name}) has ${g.ruleCount} firewall rule${g.ruleCount === 1 ? '' : 's'}, but its firewall is switched off, so they do nothing.`, fix: { kind: 'open_level', level: { kind: 'guest', node: g.node, vmid: g.vmid, type: g.type } } })
    }
    const macros = await this.d.pve.fetchStrict<any[]>('/cluster/firewall/macros', 'GET', undefined, 8000).then(m => (Array.isArray(m) ? m : []).map(x => ({ macro: String(x.macro), descr: String(x.descr ?? '').slice(0, 120) })), () => [])
    return {
      clusterName, enabled: on,
      nodes: w.nodes.map(n => ({ node: n.node, online: n.online, address: n.address, enabled: on && Number(w.hosts[n.node]?.options.enable ?? 1) !== 0, ruleCount: w.hosts[n.node]?.rules.length ?? null })),
      guests: guestsOut,
      cluster: { options: w.cluster.options, rules: this.view(w.cluster.rules, 'cluster', names), aliases: w.cluster.aliases, ipsets: w.cluster.ipsets, groups: this.groupsView(w.cluster) },
      macros, problems, pending: this.pendingView(), last: this.last, self: { address: w.self, how: selfHow }, ceph: w.ceph, reachable: { nodes: w.nodes.filter(n => n.online).map(n => n.node) },
    }
  }

  async level(q: Record<string, unknown>): Promise<LevelView> {
    const raw = { kind: q.kind, node: q.node, vmid: q.vmid, type: q.type, group: q.group }
    const lv = cleanLevel(raw)
    const { w, guests } = await this.world({}, lv.kind === 'guest' ? [Number(lv.vmid)] : [])
    const level = await this.resolveLevel(lv, guests)
    if (level.kind === 'node' && !w.nodes.some(n => n.node === level.node)) throw new FwRefusal('no_such_node', `There is no node ${level.node}.`, 404)
    if (level.kind === 'group' && !w.cluster.groups.some(g => g.group === level.group)) throw new FwRefusal('no_such_group', `There is no security group ${level.group}.`, 404)
    const state = level.kind === 'cluster' || level.kind === 'group' ? w.cluster : level.kind === 'node' ? w.hosts[level.node] : w.guests[level.vmid].state
    const g = level.kind === 'guest' ? w.guests[level.vmid] : undefined
    const on = Number(w.cluster.options.enable ?? 0) === 1
    const active = level.kind === 'cluster' || level.kind === 'group' ? on : level.kind === 'node' ? on && Number(state.options.enable ?? 1) !== 0 : on && Number(state.options.enable ?? 0) === 1 && !!g?.nicFirewall
    const names = this.names(state, w.cluster)
    const rules = level.kind === 'group' ? w.cluster.groups.find(x => x.group === level.group)!.rules : state.rules
    const problems: Problem[] = []
    if (level.kind === 'guest' && rules.length && !g?.nicFirewall) problems.push({ code: 'guest_nic_off', words: `This guest's network card has the firewall box unticked, so these rules do nothing.`, fix: { kind: 'guest_config', vmid: level.vmid, node: level.node } })
    if (level.kind === 'guest' && rules.length && Number(state.options.enable ?? 0) !== 1) problems.push({ code: 'guest_fw_off', words: "This guest's firewall is switched off, so these rules do nothing." })
    return {
      level, scope: state.scope, digest: state.digest, active, options: level.kind === 'group' ? {} : state.options, editable: level.kind === 'group' ? [] : Object.keys(EDITABLE[level.kind]),
      rules: this.view(rules, level.kind, level.kind === 'group' ? { clusterAliases: w.cluster.aliases, aliases: w.cluster.aliases } : names),
      aliases: level.kind === 'group' ? [] : state.aliases, ipsets: level.kind === 'group' ? [] : state.ipsets, groups: level.kind === 'cluster' ? this.groupsView(w.cluster) : [],
      clusterAliases: w.cluster.aliases, groupNames: w.cluster.groups.map(x => x.group), nicFirewall: g ? g.nicFirewall : null, problems,
    }
  }

  // ── preview ─────────────────────────────────────────────────────────────────

  /** What a change would do, in words, and whether it would lock anyone out. Writes nothing. */
  async preview(actor: Actor, body: { ops?: unknown }, ctx: ReqCtx = {}): Promise<PreviewView> {
    this.guard(actor); this.limit(actor, 'preview', 30)
    try {
      // The file is named by the first step that has a level; the steps are then checked in full against the real groups.
      const named = Array.isArray(body?.ops) ? (body.ops as any[]).find(o => o && typeof o === 'object' && o.level) : null
      const level0: Level = named ? scopeLevel(cleanLevel(named.level)) : { kind: 'cluster' }
      const { w, guests } = await this.world(ctx, level0.kind === 'guest' ? [level0.vmid] : [], true)
      const cleaned = cleanOps(body?.ops, new Set(w.cluster.groups.map(g => g.group)))
      const { level, scope } = cleaned
      // The node and type of a guest come from the cluster, never from the request: the writes go to the guest's real address.
      const real = await this.resolveLevel(level, guests)
      const ops = cleaned.ops.map(o => ('level' in o && o.level.kind === 'guest' ? { ...o, level: real } : o)) as Op[]
      if (level.kind === 'node' && !w.nodes.some(n => n.node === level.node)) throw new FwRefusal('no_such_node', `There is no node ${level.node}.`, 404)
      const before: ScopeState = scope === 'cluster' ? w.cluster : scope.startsWith('node:') ? w.hosts[scope.slice(5)] : w.guests[Number(scope.slice(6))].state
      const after = applyOps(before, ops)
      const names = this.names(before, w.cluster)
      let st = before
      const lines = ops.map(o => { const l = describeOp(o, st, names); st = applyOps(st, [o]); return l })
      const check: CheckResult = simulate(w, worldWith(w, after))
      const enable = turnsClusterOn(before, ops)
      const plan: Plan = { id: (this.d.newId ?? (() => Math.random().toString(16).slice(2, 18).padEnd(16, '0')))(), sid: actor.sid, expires: this.now() + 600_000, scope, level: real, ops, digest: before.digest, lines, enable, check }
      for (const [k, p] of this.plans) if (p.expires < this.now()) this.plans.delete(k)
      this.plans.set(plan.id, plan)
      return { previewId: plan.id, scope, level: real, basis: { scope, digest: before.digest }, summary: lines, check, needsPhrase: enable, phrase: PHRASE, expiresAt: plan.expires, revertSeconds: this.secs }
    } catch (e) { throw permissionRefusal(e) ?? e }
  }

  /** The words the confirmation shows for a checked change (lib/confirm-text.ts). */
  planWords(previewId: unknown, overrides: unknown = []): { where: string; lines: string[]; minutes: number; enable: boolean; overrides: string[] } | null {
    const p = typeof previewId === 'string' ? this.plans.get(previewId) : undefined
    if (!p || p.expires < this.now()) return null
    const where = p.scope === 'cluster' ? (p.level.kind === 'group' ? 'the datacenter firewall' : 'the datacenter firewall') : p.scope.startsWith('node:') ? `the firewall of node ${p.scope.slice(5)}` : `the firewall of guest ${p.scope.slice(6)}`
    // The confirmation names every override being used, in the words of the check that was shown, so ticking a box is never silent.
    const ids = (Array.isArray(overrides) ? overrides : []).filter((x): x is string => typeof x === 'string').slice(0, 20)
    const said = ids.map(id => id === NO_UNDO_TIMER ? 'apply without the undo that waits on the node itself' : (() => { const f = p.check?.flows.find(x => x.id === id); return f ? `apply although it would cut off: ${firstSentence(f.words)}` : `apply anyway: ${id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)}` })())
    return { where, lines: p.lines.slice(0, 20), minutes: Math.round(this.secs / 60), enable: p.enable, overrides: said }
  }

  // ── apply ───────────────────────────────────────────────────────────────────

  private async run(node: string | null, script: string, ms = 20_000): Promise<{ ok: boolean; why: string }> {
    if (!this.d.nodeExec || !node) return { ok: false, why: 'HyperProx has no login for that node' }
    try {
      const r = await this.d.nodeExec(node, script, ms)
      if (!r) return { ok: false, why: `HyperProx has no saved login for ${node}` }
      return r.code === 0 ? { ok: true, why: '' } : { ok: false, why: wordsOf(r.output) || `exit ${r.code}` }
    } catch (e) { return { ok: false, why: wordsOf(e) } }
  }

  async apply(actor: Actor, body: { previewId?: unknown; overrides?: unknown; phrase?: unknown }, ctx: ReqCtx = {}): Promise<ApplyView> {
    const what: Record<string, unknown> = { action: 'apply' }
    try { this.guard(actor) } catch (e: any) { await this.audit(actor, { ...what, result: `refused:${e.code}` }); throw e }
    try { this.limit(actor, 'apply', 10) } catch (e: any) { await this.audit(actor, { ...what, result: `refused:${e.code}` }); throw e }
    const ticked = Array.isArray(body?.overrides) ? body.overrides.filter((x): x is string => typeof x === 'string').slice(0, 30) : []
    if (ticked.length) what.overrides = ticked
    const plan = typeof body?.previewId === 'string' ? this.plans.get(body.previewId) : undefined
    try {
      if (!plan || plan.expires < this.now() || plan.sid !== actor.sid) throw new FwRefusal('plan_gone', 'That check has expired or is not yours. Check the change again.', 410)
      Object.assign(what, { scope: plan.scope, changes: plan.lines })
      if (this.pending || this.applying) {
        const p = this.pending
        if (p?.state === 'conflict') throw new FwRefusal('busy', `${p.by}'s firewall change at ${hhmm(p.at)} needs a look first: ${p.conflict ?? 'the rules changed after it'} Press "I have looked" on the banner to close it.`, 409, { pending: this.pendingView() })
        throw new FwRefusal('busy', p ? `${p.by} changed the firewall at ${hhmm(p.at)} and it has not been kept or undone yet. Keep or undo that first.` : 'Another firewall change is being applied right now.', 409, { pending: this.pendingView() })
      }
      this.applying = true
      let result: PendingRec
      try { result = await this.applyLocked(actor, plan, body, ctx) } finally { this.applying = false }
      this.plans.delete(plan.id)
      await this.audit(actor, { ...what, overrides: result.overrides, result: 'applied', deadline: result.deadline, fallback: result.fallback ? result.fallback.node : null })
      return { pending: this.pendingView(result)! }
    } catch (e: any) {
      const perm = permissionRefusal(e)
      await this.audit(actor, { ...what, result: e instanceof FwRefusal && e.code !== 'apply_failed' ? `refused:${e.code}` : perm ? 'refused:proxmox_permission' : 'failed', ...(e instanceof FwRefusal && e.code !== 'apply_failed' ? {} : { error: wordsOf(e) }) })
      throw perm ?? e
    }
  }

  private async applyLocked(actor: Actor, plan: Plan, body: { overrides?: unknown; phrase?: unknown }, ctx: ReqCtx): Promise<PendingRec> {
    const { w, guests } = await this.world(ctx, plan.level.kind === 'guest' ? [plan.level.vmid] : [], true)
    const before: ScopeState = plan.scope === 'cluster' ? w.cluster : plan.scope.startsWith('node:') ? w.hosts[plan.scope.slice(5)] : w.guests[Number(plan.scope.slice(6))]?.state
    if (!before) throw new FwRefusal('changed', 'That guest or node is not there any more. Check the change again.', 409)
    if (before.digest !== plan.digest) throw new FwRefusal('changed', 'The firewall changed since you checked this change (someone else, or Proxmox). Check it again so you see what is there now.', 409)
    const after = applyOps(before, plan.ops)
    const check = simulate(w, worldWith(w, after))   // never the old answer
    if (check.hard.length) throw new FwRefusal('would_lock_out', `This change would cut off something that cannot be overridden: ${check.hard.map(f => firstSentence(f.words)).join('; ')}. Nothing was changed.`, 422, { check })
    const overrides = new Set(Array.isArray(body?.overrides) ? body.overrides.filter((x): x is string => typeof x === 'string') : [])
    const used: string[] = check.soft.map(f => f.id).filter(id => overrides.has(id))
    const missing = check.soft.filter(f => !overrides.has(f.id))
    if (missing.length) throw new FwRefusal('needs_override', `This change would cut off: ${missing.map(f => firstSentence(f.words)).join('; ')}. Tick "apply anyway" for each, or change the rules. Nothing was changed.`, 422, { check, needs: missing.map(f => f.id) })
    if (plan.enable && body?.phrase !== PHRASE) throw new FwRefusal('phrase_needed', `Turning the datacenter firewall on needs you to type exactly: ${PHRASE}`, 422)
    const level = await this.resolveLevel(plan.level, guests)
    const snapshot = JSON.parse(JSON.stringify(before)) as ScopeState
    const id = (this.d.newId ?? (() => Math.random().toString(16).slice(2, 18).padEnd(16, '0')))()
    const token = id.replace(/[^a-f0-9]/g, '').padEnd(16, '0').slice(0, 16)
    // The node-side undo first: if HyperProx dies half way, the node still puts the file back.
    const fbNode = plan.scope === 'cluster' ? await this.apiNode(w.nodes) : plan.scope.startsWith('node:') ? plan.scope.slice(5) : (guests.find(g => g.vmid === Number(plan.scope.slice(6)))?.node ?? null)
    const arm = await this.run(fbNode, armScript(token, plan.scope, this.secs + 60))
    // No undo on the node itself means that if HyperProx stops while the change waits, nothing puts the rules back. That needs its own, plainly worded override.
    if (!arm.ok || !fbNode) {
      if (!overrides.has(NO_UNDO_TIMER)) {
        if (fbNode) await this.run(fbNode, disarmScript(token), 10_000)   // a half-armed timer must not be left behind
        throw new FwRefusal('no_undo_timer', `The undo that waits on the node itself could not be set up (${arm.why || 'no login for the node'}). Without it, if HyperProx stops while the change is waiting, nothing puts the old rules back, and a wrong rule stays until someone fixes it by hand. Nothing was changed. To go ahead anyway, tick "apply without the undo on the node".`, 422, { needs: [NO_UNDO_TIMER], why: arm.why || 'no login for the node' })
      }
      used.push(NO_UNDO_TIMER)
    }
    const rec: PendingRec = { overrides: used, id, scope: plan.scope, level, summary: plan.lines, by: actor.email, at: this.now(), deadline: this.now() + this.secs * 1000, state: 'armed', tries: 0, snapshot, fallback: arm.ok && fbNode ? { node: fbNode, token } : null, fallbackWhy: arm.ok ? null : `the on-node undo could not be armed: ${arm.why}` }
    this.pending = rec; this.save()   // recorded before the first write, so a crash leaves a record to undo
    let written = 0
    try {
      let st = before
      // Every write carries Proxmox's digest, carried forward from HyperProx's own previous write (the first from the state that was checked).
      // After each step the file is read back and must say exactly what the step should have made: an edit made in between is refused, not absorbed.
      const chain: DigestChain = { digest: before.pveDigest }
      let now: ScopeState | null = null
      for (const o of plan.ops) {
        await runCalls(this.d.pve, opCalls(o, st), level, chain, () => { written++ })
        st = applyOps(st, [o])
        now = await readState(this.d.pve, level)
        if (now.digest !== st.digest) throw new StateConflict('the file is not what this step should have left')
        chain.digest = now.pveDigest
      }
      rec.appliedDigest = (now ?? await readState(this.d.pve, level)).digest   // what HyperProx left: the undo restores only while the file is still this
    } catch (e) {
      if (isDigestConflict(e)) {
        // Someone else changed the file. Nothing HyperProx made is undone by overwriting their work.
        if (written === 0) {
          this.clear(); this.pending = null; this.save()
          if (rec.fallback) await this.run(rec.fallback.node, disarmScript(rec.fallback.token), 10_000)
          throw new FwRefusal('changed', 'Proxmox refused the change because the firewall file was changed by someone else a moment ago. Nothing was changed. Check the change again.', 409)
        }
        await this.markConflict(rec, `Someone else changed the firewall while HyperProx was applying (${written} step${written === 1 ? '' : 's'} were already made). HyperProx did NOT put the old rules back, so their edit is not erased.`, actor, 'apply')
        throw new FwRefusal('apply_conflict', `Someone else changed the firewall while this was being applied, so it stopped half way. HyperProx did not undo the steps already made, so as not to erase their edit. Look at the rules on this page.`, 409, { pending: this.pendingView() })
      }
      const ok = await this.revert(id, 'failed', actor)
      const perm = permissionRefusal(e)
      if (perm) throw perm
      throw new FwRefusal('apply_failed', ok ? `Proxmox refused a step (${wordsOf(e)}). Everything was put back as it was.` : `Proxmox refused a step (${wordsOf(e)}) and putting it back did not work either. HyperProx keeps trying, and the node's own undo is armed. Watch the banner.`, 502)
    }
    if (rec.fallback) {
      // Without applied.sha the undo on the node would put the old file back over ANY later edit, so a node that cannot write it is not trusted: roll back now.
      const r = await this.run(rec.fallback.node, appliedScript(rec.fallback.token, plan.scope), 10_000)
      if (!r.ok) {
        const ok = await this.revert(id, 'failed', actor)
        throw new FwRefusal('apply_failed', ok ? `The change was made, but the node ${rec.fallback.node} could not record what it looks like (${r.why}). Without that, its own undo could wipe out a later edit, so everything was put back as it was.` : `The change was made, but the node ${rec.fallback.node} could not record what it looks like (${r.why}), and putting it back did not work either. HyperProx keeps trying, and the node's own undo is armed. Watch the banner.`, 502)
      }
    }
    this.arm(rec)
    this.save()
    return rec
  }

  private arm(p: PendingRec): void {
    if (this.timer && this.d.clearTimer) this.d.clearTimer(this.timer)
    const set = this.d.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); (t as any).unref?.(); return t })
    this.timer = set(() => { void this.revert(p.id, 'timeout', null) }, Math.max(0, p.deadline - this.now()))
  }
  private clear(): void { if (this.timer) (this.d.clearTimer ?? ((h: unknown) => clearTimeout(h as any)))(this.timer); this.timer = null }

  // ── keep, undo, revert ──────────────────────────────────────────────────────

  async keep(actor: Actor, id: string): Promise<PendingAnswer> {
    const what = { action: 'keep', change: id }
    try { this.guard(actor) } catch (e: any) { await this.audit(actor, { ...what, result: `refused:${e.code}` }); throw e }
    try { this.limit(actor, 'keep', 20) } catch (e: any) { await this.audit(actor, { ...what, result: `refused:${e.code}` }); throw e }
    try {
      const p = this.pending
      if (!p || p.id !== id) throw new FwRefusal('no_pending', 'There is no change waiting to be kept. It may already have been undone.', 404)
      if (p.state === 'conflict') {   // the person has looked at what is there: close it, nothing is changed
        this.clear()
        this.last = { id: p.id, outcome: 'conflict', at: this.now(), by: actor.email, summary: p.summary, words: `Closed by ${actor.email} at ${hhmm(this.now())}: the rules were left as they were found.` }
        this.pending = null; this.save()
        await this.audit(actor, { ...what, scope: p.scope, changes: p.summary, result: 'conflict_closed' })
        return this.pendingAnswer()
      }
      // Between the checks and the end, the countdown may have run out and the server may have begun the undo: look again after every wait.
      const live = () => this.pending === p && p.state === 'armed' && !this.reverting && this.now() < p.deadline
      const gone = () => new FwRefusal('expired', 'The time ran out and the change is being undone. It cannot be kept now.', 410)
      if (!live()) throw new FwRefusal('expired', 'The time ran out and the change is being undone. It cannot be kept now.', 410)
      try { await this.d.pve.fetchStrict('/version', 'GET', undefined, 8000) } catch (e) { throw new FwRefusal('unreachable', `HyperProx cannot reach Proxmox right now (${wordsOf(e)}), so it will not keep the change: the automatic undo stays.`, 502) }
      if (!live()) throw gone()
      // The node's own undo is the last thing switched off, right after the final look (nothing is awaited in between): if the server's
      // undo began at any earlier wait, the node's stays armed as the second line. While it is being switched off the server's undo holds still.
      if (p.fallback) {
        this.keeping = true
        let r: { ok: boolean; why: string }
        try { r = await this.run(p.fallback.node, disarmScript(p.fallback.token), 15_000) } finally { this.keeping = false }
        if (!r.ok) {
          if (this.pending === p && p.state === 'armed' && this.now() >= p.deadline) void this.revert(p.id, 'timeout', null)   // the countdown ended while it was tried
          throw new FwRefusal('disarm_failed', `The undo that waits on ${p.fallback.node} could not be switched off (${r.why}), so the change is NOT kept: the automatic undo keeps running.`, 502)
        }
      }
      this.clear()
      this.last = { id: p.id, outcome: 'kept', at: this.now(), by: actor.email, summary: p.summary, words: `Kept by ${actor.email} at ${hhmm(this.now())}.` }
      this.pending = null; this.save()
      await this.audit(actor, { ...what, scope: p.scope, changes: p.summary, result: 'kept' })
      return this.pendingAnswer()
    } catch (e: any) { if (e instanceof FwRefusal) await this.audit(actor, { ...what, result: `refused:${e.code}` }); throw e }
  }

  async undo(actor: Actor, id: string): Promise<PendingAnswer> {
    const what = { action: 'undo', change: id }
    try { this.guard(actor) } catch (e: any) { await this.audit(actor, { ...what, result: `refused:${e.code}` }); throw e }
    try { this.limit(actor, 'undo', 20) } catch (e: any) { await this.audit(actor, { ...what, result: `refused:${e.code}` }); throw e }
    try {
      const p = this.pending
      if (!p || p.id !== id) throw new FwRefusal('no_pending', 'There is no change waiting. It may already have been undone or kept.', 404)
      if (p.state === 'conflict') throw new FwRefusal('conflict', `${p.conflict ?? 'The rules changed after this change.'} Nothing will be put back automatically: look at the rules, then press "I have looked" to close this.`, 409, { pending: this.pendingView() })
      if (this.reverting) throw new FwRefusal('busy', 'The change is already being undone.', 409)
      if (this.keeping) throw new FwRefusal('busy', 'The change is being kept right now. Wait a moment.', 409)
      const ok = await this.revert(id, 'undo', actor)
      if (!ok) {
        if (this.pending?.state === 'conflict') throw new FwRefusal('conflict', `${this.pending.conflict} Nothing was put back: look at the rules, then press "I have looked" to close this.`, 409, { pending: this.pendingView() })
        throw new FwRefusal('revert_failed', `The undo did not work (${this.pending?.state === 'revert_failed' ? 'Proxmox refused it' : 'see the log'}). HyperProx keeps trying, and the undo armed on the node still fires.`, 502)
      }
      return this.pendingAnswer()
    } catch (e: any) { if (e instanceof FwRefusal) await this.audit(actor, { ...what, result: `refused:${e.code}` }); throw e }
  }

  /** The file changed after HyperProx's change: the undo is NOT done (it would erase somebody's edit). The change stays on the page, in words, until a person has looked. */
  private async markConflict(p: PendingRec, what: string, actor: Actor | null, reason: string): Promise<void> {
    this.clear()
    p.state = 'conflict'
    p.conflict = `${what} What is there now was left exactly as found. Look at the rules, then press "I have looked" to close this.`
    this.reverting = false
    this.save()
    // The undo on the node leaves a file alone when it is not what HyperProx wrote; switching it off as well makes that certain.
    let off = ''
    if (p.fallback) { const r = await this.run(p.fallback.node, disarmScript(p.fallback.token), 15_000); if (!r.ok) off = ` The undo waiting on ${p.fallback.node} could not be switched off (${r.why}); it leaves the file alone because it changed.` }
    await this.audit(actor, { action: 'revert', change: p.id, reason, scope: p.scope, changes: p.summary, result: 'conflict', words: p.conflict + off })
    const say = (this.d.alert ?? ((e) => publish(e)))
    try {
      await say({ type: 'firewall.conflict', severity: 'warning', title: 'A firewall change was not undone because the rules changed after it', lines: [p.conflict + off, `The change: ${p.summary.slice(0, 3).join('; ')}`], where: 'Firewall page', link: '/firewall', fingerprint: `firewall-conflict:${p.id}` })
    } catch { /* an alert that cannot be sent must not hide the banner */ }
  }

  /** Puts the snapshot back through the API. true when it worked (the pending change is then gone). */
  private async revert(id: string, reason: 'timeout' | 'undo' | 'failed' | 'startup', actor: Actor | null): Promise<boolean> {
    const p = this.pending
    if (!p || p.id !== id || this.reverting || p.state === 'conflict') return false
    if (this.keeping && reason === 'timeout') return false   // a Keep is switching off the node's undo; it starts this itself if it fails
    this.reverting = true
    this.clear()
    p.state = 'reverting'; this.save()
    let wrote = 0
    try {
      const cur = await readState(this.d.pve, p.level)
      if (this.pending !== p) { this.reverting = false; return false }
      // Only while the file is still what HyperProx left. A later edit by someone else (or Proxmox) is never overwritten with the old snapshot.
      // This holds on EVERY attempt: once an undo has written, the file must still be what that undo's last write left (its digest), not just before the first.
      const moved = p.restoreStarted ? p.restoreDigest !== undefined && cur.pveDigest !== p.restoreDigest : reason !== 'failed' && !!p.appliedDigest && cur.digest !== p.appliedDigest
      if (moved) {
        await this.markConflict(p, p.restoreStarted ? 'The firewall file was changed by someone else while HyperProx was putting the old rules back (a first try stopped half way), so going on would erase their edit. HyperProx did NOT finish the undo.' : 'The firewall file was changed by someone else after HyperProx applied its change, so putting the old rules back would erase their edit. HyperProx did NOT undo it.', actor, reason)
        return false
      }
      await runCalls(this.d.pve, restoreCalls(p.level, cur, p.snapshot), p.level, { digest: cur.pveDigest }, d => { wrote++; p.restoreStarted = true; p.restoreDigest = d; this.save() })
      if (this.pending !== p) { this.reverting = false; return false }
      const now = await readState(this.d.pve, p.level)
      if (now.digest !== p.snapshot.digest) throw new Error('the file read back is not the one that was saved')
    } catch (e) {
      if (isDigestConflict(e) && wrote === 0 && !p.restoreStarted && reason !== 'failed' && this.pending === p) {
        await this.markConflict(p, 'Proxmox refused the undo because the firewall file was changed by someone else a moment ago, so putting the old rules back would erase their edit. HyperProx did NOT undo it.', actor, reason)
        return false
      }
      p.tries++; p.state = 'revert_failed'; this.save()
      if (p.fallback) await this.run(p.fallback.node, forceScript(p.fallback.token), 10_000)
      await this.audit(actor, { action: 'revert', change: id, reason, scope: p.scope, result: 'failed', error: wordsOf(e), tries: p.tries })
      this.reverting = false
      if (p.tries < 10) {
        const set = this.d.setTimer ?? ((fn: () => void, ms: number) => { const t = setTimeout(fn, ms); (t as any).unref?.(); return t })
        this.timer = set(() => { void this.revert(id, 'startup', null) }, this.d.retryMs ?? 30_000)
      }
      return false
    }
    let note = ''
    if (p.fallback) { const r = await this.run(p.fallback.node, disarmScript(p.fallback.token), 15_000); if (!r.ok) note = ` The undo waiting on ${p.fallback.node} could not be switched off (${r.why}); it leaves the file alone because it changed.` }
    const outcome = reason === 'undo' ? 'undone' : reason === 'failed' ? 'failed' : 'timed_out'
    this.last = { id, outcome, at: this.now(), by: actor?.email ?? 'HyperProx', summary: p.summary, words: reason === 'undo' ? `Undone by ${actor?.email} at ${hhmm(this.now())}.` : reason === 'failed' ? `A step failed and everything was put back at ${hhmm(this.now())}.` : `Nobody pressed Keep, so it was undone at ${hhmm(this.now())}.${note}` }
    this.pending = null; this.reverting = false; this.save()
    await this.audit(actor, { action: 'revert', change: id, reason, scope: p.scope, changes: p.summary, result: 'reverted' })
    return true
  }

  /** At start-up: a change still waiting is either past its deadline (undo now) or armed again. */
  async resume(): Promise<void> {
    const p = this.pending
    if (!p) return
    p.tries = 0
    if (p.state !== 'armed' || this.now() >= p.deadline) { await this.revert(p.id, 'startup', null); return }
    this.arm(p)
  }
}
