// The Firewall page's words and rules of thumb: levels, the staged-change tray, plain-English lines for a rule or a
// change, the option fields, the problems list, and the countdown. No React here, so the test can reach all of it.
// The shapes mirror the API's firewall model (apps/api/src/lib/firewall/model.ts); they are copied, not imported.

export type LevelKind = 'cluster' | 'node' | 'guest' | 'group'
export type Level =
  | { kind: 'cluster' }
  | { kind: 'node'; node: string }
  | { kind: 'guest'; node: string; vmid: number; type: 'lxc' | 'qemu' }
  | { kind: 'group'; group: string }

export interface Rule {
  pos: number; type: 'in' | 'out' | 'group' | 'forward'; action: string; enable: 0 | 1
  source?: string; dest?: string; proto?: string; dport?: string; sport?: string; macro?: string; iface?: string; log?: string; comment?: string
  'icmp-type'?: string
  /** Plain English, from the server for rules that exist. */
  words?: string
}
export interface Alias { name: string; cidr: string; comment?: string }
export interface IpSetEntry { cidr: string; nomatch?: boolean; comment?: string }
export interface IpSet { name: string; comment?: string; entries: IpSetEntry[] }
export interface Group { group: string; comment?: string; rules: Rule[] }
export interface State {
  scope: string; options: Record<string, string | number>; rules: Rule[]; aliases: Alias[]; ipsets: IpSet[]; groups?: Group[]; digest?: string
  problems?: ServerProblem[]
}

export type Op =
  | { op: 'options.set'; level: Level; set: Record<string, string | number>; delete?: string[] }
  | { op: 'rule.add'; level: Level; rule: Omit<Rule, 'pos' | 'words'>; pos?: number }
  | { op: 'rule.update'; level: Level; pos: number; rule: Omit<Rule, 'pos' | 'words'> }
  | { op: 'rule.delete'; level: Level; pos: number }
  | { op: 'rule.move'; level: Level; pos: number; to: number }
  | { op: 'alias.add' | 'alias.update'; level: Level; name: string; cidr: string; comment?: string }
  | { op: 'alias.delete'; level: Level; name: string }
  | { op: 'ipset.add'; level: Level; name: string; comment?: string }
  | { op: 'ipset.delete'; level: Level; name: string }
  | { op: 'ipset.entry.add'; level: Level; name: string; cidr: string; nomatch?: boolean; comment?: string }
  | { op: 'ipset.entry.delete'; level: Level; name: string; cidr: string }
  | { op: 'group.add'; group: string; comment?: string }
  | { op: 'group.delete'; group: string }

export interface FlowView { id: string; words: string; before: string; after: string; because?: string; hard?: boolean }
export interface Check { ok: boolean; hard: FlowView[]; soft: FlowView[]; notes: Array<FlowView | string>; flows: FlowView[] }
export interface Preview { previewId: string; summary: string[]; check: Check; needsPhrase: boolean; phrase?: string }

export interface Pending {
  id: string; state?: 'armed' | 'reverting' | 'revert_failed' | 'conflict'; summary?: string[] | string; by?: string
  /** With state 'conflict': what was found, in words. The rules were changed by someone else after HyperProx's change, so the undo was NOT done. */
  conflict?: string
  /** What this change was applied with: the ids of warnings ticked, and 'no-undo-timer'. */
  overrides?: string[]
  /** Epoch milliseconds (or an ISO time). */
  at?: number | string; deadline: number | string
  /** Whether the on-node backup undo is armed, and why not when it is not. */
  fallback?: boolean | { armed: boolean; node?: string; why?: string } | null; fallbackWhy?: string
  scope?: string; tries?: number
  /** The server's clock when it answered: the countdown follows it, not the browser's clock. */
  now?: number
}
export interface Outcome { id: string; outcome: 'kept' | 'undone' | 'timed_out' | 'failed' | 'conflict'; at: number; by: string; summary: string[]; words: string }
/** GET /pending answers the pending change (or null) and the last finished one. */
export interface PendingAnswer { pending: Pending | null; last: Outcome | null }

