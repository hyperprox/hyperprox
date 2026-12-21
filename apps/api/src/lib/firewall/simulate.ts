// =============================================================================
//  HyperProx — Firewall: the lock-out check
//
//  Before a change is written, and again when it is applied, this works out what the firewall would do to the traffic
//  HyperProx and the cluster depend on, with and without the change. It is pure: it is given the firewall files and the
//  addresses and never reads anything itself.
//
//  Each rule answers a flow yes, no or maybe (an alias it cannot resolve, a source port nobody knows, an interface it
//  cannot tell). Rules are read in order with the answers combined from the last rule upwards:
//     yes  -> the rule's action;  no -> whatever the rules below decide;
//     maybe -> if the rule's action is what the rest decides anyway, that; otherwise "unsure".
//  A flow that worked before and is blocked or unsure after is a problem. A flow that already did not work is only a note.
//  Hard problems (HyperProx's own way into Proxmox, cluster traffic) can never be overridden; soft ones can, by name.
//
//  What this models of Proxmox (the assumptions are listed in the Firewall report): the host firewall runs when the
//  datacenter firewall is on and the node's own is not off; the host's rules, then the datacenter's, then the built-in
//  allowances (the management network to the web page, SSH, consoles and the proxy; cluster traffic), then the policy.
//  Guests have their own rules only; the datacenter rules do not apply to them.
// =============================================================================

import { MACROS, isCidr, isIPv4, type CheckResult, type FlowResult, type Rule, type ScopeState, type VerdictWord } from './model'

export interface NodeInfo {
  node: string
  address: string | null
  online: boolean
  /** The network the node's own address is on, as a CIDR; null when it could not be read. */
  netCidr: string | null
  /** The interface that holds the node's address. */
  iface: string | null
  tailscale: { iface: string; address: string | null } | null
}
export interface GuestInfo { vmid: number; node: string; type: 'lxc' | 'qemu'; nicFirewall: boolean; address: string | null; state: ScopeState }
export interface World {
  cluster: ScopeState
  hosts: Record<string, ScopeState>
  nodes: NodeInfo[]
  guests: Record<number, GuestInfo>
  self: string | null
  admin: string | null
  ceph: boolean
  hpxGuest: number | null
  webPort: number
  /** The hop the request came through (a reverse proxy) and the port HyperProx really listens on: what its guest's firewall sees. */
  proxy?: { address: string; port: number }
}

type Tri = 'yes' | 'no' | 'maybe'
type V = { v: VerdictWord; because: string }
interface Item { m: Tri; allow: boolean; because: string }
interface Flow { src: string | null; dst: string | null; proto: string; port: number; iface?: string }

// ── addresses ────────────────────────────────────────────────────────────────

const ip4 = (s: string): number => s.split('.').reduce((a, n) => a * 256 + Number(n), 0)
function inCidr(ip: string, cidr: string): boolean {
  const [a, bits] = cidr.split('/')
  const n = bits === undefined ? 32 : Number(bits)
  if (n === 0) return true
  const mask = n >= 32 ? 0xffffffff : (0xffffffff << (32 - n)) >>> 0
  return ((ip4(ip) & mask) >>> 0) === ((ip4(a) & mask) >>> 0)
}
export function netOf(address: string, bits: number): string {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  const n = (ip4(address) & mask) >>> 0
  return `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}/${bits}`
}
const and3 = (...xs: Tri[]): Tri => (xs.includes('no') ? 'no' : xs.includes('maybe') ? 'maybe' : 'yes')
const or3 = (xs: Tri[]): Tri => (xs.includes('yes') ? 'yes' : xs.includes('maybe') ? 'maybe' : 'no')

interface Scope { aliases: ReadonlyArray<{ name: string; cidr: string }>; ipsets: ReadonlyArray<{ name: string; entries: ReadonlyArray<{ cidr: string; nomatch?: boolean }> }> }
interface Ctx { own: Scope; dc: Scope; localNet: string | null; groups: ReadonlyArray<{ group: string; rules: Rule[] }> }

