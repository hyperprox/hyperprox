// =============================================================================
//  HyperProx — Firewall: reading a firewall file through the Proxmox API, and the API calls a change or an undo makes
//  Nothing here writes a file: every change is a Proxmox API call, so Proxmox checks and applies it itself.
// =============================================================================

import type { Pve } from '../pbs/guest-backups/context'
import {
  basePath, normOptions, normRule, ruleEq, withDigest, scopeLevel, type Alias, type Group, type IpSet, type Level, type Op, type Options, type Rule, type RuleInput, type Scope, type ScopeState,
} from './model'

/** A rule delete that names the rule by what it says, not by its number: `list` is where the rules are read, and the rule is looked for there from place `minPos` on. */
export interface RuleIdentity { list: string; rule: Rule; minPos: number; count: number }
export interface Call { method: 'POST' | 'PUT' | 'DELETE'; path: string; body: string; identity?: RuleIdentity }
const enc = encodeURIComponent
type P = Record<string, string | number | undefined>
/** Like Proxmox's own form posts: empty values are dropped, except where `keepEmpty` names them (to clear a comment). */
const form = (p: P, keepEmpty: string[] = []): string => new URLSearchParams(Object.entries(p).filter(([k, v]) => v !== undefined && (v !== '' || keepEmpty.includes(k))).map(([k, v]) => [k, String(v)] as [string, string])).toString()

// ── reading ──────────────────────────────────────────────────────────────────

const arr = (x: unknown): any[] => (Array.isArray(x) ? x : [])

export async function readState(pve: Pve, level: Level): Promise<ScopeState> {
  const l = scopeLevel(level)
  const base = basePath(l)
  const scope: Scope = l.kind === 'cluster' ? 'cluster' : l.kind === 'node' ? `node:${l.node}` : `guest:${(l as any).vmid}`
  const get = <T>(p: string) => pve.fetchStrict<T>(p, 'GET', undefined, 15_000)
  const [opts, rules] = await Promise.all([get<any>(`${base}/options`), get<any[]>(`${base}/rules`)])
  const pveDigest = typeof opts?.digest === 'string' && opts.digest ? opts.digest : undefined
  const state: Omit<ScopeState, 'digest'> = { scope, ...(pveDigest ? { pveDigest } : {}), options: normOptions(l, opts), rules: arr(rules).map(normRule).sort((a, b) => a.pos - b.pos).map((r, i) => ({ ...r, pos: i })), aliases: [], ipsets: [], groups: [] }
  if (l.kind === 'cluster' || l.kind === 'guest') {
    const [aliases, sets] = await Promise.all([get<any[]>(`${base}/aliases`), get<any[]>(`${base}/ipset`)])
    state.aliases = arr(aliases).map(a => ({ name: String(a.name), cidr: String(a.cidr), ...(a.comment ? { comment: String(a.comment) } : {}) }))
    state.ipsets = await Promise.all(arr(sets).map(async (s): Promise<IpSet> => {
      const es = arr(await get<any[]>(`${base}/ipset/${enc(String(s.name))}`))
      return { name: String(s.name), ...(s.comment ? { comment: String(s.comment) } : {}), entries: es.map(e => ({ cidr: String(e.cidr), ...(Number(e.nomatch) === 1 ? { nomatch: true } : {}), ...(e.comment ? { comment: String(e.comment) } : {}) })) }
    }))
  }
  if (l.kind === 'cluster') {
    state.groups = await Promise.all(arr(await get<any[]>('/cluster/firewall/groups')).map(async (g): Promise<Group> => ({
      group: String(g.group), ...(g.comment ? { comment: String(g.comment) } : {}),
      rules: arr(await get<any[]>(`/cluster/firewall/groups/${enc(String(g.group))}`)).map(normRule).sort((a, b) => a.pos - b.pos).map((r, i) => ({ ...r, pos: i })),
    })))
  }
  return withDigest(state)
}

// ── the calls ────────────────────────────────────────────────────────────────

const ruleParams = (r: RuleInput | Rule): P => ({
  type: r.type, action: r.action, enable: r.enable, source: r.source, dest: r.dest, proto: r.proto, dport: r.dport, sport: r.sport, macro: r.macro, iface: r.iface, log: r.log, comment: r.comment, 'icmp-type': r['icmp-type'],
})
const RULE_OPTIONAL = ['source', 'dest', 'proto', 'dport', 'sport', 'macro', 'iface', 'log', 'comment', 'icmp-type'] as const