export interface Problem { code: string; words: string; fix?: { action: string; label: string; vmid?: number; node?: string }; who?: string }
/** A problem as the server sends it, with a structured fix. */
export interface ServerProblem { code: string; words: string; fix?: { kind: 'enable_cluster' } | { kind: 'open_level'; level: Level } | { kind: 'guest_config'; vmid: number; node: string } }
export interface Overview {
  clusterName?: string; enabled: boolean
  nodes: Array<{ node: string; online: boolean; address?: string; enabled: boolean; ruleCount?: number }>
  guests: Array<{ vmid: number; name: string; node: string; type: 'lxc' | 'qemu'; enabled: boolean; nicFirewall: boolean; ruleCount?: number }>
  cluster: { options: Record<string, string | number>; rules: Rule[]; aliases: Alias[]; ipsets: IpSet[]; groups: Group[] }
  macros?: Array<{ macro: string; descr?: string }>
  pending: Pending | null
  self?: { address?: string; how?: string }
  ceph?: boolean
  problems?: Array<Problem | ServerProblem>
  last?: Outcome | null
}

// ── levels ───────────────────────────────────────────────────────────────────

/** The file a level lives in: a change may touch only one. */
export function scopeOf(l: Level): string {
  return l.kind === 'node' ? `node:${l.node}` : l.kind === 'guest' ? `guest:${l.vmid}` : 'cluster'
}
export function levelQuery(l: Level): string {
  const q = new URLSearchParams({ kind: l.kind })
  if (l.kind === 'node') q.set('node', l.node)
  if (l.kind === 'guest') { q.set('node', l.node); q.set('vmid', String(l.vmid)); q.set('type', l.type) }
  if (l.kind === 'group') q.set('group', l.group)
  return q.toString()
}
export const sameLevel = (a: Level, b: Level) => levelQuery(a) === levelQuery(b)

export function levelWords(l: Level, guestName?: string): string {
  if (l.kind === 'cluster') return 'the datacenter firewall'
  if (l.kind === 'node') return `node ${l.node}`
  if (l.kind === 'group') return `security group ${l.group}`
  return `guest ${l.vmid}${guestName ? ` (${guestName})` : ''}`
}
/** Where the scope of a staged change is: for a message that says what the tray is holding. */
export function scopeWords(scope: string): string {
  if (scope === 'cluster') return 'the datacenter (including security groups)'
  if (scope.startsWith('node:')) return `node ${scope.slice(5)}`
  return `guest ${scope.slice(6)}`
}

export type TabId = 'rules' | 'options' | 'aliases' | 'ipsets' | 'groups'
export function tabsFor(l: Level): Array<[TabId, string]> {
  if (l.kind === 'group') return [['rules', 'Rules']]
  if (l.kind === 'node') return [['rules', 'Rules'], ['options', 'Options']]
  if (l.kind === 'guest') return [['rules', 'Rules'], ['options', 'Options'], ['aliases', 'Aliases'], ['ipsets', 'IP sets']]
  return [['rules', 'Rules'], ['options', 'Options'], ['aliases', 'Aliases'], ['ipsets', 'IP sets'], ['groups', 'Security groups']]
}

// ── option fields ────────────────────────────────────────────────────────────

export interface OptionField { key: string; label: string; kind: 'bool' | 'policy' | 'log'; help: string; dflt: string | number }
const B = (key: string, label: string, help: string, dflt: 0 | 1): OptionField => ({ key, label, kind: 'bool', help, dflt })
const P = (key: string, label: string, help: string, dflt: string): OptionField => ({ key, label, kind: 'policy', help, dflt })
const L = (key: string, label: string, help: string): OptionField => ({ key, label, kind: 'log', help, dflt: 'nolog' })