function valueMatch(spec: string, ip: string, ctx: Ctx, depth = 0): Tri {
  const s = spec.trim()
  if (!s) return 'no'
  if (isCidr(s)) return isIPv4(s.split('/')[0]) ? (inCidr(ip, s) ? 'yes' : 'no') : 'no'
  const range = /^(\d{1,3}(?:\.\d{1,3}){3})-(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s)
  if (range) return ip4(ip) >= ip4(range[1]) && ip4(ip) <= ip4(range[2]) ? 'yes' : 'no'
  if (depth > 3) return 'maybe'
  const m = /^(?:(dc|guest)\/)?([A-Za-z][A-Za-z0-9_-]*)$/.exec(s)
  if (!m) return 'maybe'
  const pool = m[1] === 'dc' ? [ctx.dc] : m[1] === 'guest' ? [ctx.own] : [ctx.own, ctx.dc]
  for (const sc of pool) { const a = sc.aliases.find(x => x.name === m[2]); if (a) return valueMatch(a.cidr, ip, ctx, depth + 1) }
  if (m[2] === 'local_network') return ctx.localNet ? (inCidr(ip, ctx.localNet) ? 'yes' : 'no') : 'maybe'
  return 'maybe'
}
function setMatch(name: string, scoped: 'dc' | 'guest' | null, ip: string, ctx: Ctx): Tri {
  const pool = scoped === 'dc' ? [ctx.dc] : scoped === 'guest' ? [ctx.own] : [ctx.own, ctx.dc]
  for (const sc of pool) {
    const set = sc.ipsets.find(x => x.name === name)
    if (!set) continue
    if (set.entries.some(e => e.nomatch && valueMatch(e.cidr, ip, ctx) === 'yes')) return 'no'
    return or3(set.entries.filter(e => !e.nomatch).map(e => valueMatch(e.cidr, ip, ctx)))
  }
  return name === 'management' ? 'no' : 'maybe'
}
function addrMatch(spec: string | undefined, ip: string | null, ctx: Ctx): Tri {
  if (!spec) return 'yes'
  if (!ip || !isIPv4(ip)) return 'maybe'
  return or3(spec.split(',').map(p => {
    const t = p.trim()
    if (t.startsWith('+')) { const m = /^\+(?:(dc|guest)\/)?([A-Za-z][A-Za-z0-9_-]*)$/.exec(t); return m ? setMatch(m[2], (m[1] as 'dc' | 'guest' | undefined) ?? null, ip, ctx) : 'maybe' }
    return valueMatch(t, ip, ctx)
  }))
}

const PORT_NAMES: Record<string, number> = { ssh: 22, http: 80, https: 443, domain: 53, smtp: 25, ntp: 123, telnet: 23, ftp: 21, pop3: 110, imap: 143, imaps: 993, mysql: 3306, postgresql: 5432, ldap: 389, ldaps: 636 }
function portMatch(spec: string | undefined, port: number): Tri {
  if (!spec) return 'yes'
  return or3(spec.split(',').map(p => {
    const t = p.trim()
    if (/^\d+$/.test(t)) return Number(t) === port ? 'yes' : 'no'
    const r = /^(\d+)[:-](\d+)$/.exec(t)
    if (r) return port >= Number(r[1]) && port <= Number(r[2]) ? 'yes' : 'no'
    const n = PORT_NAMES[t.toLowerCase()]
    return n === undefined ? 'maybe' : n === port ? 'yes' : 'no'
  }))
}
const PROTO_NUM: Record<string, string> = { '6': 'tcp', '17': 'udp', '1': 'icmp' }
function protoMatch(spec: string | undefined, proto: string): Tri {
  if (!spec) return 'yes'
  const s = PROTO_NUM[spec] ?? spec.toLowerCase()
  if (s === proto) return 'yes'
  return ['tcp', 'udp', 'icmp', 'icmpv6', 'ipv6-icmp', 'sctp', 'udplite', 'dccp', 'gre', 'esp', 'ah'].includes(s) ? 'no' : 'maybe'
}
function macroMatch(name: string | undefined, f: Flow): Tri {
  if (!name) return 'yes'
  const m = MACROS[name]
  if (!m) return 'maybe'
  return or3(m.parts.map(p => and3(protoMatch(p.proto, f.proto), p.dport ? portMatch(p.dport, f.port) : 'yes', p.sport ? 'maybe' : 'yes')))
}
function ruleMatch(r: Rule, f: Flow, ctx: Ctx): Tri {
  const ifc: Tri = !r.iface ? 'yes' : f.iface ? (r.iface === f.iface ? 'yes' : 'no') : 'maybe'
  if (r.type === 'group') return ifc
  return and3(
    addrMatch(r.source, f.src, ctx), addrMatch(r.dest, f.dst, ctx),
    protoMatch(r.proto, f.proto), r.proto && !['tcp', 'udp', 'sctp', 'udplite', 'dccp', '6', '17'].includes(r.proto) && r.dport ? 'no' : portMatch(r.dport, f.port),
    r.sport ? 'maybe' : 'yes', macroMatch(r.macro, f), ifc,
  )
}

