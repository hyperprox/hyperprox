// =============================================================================
//  HyperProx — Firewall: the pure model (types, checks, the change language, plain-English words)
//
//  Nothing here reads a cluster. A change is 1 to 20 "ops" that all touch ONE firewall file (the datacenter's cluster.fw,
//  one node's host.fw, or one guest's <vmid>.fw). applyOps() works out the file after the ops the way Proxmox does, so a
//  change can be checked (simulate.ts) and described before anything is written. Every value is checked strictly: a name,
//  an address and a port are never passed to Proxmox unless they match the patterns below.
// =============================================================================

export class FwRefusal extends Error {
  constructor(public code: string, message: string, public status = 422, public extra: Record<string, unknown> = {}) { super(message); this.name = 'FwRefusal' }
}
const bad = (msg: string, code = 'bad_input'): never => { throw new FwRefusal(code, msg) }

// ── levels and scopes ────────────────────────────────────────────────────────

export type Level =
  | { kind: 'cluster' }
  | { kind: 'node'; node: string }
  | { kind: 'guest'; node: string; vmid: number; type: 'lxc' | 'qemu' }
  | { kind: 'group'; group: string }

/** The file a level lives in: the datacenter and its security groups share cluster.fw. */
export type Scope = 'cluster' | `node:${string}` | `guest:${number}`

export const NODE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/
export const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{1,31}$/
export const GROUP_RE = /^[A-Za-z][A-Za-z0-9_-]{1,17}$/

export function scopeOf(l: Level): Scope {
  return l.kind === 'cluster' || l.kind === 'group' ? 'cluster' : l.kind === 'node' ? `node:${l.node}` : `guest:${l.vmid}`
}

/** The Proxmox API prefix of a level's firewall (rules, aliases and the rest hang off it). */
export function basePath(l: Level): string {
  const seg = encodeURIComponent
  switch (l.kind) {
    case 'cluster': return '/cluster/firewall'
    case 'group': return `/cluster/firewall/groups/${seg(l.group)}`
    case 'node': return `/nodes/${seg(l.node)}/firewall`
    case 'guest': return `/nodes/${seg(l.node)}/${l.type}/${l.vmid}/firewall`
  }
}
/** The scope's own level (what its options and aliases belong to). */
export function scopeLevel(l: Level): Level { return l.kind === 'group' ? { kind: 'cluster' } : l }

export function cleanLevel(v: any): Level {
  if (!v || typeof v !== 'object') return bad('A change needs a level: the datacenter, a node, a guest or a security group.')
  switch (v.kind) {
    case 'cluster': return { kind: 'cluster' }
    case 'node': if (typeof v.node === 'string' && NODE_RE.test(v.node)) return { kind: 'node', node: v.node }; return bad('That is not a node name.')
    case 'guest': {
      const id = Number(v.vmid)
      if (!(typeof v.node === 'string' && NODE_RE.test(v.node))) return bad('That is not a node name.')
      if (!Number.isInteger(id) || id < 100 || id > 999999999) return bad('That is not a guest number.')
      if (v.type !== 'lxc' && v.type !== 'qemu') return bad('A guest is a container (lxc) or a virtual machine (qemu).')
      return { kind: 'guest', node: v.node, vmid: id, type: v.type }
    }
    case 'group': if (typeof v.group === 'string' && GROUP_RE.test(v.group)) return { kind: 'group', group: v.group }; return bad('A security group name starts with a letter and has up to 18 letters, numbers, - or _.')
  }
  return bad('That level is not one of datacenter, node, guest or group.')
}

// ── rules ────────────────────────────────────────────────────────────────────

export type RuleType = 'in' | 'out' | 'group' | 'forward'
export interface Rule {
  pos: number
  type: RuleType
  action: string
  enable: 0 | 1
  source?: string; dest?: string; proto?: string; dport?: string; sport?: string; macro?: string; iface?: string
  log?: string; comment?: string; 'icmp-type'?: string
}
export type RuleInput = Omit<Rule, 'pos'> & { pos?: number }

const ACTIONS = ['ACCEPT', 'DROP', 'REJECT']
export const LOG_LEVELS = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug', 'nolog']
const POLICIES = ['ACCEPT', 'DROP', 'REJECT']
const ADDR_RE = /^[A-Za-z0-9.:/,_+!-]{1,512}$/
const PORT_RE = /^[A-Za-z0-9:,-]{1,256}$/
const PROTO_RE = /^[a-z0-9-]{1,20}$/
const IFACE_RE = /^[A-Za-z0-9._-]{1,20}$/
const MACRO_RE = /^[A-Za-z][A-Za-z0-9_-]{0,30}$/
const ICMP_RE = /^[A-Za-z0-9-]{1,40}$/
const CTRL = /[\u0000-\u001f\u007f]/