/** Where a level's rules live: a security group's rules are the group itself (POST adds, `<group>/<pos>` changes), every other level has /rules. */
const rulesAt = (l: Level): string => (l.kind === 'group' ? basePath(l) : `${basePath(l)}/rules`)
// Proxmox ignores `pos` on a POST: a new rule always goes in at the top (checked against a real node). So a rule meant for place N is
// posted, then moved. Its `moveto` puts the rule BEFORE the rule that now stands at that number, so moving down needs one more than the final place.
const addRule = (rp: string, r: RuleInput | Rule): Call => ({ method: 'POST', path: rp, body: form(ruleParams(r)) })
const moveCall = (rp: string, pos: number, finalPlace: number): Call => ({ method: 'PUT', path: `${rp}/${pos}`, body: form({ moveto: finalPlace > pos ? finalPlace + 1 : finalPlace }) })
function updateRule(rp: string, pos: number, old: Rule | undefined, r: RuleInput | Rule): Call {
  const gone = RULE_OPTIONAL.filter(k => old && old[k] !== undefined && r[k] === undefined)
  return { method: 'PUT', path: `${rp}/${pos}`, body: form({ ...ruleParams(r), ...(gone.length ? { delete: gone.join(',') } : {}) }) }
}
const putOptions = (base: string, set: Options, del: string[]): Call => ({ method: 'PUT', path: `${base}/options`, body: form({ ...set, ...(del.length ? { delete: del.join(',') } : {}) }) })
const delEntry = (base: string, set: string, cidr: string): Call => ({ method: 'DELETE', path: `${base}/ipset/${enc(set)}/${enc(cidr)}`, body: '' })

/** The calls for one op, given the state it starts from. Positions are always sent, never left to Proxmox's default. */
export function opCalls(o: Op, before: ScopeState): Call[] {
  const lvl = 'level' in o ? o.level : ({ kind: 'cluster' } as Level)
  const base = basePath(lvl)
  const list = lvl.kind === 'group' ? before.groups.find(g => g.group === lvl.group)?.rules ?? [] : before.rules
  switch (o.op) {
    case 'options.set': return [putOptions(base, o.set, o.delete)]
    case 'rule.add': { const at = o.pos ?? o.rule.pos ?? 0; return [addRule(rulesAt(lvl), o.rule), ...(at > 0 ? [moveCall(rulesAt(lvl), 0, at)] : [])] }
    case 'rule.update': return [updateRule(rulesAt(lvl), o.pos, list[o.pos], o.rule)]
    case 'rule.delete': return [{ method: 'DELETE', path: `${rulesAt(lvl)}/${o.pos}`, body: '' }]
    case 'rule.move': return o.pos === o.to ? [] : [moveCall(rulesAt(lvl), o.pos, o.to)]
    case 'alias.add': return [{ method: 'POST', path: `${base}/aliases`, body: form({ name: o.name, cidr: o.cidr, comment: o.comment }) }]
    case 'alias.update': {
      const cur = before.aliases.find(a => a.name === o.name)
      return [{ method: 'PUT', path: `${base}/aliases/${enc(o.name)}`, body: form({ cidr: o.cidr ?? cur?.cidr, comment: o.comment }, ['comment']) }]
    }
    case 'alias.delete': return [{ method: 'DELETE', path: `${base}/aliases/${enc(o.name)}`, body: '' }]
    case 'ipset.add': return [{ method: 'POST', path: `${base}/ipset`, body: form({ name: o.name, comment: o.comment }) }]
    // Never "force": the entries are taken out first, one by one, so nothing is removed that was not listed.
    case 'ipset.delete': return [...(before.ipsets.find(s => s.name === o.name)?.entries ?? []).map(e => delEntry(base, o.name, e.cidr)), { method: 'DELETE', path: `${base}/ipset/${enc(o.name)}`, body: '' }]
    case 'ipset.entry.add': return [{ method: 'POST', path: `${base}/ipset/${enc(o.name)}`, body: form({ cidr: o.cidr, nomatch: o.nomatch ? 1 : undefined, comment: o.comment }) }]
    case 'ipset.entry.delete': return [delEntry(base, o.name, o.cidr)]
    case 'group.add': return [{ method: 'POST', path: '/cluster/firewall/groups', body: form({ group: o.group, comment: o.comment }) }]
    case 'group.delete': {
      const n = before.groups.find(g => g.group === o.group)?.rules.length ?? 0
      return [...Array.from({ length: n }, (_, i): Call => ({ method: 'DELETE', path: `/cluster/firewall/groups/${enc(o.group)}/${n - 1 - i}`, body: '' })), { method: 'DELETE', path: `/cluster/firewall/groups/${enc(o.group)}`, body: '' }]
    }
  }
}

