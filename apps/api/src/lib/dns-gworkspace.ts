// =============================================================================
//  HyperProx — Google Workspace mail for a domain, in one step (the DNS page)
//
//  The owner pastes two things from Google Admin: the site verification code and, optionally, the DKIM key. HyperProx
//  works out every record Google Workspace mail needs, shows what will be added, changed and removed, and only then
//  writes. The rules:
//
//    - MX: Google's single record, smtp.google.com at priority 1. A domain that already has Google's older five-record
//      set (ASPMX.L.GOOGLE.COM and the ALT hosts) is left alone: it still works. MX records that point at another mail
//      host are listed as "will be replaced" and nothing is written until the person says so (replaceMx).
//    - SPF: never a second SPF record. An existing one gets include:_spf.google.com merged in, keeping its other
//      mechanisms and its ~all / -all. Two SPF records already (a broken zone) are left for a person to sort out.
//    - The verification TXT, the DKIM TXT at <selector>._domainkey (sent whole; the provider splits it) and,
//      only when asked and only when the domain has none, a DMARC record at _dmarc.
//    - Every value is built here from checked parts. Nothing the browser sends becomes a record type or a record
//      name: the codes are checked against Google's formats, the selector is one DNS label.
//
//  Before the first write the zone's records are saved (a snapshot in the catalogue's settings table). "Undo Google
//  Workspace setup" puts back the record sets this feature changed, exactly as they were before it first touched them;
//  records nobody here wrote are not touched. A re-run that would change nothing writes nothing and keeps the
//  original snapshot.
// =============================================================================

import { createHash } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import type { DnsRouter, ZoneRecord, DnsProviderId } from './dns-providers'
import { plainDomain } from './dns-providers'
import { wizardStore, type WizardStore } from './catalogue-store'

// --- What Google asks for ----------------------------------------------------------------

export const GOOGLE_MX = { priority: 1, data: 'smtp.google.com' } as const
/** Google's older MX set. Still valid: a domain that has it is left alone. */
export const LEGACY_MX = [
  { priority: 1, data: 'aspmx.l.google.com' },
  { priority: 5, data: 'alt1.aspmx.l.google.com' },
  { priority: 5, data: 'alt2.aspmx.l.google.com' },
  { priority: 10, data: 'alt3.aspmx.l.google.com' },
  { priority: 10, data: 'alt4.aspmx.l.google.com' },
] as const
const GOOGLE_MX_HOSTS = new Set<string>([GOOGLE_MX.data, ...LEGACY_MX.map(m => m.data)])
export const SPF_INCLUDE = 'include:_spf.google.com'
export const DEFAULT_SELECTOR = 'google'
/** A new record's TTL (one hour): short enough that a mistake does not linger. */
export const NEW_TTL = 3600

export class GwsRefusal extends Error {
  constructor(public status: number, public code: string, message: string, public extra?: Record<string, unknown>) { super(message) }
}

// --- Checking what was pasted ------------------------------------------------------------

export interface GwsInput {
  /** The whole TXT value: google-site-verification=<token>. */
  verification: string
  dkim: { selector: string; value: string } | null
  dmarc: { rua: string } | null
}

/** Quotes and the whitespace between quoted strings, as a DNS console shows a long TXT, taken away. */
export function txtJoin(v: string): string {
  const s = String(v ?? '').trim()
  const parts = s.match(/"((?:[^"\\]|\\.)*)"/g)
  if (parts && /^("(?:[^"\\]|\\.)*"\s*)+$/.test(s)) return parts.map(p => p.slice(1, -1)).join('')
  return s
}

const VERIFY_RE = /^google-site-verification=([A-Za-z0-9_-]{20,128})$/
const SELECTOR_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const DKIM_KEY_RE = /^[A-Za-z0-9+/]{100,4000}={0,2}$/
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/

/** The verification value in Google's format, or a refusal. "abc" alone is taken as the token. */
export function checkedVerification(raw: unknown): string {
  const s = txtJoin(String(raw ?? '')).trim()
  const full = s.includes('=') ? s : `google-site-verification=${s}`
  const m = VERIFY_RE.exec(full)
  if (!m) throw new GwsRefusal(400, 'bad_verification', 'That is not a Google verification code. Copy the whole value that starts with google-site-verification= from Google Admin.')
  return `google-site-verification=${m[1]}`
}

/** The DKIM value as v=DKIM1; k=rsa; p=<key>, whatever spacing or quoting it was pasted with. */
export function checkedDkimValue(raw: unknown): string {
  const s = txtJoin(String(raw ?? '')).replace(/\s+/g, '')
  const tags = new Map<string, string>()
  for (const part of s.split(';').filter(Boolean)) {
    const i = part.indexOf('=')
    if (i < 1) throw new GwsRefusal(400, 'bad_dkim', 'That is not a DKIM record. Copy the whole TXT value from Google Admin → Gmail → Authenticate email.')
    tags.set(part.slice(0, i).toLowerCase(), part.slice(i + 1))
  }
  const key = tags.get('p') ?? ''
  if (tags.get('v') !== 'DKIM1' || (tags.get('k') ?? 'rsa') !== 'rsa' || !DKIM_KEY_RE.test(key) || [...tags.keys()].some(k => !['v', 'k', 'p'].includes(k))) {
    throw new GwsRefusal(400, 'bad_dkim', 'That is not a DKIM record. Copy the whole TXT value from Google Admin → Gmail → Authenticate email; it starts with v=DKIM1.')
  }
  return `v=DKIM1; k=rsa; p=${key}`
}