export function isIPv4(s: string): boolean { return /^(\d{1,3})(\.\d{1,3}){3}$/.test(s) && s.split('.').every(n => Number(n) <= 255) }
export function isIPv6(s: string): boolean { return /^[0-9A-Fa-f:]{2,39}$/.test(s) && s.includes(':') && (s.match(/::/g) ?? []).length <= 1 && s.split(':').length <= 8 && s.split(':').every(p => p.length <= 4) }
/** An IPv4 or IPv6 address with an optional /bits (aliases and IP set entries). */
export function isCidr(s: string): boolean {
  const [a, bits, ...rest] = s.split('/')
  if (rest.length) return false
  if (bits !== undefined && !(/^\d{1,3}$/.test(bits))) return false
  if (isIPv4(a)) return bits === undefined || Number(bits) <= 32
  if (isIPv6(a)) return bits === undefined || Number(bits) <= 128
  return false
}
const cleanComment = (v: unknown): string | undefined => {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string' || v.length > 256 || CTRL.test(v)) return bad('A comment is up to 256 characters with no control characters.')
  return v
}

export interface RuleCtx { groups: ReadonlySet<string>; level: Level }

/** Checks a rule from the page and returns only the fields Proxmox takes, in a fixed shape. */
export function cleanRule(v: any, ctx: RuleCtx): RuleInput {
  if (!v || typeof v !== 'object') return bad('A rule is missing.')
  const type = v.type
  if (type !== 'in' && type !== 'out' && type !== 'group' && type !== 'forward') return bad('A rule is for traffic coming in, going out, or a security group.')
  if (type === 'group' && ctx.level.kind === 'group') return bad('A security group cannot use another security group.')
  if (type === 'forward' && ctx.level.kind !== 'node') return bad('Forward rules belong to a node.')
  const out: any = { type, enable: v.enable === 0 || v.enable === false || v.enable === '0' ? 0 : 1 }
  if (type === 'group') {
    if (typeof v.action !== 'string' || !GROUP_RE.test(v.action)) return bad('Name the security group to apply.')
    if (!ctx.groups.has(v.action)) return bad(`There is no security group called ${v.action}.`)
    out.action = v.action
  } else {
    if (!ACTIONS.includes(v.action)) return bad('A rule allows (ACCEPT), blocks (DROP) or refuses (REJECT).')
    out.action = v.action
  }
  const addr = (k: 'source' | 'dest') => {
    const s = v[k]; if (s === undefined || s === null || s === '') return
    if (typeof s !== 'string' || !ADDR_RE.test(s) || s.split(',').some(x => !x)) bad(`The ${k === 'source' ? 'from' : 'to'} address is not one HyperProx can check. Use an address, a range, an alias or an IP set, separated by commas.`)
    out[k] = s
  }
  const str = (k: string, re: RegExp, what: string) => {
    const s = v[k]; if (s === undefined || s === null || s === '') return
    if (typeof s !== 'string' || !re.test(s)) bad(`The ${what} is not valid.`)
    out[k] = s
  }
  if (type === 'group') { str('iface', IFACE_RE, 'interface') }
  else {
    addr('source'); addr('dest')
    str('proto', PROTO_RE, 'protocol'); str('dport', PORT_RE, 'destination port'); str('sport', PORT_RE, 'source port')
    str('macro', MACRO_RE, 'macro'); str('iface', IFACE_RE, 'interface'); str('icmp-type', ICMP_RE, 'ICMP type')
    if ((out.dport || out.sport) && !out.proto && !out.macro) bad('A port needs a protocol (TCP or UDP) unless a macro supplies it.')
    if ((out.dport || out.sport) && out.proto && !['tcp', 'udp', 'udplite', 'dccp', 'sctp', '6', '17'].includes(out.proto)) bad('Only TCP, UDP and similar protocols have ports.')
    if (v.log !== undefined && v.log !== null && v.log !== '') { if (!LOG_LEVELS.includes(v.log)) bad('That is not a log level.'); out.log = v.log }
  }
  const c = cleanComment(v.comment); if (c) out.comment = c
  const pos = v.pos === undefined || v.pos === null ? undefined : Number(v.pos)
  if (pos !== undefined) { if (!Number.isInteger(pos) || pos < 0 || pos > 10000) bad('That is not a position in the list.'); out.pos = pos }
  return out
}

const RULE_KEYS: Array<keyof Rule> = ['source', 'dest', 'proto', 'dport', 'sport', 'macro', 'iface', 'log', 'comment', 'icmp-type']
/** What Proxmox sent for a rule, in the shape this model uses. */
export function normRule(r: any, i: number): Rule {
  const out: any = { pos: Number.isInteger(Number(r?.pos)) ? Number(r.pos) : i, type: r?.type === 'out' || r?.type === 'group' || r?.type === 'forward' ? r.type : 'in', action: String(r?.action ?? ''), enable: Number(r?.enable ?? 1) === 0 ? 0 : 1 }
  for (const k of RULE_KEYS) if (r?.[k] !== undefined && r[k] !== null && String(r[k]) !== '') out[k] = String(r[k])
  return out as Rule
}
const stripPos = (r: Rule | RuleInput): Omit<Rule, 'pos'> => { const { pos: _p, ...rest } = r as any; return rest }
export const ruleEq = (a: Rule, b: Rule): boolean => JSON.stringify(canon(stripPos(a))) === JSON.stringify(canon(stripPos(b)))
const canon = (o: any): any => (o && typeof o === 'object' && !Array.isArray(o) ? Object.fromEntries(Object.keys(o).sort().map(k => [k, canon(o[k])])) : o)

// ── options ──────────────────────────────────────────────────────────────────