export function optionFields(kind: LevelKind): OptionField[] {
  if (kind === 'cluster') return [
    B('enable', 'Firewall on for the whole datacenter', 'Nothing is filtered anywhere until this is on.', 0),
    P('policy_in', 'Incoming traffic to nodes with no matching rule', 'Block keeps out everything you have not allowed.', 'DROP'),
    P('policy_out', 'Outgoing traffic from nodes with no matching rule', 'Allow lets nodes reach anything.', 'ACCEPT'),
    P('policy_forward', 'Traffic passing through a node', 'Only matters on nodes that route.', 'ACCEPT'),
  ]
  if (kind === 'node') return [
    B('enable', 'Firewall on for this node', 'On by default once the datacenter firewall is on.', 1),
    L('log_level_in', 'Log incoming blocked traffic', 'How much of the blocked incoming traffic is written to the log.'),
    L('log_level_out', 'Log outgoing blocked traffic', 'How much of the blocked outgoing traffic is written to the log.'),
    B('nosmurfs', 'Drop smurf attacks', 'Filters broadcast-reply floods.', 1),
    B('tcpflags', 'Drop odd TCP flag combinations', 'Filters scans that use illegal flag combinations.', 0),
  ]
  if (kind === 'guest') return [
    B('enable', 'Firewall on for this guest', 'The guest also needs the firewall ticked on its network device.', 0),
    P('policy_in', 'Incoming traffic with no matching rule', 'Block keeps out everything you have not allowed.', 'DROP'),
    P('policy_out', 'Outgoing traffic with no matching rule', 'Allow lets the guest reach anything.', 'ACCEPT'),
    L('log_level_in', 'Log incoming blocked traffic', 'How much of the blocked incoming traffic is written to the log.'),
    L('log_level_out', 'Log outgoing blocked traffic', 'How much of the blocked outgoing traffic is written to the log.'),
    B('dhcp', 'Allow DHCP', 'Lets the guest ask for an address.', 1),
    B('ipfilter', 'Only its own addresses', 'Stops the guest sending from addresses it was not given.', 0),
    B('macfilter', 'Only its own hardware address', 'Stops the guest sending from another MAC address.', 1),
    B('ndp', 'Allow neighbour discovery (IPv6)', 'Needed for IPv6 to work.', 1),
    B('radv', 'Allow router advertisements', 'Lets the guest act as an IPv6 router.', 0),
  ]
  return []
}
export const POLICY_CHOICES: Array<[string, string]> = [['ACCEPT', 'Allow'], ['DROP', 'Block'], ['REJECT', 'Refuse']]
export const LOG_CHOICES = ['nolog', 'emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug']
export const policyWords = (p: string) => (p === 'ACCEPT' ? 'Allow' : p === 'DROP' ? 'Block' : p === 'REJECT' ? 'Refuse' : p)
export function optionValueWords(f: OptionField, v: string | number | undefined): string {
  const x = v === undefined ? f.dflt : v
  if (f.kind === 'bool') return Number(x) ? 'On' : 'Off'
  if (f.kind === 'policy') return policyWords(String(x))
  return String(x)
}

// ── rules in words ───────────────────────────────────────────────────────────

const MACROS: Record<string, string> = {
  SSH: 'SSH (TCP 22)', HTTP: 'HTTP (TCP 80)', HTTPS: 'HTTPS (TCP 443)', Web: 'web (TCP 80 and 443)', DNS: 'DNS (port 53)', Ping: 'ping',
  Ceph: 'Ceph (TCP 3300, 6789, 6800-7300)', NTP: 'time sync (UDP 123)', SMB: 'file sharing (SMB)', SMTP: 'mail sending (TCP 25)', IMAP: 'IMAP (TCP 143)',
  IMAPS: 'IMAPS (TCP 993)', POP3: 'POP3 (TCP 110)', MySQL: 'MySQL (TCP 3306)', PostgreSQL: 'PostgreSQL (TCP 5432)', RDP: 'remote desktop (TCP 3389)',
  VNC: 'VNC (TCP 5900-5999)', Telnet: 'Telnet (TCP 23)', FTP: 'FTP (TCP 21)', Squid: 'Squid proxy (TCP 3128)', BitTorrent: 'BitTorrent',
  SNMP: 'SNMP (UDP 161)', Syslog: 'Syslog (UDP 514)', Rsync: 'rsync (TCP 873)', OpenVPN: 'OpenVPN (UDP 1194)', Wireguard: 'WireGuard (UDP 51820)',
  NFS: 'NFS', DHCPfwd: 'DHCP forwarding', DHCPv6: 'DHCPv6',
}
export const macroWords = (m: string) => MACROS[m] ?? m