export function checkedSelector(raw: unknown): string {
  const s = String(raw ?? '').trim().toLowerCase() || DEFAULT_SELECTOR
  if (!SELECTOR_RE.test(s)) throw new GwsRefusal(400, 'bad_selector', 'A DKIM selector is one word of letters, digits and dashes (Google uses "google").')
  return s
}

/** Everything the dialog sends, checked; anything else in the body is ignored. */
export function checkedInput(raw: any): GwsInput {
  const b = raw && typeof raw === 'object' ? raw : {}
  const verification = checkedVerification(b.verification)
  let dkim: GwsInput['dkim'] = null
  const dv = b.dkim && typeof b.dkim === 'object' ? b.dkim.value : undefined
  if (typeof dv === 'string' && dv.trim()) dkim = { selector: checkedSelector(b.dkim.selector), value: checkedDkimValue(dv) }
  let dmarc: GwsInput['dmarc'] = null
  if (b.dmarc && typeof b.dmarc === 'object' && b.dmarc.enabled === true) {
    const rua = String(b.dmarc.rua ?? '').trim()
    if (!EMAIL_RE.test(rua)) throw new GwsRefusal(400, 'bad_dmarc', 'Give an email address for the DMARC reports, or leave DMARC off.')
    dmarc = { rua }
  }
  return { verification, dkim, dmarc }
}

// --- SPF ---------------------------------------------------------------------------------

export const isSpf = (v: string) => /^v=spf1(\s|$)/i.test(txtJoin(v).trim())

/** An SPF value with Google's include merged in: before the all (or redirect=), the rest untouched. */
export function mergeSpf(spf: string): string {
  const terms = txtJoin(spf).trim().split(/\s+/)
  if (terms.some(t => t.toLowerCase() === SPF_INCLUDE || t.toLowerCase() === `+${SPF_INCLUDE}`)) return terms.join(' ')
  const at = terms.findIndex((t, i) => i > 0 && (/^[+?~-]?all$/i.test(t) || /^redirect=/i.test(t)))
  if (at === -1) terms.push(SPF_INCLUDE)
  else terms.splice(at, 0, SPF_INCLUDE)
  return terms.join(' ')
}

/** RFC 7208 allows 10 DNS lookups per SPF check; past that, receivers treat SPF as failed (permerror). */
export const SPF_LOOKUP_LIMIT = 10

/**
 * The lookups this SPF record makes itself: include, a, mx, ptr, exists and redirect. Lookups made inside the
 * includes are not counted (that needs DNS), so the real total is at least this.
 */
export function spfLookups(spf: string): number {
  return txtJoin(spf).trim().split(/\s+/).slice(1)
    .filter(t => /^[+?~-]?(include:|exists:|ptr(:|$)|a(:|\/|$)|mx(:|\/|$))/i.test(t) || /^redirect=/i.test(t)).length
}

// --- Values as each provider stores them -------------------------------------------------

/**
 * THE ONE PLACE a TXT value becomes what a provider is sent. Every TXT write (SPF, verification, DKIM, DMARC) and
 * the Check's comparison at the provider go through it and its inverse below, so the format can be changed here alone.
 *
 * Both providers take a long value whole and split it into 255-character strings themselves. Checked live at GoDaddy
 * (2026-12-21, a 400-character test record): sent as one string it is served as two strings that join back exactly;
 * sent pre-split as "a" "b", GoDaddy kept the quotes as text and the record resolved with literal quotes in it, which
 * breaks DKIM. So nothing is quoted or split here.
 */
export function txtForProvider(_provider: DnsProviderId, value: string): string {
  return value
}

/**
 * The inverse of txtForProvider, for comparing only (a record kept as it is goes back to the provider raw).
 * Cloudflare may answer a long value as several quoted strings ("a" "b"): those are its own DNS strings, so they are
 * joined. GoDaddy answers a long value whole, and quotes in a GoDaddy value are literal text someone stored: that
 * value stays as it is, so the Check shows it as Wrong.
 */
export function txtFromProvider(provider: DnsProviderId, raw: string): string {
  return provider === 'cloudflare' ? txtJoin(raw) : raw
}

const host = (h: string) => String(h ?? '').trim().toLowerCase().replace(/\.$/, '')

// --- The plan ----------------------------------------------------------------------------

export type ChangeAction = 'add' | 'change' | 'remove' | 'keep'

export interface PlanChange {
  action: ChangeAction
  type: 'MX' | 'TXT'
  /** Relative to the zone: '@', '_dmarc', 'google._domainkey'. */
  name: string
  /** The value as it reads (joined, not split); for MX the host. */
  value: string
  priority?: number
  /** What it replaces, for a change. */
  was?: string
  /** One plain sentence. */
  why: string
  /** True for something the person must agree to: mail now going elsewhere. */
  warn?: boolean
}

export type SetRecord = { data: string; ttl: number; priority?: number }

export interface RecordSetWrite {
  type: 'MX' | 'TXT'
  name: string
  /** Every value the name should hold afterwards. */
  records: SetRecord[]
}

export interface GwsPlan {
  domain: string
  provider: DnsProviderId
  changes: PlanChange[]
  /** MX hosts that are not Google's and would be replaced. */
  foreignMx: Array<{ data: string; priority: number }>
  legacyMx: boolean
  needsMxConfirm: boolean
  /** Things HyperProx will not fix by itself, in words. */
  notes: string[]
  writes: RecordSetWrite[]
  /** A fingerprint of the record sets read and the writes: apply refuses when they changed since the preview. */
  planId: string
}