type OptKind = 'bool' | 'policy' | 'log'
export const EDITABLE: Record<'cluster' | 'node' | 'guest', Record<string, OptKind>> = {
  cluster: { enable: 'bool', policy_in: 'policy', policy_out: 'policy', policy_forward: 'policy' },
  node: { enable: 'bool', log_level_in: 'log', log_level_out: 'log', nosmurfs: 'bool', tcpflags: 'bool' },
  guest: { enable: 'bool', policy_in: 'policy', policy_out: 'policy', log_level_in: 'log', log_level_out: 'log', dhcp: 'bool', ipfilter: 'bool', macfilter: 'bool', ndp: 'bool', radv: 'bool' },
}
export type Options = Record<string, string | number>
const optKinds = (l: Level) => EDITABLE[l.kind === 'group' ? 'cluster' : l.kind]

export function cleanOptionValue(l: Level, k: string, v: unknown): string | number {
  const kind = optKinds(l)[k]
  if (!kind) return bad(`${k} is not a setting HyperProx changes here.`)
  if (kind === 'bool') { if (v === 1 || v === true || v === '1') return 1; if (v === 0 || v === false || v === '0') return 0; return bad(`${k} is on (1) or off (0).`) }
  if (kind === 'policy') { if (typeof v === 'string' && POLICIES.includes(v)) return v; return bad(`${k} is ACCEPT, DROP or REJECT.`) }
  if (typeof v === 'string' && LOG_LEVELS.includes(v)) return v
  return bad(`${k} is one of ${LOG_LEVELS.join(', ')}.`)
}
/** Proxmox's options, cut to the ones HyperProx edits and normalised (on/off as 1/0). */
export function normOptions(l: Level, raw: any): Options {
  const out: Options = {}
  for (const [k, kind] of Object.entries(optKinds(l))) {
    if (raw?.[k] === undefined || raw[k] === null || raw[k] === '') continue
    out[k] = kind === 'bool' ? (Number(raw[k]) === 0 ? 0 : 1) : String(raw[k])
  }
  return out
}

// ── the state of one file ────────────────────────────────────────────────────

export interface Alias { name: string; cidr: string; comment?: string }
export interface IpEntry { cidr: string; nomatch?: boolean; comment?: string }
export interface IpSet { name: string; comment?: string; entries: IpEntry[] }
export interface Group { group: string; comment?: string; rules: Rule[] }
export interface ScopeState {
  scope: Scope
  options: Options
  rules: Rule[]
  aliases: Alias[]
  ipsets: IpSet[]
  /** Datacenter scope only. */
  groups: Group[]
  digest: string
  /** Proxmox's own digest of the file as it was read (sent back with every write so Proxmox refuses it if someone else changed the file). Not part of `digest`. */
  pveDigest?: string
}

export function digestOf(s: Omit<ScopeState, 'digest'>): string {
  const c = (rs: Rule[]) => rs.map(r => canon(stripPos(r)))
  const by = <T,>(xs: T[], k: (x: T) => string) => [...xs].sort((a, b) => (k(a) < k(b) ? -1 : k(a) > k(b) ? 1 : 0))
  const body = canon({
    options: s.options, rules: c(s.rules), aliases: by(s.aliases, a => a.name),
    ipsets: by(s.ipsets, i => i.name).map(i => ({ ...i, entries: by(i.entries, e => e.cidr).map(e => ({ ...e })) })),
    groups: by(s.groups, g => g.group).map(g => ({ group: g.group, comment: g.comment, rules: c(g.rules) })),
  })
  // FNV-1a twice with different seeds: a change detector, not a security hash (the apply re-reads and re-checks anyway).
  let h1 = 0x811c9dc5, h2 = 0x01000193
  const t = JSON.stringify(body)
  for (let i = 0; i < t.length; i++) { h1 = Math.imul(h1 ^ t.charCodeAt(i), 0x01000193) >>> 0; h2 = Math.imul(h2 + t.charCodeAt(i), 0x85ebca6b) >>> 0 }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}
export function withDigest(s: Omit<ScopeState, 'digest'>): ScopeState { return { ...s, digest: digestOf(s) } }
export function emptyState(scope: Scope): ScopeState { return withDigest({ scope, options: {}, rules: [], aliases: [], ipsets: [], groups: [] }) }
export const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))
const renumber = (rs: Rule[]): Rule[] => rs.map((r, i) => ({ ...r, pos: i }))

// ── ops ──────────────────────────────────────────────────────────────────────

export type Op =
  | { op: 'options.set'; level: Level; set: Options; delete: string[] }
  | { op: 'rule.add'; level: Level; rule: RuleInput; pos?: number }
  | { op: 'rule.update'; level: Level; pos: number; rule: RuleInput }
  | { op: 'rule.delete'; level: Level; pos: number }
  | { op: 'rule.move'; level: Level; pos: number; to: number }
  | { op: 'alias.add'; level: Level; name: string; cidr: string; comment?: string }
  | { op: 'alias.update'; level: Level; name: string; cidr?: string; comment?: string }
  | { op: 'alias.delete'; level: Level; name: string }
  | { op: 'ipset.add'; level: Level; name: string; comment?: string }
  | { op: 'ipset.delete'; level: Level; name: string }
  | { op: 'ipset.entry.add'; level: Level; name: string; cidr: string; nomatch?: boolean; comment?: string }
  | { op: 'ipset.entry.delete'; level: Level; name: string; cidr: string }
  | { op: 'group.add'; group: string; comment?: string }
  | { op: 'group.delete'; group: string }