// ── going back to a snapshot ─────────────────────────────────────────────────

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
/** Deleting the rule `rule` that stands in the old rules from place `minPos` on; `count` is how many identical ones are still to go (itself included). */
const delRule = (rp: string, rule: Rule, minPos: number, count: number): Call => ({ method: 'DELETE', path: `${rp}/${minPos}`, body: '', identity: { list: rp, rule, minPos, count } })
const sameCount = (rules: Rule[], i: number): number => rules.filter((r, j) => j >= i && ruleEq(r, rules[i])).length
function rulesCalls(rp: string, cur: Rule[], want: Rule[]): Call[] {
  if (cur.length === want.length && cur.every((r, i) => ruleEq(r, want[i]))) return []
  // Every post goes to the top, so the wanted rules are posted last-first (the old ones are pushed down), then what is left below them is deleted:
  // each old rule by what it says (it must be found, once, among the rules below the wanted ones), never by a number that someone else's edit could shift.
  return [...[...want].reverse().map(r => addRule(rp, r)), ...cur.map((r, i) => delRule(rp, r, want.length, sameCount(cur, i)))]
}
const eKey = (e: { cidr: string; nomatch?: boolean; comment?: string }) => JSON.stringify([e.cidr, !!e.nomatch, e.comment ?? ''])

/**
 * The calls that turn the file `cur` into `want` (an undo). Order matters: things rules use are made before the rules,
 * and removed after them; the firewall is turned off first and on last, so it is never half-built while on.
 */
export function restoreCalls(level: Level, cur: ScopeState, want: ScopeState): Call[] {
  const l = scopeLevel(level), base = basePath(l)
  const out: Call[] = [], optsCalls: Call[] = []
  const del = Object.keys(cur.options).filter(k => !(k in want.options))
  if (!sameJson(cur.options, want.options)) optsCalls.push(putOptions(base, want.options, del))
  const first = Number(want.options.enable ?? 0) !== 1
  if (first) out.push(...optsCalls)
  // aliases
  for (const a of want.aliases) {
    const c = cur.aliases.find(x => x.name === a.name)
    if (!c) out.push({ method: 'POST', path: `${base}/aliases`, body: form({ name: a.name, cidr: a.cidr, comment: a.comment }) })
    else if (c.cidr !== a.cidr || (c.comment ?? '') !== (a.comment ?? '')) out.push({ method: 'PUT', path: `${base}/aliases/${enc(a.name)}`, body: form({ cidr: a.cidr, comment: a.comment ?? '' }, ['comment']) })
  }
  // ip sets
  for (const s of want.ipsets) {
    const c = cur.ipsets.find(x => x.name === s.name)
    if (!c) out.push({ method: 'POST', path: `${base}/ipset`, body: form({ name: s.name, comment: s.comment }) })
    const have = new Map((c?.entries ?? []).map(e => [e.cidr, e]))
    for (const e of s.entries) {
      const h = have.get(e.cidr)
      if (!h) out.push({ method: 'POST', path: `${base}/ipset/${enc(s.name)}`, body: form({ cidr: e.cidr, nomatch: e.nomatch ? 1 : undefined, comment: e.comment }) })
      else if (eKey(h) !== eKey(e)) out.push({ method: 'PUT', path: `${base}/ipset/${enc(s.name)}/${enc(e.cidr)}`, body: form({ nomatch: e.nomatch ? 1 : 0, comment: e.comment ?? '' }, ['comment']) })
    }
    const wantC = new Set(s.entries.map(e => e.cidr))
    for (const e of c?.entries ?? []) if (!wantC.has(e.cidr)) out.push(delEntry(base, s.name, e.cidr))
  }
  // security groups (datacenter file): make them and their rules before the datacenter rules use them
  for (const g of want.groups) {
    const c = cur.groups.find(x => x.group === g.group)
    if (!c) out.push({ method: 'POST', path: '/cluster/firewall/groups', body: form({ group: g.group, comment: g.comment }) })
    out.push(...rulesCalls(`/cluster/firewall/groups/${enc(g.group)}`, c?.rules ?? [], g.rules))
  }
  out.push(...rulesCalls(rulesAt(l), cur.rules, want.rules))
  // what the snapshot did not have, after nothing uses it
  for (const g of cur.groups) if (!want.groups.some(x => x.group === g.group)) {
    for (let i = g.rules.length - 1; i >= 0; i--) out.push(delRule(`/cluster/firewall/groups/${enc(g.group)}`, g.rules[i], 0, g.rules.slice(0, i + 1).filter(r => ruleEq(r, g.rules[i])).length))
    out.push({ method: 'DELETE', path: `/cluster/firewall/groups/${enc(g.group)}`, body: '' })
  }
  for (const s of cur.ipsets) if (!want.ipsets.some(x => x.name === s.name)) { for (const e of s.entries) out.push(delEntry(base, s.name, e.cidr)); out.push({ method: 'DELETE', path: `${base}/ipset/${enc(s.name)}`, body: '' }) }
  for (const a of cur.aliases) if (!want.aliases.some(x => x.name === a.name)) out.push({ method: 'DELETE', path: `${base}/aliases/${enc(a.name)}`, body: '' })
  if (!first) out.push(...optsCalls)
  return out
}