const recSet = (records: ZoneRecord[], type: string, name: string) => records.filter(r => r.type === type && r.name === name)
const keepRec = (r: ZoneRecord | SetRecord & { type?: string }): SetRecord => ({ data: r.data, ttl: r.ttl || NEW_TTL, ...(r.priority !== undefined || (r as any).type === 'MX' ? { priority: r.priority ?? 0 } : {}) })
/** One value of a set, as compared: MX by priority and host, TXT by its value as the provider's strings read joined (txtFromProvider). */
const valueKey = (provider: DnsProviderId, type: string, r: { data: string; priority?: number }) =>
  (type === 'MX' ? `${r.priority ?? 0} ${host(r.data)}` : txtFromProvider(provider, r.data))
const sameSet = (provider: DnsProviderId, type: string, a: Array<{ data: string; priority?: number }>, b: Array<{ data: string; priority?: number }>) =>
  JSON.stringify(a.map(r => valueKey(provider, type, r)).sort()) === JSON.stringify(b.map(r => valueKey(provider, type, r)).sort())

export function buildPlan(domain: string, provider: DnsProviderId, records: ZoneRecord[], input: GwsInput): GwsPlan {
  const changes: PlanChange[] = []
  const writes: RecordSetWrite[] = []
  const notes: string[] = []
  const wire = (v: string) => txtForProvider(provider, v)
  /** As the provider's value reads, for the keep checks (Cloudflare's split strings joined). */
  const read = (v: string) => txtFromProvider(provider, v)
  // The MX write goes last, after every TXT: a run that stops part way leaves mail routing as it was.
  let mxWrite: RecordSetWrite | null = null

  // MX at the apex.
  const mx = recSet(records, 'MX', '@')
  const hosts = mx.map(r => host(r.data))
  const foreignMx = mx.filter(r => !GOOGLE_MX_HOSTS.has(host(r.data))).map(r => ({ data: host(r.data), priority: r.priority ?? 0 }))
  const allGoogle = mx.length > 0 && foreignMx.length === 0
  const legacyMx = allGoogle && hosts.includes('aspmx.l.google.com')
  const currentMx = allGoogle && hosts.length === 1 && hosts[0] === GOOGLE_MX.data
  if (currentMx || legacyMx) {
    changes.push({ action: 'keep', type: 'MX', name: '@', value: legacyMx ? 'aspmx.l.google.com (and the ALT hosts)' : GOOGLE_MX.data, priority: legacyMx ? 1 : GOOGLE_MX.priority,
      why: legacyMx ? "Google's older five-record set is already here and still works, so it is left alone." : "Google's mail server is already set." })
  } else {
    for (const r of mx) {
      const foreign = !GOOGLE_MX_HOSTS.has(host(r.data))
      changes.push({ action: 'remove', type: 'MX', name: '@', value: host(r.data), priority: r.priority ?? 0, warn: foreign,
        why: foreign ? `Mail for ${domain} goes to ${host(r.data)} today. Replacing it sends all new mail to Google instead.` : 'An incomplete set of Google mail servers, replaced by the single current one.' })
    }
    changes.push({ action: 'add', type: 'MX', name: '@', value: GOOGLE_MX.data, priority: GOOGLE_MX.priority, why: "Google Workspace's mail server: mail for the domain is delivered to Gmail." })
    mxWrite = { type: 'MX', name: '@', records: [{ data: GOOGLE_MX.data, ttl: NEW_TTL, priority: GOOGLE_MX.priority }] }
  }

  // TXT at the apex: SPF and the verification code share the name, so they are one write.
  const apexTxt = recSet(records, 'TXT', '@')
  const spfs = apexTxt.filter(r => isSpf(r.data))
  const nextApex = apexTxt.map(keepRec)
  let apexChanged = false
  let spfAfter: string | null = null
  if (spfs.length > 1) {
    notes.push(`${domain} already has ${spfs.length} SPF records, which breaks SPF for every sender. HyperProx will not guess which to keep: merge them into one on the DNS page, then run this again.`)
  } else if (spfs.length === 1) {
    const before = txtJoin(spfs[0].data)
    const merged = mergeSpf(before)
    spfAfter = merged
    if (/(^|\s)\+?include:_spf\.google\.com(\s|$)/i.test(before)) {
      changes.push({ action: 'keep', type: 'TXT', name: '@', value: before, why: 'The SPF record already lets Google send for this domain.' })
    } else {
      const i = apexTxt.indexOf(spfs[0])
      nextApex[i] = { ...nextApex[i], data: wire(merged) }
      apexChanged = true
      changes.push({ action: 'change', type: 'TXT', name: '@', value: merged, was: before, why: "Google's servers are added to the existing SPF record; everything else in it stays." })
    }
  } else {
    const spf = `v=spf1 ${SPF_INCLUDE} ~all`
    spfAfter = spf
    nextApex.push({ data: wire(spf), ttl: NEW_TTL })
    apexChanged = true
    changes.push({ action: 'add', type: 'TXT', name: '@', value: spf, why: 'SPF: tells other mail servers that Google may send mail for this domain.' })
  }
  if (spfAfter && spfLookups(spfAfter) > SPF_LOOKUP_LIMIT) {
    notes.push(`The SPF record will need at least ${spfLookups(spfAfter)} DNS lookups (more inside its includes). Mail servers stop at ${SPF_LOOKUP_LIMIT} and then treat SPF as failed, so mail may land in spam. Remove senders you no longer use from it.`)
  }
  if (apexTxt.some(r => read(r.data) === input.verification)) {
    changes.push({ action: 'keep', type: 'TXT', name: '@', value: input.verification, why: 'The verification code is already here.' })
  } else {
    nextApex.push({ data: wire(input.verification), ttl: NEW_TTL })
    apexChanged = true
    changes.push({ action: 'add', type: 'TXT', name: '@', value: input.verification, why: 'Proves to Google that you own the domain. Other verification records stay.' })
  }
  if (apexChanged) writes.push({ type: 'TXT', name: '@', records: nextApex })

  // DKIM at <selector>._domainkey.
  if (input.dkim) {
    const name = `${input.dkim.selector}._domainkey`
    const cur = recSet(records, 'TXT', name)
    if (cur.length === 1 && read(cur[0].data) === input.dkim.value) {
      changes.push({ action: 'keep', type: 'TXT', name, value: input.dkim.value, why: 'The DKIM key is already here.' })
    } else {
      for (const r of cur) changes.push({ action: 'remove', type: 'TXT', name, value: txtJoin(r.data), why: 'An older key under the same selector, replaced by the one from Google Admin.' })
      changes.push({ action: 'add', type: 'TXT', name, value: input.dkim.value,
        why: 'DKIM: signs outgoing mail so other servers can trust it.' })
      writes.push({ type: 'TXT', name, records: [{ data: wire(input.dkim.value), ttl: NEW_TTL }] })
    }
  }

  // DMARC at _dmarc, only when asked and only when there is none.
  if (input.dmarc) {
    const cur = recSet(records, 'TXT', '_dmarc').filter(r => /^v=DMARC1/i.test(txtJoin(r.data)))
    if (cur.length) {
      changes.push({ action: 'keep', type: 'TXT', name: '_dmarc', value: txtJoin(cur[0].data), why: 'This domain already has a DMARC record; HyperProx does not change it.' })
    } else {
      const value = `v=DMARC1; p=none; rua=mailto:${input.dmarc.rua}`
      const others = recSet(records, 'TXT', '_dmarc').map(keepRec)
      changes.push({ action: 'add', type: 'TXT', name: '_dmarc', value, why: 'DMARC in watch-only mode (p=none): nothing is blocked; daily reports go to that address.' })
      writes.push({ type: 'TXT', name: '_dmarc', records: [...others, { data: wire(value), ttl: NEW_TTL }] })
    }
  }

  if (mxWrite) writes.push(mxWrite)

  // The fingerprint of a canonical form: records and each write's values sorted, so the order a provider lists a
  // set in cannot turn the same plan into a different planId.
  const canon = (r: { data: string; ttl?: number; priority?: number }) => JSON.stringify([r.data, r.ttl ?? null, r.priority ?? null])
  const byKey = (type: string) => (a: SetRecord, b: SetRecord) => {
    const ka = valueKey(provider, type, a), kb = valueKey(provider, type, b)
    return ka < kb ? -1 : ka > kb ? 1 : canon(a) < canon(b) ? -1 : canon(a) > canon(b) ? 1 : 0
  }
  const planId = createHash('sha256').update(JSON.stringify([domain, provider,
    records.filter(r => r.type === 'MX' || r.type === 'TXT').map(r => JSON.stringify([r.type, r.name, r.data, r.priority ?? null, r.ttl ?? null])).sort(),
    writes.map(w => ({ type: w.type, name: w.name, records: [...w.records].sort(byKey(w.type)).map(canon) }))])).digest('hex').slice(0, 32)
  return { domain, provider, changes, foreignMx, legacyMx, needsMxConfirm: foreignMx.length > 0 && writes.some(w => w.type === 'MX'), notes, writes, planId }
}