export const MAX_OPS = 20

const ALIAS_LEVELS = ['cluster', 'guest']
function cleanName(v: unknown, what: string): string {
  if (typeof v !== 'string' || !NAME_RE.test(v)) return bad(`A ${what} name starts with a letter and has 2 to 32 letters, numbers, - or _.`)
  return v
}
function cleanPos(v: unknown): number {
  const n = Number(v)
  if (!Number.isInteger(n) || n < 0 || n > 10000) return bad('That is not a position in the list.')
  return n
}
function cleanCidr(v: unknown, what = 'address'): string {
  if (typeof v !== 'string' || !isCidr(v)) return bad(`The ${what} must be an IPv4 or IPv6 address, optionally with /bits (like 10.20.0.0/24).`)
  return v
}

/** The ops a page sent, checked. Every op must touch the same file. `groups` are the security groups that exist (for group rules). */
export function cleanOps(raw: unknown, groups: ReadonlySet<string> = new Set()): { ops: Op[]; level: Level; scope: Scope } {
  if (!Array.isArray(raw) || raw.length === 0) return bad('There is nothing to check: add at least one change.')
  if (raw.length > MAX_OPS) return bad(`A change has at most ${MAX_OPS} steps. Split it into two.`)
  const ops: Op[] = []
  // A group added earlier in the same change can be used by a rule in it.
  const known = new Set(groups)
  for (const o of raw) if (o && o.op === 'group.add' && typeof o.group === 'string') known.add(o.group)
  groups = known
  for (const o of raw) {
    if (!o || typeof o !== 'object' || typeof o.op !== 'string') return bad('A step of the change is not understood.')
    if (o.op === 'group.add') { if (typeof o.group !== 'string' || !GROUP_RE.test(o.group)) return bad('A security group name starts with a letter and has up to 18 letters, numbers, - or _.'); ops.push({ op: 'group.add', group: o.group, ...(cleanComment(o.comment) ? { comment: cleanComment(o.comment) } : {}) }); continue }
    if (o.op === 'group.delete') { if (typeof o.group !== 'string' || !GROUP_RE.test(o.group)) return bad('That is not a security group name.'); ops.push({ op: 'group.delete', group: o.group }); continue }
    const level = cleanLevel(o.level)
    const base = { level }
    switch (o.op) {
      case 'options.set': {
        const set: Options = {}
        for (const [k, v] of Object.entries(o.set ?? {})) set[k] = cleanOptionValue(level, k, v)
        const del = Array.isArray(o.delete) ? o.delete.map((k: unknown) => { if (typeof k !== 'string' || !optKinds(level)[k]) return bad(`${String(k)} is not a setting HyperProx changes here.`); return k }) : []
        if (!Object.keys(set).length && !del.length) return bad('Choose a setting to change.')
        if (del.some((k: string) => k in set)) return bad('A setting cannot be both set and cleared.')
        if (level.kind === 'group') return bad('A security group has no options.')
        ops.push({ op: 'options.set', ...base, set, delete: del }); break
      }
      case 'rule.add': ops.push({ op: 'rule.add', ...base, rule: cleanRule(o.rule, { groups, level }), ...(o.pos !== undefined && o.pos !== null ? { pos: cleanPos(o.pos) } : {}) }); break
      case 'rule.update': ops.push({ op: 'rule.update', ...base, pos: cleanPos(o.pos), rule: cleanRule(o.rule, { groups, level }) }); break
      case 'rule.delete': ops.push({ op: 'rule.delete', ...base, pos: cleanPos(o.pos) }); break
      case 'rule.move': ops.push({ op: 'rule.move', ...base, pos: cleanPos(o.pos), to: cleanPos(o.to) }); break
      case 'alias.add': case 'alias.update': case 'alias.delete': {
        if (!ALIAS_LEVELS.includes(level.kind)) return bad('Aliases belong to the datacenter or to a guest.')
        const name = cleanName(o.name, 'alias')
        if (o.op === 'alias.delete') { ops.push({ op: 'alias.delete', ...base, name }); break }
        const c = cleanComment(o.comment)
        if (o.op === 'alias.add') ops.push({ op: 'alias.add', ...base, name, cidr: cleanCidr(o.cidr), ...(c ? { comment: c } : {}) })
        else { if (o.cidr === undefined && o.comment === undefined) return bad('Choose what to change on the alias.'); ops.push({ op: 'alias.update', ...base, name, ...(o.cidr !== undefined ? { cidr: cleanCidr(o.cidr) } : {}), ...(o.comment !== undefined ? { comment: c ?? '' } : {}) }) }
        break
      }
      case 'ipset.add': case 'ipset.delete': case 'ipset.entry.add': case 'ipset.entry.delete': {
        if (!ALIAS_LEVELS.includes(level.kind)) return bad('IP sets belong to the datacenter or to a guest.')
        const name = cleanName(o.name, 'IP set')
        if (o.op === 'ipset.delete') { ops.push({ op: 'ipset.delete', ...base, name }); break }
        const c = cleanComment(o.comment)
        if (o.op === 'ipset.add') ops.push({ op: 'ipset.add', ...base, name, ...(c ? { comment: c } : {}) })
        else if (o.op === 'ipset.entry.add') ops.push({ op: 'ipset.entry.add', ...base, name, cidr: cleanCidr(o.cidr), ...(o.nomatch === true || o.nomatch === 1 ? { nomatch: true } : {}), ...(c ? { comment: c } : {}) })
        else ops.push({ op: 'ipset.entry.delete', ...base, name, cidr: cleanCidr(o.cidr) })
        break
      }
      default: return bad(`The step "${String(o.op).slice(0, 30)}" is not one HyperProx makes.`)
    }
  }
  const scopes = new Set(ops.map(o => ('level' in o ? scopeOf(o.level) : 'cluster') as Scope))
  if (scopes.size !== 1) return bad('One change touches one firewall file: the datacenter, one node or one guest. Split this into separate changes.')
  const scope = [...scopes][0]
  // The level of the change: the scope's own level.
  const first = ops.find(o => 'level' in o) as (Op & { level: Level }) | undefined
  const level: Level = first ? scopeLevel(first.level) : { kind: 'cluster' }
  if (level.kind === 'guest') { const g = ops.filter((o): o is Op & { level: Level } => 'level' in o).map(o => o.level).find(l => l.kind === 'guest' && l.node !== (level as any).node); if (g) return bad('A guest is on one node.') }
  return { ops, level, scope }
}