function addr(x: string | undefined, anywhere = 'anywhere'): string {
  const v = (x ?? '').trim()
  if (!v) return anywhere
  return v.split(',').map(p => {
    const t = p.trim(); const neg = t.startsWith('!') ? 'not ' : ''; const b = neg ? t.slice(1) : t
    if (b.startsWith('+')) return `${neg}IP set ${b.slice(1).replace(/^(dc|guest)\//, '')}`
    if (/^[A-Za-z]/.test(b) && !/^[A-Fa-f0-9:]+$/.test(b)) return `${neg}alias ${b.replace(/^(dc|guest)\//, '')}`
    return neg + b
  }).join(', ')
}

/** One rule as a sentence. Rules that exist already carry the server's own sentence; staged ones use this. */
export function ruleWords(r: Omit<Rule, 'pos'> & { pos?: number }, kind: LevelKind): string {
  const off = r.enable === 0 ? '(off) ' : ''
  const inbound = r.type !== 'out'
  const me = kind === 'guest' ? 'this guest' : kind === 'node' ? 'this node' : kind === 'cluster' ? 'every node' : 'the guest or node it is used on'
  if (r.type === 'group') return `${off}Apply security group ${r.action}${r.iface ? ` on ${r.iface}` : ''}`
  const verb = r.action === 'ACCEPT' ? 'Allow' : r.action === 'DROP' ? 'Block' : r.action === 'REJECT' ? 'Refuse' : r.action
  let what = 'any traffic'
  if (r.macro) what = macroWords(r.macro)
  else if (r.proto) {
    const p = r.proto === 'icmp' ? 'ping (ICMP)' : r.proto.toUpperCase()
    what = r.dport ? `${p} ${r.dport}` : p
  }
  const from = r.type === 'out' ? (r.source ? addr(r.source) : me) : addr(r.source)
  const to = r.type === 'out' ? addr(r.dest) : (r.dest ? addr(r.dest) : me)
  const dir = inbound ? '' : ''
  return `${off}${verb} ${what} from ${from} to ${to}${r.iface ? ` on ${r.iface}` : ''}${dir}`
}

// ── staging ──────────────────────────────────────────────────────────────────

export function opScope(o: Op): string { return 'group' in o && !('level' in o) ? 'cluster' : scopeOf((o as { level: Level }).level) }

export function opWords(o: Op, guestName?: (vmid: number) => string | undefined): string {
  const lw = (l: Level) => levelWords(l, l.kind === 'guest' ? guestName?.(l.vmid) : undefined)
  switch (o.op) {
    case 'options.set': return `Change ${Object.entries(o.set).map(([k, v]) => `${k} to ${v}`).join(', ')}${o.delete?.length ? `, reset ${o.delete.join(', ')}` : ''} on ${lw(o.level)}`
    case 'rule.add': return `Add rule${o.pos === 0 || o.pos === undefined ? ' at the top' : ` at place ${o.pos + 1}`} on ${lw(o.level)}: ${ruleWords(o.rule, o.level.kind)}`
    case 'rule.update': return `Change rule ${o.pos + 1} on ${lw(o.level)}: ${ruleWords(o.rule, o.level.kind)}`
    case 'rule.delete': return `Delete rule ${o.pos + 1} on ${lw(o.level)}`
    case 'rule.move': return `Move rule ${o.pos + 1} to place ${o.to + 1} on ${lw(o.level)}`
    case 'alias.add': return `Add alias ${o.name} (${o.cidr}) on ${lw(o.level)}`
    case 'alias.update': return `Change alias ${o.name} to ${o.cidr} on ${lw(o.level)}`
    case 'alias.delete': return `Delete alias ${o.name} on ${lw(o.level)}`
    case 'ipset.add': return `Add IP set ${o.name} on ${lw(o.level)}`
    case 'ipset.delete': return `Delete IP set ${o.name} on ${lw(o.level)}`
    case 'ipset.entry.add': return `Add ${o.nomatch ? 'an exception for ' : ''}${o.cidr} to IP set ${o.name} on ${lw(o.level)}`
    case 'ipset.entry.delete': return `Take ${o.cidr} out of IP set ${o.name} on ${lw(o.level)}`
    case 'group.add': return `Add security group ${o.group}`
    case 'group.delete': return `Delete security group ${o.group} and its rules`
  }
}