/** The plan as the browser sees it: the writes stay on the server. */
export function planView(p: GwsPlan) {
  const { writes: _w, ...rest } = p
  return { ...rest, nothingToDo: p.writes.length === 0 }
}

// --- The snapshot ------------------------------------------------------------------------

export interface SnapshotSet {
  type: 'MX' | 'TXT'
  name: string
  /** The values setup put there (cumulative over runs). Undo removes exactly these. */
  added: Array<{ data: string; priority?: number }>
  /** The values setup took away, with their TTLs. Undo puts exactly these back. */
  removed: SetRecord[]
  /**
   * Set while this set's write is under way (saved before the write, so a crash mid-write still leaves a way back):
   * the values the write adds (as compared) and the set's record before it was folded in. Undo of a pending set whose
   * new values are all absent uses `was` (the write never landed); otherwise it removes what is there of `added`
   * without counting the new values as missing. Cleared once the write is confirmed.
   */
  pending?: { keys: string[]; was: SnapshotSet | null }
  /**
   * Values of `added` that Undo may find absent without calling it a conflict: the new values of a pending write that
   * only partly landed, or of a set whose undo write stopped part way. Saved with the snapshot when an Undo stops, so
   * pressing Undo again finishes it instead of refusing for ever.
   */
  exempt?: string[]
}

export interface GwsSnapshot {
  domain: string
  provider: DnsProviderId
  at: string
  by: string
  /** Every record of the zone when setup first wrote, for the record (and a person, if it ever comes to that). */
  zone: ZoneRecord[]
  /** Per record set: exactly what setup added and what it replaced. */
  sets: SnapshotSet[]
  /** What was set up, for the Check panel. */
  setup: { verification: string; selector: string | null; dkim: string | null; dmarc: boolean }
}