/** The ops an op list needs to read, as levels (for the service to resolve which API base each hits). */
export const opLevel = (o: Op): Level => ('level' in o ? o.level : { kind: 'cluster' })

function listFor(s: ScopeState, l: Level): Rule[] {
  if (l.kind === 'group') { const g = s.groups.find(x => x.group === l.group); if (!g) return bad(`There is no security group called ${l.group}.`, 'no_such_group'); return g.rules }
  return s.rules
}
function setList(s: ScopeState, l: Level, rs: Rule[]): void {
  if (l.kind === 'group') s.groups.find(x => x.group === l.group)!.rules = renumber(rs)
  else s.rules = renumber(rs)
}
const ruleFrom = (r: RuleInput): Rule => ({ ...(stripPos(r as any) as any), pos: 0 })

/** The state after the ops, worked out the way Proxmox does it. Throws FwRefusal for a step that cannot apply. */
export function applyOps(state: ScopeState, ops: Op[]): ScopeState {
  const s = clone(state)
  for (const o of ops) {
    switch (o.op) {
      case 'options.set': {
        s.options = { ...s.options, ...o.set }
        for (const k of o.delete) delete s.options[k]
        break
      }
      case 'rule.add': {
        const rs = listFor(s, o.level)
        const at = o.pos ?? o.rule.pos ?? 0   // Proxmox puts a rule at the top unless told where
        if (at > rs.length) return bad(`Position ${at} is past the end of the list (${rs.length} rules).`)
        if (o.rule.type === 'group' && !s.groups.some(g => g.group === o.rule.action) && o.level.kind !== 'group' && s.scope === 'cluster') return bad(`There is no security group called ${o.rule.action}.`, 'no_such_group')
        setList(s, o.level, [...rs.slice(0, at), ruleFrom(o.rule), ...rs.slice(at)]); break
      }
      case 'rule.update': {
        const rs = listFor(s, o.level)
        if (o.pos >= rs.length) return bad(`There is no rule at position ${o.pos}.`, 'no_such_rule')
        setList(s, o.level, rs.map((r, i) => (i === o.pos ? ruleFrom(o.rule) : r))); break
      }
      case 'rule.delete': {
        const rs = listFor(s, o.level)
        if (o.pos >= rs.length) return bad(`There is no rule at position ${o.pos}.`, 'no_such_rule')
        setList(s, o.level, rs.filter((_, i) => i !== o.pos)); break
      }
      case 'rule.move': {
        const rs = [...listFor(s, o.level)]
        if (o.pos >= rs.length || o.to >= rs.length) return bad('That position is not in the list.', 'no_such_rule')
        const [r] = rs.splice(o.pos, 1); rs.splice(o.to, 0, r)
        setList(s, o.level, rs); break
      }
      case 'alias.add': {
        if (s.aliases.some(a => a.name.toLowerCase() === o.name.toLowerCase())) return bad(`There is already an alias called ${o.name}.`, 'exists')
        s.aliases.push({ name: o.name, cidr: o.cidr, ...(o.comment ? { comment: o.comment } : {}) }); break
      }
      case 'alias.update': {
        const a = s.aliases.find(x => x.name === o.name); if (!a) return bad(`There is no alias called ${o.name}.`, 'no_such_alias')
        if (o.cidr) a.cidr = o.cidr
        if (o.comment !== undefined) { if (o.comment) a.comment = o.comment; else delete a.comment }
        break
      }
      case 'alias.delete': {
        if (!s.aliases.some(x => x.name === o.name)) return bad(`There is no alias called ${o.name}.`, 'no_such_alias')
        s.aliases = s.aliases.filter(x => x.name !== o.name); break
      }
      case 'ipset.add': {
        if (s.ipsets.some(x => x.name.toLowerCase() === o.name.toLowerCase())) return bad(`There is already an IP set called ${o.name}.`, 'exists')
        s.ipsets.push({ name: o.name, ...(o.comment ? { comment: o.comment } : {}), entries: [] }); break
      }
      case 'ipset.delete': {
        if (!s.ipsets.some(x => x.name === o.name)) return bad(`There is no IP set called ${o.name}.`, 'no_such_ipset')
        s.ipsets = s.ipsets.filter(x => x.name !== o.name); break
      }
      case 'ipset.entry.add': {
        const set = s.ipsets.find(x => x.name === o.name); if (!set) return bad(`There is no IP set called ${o.name}.`, 'no_such_ipset')
        if (set.entries.some(e => e.cidr === o.cidr)) return bad(`${o.cidr} is already in ${o.name}.`, 'exists')
        set.entries.push({ cidr: o.cidr, ...(o.nomatch ? { nomatch: true } : {}), ...(o.comment ? { comment: o.comment } : {}) }); break
      }
      case 'ipset.entry.delete': {
        const set = s.ipsets.find(x => x.name === o.name); if (!set) return bad(`There is no IP set called ${o.name}.`, 'no_such_ipset')
        if (!set.entries.some(e => e.cidr === o.cidr)) return bad(`${o.cidr} is not in ${o.name}.`, 'no_such_entry')
        set.entries = set.entries.filter(e => e.cidr !== o.cidr); break
      }
      case 'group.add': {
        if (s.groups.some(g => g.group.toLowerCase() === o.group.toLowerCase())) return bad(`There is already a security group called ${o.group}.`, 'exists')
        s.groups.push({ group: o.group, ...(o.comment ? { comment: o.comment } : {}), rules: [] }); break
      }
      case 'group.delete': {
        if (!s.groups.some(g => g.group === o.group)) return bad(`There is no security group called ${o.group}.`, 'no_such_group')
        if (s.rules.some(r => r.type === 'group' && r.action === o.group)) return bad(`The datacenter rules still use the security group ${o.group}. Remove that rule first.`, 'group_in_use')
        s.groups = s.groups.filter(g => g.group !== o.group); break
      }
    }
  }
  return withDigest({ scope: s.scope, options: s.options, rules: renumber(s.rules), aliases: s.aliases, ipsets: s.ipsets, groups: s.groups.map(g => ({ ...g, rules: renumber(g.rules) })) })
}