// ── rule lists to items ──────────────────────────────────────────────────────

const act = (a: string) => a === 'ACCEPT'
function itemsOf(rules: Rule[], dir: 'in' | 'out', f: Flow, ctx: Ctx, label: string, words: (r: Rule) => string): Item[] {
  const out: Item[] = []
  for (const r of rules) {
    if (r.enable === 0) continue
    if (r.type === 'group') {
      const g = ctx.groups.find(x => x.group === r.action)
      if (!g) continue
      const outer = ruleMatch(r, f, ctx)
      for (const x of g.rules) {
        if (x.enable === 0 || x.type !== dir) continue
        out.push({ m: and3(outer, ruleMatch(x, f, ctx)), allow: act(x.action), because: `${label} rule ${r.pos + 1}, security group ${r.action}: ${words(x)}` })
      }
      continue
    }
    if (r.type !== dir) continue
    out.push({ m: ruleMatch(r, f, ctx), allow: act(r.action), because: `${label} rule ${r.pos + 1}: ${words(r)}` })
  }
  return out
}

function decide(items: Item[], policy: { allow: boolean; because: string }): V {
  let res: V = { v: policy.allow ? 'allow' : 'block', because: policy.because }
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i], a: VerdictWord = it.allow ? 'allow' : 'block'
    if (it.m === 'yes') res = { v: a, because: it.because }
    else if (it.m === 'maybe' && res.v !== a) res = { v: 'unsure', because: `${it.because} (it may or may not apply to this traffic)` }
  }
  return res
}

// ── the firewalls ────────────────────────────────────────────────────────────

const clusterOn = (w: World) => Number(w.cluster.options.enable ?? 0) === 1
const hostOn = (w: World, node: string) => clusterOn(w) && Number(w.hosts[node]?.options.enable ?? 1) !== 0
const wordsFor = (r: Rule, ctxKind: string): string => {
  const verb = r.action === 'ACCEPT' ? 'allow' : r.action === 'DROP' ? 'block' : r.action === 'REJECT' ? 'refuse' : r.action
  const what = r.macro ? `${r.macro} macro` : `${r.proto ? r.proto.toUpperCase() : 'any'}${r.dport ? ` ${r.dport}` : ''}`
  return `${verb} ${what}${r.source ? ` from ${r.source}` : ''}${r.dest ? ` to ${r.dest}` : ''}${ctxKind ? '' : ''}`
}
const POLICY_WORD: Record<string, string> = { ACCEPT: 'allow', DROP: 'block', REJECT: 'refuse' }

function localNetOf(w: World, node: NodeInfo | undefined): string | null {
  const a = w.cluster.aliases.find(x => x.name === 'local_network')
  return a ? a.cidr : node?.netCidr ?? null
}
const mgmtPorts = (f: Flow) => f.proto === 'tcp' ? or3([portMatch('22', f.port), portMatch('3128', f.port), portMatch('5900:5999', f.port), portMatch('8006', f.port)]) : 'no'

function nodeCtx(w: World, node: NodeInfo | undefined): Ctx {
  return { own: { aliases: [], ipsets: [] }, dc: { aliases: w.cluster.aliases, ipsets: w.cluster.ipsets }, localNet: localNetOf(w, node), groups: w.cluster.groups }
}