const ROW = (domain: string) => `dns-gworkspace:${domain}`
const MAX_ZONE = 2000

export async function readSnapshot(domain: string, store: WizardStore = wizardStore()): Promise<GwsSnapshot | null> {
  const r = await store.get(ROW(domain))
  return r && r.kind === 'setting' && r.data && typeof r.data === 'object' ? r.data as GwsSnapshot : null
}

/** Fold one write into a set's record: what it added and what it took away, net of earlier runs. */
export function foldWrite(provider: DnsProviderId, prev: SnapshotSet | undefined, type: 'MX' | 'TXT', name: string, before: SetRecord[], after: SetRecord[]): SnapshotSet {
  const k = (r: { data: string; priority?: number }) => valueKey(provider, type, r)
  const beforeKeys = new Set(before.map(k)), afterKeys = new Set(after.map(k))
  let added = [...(prev?.added ?? [])]
  let removed = [...(prev?.removed ?? [])]
  for (const r of before) {
    if (afterKeys.has(k(r))) continue
    // Taken away now: setup's own earlier value just drops out of `added`; anyone else's is remembered to put back.
    if (added.some(a => k(a) === k(r))) added = added.filter(a => k(a) !== k(r))
    else if (!removed.some(x => k(x) === k(r))) removed.push(keepRec(r))
  }
  for (const r of after) {
    if (beforeKeys.has(k(r))) continue
    if (removed.some(x => k(x) === k(r))) removed = removed.filter(x => k(x) !== k(r))
    else if (!added.some(a => k(a) === k(r))) added.push({ data: r.data, ...(r.priority !== undefined ? { priority: r.priority } : {}) })
  }
  return { type, name, added, removed }
}

// --- Apply and undo ----------------------------------------------------------------------

export interface GwsDeps {
  router: DnsRouter
  store?: WizardStore
  now?: () => Date
}

export interface ApplyOptions { replaceMx: boolean; planId?: string; by: string }

/** A run that stopped after writing some sets: what was written, where it stopped, and what was not tried. */
export class GwsPartial extends GwsRefusal {
  constructor(message: string, public done: string[], public failed: string, public notTried: string[], code = 'partial_write', status = 502,
    /** The failed set may hold part of its write (the provider answered with an error after changing it). */
    public partly = false) {
    super(status, code, message, { written: done, failed, notWritten: notTried, ...(partly ? { partlyWritten: true } : {}) })
  }
}

/** One setup or undo at a time per domain: a second one is refused, never interleaved. */
const busy = new Set<string>()
async function exclusive<T>(domain: string, fn: () => Promise<T>): Promise<T> {
  if (busy.has(domain)) throw new GwsRefusal(409, 'domain_busy', `Google Workspace setup or undo is already running on ${domain}. Wait for it to finish.`)
  busy.add(domain)
  try { return await fn() } finally { busy.delete(domain) }
}

/** The record sets this feature reads, each by name (never the whole zone: a big zone's list can be cut short). */
async function readSets(router: DnsRouter, d: string, input: GwsInput): Promise<ZoneRecord[]> {
  const names: Array<['MX' | 'TXT', string]> = [['MX', '@'], ['TXT', '@']]
  if (input.dkim) names.push(['TXT', `${input.dkim.selector}._domainkey`])
  if (input.dmarc) names.push(['TXT', '_dmarc'])
  const out: ZoneRecord[] = []
  for (const [type, name] of names) out.push(...((await router.getRecordsByName(d, type, name)) ?? []).map(r => ({ ...r, type, name })))
  return out
}

export async function currentPlan(router: DnsRouter, domain: string, input: GwsInput): Promise<GwsPlan> {
  const d = plainDomain(domain)
  const provider = await router.providerOf(d)
  return buildPlan(d, provider, await readSets(router, d, input), input)
}

const setName = (w: { type: string; name: string }) => `${w.type} ${w.name}`