/** True when these ops turn the datacenter firewall on (it was not on). */
export function turnsClusterOn(before: ScopeState, ops: Op[]): boolean {
  if (before.scope !== 'cluster') return false
  return ops.some(o => o.op === 'options.set' && o.level.kind === 'cluster' && o.set.enable === 1) && Number(before.options.enable ?? 0) !== 1
}

// ── macros ───────────────────────────────────────────────────────────────────

export interface MacroPart { proto: string; dport?: string; sport?: string; icmp?: string }
export interface MacroInfo { words: string; parts: MacroPart[] }
const t = (dport: string): MacroPart => ({ proto: 'tcp', dport })
const u = (dport: string): MacroPart => ({ proto: 'udp', dport })
/** The common macros: what each one allows. A macro not listed here is "maybe" to the lock-out check. */
export const MACROS: Record<string, MacroInfo> = {
  SSH: { words: 'SSH', parts: [t('22')] }, HTTP: { words: 'HTTP', parts: [t('80')] }, HTTPS: { words: 'HTTPS', parts: [t('443')] },
  Web: { words: 'Web', parts: [t('80,443')] }, DNS: { words: 'DNS', parts: [u('53'), t('53')] },
  Ping: { words: 'Ping', parts: [{ proto: 'icmp', icmp: 'echo-request' }] },
  Ceph: { words: 'Ceph', parts: [t('3300,6789,6800:7300')] }, NTP: { words: 'NTP', parts: [u('123')] },
  SMB: { words: 'SMB', parts: [t('135,139,445'), u('137,138,445')] }, SMTP: { words: 'SMTP', parts: [t('25')] },
  IMAP: { words: 'IMAP', parts: [t('143')] }, IMAPS: { words: 'IMAPS', parts: [t('993')] }, POP3: { words: 'POP3', parts: [t('110')] },
  MySQL: { words: 'MySQL', parts: [t('3306')] }, PostgreSQL: { words: 'PostgreSQL', parts: [t('5432')] },
  RDP: { words: 'RDP', parts: [t('3389')] }, VNC: { words: 'VNC', parts: [t('5900:5999')] }, Telnet: { words: 'Telnet', parts: [t('23')] },
  FTP: { words: 'FTP', parts: [t('21')] }, Squid: { words: 'Squid', parts: [t('3128')] },
  BitTorrent: { words: 'BitTorrent', parts: [t('6881:6889'), u('6881')] }, SNMP: { words: 'SNMP', parts: [u('161:162'), t('161')] },
  Syslog: { words: 'Syslog', parts: [u('514')] }, Rsync: { words: 'Rsync', parts: [t('873')] }, OpenVPN: { words: 'OpenVPN', parts: [u('1194')] },
  Wireguard: { words: 'WireGuard', parts: [u('51820')] }, DHCPfwd: { words: 'DHCP forwarding', parts: [{ proto: 'udp', dport: '67:68', sport: '67:68' }] },
  DHCPv6: { words: 'DHCPv6', parts: [{ proto: 'udp', dport: '546:547', sport: '546:547' }] }, NFS: { words: 'NFS', parts: [t('111,2049'), u('111,2049')] },
}
const portsOf = (p: MacroPart) => (p.dport ? ` ${p.dport.replace(/:/g, '-')}` : '')
const protoWord = (p: string): string => ({ tcp: 'TCP', udp: 'UDP', icmp: 'ICMP', icmpv6: 'ICMPv6', 'ipv6-icmp': 'ICMPv6', gre: 'GRE', esp: 'ESP', ah: 'AH', sctp: 'SCTP' } as Record<string, string>)[p.toLowerCase()] ?? p.toUpperCase()
const portWords = (d: string) => d.replace(/:/g, '-').replace(/,/g, ', ')