export const MAX_OPS = 20

/** Add an op to the tray: refused, with words, when it would mix two files or overfill the tray. */
export function stage(tray: Op[], o: Op): { ok: true; tray: Op[] } | { ok: false; words: string } {
  if (tray.length >= MAX_OPS) return { ok: false, words: `A check takes up to ${MAX_OPS} changes. Apply or clear these first.` }
  if (tray.length && opScope(tray[0]) !== opScope(o)) {
    return { ok: false, words: `Your changes are for ${scopeWords(opScope(tray[0]))}. A change covers one place at a time: check and apply those first, or clear them, then come back.` }
  }
  return { ok: true, tray: [...tray, o] }
}

export const sameRule = (a: Level, b: Level) => sameLevel(a, b)

/** The rules of a level as they will be once the tray is applied; staged ones are marked. */
export type ShownRule = Rule & { staged?: 'new' | 'changed' }
export function projectRules(rules: Rule[], tray: Op[], level: Level): ShownRule[] {
  let out: ShownRule[] = rules.map(r => ({ ...r }))
  for (const o of tray) {
    if (!('level' in o) || !sameLevel(o.level, level)) continue
    if (o.op === 'rule.add') {
      const at = Math.max(0, Math.min(o.pos ?? 0, out.length))
      out.splice(at, 0, { ...o.rule, pos: at, words: undefined, staged: 'new' } as ShownRule)
    } else if (o.op === 'rule.update') {
      if (out[o.pos]) out[o.pos] = { ...o.rule, pos: o.pos, staged: 'changed' } as ShownRule
    } else if (o.op === 'rule.delete') out.splice(o.pos, 1)
    else if (o.op === 'rule.move') {
      const [m] = out.splice(o.pos, 1)
      if (m) out.splice(Math.max(0, Math.min(o.to, out.length)), 0, { ...m, staged: m.staged ?? 'changed' })
    }
    out = out.map((r, i) => ({ ...r, pos: i }))
  }
  return out
}

/** The options of a level with the tray's changes laid over them. */
export function projectOptions(options: Record<string, string | number>, tray: Op[], level: Level): Record<string, string | number> {
  const out = { ...options }
  for (const o of tray) {
    if (o.op !== 'options.set' || !sameLevel(o.level, level)) continue
    Object.assign(out, o.set); for (const k of o.delete ?? []) delete out[k]
  }
  return out
}

// ── the rule form ────────────────────────────────────────────────────────────

export interface RuleForm {
  type: 'in' | 'out' | 'group'; action: string; group: string; enable: boolean; macro: string; proto: string; source: string; dest: string
  dport: string; sport: string; iface: string; log: string; comment: string; where: 'top' | 'end'
}
export const newRuleForm = (o: Partial<RuleForm> = {}): RuleForm => ({ type: 'in', action: 'ACCEPT', group: '', enable: true, macro: '', proto: '', source: '', dest: '', dport: '', sport: '', iface: '', log: '', comment: '', where: 'top', ...o })
export function formFromRule(r: Rule): RuleForm {
  return newRuleForm({ type: r.type === 'forward' ? 'in' : r.type, action: r.type === 'group' ? 'ACCEPT' : r.action, group: r.type === 'group' ? r.action : '', enable: r.enable !== 0, macro: r.macro ?? '', proto: r.proto ?? '', source: r.source ?? '', dest: r.dest ?? '', dport: r.dport ?? '', sport: r.sport ?? '', iface: r.iface ?? '', log: r.log ?? '', comment: r.comment ?? '' })
}
const NAME = /^[A-Za-z0-9._:/+!,-]{1,512}$/
const PORTS = /^[A-Za-z0-9:,-]{1,256}$/