export async function applySetup(deps: GwsDeps, domain: string, input: GwsInput, opts: ApplyOptions) {
  const store = deps.store ?? wizardStore()
  const d = plainDomain(domain)
  if (!opts.planId) throw new GwsRefusal(400, 'plan_required', 'Look at the preview first: applying needs the preview it confirms.')
  return exclusive(d, async () => {
    const provider = await deps.router.providerOf(d)
    const records = await readSets(deps.router, d, input)
    const plan = buildPlan(d, provider, records, input)
    if (opts.planId !== plan.planId) {
      throw new GwsRefusal(409, 'plan_changed', "The domain's records changed since the preview. Look at the new preview before applying.", { plan: planView(plan) })
    }
    if (plan.needsMxConfirm && !opts.replaceMx) {
      throw new GwsRefusal(409, 'mx_confirm_required', `Mail for ${d} goes to ${plan.foreignMx.map(m => m.data).join(', ')} today. Tick "Replace them" to send it to Google instead.`, { plan: planView(plan) })
    }
    if (!plan.writes.length) return { plan: planView(plan), written: [] as string[] }

    const prev = await readSnapshot(d, store)
    let zone = prev?.zone
    if (!zone) zone = ((await deps.router.getRecords(d).catch(() => [])) ?? []).slice(0, MAX_ZONE)
    const snap: GwsSnapshot = {
      domain: d, provider,
      at: prev?.at ?? (deps.now?.() ?? new Date()).toISOString(),
      by: prev?.by ?? opts.by,
      zone,
      sets: [...(prev?.sets ?? [])],
      setup: { verification: input.verification, selector: input.dkim?.selector ?? prev?.setup.selector ?? null,
        dkim: input.dkim?.value ?? prev?.setup.dkim ?? null, dmarc: !!input.dmarc || !!prev?.setup.dmarc },
    }
    const save = () => store.put({ id: ROW(d), kind: 'setting', owner: opts.by, data: snap, expiresAt: null })
    const putSet = (set: SnapshotSet | null, type: string, name: string) => {
      const at = snap.sets.findIndex(s => s.type === type && s.name === name)
      if (set === null) { if (at >= 0) snap.sets.splice(at, 1) }
      else if (at >= 0) snap.sets[at] = set
      else snap.sets.push(set)
    }

    const written: string[] = []
    for (let i = 0; i < plan.writes.length; i++) {
      const w = plan.writes[i]
      const rest = plan.writes.slice(i + 1).map(setName)
      const read = recSet(records, w.type, w.name)
      const k = (r: { data: string; priority?: number }) => valueKey(provider, w.type, r)
      // Re-read right before the write: a set changed since the preview is never overwritten.
      let now: ZoneRecord[]
      try { now = (await deps.router.getRecordsByName(d, w.type, w.name)) ?? [] } catch (e: any) {
        throw new GwsPartial(`Stopped at ${setName(w)}: ${String(e?.message ?? e).slice(0, 200)}.` + (written.length ? ` Already written: ${written.join(', ')}. Undo puts them back.` : ' Nothing was written.'),
          written, setName(w), rest)
      }
      if (!sameSet(provider, w.type, now, read)) {
        throw new GwsPartial(`${setName(w)} changed since the preview, so HyperProx stopped before writing it.` + (written.length ? ` Already written: ${written.join(', ')}.` : ' Nothing was written.'),
          written, setName(w), rest, 'plan_changed', 409)
      }
      // The way back is saved before the write, marked pending: a crash mid-write still leaves Undo knowing about it.
      const was = snap.sets.find(s => s.type === w.type && s.name === w.name) ?? null
      const folded = foldWrite(provider, was ?? undefined, w.type, w.name, read.map(keepRec), w.records)
      const readKeys = new Set(read.map(k))
      putSet({ ...folded, pending: { keys: w.records.map(k).filter(x => !readKeys.has(x)), was } }, w.type, w.name)
      try {
        await save()
        await deps.router.replaceRecords(d, w.type, w.name, w.records)
      } catch (e: any) {
        // Did any of it land? Read the set again: unchanged means nothing was written, and the snapshot goes back to
        // how it was, so a failed write is never recorded as added (and Undo is not offered for nothing).
        const after = await deps.router.getRecordsByName(d, w.type, w.name).then(x => x ?? [], () => null)
        const untouched = after !== null && sameSet(provider, w.type, after, read)
        if (untouched) {
          if (!written.length) await (prev ? store.put({ id: ROW(d), kind: 'setting', owner: prev.by, data: prev, expiresAt: null }) : store.delete(ROW(d))).catch(() => {})
          else { putSet(was, w.type, w.name); await save().catch(() => {}) }
        }
        const why = String(e?.message ?? e).slice(0, 200)
        throw new GwsPartial(`Stopped at ${setName(w)}: ${why}.` +
          (!written.length && untouched ? ' Nothing was written.'
            : (written.length ? ` Already written: ${written.join(', ')}.` : '') + (untouched ? '' : ` ${setName(w)} may be partly written.`) + ' Undo puts back what was written.'),
          written, setName(w), rest, 'partial_write', 502, !untouched)
      }
      written.push(setName(w))
      // Confirmed: the set is no longer pending. If this save fails, the pending mark stays, which Undo handles.
      putSet(folded, w.type, w.name)
      await save().catch(() => {})
    }
    return { plan: planView(plan), written }
  })
}

export interface UndoConflict { set: string; missing: string[] }