// ── plain English ────────────────────────────────────────────────────────────

export interface Names { aliases?: ReadonlyArray<Alias>; clusterAliases?: ReadonlyArray<Alias> }

function addrWords(spec: string, names: Names): string {
  return spec.split(',').map(p => {
    const s = p.trim()
    if (s.startsWith('+')) return `IP set ${s.slice(1).replace(/^(dc|guest)\//, '')}`
    const m = /^(?:(dc|guest)\/)?([A-Za-z][A-Za-z0-9_-]*)$/.exec(s)
    if (m && !isCidr(s)) {
      const pool = m[1] === 'dc' ? names.clusterAliases ?? [] : m[1] === 'guest' ? names.aliases ?? [] : [...(names.aliases ?? []), ...(names.clusterAliases ?? [])]
      const a = pool.find(x => x.name === m[2])
      return a ? `alias ${m[2]} (${a.cidr})` : `alias ${m[2]}`
    }
    return s
  }).join(', ')
}

/** One rule, in a sentence a person can read: "Allow TCP 443 from anywhere to this guest". */
export function describeRule(r: Rule | RuleInput, levelKind: Level['kind'], names: Names = {}): string {
  const off = r.enable === 0 ? '(off) ' : ''
  const self = levelKind === 'guest' ? 'this guest' : levelKind === 'node' ? 'this node' : levelKind === 'group' ? 'the machine it is applied to' : 'every node'
  if (r.type === 'group') return `${off}Apply security group ${r.action}${r.iface ? ` on ${r.iface}` : ''}`
  const verb = r.action === 'ACCEPT' ? 'Allow' : r.action === 'DROP' ? 'Block' : r.action === 'REJECT' ? 'Refuse' : r.action
  let what: string
  const mac = r.macro ? MACROS[r.macro] : undefined
  if (r.macro) {
    if (mac) {
      const parts = mac.parts.map(p => `${protoWord(p.proto)}${portsOf(p)}`)
      what = `${mac.words} (${[...new Set(parts)].join(', ')})`
    } else what = `the ${r.macro} macro`
  } else if (r.proto) what = `${protoWord(r.proto)}${r.dport ? ` ${portWords(r.dport)}` : ''}${r['icmp-type'] ? ` ${r['icmp-type']}` : ''}`
  else what = 'all traffic'
  if (r.sport) what += ` (from port ${portWords(r.sport)})`
  const outward = r.type === 'out'
  const src = r.source ? addrWords(r.source, names) : outward ? self : 'anywhere'
  const dst = r.dest ? addrWords(r.dest, names) : outward ? 'anywhere' : self
  const fwd = r.type === 'forward' ? ' (forwarded traffic)' : ''
  return `${off}${verb} ${what} from ${src} to ${dst}${r.iface ? ` on ${r.iface}` : ''}${fwd}`
}

const whereWords = (l: Level): string => (l.kind === 'cluster' ? 'the datacenter' : l.kind === 'node' ? `node ${l.node}` : l.kind === 'guest' ? `guest ${l.vmid}` : `security group ${l.group}`)
const SETTING_WORDS: Record<string, string> = {
  enable: 'firewall', policy_in: 'incoming policy', policy_out: 'outgoing policy', policy_forward: 'forwarding policy', log_level_in: 'incoming log level', log_level_out: 'outgoing log level',
  nosmurfs: 'smurf protection', tcpflags: 'TCP flag filtering', dhcp: 'DHCP', ipfilter: 'IP filter', macfilter: 'MAC filter', ndp: 'NDP', radv: 'router advertisements',
}
const optValueWords = (k: string, v: string | number): string => (typeof v === 'number' ? (v ? 'on' : 'off') : k.startsWith('policy') ? ({ ACCEPT: 'allow', DROP: 'block', REJECT: 'refuse' } as Record<string, string>)[v] ?? v : v)