/** What the host firewall of `node` does to traffic coming in (`in`) or going out (`out`). */
export function hostVerdict(w: World, node: string, dir: 'in' | 'out', f: Flow): V {
  if (!hostOn(w, node)) return { v: 'allow', because: clusterOn(w) ? `the firewall of ${node} is switched off` : 'the datacenter firewall is off' }
  const info = w.nodes.find(n => n.node === node)
  const ctx = nodeCtx(w, info)
  const host = w.hosts[node]
  const items: Item[] = [
    ...itemsOf(host?.rules ?? [], dir, f, ctx, `${node}'s own`, r => wordsFor(r, 'host')),
    ...itemsOf(w.cluster.rules, dir, f, ctx, 'datacenter', r => wordsFor(r, 'dc')),
  ]
  const addrs = new Set(w.nodes.map(n => n.address).filter((x): x is string => !!x))
  const corosync: Item = { m: f.proto === 'udp' && portMatch('5405:5412', f.port) === 'yes' && !!f.src && !!f.dst && addrs.has(f.src) && addrs.has(f.dst) ? 'yes' : 'no', allow: true, because: 'built in: Proxmox always allows cluster traffic between the nodes' }
  if (dir === 'in') {
    const mgmt = w.cluster.ipsets.find(s => s.name === 'management' && s.entries.some(e => !e.nomatch))
    const from: Tri = mgmt ? setMatch('management', 'dc', f.src ?? '', { ...ctx }) : !f.src ? 'maybe' : !ctx.localNet ? 'maybe' : valueMatch(ctx.localNet, f.src, ctx)
    const fromTri: Tri = !f.src ? 'maybe' : from
    items.push({ m: and3(fromTri, mgmtPorts(f)), allow: true, because: mgmt ? 'built in: Proxmox always lets the "management" IP set reach the web page (8006), SSH, the console ports and the proxy' : 'built in: Proxmox always lets the local network reach the web page (8006), SSH, the console ports and the proxy' })
  }
  items.push(corosync)
  const key = dir === 'in' ? 'policy_in' : 'policy_out'
  const pol = String(w.cluster.options[key] ?? (dir === 'in' ? 'DROP' : 'ACCEPT'))
  return decide(items, { allow: pol === 'ACCEPT', because: `the datacenter's default is to ${POLICY_WORD[pol] ?? pol} ${dir === 'in' ? 'incoming' : 'outgoing'} traffic` })
}

/** What a guest's own firewall does. Datacenter rules never apply to a guest. */
export function guestVerdict(w: World, vmid: number, dir: 'in' | 'out', f: Flow): V {
  const g = w.guests[vmid]
  if (!g) return { v: 'unsure', because: `guest ${vmid} could not be read` }
  if (!(clusterOn(w) && Number(g.state.options.enable ?? 0) === 1 && g.nicFirewall)) {
    const why = !clusterOn(w) ? 'the datacenter firewall is off' : Number(g.state.options.enable ?? 0) !== 1 ? `guest ${vmid}'s firewall is off` : `guest ${vmid}'s network card has its firewall box unticked`
    return { v: 'allow', because: why }
  }
  const ctx: Ctx = { own: { aliases: g.state.aliases, ipsets: g.state.ipsets }, dc: { aliases: w.cluster.aliases, ipsets: w.cluster.ipsets }, localNet: localNetOf(w, w.nodes.find(n => n.node === g.node)), groups: w.cluster.groups }
  const items = itemsOf(g.state.rules, dir, f, ctx, `guest ${vmid}'s`, r => wordsFor(r, 'guest'))
  const pol = String(g.state.options[dir === 'in' ? 'policy_in' : 'policy_out'] ?? (dir === 'in' ? 'DROP' : 'ACCEPT'))
  return decide(items, { allow: pol === 'ACCEPT', because: `guest ${vmid}'s default is to ${POLICY_WORD[pol] ?? pol} ${dir === 'in' ? 'incoming' : 'outgoing'} traffic` })
}

// ── the flows ────────────────────────────────────────────────────────────────

const rank: Record<VerdictWord, number> = { allow: 0, unsure: 1, block: 2 }
const worst = (vs: V[]): V => vs.reduce((a, b) => (rank[b.v] > rank[a.v] ? b : a), vs[0] ?? { v: 'allow', because: 'nothing to check' })

/** One answer for one pair (or one node, or one port) of a flow. The key names the pair, so before and after are compared pair by pair, never in aggregate. */
type Pair = V & { key: string }
interface FlowDef { id: string; words: string; hard: boolean; run: (w: World) => Pair[] }