export async function undoSetup(deps: GwsDeps, domain: string) {
  const store = deps.store ?? wizardStore()
  const d = plainDomain(domain)
  return exclusive(d, async () => {
    const snap = await readSnapshot(d, store)
    if (!snap) throw new GwsRefusal(404, 'no_snapshot', `HyperProx has not set up Google Workspace on ${d}, so there is nothing to undo.`)
    // Read every set first. A value setup wrote that is no longer there means someone changed it since: refuse, change nothing.
    const now = new Map<SnapshotSet, ZoneRecord[]>()
    const conflicts: UndoConflict[] = []
    const provider = snap.provider
    const k = (type: string, r: { data: string; priority?: number }) => valueKey(provider, type, r)
    const sets: SnapshotSet[] = []
    for (const s0 of snap.sets) {
      const cur = (await deps.router.getRecordsByName(d, s0.type, s0.name)) ?? []
      const have = new Set(cur.map(r => k(s0.type, r)))
      let s = s0
      if (s0.pending) {
        // A write that was under way: none of its new values there means it never landed, so undo the set as it was
        // before it (or skip it, if this run was the first to touch it). Otherwise undo what is really there, with the
        // write's new values exempt from the conflict check. Either way the set is resolved here once, and what is
        // saved if this Undo stops is the resolved set (with its exemption), never a copy that has lost both.
        const { keys, was } = s0.pending
        if (keys.length && !keys.some(x => have.has(x))) {
          if (!was) continue
          s = was
        } else {
          s = { type: s0.type, name: s0.name, added: s0.added, removed: s0.removed, exempt: [...new Set([...(s0.exempt ?? []), ...keys])] }
        }
      }
      sets.push(s)
      now.set(s, cur)
      const exempt = new Set(s.exempt ?? [])
      const missing = s.added.map(a => k(s.type, a)).filter(x => !have.has(x) && !exempt.has(x))
      if (missing.length) conflicts.push({ set: setName(s), missing })
    }
    if (conflicts.length) {
      throw new GwsRefusal(409, 'undo_conflict',
        `Someone changed records that setup wrote, so Undo changed nothing: ${conflicts.map(c => `${c.set} no longer has ${c.missing.map(m => m.length > 60 ? m.slice(0, 57) + '...' : m).join(', ')}`).join('; ')}. Fix these by hand on the DNS page.`,
        { conflicts })
    }
    const restored: string[] = []
    const left = [...sets]
    for (const s of sets) {
      const cur = now.get(s)!
      const addedKeys = new Set(s.added.map(a => k(s.type, a)))
      // Keep everything that is there now except what setup added (records others made since stay), then put back what setup replaced.
      const next: SetRecord[] = cur.filter(r => !addedKeys.has(k(s.type, r))).map(keepRec)
      for (const r of s.removed) if (!next.some(x => k(s.type, x) === k(s.type, r))) next.push(r)
      try {
        if (!next.length) { if (cur.length) await deps.router.deleteRecord(d, s.type, s.name) }
        else if (!sameSet(provider, s.type, next, cur)) await deps.router.replaceRecords(d, s.type, s.name, next)
      } catch (e: any) {
        // What is done is done: the snapshot keeps only the sets still to undo, so pressing Undo again finishes it.
        // A set whose write may have changed part of it (read back, it is no longer what it was) has all of its added
        // values exempt next time: setup's own values going missing is then this Undo's doing, not someone else's.
        const after = await deps.router.getRecordsByName(d, s.type, s.name).then(x => x ?? [], () => null)
        if (after === null || !sameSet(provider, s.type, after, cur)) left[0] = { ...s, exempt: [...new Set([...(s.exempt ?? []), ...s.added.map(a => k(s.type, a))])] }
        await store.put({ id: ROW(d), kind: 'setting', owner: snap.by, data: { ...snap, sets: left }, expiresAt: null })
        throw new GwsPartial(`Undo stopped at ${setName(s)}: ${String(e?.message ?? e).slice(0, 200)}.` + (restored.length ? ` Already put back: ${restored.join(', ')}.` : ' Nothing was changed.') + ' Press Undo again to finish.',
          restored, setName(s), left.slice(1).map(setName))
      }
      restored.push(setName(s))
      left.shift()
    }
    await store.delete(ROW(d))
    return { restored, at: snap.at }
  })
}

// --- Check -------------------------------------------------------------------------------

export type Lookup = (server: string, type: 'MX' | 'TXT', fqdn: string) => Promise<string[]>

/** The public resolvers the Check panel asks: three operators, so "propagated" is not one cache's opinion. */
export const PUBLIC_RESOLVERS = [
  { id: '1.1.1.1', label: 'Cloudflare' },
  { id: '8.8.8.8', label: 'Google' },
  { id: '9.9.9.9', label: 'Quad9' },
] as const

/** MX answers as "priority host"; TXT answers joined into one string each. Nothing found is an empty list. */
export const resolverLookup: Lookup = async (server, type, fqdn) => {
  const r = new Resolver({ timeout: 4000, tries: 1 })
  r.setServers([server])
  try {
    if (type === 'MX') return (await r.resolveMx(fqdn)).map(m => `${m.priority} ${host(m.exchange)}`)
    return (await r.resolveTxt(fqdn)).map(parts => parts.join(''))
  } catch (e: any) {
    if (e?.code === 'ENOTFOUND' || e?.code === 'ENODATA') return []
    throw e
  }
}

export type CheckState = 'ok' | 'missing' | 'wrong'

export interface CheckRow {
  key: 'mx' | 'spf' | 'verification' | 'dkim' | 'dmarc'
  label: string
  name: string
  /** At the DNS provider: what the zone holds. */
  state: CheckState
  /** One plain sentence. */
  words: string
  optional?: boolean
  /** Each public resolver: does it already answer with the right thing? null when it could not be asked. */
  resolvers: Array<{ id: string; label: string; state: CheckState | null }>
}

type Judge = (values: string[]) => { state: CheckState; words: string }