/** Where a level's file digest is read: every file answers it on its options (security groups live in the datacenter file). */
export const digestPath = (level: Level): string => { const l = scopeLevel(level); return l.kind === 'cluster' || l.kind === 'group' ? '/cluster/firewall/options' : `${basePath(l)}/options` }
/** The file is not what HyperProx expected: something else changed it. Handled exactly like Proxmox's own digest refusal. */
export class StateConflict extends Error { constructor(m: string) { super(m); this.name = 'StateConflict' } }
/**
 * A refusal from Proxmox because the file was changed by someone else since it was read. Only Proxmox's own sentence counts
 * (pve-common, PVE::Tools::assert_if_modified: "detected modified configuration - file changed by other user? Try again."),
 * not any message that happens to contain the word "digest" (a malformed digest, say, is an ordinary failure).
 */
export const isDigestConflict = (e: unknown): boolean => e instanceof StateConflict || /detected modified configuration - file changed by other user/i.test(String((e as any)?.message ?? e ?? ''))

/** The digest Proxmox last showed for the file: HyperProx's own previous write left it, and the next write must present exactly this. */
export interface DigestChain { digest?: string }
/** Reads only the digest of a level's file. */
export async function readDigest(pve: Pve, level: Level): Promise<string | undefined> {
  const o = await pve.fetchStrict<any>(digestPath(level), 'GET', undefined, 15_000)
  return typeof o?.digest === 'string' && o.digest ? o.digest : undefined
}

/** Finds, among the rules now at `id.list`, the one that says what `id.rule` says (below `minPos`). Anything but exactly the expected number of matches is a conflict. */
async function placeOf(pve: Pve, id: RuleIdentity): Promise<number> {
  const rules = arr(await pve.fetchStrict<any[]>(id.list, 'GET', undefined, 15_000)).map(normRule).sort((a, b) => a.pos - b.pos).map((r, i) => ({ ...r, pos: i }))
  const hits = rules.filter(r => r.pos >= id.minPos && ruleEq(r, id.rule))
  if (hits.length === 0 || hits.length !== id.count) throw new StateConflict(`a rule that was to be taken out ${hits.length === 0 ? 'is not there any more' : 'cannot be told apart from another one that says the same'}, so someone else changed the rules`)
  return hits[0].pos
}

/**
 * Makes the calls in order. EVERY write carries Proxmox's `digest` of the file, so Proxmox itself refuses it if anyone changed
 * the file since. The digest is carried forward: it is the one `chain` holds (the state that was checked, or the one read straight
 * after HyperProx's own previous write), never a fresh one read just before a write, which would absorb an edit made in between.
 * A rule delete that names a rule is carried out at the place where that rule is found now. `onWrite` gets the digest after each call.
 */
export async function runCalls(pve: Pve, calls: Call[], level: Level, chain: DigestChain, onWrite?: (digest: string | undefined) => void): Promise<void> {
  for (const c of calls) {
    const digest = chain.digest
    const d = digest === undefined ? '' : `digest=${encodeURIComponent(digest)}`
    const target = c.identity ? `${c.identity.list}/${await placeOf(pve, c.identity)}` : c.path
    // Proxmox reads a DELETE's parameters from the query string, a POST's and PUT's from the form body.
    const path = c.method === 'DELETE' && d ? `${target}${target.includes('?') ? '&' : '?'}${d}` : target
    const body = c.method === 'DELETE' ? '' : [c.body, d].filter(Boolean).join('&')
    await pve.fetchStrict(path, c.method, body || undefined, 20_000)
    try { chain.digest = await readDigest(pve, level) } catch (e) { chain.digest = undefined; onWrite?.(undefined); throw e }
    onWrite?.(chain.digest)
  }
}