function flowDefs(w: World): FlowDef[] {
  const defs: FlowDef[] = []
  const nodes = w.nodes.filter(n => n.address)
  const toEvery = (src: string | null, proto: string, port: number): ((x: World) => Pair[]) => x => nodes.map(n => {
    const v = hostVerdict(x, n.node, 'in', { src, dst: n.address, proto, port, ...(n.iface ? { iface: n.iface } : {}) })
    return { ...v, key: n.node, because: `on ${n.node}: ${v.because}` }
  })
  defs.push({ id: 'hyperprox-web', hard: true, words: `HyperProx${w.self ? ` (${w.self})` : ''} reaching Proxmox on port 8006 of every node. HyperProx manages the cluster through it.`, run: toEvery(w.self, 'tcp', 8006) })
  defs.push({ id: 'hyperprox-ssh', hard: true, words: `HyperProx${w.self ? ` (${w.self})` : ''} reaching SSH (port 22) on every node. HyperProx runs its on-node undo and checks through it, so this cannot be overridden.`, run: toEvery(w.self, 'tcp', 22) })
  if (w.admin) {
    defs.push({ id: 'admin-web', hard: false, words: `Your browser (${w.admin}) reaching the Proxmox web page (port 8006) on every node.`, run: toEvery(w.admin, 'tcp', 8006) })
    defs.push({ id: 'admin-ssh', hard: false, words: `Your computer (${w.admin}) reaching SSH (port 22) on every node.`, run: toEvery(w.admin, 'tcp', 22) })
  }
  if (nodes.length > 1) {
    // Every ordered pair of nodes, one by one: traffic leaves the source node (OUT on it) and arrives at the target (IN on it).
    const pairs = <T,>(each: (a: NodeInfo, b: NodeInfo) => T[]): T[] => nodes.flatMap(a => nodes.filter(b => b.node !== a.node).flatMap(b => each(a, b)))
    defs.push({
      id: 'cluster-traffic', hard: true,
      words: 'The nodes talking to each other (cluster traffic, UDP 5405 to 5412). If this stops, the nodes lose each other, and with high availability on they are fenced (restarted) within about a minute, before an automatic undo could run. The undo also needs the cluster in agreement to save anything.',
      run: x => pairs((a, b) => [5405, 5406, 5407, 5408, 5409, 5410, 5411, 5412].map((port): Pair => {
        const f: Flow = { src: a.address, dst: b.address, proto: 'udp', port }
        const v = worst([hostVerdict(x, a.node, 'out', f), hostVerdict(x, b.node, 'in', { ...f, ...(b.iface ? { iface: b.iface } : {}) })])
        return { ...v, key: `${a.node}>${b.node}:${port}`, because: `${a.node} to ${b.node} port ${port}: ${v.because}` }
      })),
    })
    if (w.ceph) {
      defs.push({
        id: 'ceph', hard: false,
        words: 'Ceph storage traffic between the nodes (ports 3300, 6789 and 6800 to 7300). Blocking it makes storage slow or unavailable.',
        run: x => pairs((a, b) => [3300, 6789, 6800, 7300].map((port): Pair => {
          const f: Flow = { src: a.address, dst: b.address, proto: 'tcp', port }
          const v = worst([hostVerdict(x, a.node, 'out', f), hostVerdict(x, b.node, 'in', { ...f, ...(b.iface ? { iface: b.iface } : {}) })])
          return { ...v, key: `${a.node}>${b.node}:${port}`, because: `${a.node} to ${b.node} port ${port}: ${v.because}` }
        })),
      })
    }
  }
  const ts = nodes.filter(n => n.tailscale)
  if (ts.length) {
    defs.push({
      id: 'tailscale', hard: false,
      words: `Tailscale on ${ts.map(n => n.node).join(', ')}: the connection port (UDP 41641) from the internet, and the web page and SSH from the Tailscale network.`,
      run: x => ts.flatMap(n => {
        const base = { dst: n.address, ...(n.iface ? { iface: n.iface } : {}) }
        const t = n.tailscale!
        return [
          { key: `${n.node}:41641`, ...hostVerdict(x, n.node, 'in', { ...base, src: '198.51.100.7', proto: 'udp', port: 41641 }) },
          ...[8006, 22].map(port => ({ key: `${n.node}:${port}`, ...hostVerdict(x, n.node, 'in', { src: '100.64.0.1', dst: t.address ?? n.address, proto: 'tcp', port, iface: t.iface }) })),
        ].map(v => ({ ...v, because: `on ${n.node}: ${v.because}` }))
      }),
    })
  }
  if (w.hpxGuest !== null && w.guests[w.hpxGuest]) {
    const id = w.hpxGuest
    defs.push({
      id: 'hyperprox-guest-out', hard: true,
      words: `HyperProx's own guest (${id}) reaching Proxmox on port 8006 of every node. Its own firewall decides this.`,
      run: x => nodes.map(n => { const v = guestVerdict(x, id, 'out', { src: w.self, dst: n.address, proto: 'tcp', port: 8006 }); return { ...v, key: n.node, because: `to ${n.node}: ${v.because}` } }),
    })
    if (w.admin) defs.push({
      id: 'hyperprox-guest-web', hard: false,
      words: `Your browser (${w.admin}) reaching HyperProx itself (port ${w.webPort}). Its own guest's firewall decides this.`,
      run: x => [{ key: 'web', ...guestVerdict(x, id, 'in', { src: w.admin, dst: w.self, proto: 'tcp', port: w.webPort }) }],
    })
    // Behind a reverse proxy the browser's packets never reach the guest: the proxy's do, on the port HyperProx listens on.
    const p = w.proxy
    if (p) defs.push({
      id: 'hyperprox-guest-proxy', hard: false,
      words: `The proxy your browser comes through (${p.address}) reaching HyperProx itself (port ${p.port}). Its own guest's firewall decides this.`,
      run: x => [{ key: 'proxy', ...guestVerdict(x, id, 'in', { src: p.address, dst: w.self, proto: 'tcp', port: p.port }) }],
    })
  }
  return defs
}