function judges(setup: GwsSnapshot['setup'] | null, selector: string | null): Array<{ key: CheckRow['key']; label: string; type: 'MX' | 'TXT'; name: string; optional?: boolean; judge: Judge }> {
  // TXT values are compared as the provider's strings read joined (txtFromProvider: Cloudflare's quoted strings joined,
  // GoDaddy's value raw) or as a resolver answers them (its strings joined). Quotes stored as text show as Wrong.
  const out: Array<{ key: CheckRow['key']; label: string; type: 'MX' | 'TXT'; name: string; optional?: boolean; judge: Judge }> = [
    { key: 'mx', label: 'Mail server (MX)', type: 'MX', name: '@', judge: vals => {
      const hs = vals.map(v => host(v.split(/\s+/).pop() ?? ''))
      if (!hs.length) return { state: 'missing', words: 'No mail server is set, so mail to this domain bounces.' }
      const foreign = hs.filter(h => !GOOGLE_MX_HOSTS.has(h))
      if (foreign.length) return { state: 'wrong', words: `Mail still goes to ${foreign.join(', ')}, not to Google.` }
      return { state: 'ok', words: hs.includes('aspmx.l.google.com') ? "Mail goes to Google (the older five-server set)." : 'Mail goes to Google.' }
    } },
    { key: 'spf', label: 'Sender check (SPF)', type: 'TXT', name: '@', judge: vals => {
      const spfs = vals.filter(v => /^v=spf1(\s|$)/i.test(v))
      if (!spfs.length) return { state: 'missing', words: 'No SPF record: mail from Google may land in spam.' }
      if (spfs.length > 1) return { state: 'wrong', words: 'There are two SPF records; mail servers then ignore both.' }
      if (!/(^|\s)\+?include:_spf\.google\.com(\s|$)/i.test(spfs[0])) return { state: 'wrong', words: 'The SPF record does not include Google yet.' }
      const n = spfLookups(spfs[0])
      return n > SPF_LOOKUP_LIMIT ? { state: 'wrong', words: `Google is included, but the record needs at least ${n} DNS lookups; over ${SPF_LOOKUP_LIMIT}, SPF fails.` }
        : { state: 'ok', words: 'Google is allowed to send for this domain.' }
    } },
    { key: 'verification', label: 'Google verification', type: 'TXT', name: '@', judge: vals => {
      const codes = vals.filter(v => /^google-site-verification=/.test(v))
      if (setup?.verification) return codes.includes(setup.verification) ? { state: 'ok', words: 'Google can see the verification code.' }
        : codes.length ? { state: 'wrong', words: 'A different verification code is there, not the one set up here.' } : { state: 'missing', words: 'The verification code is not there.' }
      return codes.length ? { state: 'ok', words: 'A Google verification code is there.' } : { state: 'missing', words: 'No Google verification code.' }
    } },
  ]
  const sel = selector ?? setup?.selector ?? null
  if (sel) out.push({ key: 'dkim', label: 'Mail signing (DKIM)', type: 'TXT', name: `${sel}._domainkey`, judge: vals => {
    if (setup?.dkim && sel === setup.selector) {
      return vals.includes(setup.dkim) ? { state: 'ok', words: 'The DKIM key matches the one from Google Admin.' }
        : vals.length ? { state: 'wrong', words: 'What is there is not exactly the DKIM value from Google Admin.' } : { state: 'missing', words: `No DKIM key under the selector "${sel}".` }
    }
    const keys = vals.filter(v => /^v=DKIM1/i.test(v))
    return keys.length ? { state: 'ok', words: 'A DKIM key is there.' } : vals.length ? { state: 'wrong', words: 'The value there does not start with v=DKIM1.' } : { state: 'missing', words: `No DKIM key under the selector "${sel}".` }
  } })
  out.push({ key: 'dmarc', label: 'DMARC', type: 'TXT', name: '_dmarc', optional: !setup?.dmarc, judge: vals => {
    const d = vals.filter(v => /^v=DMARC1/i.test(v))
    if (!d.length) return { state: 'missing', words: setup?.dmarc ? 'The DMARC record is not there.' : 'No DMARC record. Optional: it only adds reports and, later, protection against forged mail.' }
    if (d.length > 1) return { state: 'wrong', words: 'Two DMARC records: mail servers then ignore both.' }
    return { state: 'ok', words: 'A DMARC record is there.' }
  } })
  return out
}

const fqdn = (domain: string, name: string) => (name === '@' ? domain : `${name}.${domain}`)

export async function checkSetup(router: DnsRouter, domain: string, opts: { selector?: string | null; lookup?: Lookup; store?: WizardStore } = {}) {
  const d = plainDomain(domain)
  const snap = await readSnapshot(d, opts.store ?? wizardStore())
  const selector = opts.selector ? checkedSelector(opts.selector) : null
  const provider = await router.providerOf(d)
  const lookup = opts.lookup ?? resolverLookup
  const rows: CheckRow[] = []
  // One lookup per resolver, name and type, shared by the rows that read the same name.
  const cache = new Map<string, Promise<string[] | null>>()
  const ask = (server: string, type: 'MX' | 'TXT', name: string) => {
    const k = `${server} ${type} ${name}`
    if (!cache.has(k)) cache.set(k, lookup(server, type, fqdn(d, name)).catch(() => null))
    return cache.get(k)!
  }
  const sets = new Map<string, Promise<ZoneRecord[]>>()
  const atProvider = (type: 'MX' | 'TXT', name: string) => {
    const k = `${type} ${name}`
    if (!sets.has(k)) sets.set(k, router.getRecordsByName(d, type, name).then(x => x ?? []))
    return sets.get(k)!
  }
  for (const j of judges(snap?.setup ?? null, selector)) {
    const zoneVals = (await atProvider(j.type, j.name)).map(r => (j.type === 'MX' ? `${r.priority ?? 0} ${host(r.data)}` : txtFromProvider(provider, r.data)))
    const atZone = j.judge(zoneVals)
    const resolvers = await Promise.all(PUBLIC_RESOLVERS.map(async r => {
      const vals = await ask(r.id, j.type, j.name)
      return { id: r.id, label: r.label, state: vals === null ? null : j.judge(vals).state }
    }))
    rows.push({ key: j.key, label: j.label, name: j.name, state: atZone.state, words: atZone.words, optional: j.optional, resolvers })
  }
  return { domain: d, setUp: !!snap, setUpAt: snap?.at ?? null, rows }
}