/** What is wrong with the form, in words; an empty list means it can be staged. */
export function ruleProblems(f: RuleForm): string[] {
  const p: string[] = []
  if (f.type === 'group' && !f.group) p.push('Choose which security group to apply.')
  if (f.type !== 'group' && !['ACCEPT', 'DROP', 'REJECT'].includes(f.action)) p.push('Choose allow, block or refuse.')
  if (f.source && !NAME.test(f.source)) p.push('The source has a character an address cannot have.')
  if (f.dest && !NAME.test(f.dest)) p.push('The destination has a character an address cannot have.')
  if (f.dport && !PORTS.test(f.dport)) p.push('Ports are numbers, ranges like 8000:8100 and lists with commas.')
  if (f.sport && !PORTS.test(f.sport)) p.push('The source ports are numbers, ranges like 8000:8100 and lists with commas.')
  if ((f.dport || f.sport) && !f.proto && !f.macro && f.type !== 'group') p.push('A port needs a protocol (TCP or UDP): choose one.')
  if (f.comment.length > 256) p.push('Keep the note under 256 characters.')
  return p
}
export function ruleFromForm(f: RuleForm): Omit<Rule, 'pos' | 'words'> {
  const r: Omit<Rule, 'pos' | 'words'> = f.type === 'group' ? { type: 'group', action: f.group, enable: f.enable ? 1 : 0 } : { type: f.type, action: f.action, enable: f.enable ? 1 : 0 }
  const set = (k: 'source' | 'dest' | 'proto' | 'dport' | 'sport' | 'macro' | 'iface' | 'log' | 'comment', v: string) => { if (v.trim()) (r as any)[k] = v.trim() }
  if (f.type !== 'group') { set('macro', f.macro); set('proto', f.macro ? '' : f.proto); set('source', f.source); set('dest', f.dest); set('dport', f.dport); set('sport', f.sport); set('log', f.log) }
  set('iface', f.iface); set('comment', f.comment)
  return r
}

// ── problems, the check, the countdown ───────────────────────────────────────

export function normalizeProblem(p: Problem | ServerProblem): Problem {
  const f: any = p.fix
  if (!f || 'action' in f) return p as Problem
  if (f.kind === 'enable_cluster') return { code: p.code, words: p.words, fix: { action: 'enable_datacenter', label: 'Turn the firewall on' } }
  if (f.kind === 'guest_config') return { code: p.code, words: p.words, fix: { action: 'open_guest', label: 'See its rules', vmid: f.vmid, node: f.node } }
  const l: Level = f.level
  if (l.kind === 'node') return { code: p.code, words: p.words, fix: { action: 'open_node', label: 'Open its options', node: l.node } }
  if (l.kind === 'guest') return { code: p.code, words: p.words, fix: { action: 'open_guest', label: 'Open its options', vmid: l.vmid, node: l.node } }
  return { code: p.code, words: p.words, fix: { action: 'enable_datacenter', label: 'Open it' } }
}

/** What needs attention, from the server's own list plus what the overview shows by itself. */
export function problemsOf(ov: Overview): Problem[] {
  const out: Problem[] = (ov.problems ?? []).map(normalizeProblem)
  if (ov.problems) return out // the server worked them out; the rest is for a server that sends none
  const has = (c: string, key?: string) => out.some(p => p.code === c && (key === undefined || p.fix?.vmid === Number(key) || p.fix?.node === key))
  if (!ov.enabled && !has('cluster_off')) {
    out.push({ code: 'cluster_off', words: 'The datacenter firewall is off, so no rule here filters anything yet. Turning it on is checked first, so it cannot lock HyperProx out.', fix: { action: 'enable_datacenter', label: 'Turn the firewall on' } })
  }
  for (const g of ov.guests) {
    if ((g.ruleCount ?? 0) > 0 && g.enabled && !g.nicFirewall && !has('guest_nic_off', String(g.vmid))) {
      out.push({ code: 'guest_nic_off', words: `Guest ${g.vmid} (${g.name}) has firewall rules, but the firewall is not ticked on its network device, so they do nothing. An admin can tick it in the guest's network settings.`, fix: { action: 'open_guest', label: 'See its rules', vmid: g.vmid, node: g.node } })
    }
    if ((g.ruleCount ?? 0) > 0 && !g.enabled && !has('guest_fw_off', String(g.vmid))) {
      out.push({ code: 'guest_fw_off', words: `Guest ${g.vmid} (${g.name}) has firewall rules, but its own firewall is off, so they do nothing.`, fix: { action: 'open_guest', label: 'Open its options', vmid: g.vmid, node: g.node } })
    }
  }
  for (const n of ov.nodes) {
    if (ov.enabled && !n.enabled && !has('node_off', n.node)) {
      out.push({ code: 'node_off', words: `The firewall is off on node ${n.node}, so it is not protected even though the datacenter firewall is on.`, fix: { action: 'open_node', label: 'Open its options', node: n.node } })
    }
  }
  return out
}