/**
 * Is this pair a problem? A pair that worked and no longer surely does is one. For a hard flow (cluster traffic, SSH between
 * the nodes, HyperProx's own way into Proxmox) a pair that was only "unsure" and is now surely blocked is one too: a change must
 * never be what turns a maybe into a certain cut.
 */
const violates = (hard: boolean, b: VerdictWord, a: VerdictWord): boolean => (b === 'allow' && a !== 'allow') || (hard && b === 'unsure' && a === 'block')

/** Runs the flows against the files before and after a change and says what the change breaks. Pair by pair: one cut node is a problem even when the others are fine. */
export function simulate(before: World, after: World): CheckResult {
  const flows: FlowResult[] = []
  const bad = new Set<string>()
  const notes: string[] = []
  if (!before.self) notes.push("HyperProx could not work out its own address, so the checks for its own access are weaker: any rule that names an address counts as unsure.")
  for (const d of flowDefs(after)) {
    const bs = new Map(d.run(before).map(e => [e.key, e] as const))
    const as = d.run(after).map(a => ({ a, b: bs.get(a.key) ?? { ...a, v: 'allow' as VerdictWord } }))
    const offending = as.filter(({ a, b }) => violates(d.hard, b.v, a.v))
    // What is shown is the worst offending pair, else the worst pair after.
    const pick = offending.length ? offending.reduce((x, y) => (rank[y.a.v] > rank[x.a.v] ? y : x)) : as.reduce((x, y) => (rank[y.a.v] > rank[x.a.v] ? y : x), as[0])
    if (!pick) continue
    flows.push({ id: d.id, words: d.words, hard: d.hard, before: pick.b.v, after: pick.a.v, because: pick.a.because })
    if (offending.length) bad.add(d.id)
    else if (pick.b.v !== 'allow' && pick.a.v !== 'allow') notes.push(`${d.words.split(/\.\s/)[0].replace(/\.$/, '')} is already ${pick.b.v === 'block' ? 'blocked' : 'uncertain'} before this change (${pick.b.because}), so it is not counted against it.`)
  }
  const problems = flows.filter(f => bad.has(f.id))
  return { ok: problems.length === 0, hard: problems.filter(f => f.hard), soft: problems.filter(f => !f.hard), notes, flows }
}

/** The world with one file replaced by its state after a change. */
export function worldWith(w: World, state: ScopeState): World {
  const next: World = { ...w, hosts: { ...w.hosts }, guests: { ...w.guests } }
  if (state.scope === 'cluster') next.cluster = state
  else if (state.scope.startsWith('node:')) next.hosts[state.scope.slice(5)] = state
  else { const id = Number(state.scope.slice(6)); if (next.guests[id]) next.guests[id] = { ...next.guests[id], state } }
  return next
}