/** One op as a plain sentence. `before` is the state the op starts from (so a rule shows its words, not its number). */
export function describeOp(o: Op, before: ScopeState, names: Names = {}): string {
  const lk = 'level' in o ? o.level.kind : 'cluster'
  const at = (l: Level) => (l.kind === 'group' ? before.groups.find(g => g.group === l.group)?.rules : before.rules) ?? []
  switch (o.op) {
    case 'options.set': {
      const parts = [...Object.entries(o.set).map(([k, v]) => `${SETTING_WORDS[k] ?? k} ${v === 1 && k === 'enable' ? 'on' : v === 0 && k === 'enable' ? 'off' : `to ${optValueWords(k, v)}`}`), ...o.delete.map(k => `${SETTING_WORDS[k] ?? k} back to its default`)]
      return `On ${whereWords(o.level)}, set ${parts.join(', ')}`
    }
    case 'rule.add': return `Add to ${whereWords(o.level)}: ${describeRule(o.rule, lk, names)}${(o.pos ?? o.rule.pos ?? 0) === 0 ? ' (at the top)' : ` (as number ${(o.pos ?? o.rule.pos ?? 0) + 1})`}`
    case 'rule.update': return `On ${whereWords(o.level)}, change rule ${o.pos + 1} to: ${describeRule(o.rule, lk, names)}`
    case 'rule.delete': { const r = at(o.level)[o.pos]; return `Remove from ${whereWords(o.level)}: ${r ? describeRule(r, lk, names) : `rule ${o.pos + 1}`}` }
    case 'rule.move': { const r = at(o.level)[o.pos]; return `On ${whereWords(o.level)}, move ${r ? `"${describeRule(r, lk, names)}"` : `rule ${o.pos + 1}`} to number ${o.to + 1}` }
    case 'alias.add': return `Add alias ${o.name} (${o.cidr}) to ${whereWords(o.level)}`
    case 'alias.update': return `Change alias ${o.name} on ${whereWords(o.level)}${o.cidr ? ` to ${o.cidr}` : ''}`
    case 'alias.delete': return `Remove alias ${o.name} from ${whereWords(o.level)}`
    case 'ipset.add': return `Add IP set ${o.name} to ${whereWords(o.level)}`
    case 'ipset.delete': return `Remove IP set ${o.name} and everything in it from ${whereWords(o.level)}`
    case 'ipset.entry.add': return `Put ${o.nomatch ? 'everything except ' : ''}${o.cidr} in IP set ${o.name}`
    case 'ipset.entry.delete': return `Take ${o.cidr} out of IP set ${o.name}`
    case 'group.add': return `Add security group ${o.group}`
    case 'group.delete': return `Remove security group ${o.group} and its rules`
  }
}

// ── response types (the frontend copies these) ───────────────────────────────

export interface RuleView extends Rule { words: string }
export interface GroupView { group: string; comment?: string; rules: RuleView[] }
export interface Problem { code: string; words: string; fix?: { kind: 'enable_cluster' } | { kind: 'open_level'; level: Level } | { kind: 'guest_config'; vmid: number; node: string } }
export type VerdictWord = 'allow' | 'block' | 'unsure'
export interface FlowResult { id: string; words: string; hard: boolean; before: VerdictWord; after: VerdictWord; because: string }
export interface CheckResult { ok: boolean; hard: FlowResult[]; soft: FlowResult[]; notes: string[]; flows: FlowResult[] }
export interface PendingView {
  id: string; scope: Scope; level: Level; summary: string[]; by: string; at: number; deadline: number
  state: 'armed' | 'reverting' | 'revert_failed' | 'conflict'; tries: number
  /** Plain words, set when the state is 'conflict': what was found and what to do. */
  conflict?: string
  /** The overrides this change was applied with (soft check ids, and 'no-undo-timer'). */
  overrides: string[]
  fallback: { armed: boolean; node?: string; why?: string }
  /** Server clock when answered, so a page can show the countdown without trusting its own clock. */
  now: number
}
export interface OutcomeView { id: string; outcome: 'kept' | 'undone' | 'timed_out' | 'failed' | 'conflict'; at: number; by: string; summary: string[]; words: string }
export interface OverviewView {
  clusterName: string | null
  enabled: boolean
  nodes: Array<{ node: string; online: boolean; address: string | null; enabled: boolean; ruleCount: number | null }>
  guests: Array<{ vmid: number; name: string; node: string; type: 'lxc' | 'qemu'; enabled: boolean; nicFirewall: boolean; ruleCount: number | null }>
  cluster: { options: Options; rules: RuleView[]; aliases: Alias[]; ipsets: IpSet[]; groups: GroupView[] }
  macros: Array<{ macro: string; descr: string }>
  problems: Problem[]
  pending: PendingView | null
  last: OutcomeView | null
  self: { address: string | null; how: string }
  ceph: boolean
  reachable: { nodes: string[] }
}
export interface LevelView {
  level: Level; scope: Scope; digest: string; active: boolean
  options: Options; editable: string[]
  rules: RuleView[]; aliases: Alias[]; ipsets: IpSet[]; groups: GroupView[]
  /** Aliases of the datacenter, so a guest page can offer them. */
  clusterAliases: Alias[]
  groupNames: string[]
  nicFirewall: boolean | null
  problems: Problem[]
}
export interface PreviewView {
  previewId: string; scope: Scope; level: Level; basis: { scope: Scope; digest: string }
  summary: string[]; check: CheckResult; needsPhrase: boolean; phrase: string; expiresAt: number; revertSeconds: number
}
export interface ApplyView { pending: PendingView }
export interface PendingAnswer { pending: PendingView | null; last: OutcomeView | null }
export const PHRASE = 'turn on the firewall'