export const flowId = (f: FlowView | string): string => (typeof f === 'string' ? f : f.id)
export const flowText = (f: FlowView | string): string => (typeof f === 'string' ? f : f.words)

/** Whether Apply may be pressed: no hard problem, every soft problem ticked, the phrase typed when it is asked for. */
/** The override that lets a change go ahead when the undo that waits on the node itself could not be set up. */
export const NO_UNDO_TIMER = 'no-undo-timer'

export function canApply(p: Preview | null, overrides: string[], phrase: string, noUndo?: { needed: boolean; on: boolean }): { ok: boolean; why: string } {
  if (!p) return { ok: false, why: 'Check the changes first.' }
  if (p.check.hard.length) return { ok: false, why: 'A problem that cannot be overridden is listed above. Change the rules until it is gone.' }
  const missing = p.check.soft.filter(f => !overrides.includes(f.id))
  if (missing.length) return { ok: false, why: 'Tick "I understand, apply anyway" on each warning, or change the rules.' }
  if (noUndo?.needed && !noUndo.on) return { ok: false, why: 'The undo on the node could not be set up. Tick the box below to go ahead without it, or fix the login for the node.' }
  if (p.needsPhrase && phrase.trim() !== (p.phrase ?? 'turn on the firewall')) return { ok: false, why: `Type exactly: ${p.phrase ?? 'turn on the firewall'}` }
  return { ok: true, why: '' }
}

export const toMs = (t: number | string | undefined): number | null => {
  if (t === undefined || t === null) return null
  const n = typeof t === 'number' ? t : Date.parse(t)
  if (!Number.isFinite(n)) return null
  return n < 1e11 ? n * 1000 : n
}
export function secondsLeft(p: Pending, now: number): number { const d = toMs(p.deadline); return d === null ? 0 : Math.max(0, Math.ceil((d - now) / 1000)) }
export const clock = (secs: number) => `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`
export const hhmm = (ms: number) => new Date(ms).toTimeString().slice(0, 5)
export const summaryLines = (p: Pending): string[] => (Array.isArray(p.summary) ? p.summary : p.summary ? [p.summary] : [])
export const fallbackArmed = (p: Pending) => (typeof p.fallback === 'object' && p.fallback ? !!p.fallback.armed : !!p.fallback)
export const fallbackWhy = (p: Pending) => (typeof p.fallback === 'object' && p.fallback ? p.fallback.why : undefined) ?? p.fallbackWhy

export function errorWords(status: number | undefined, code: string | undefined, error: string | undefined): string {
  if (code === 'no_undo_timer') return error ?? 'The undo that waits on the node itself could not be set up, so nothing was changed. Tick the box to apply without it.'
  if (code === 'cluster_unreadable') return error ?? 'HyperProx could not read the nodes of the cluster, so it cannot check the change. Nothing was changed.'
  if (code === 'apply_conflict' || code === 'conflict') return error ?? 'Someone else changed the firewall, so HyperProx did not undo anything. Look at the rules.'
  if (code === 'expired') return error ?? 'The time ran out and the change is being undone. It cannot be kept now.'
  if (status === 409 && code === 'changed') return 'The firewall changed since you checked. Nothing was applied. Check again to see the new state.'
  if (status === 409 && code === 'busy') return error ?? 'Another firewall change is in progress or waiting for Keep or Undo. Finish that one first.'
  if (status === 409) return 'The firewall is for the home cluster for now. Open the page on that cluster.'
  if (status === 403) return error ?? 'Only an admin can change the firewall.'
  return error ?? 'Something went wrong. Nothing was changed.'
}
