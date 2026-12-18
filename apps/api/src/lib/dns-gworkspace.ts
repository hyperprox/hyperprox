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
//    - The verification TXT, the DKIM TXT at <selector>._domainkey (split into 255-character strings at GoDaddy) and,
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
/** One TXT string is at most 255 characters on the wire; GoDaddy wants longer values given as several. */
export const TXT_CHUNK = 255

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

// --- Values as each provider stores them -------------------------------------------------

/** GoDaddy stores a TXT value over 255 characters as several quoted strings; Cloudflare splits it itself. */
export function txtForProvider(provider: DnsProviderId, value: string): string {
  if (provider !== 'godaddy' || value.length <= TXT_CHUNK) return value
  const out: string[] = []
  for (let i = 0; i < value.length; i += TXT_CHUNK) out.push(`"${value.slice(i, i + TXT_CHUNK)}"`)
  return out.join(' ')
}

const host = (h: string) => String(h ?? '').trim().toLowerCase().replace(/\.$/, '')
const sameTxt = (a: string, b: string) => txtJoin(a).replace(/;\s+/g, ';').trim() === txtJoin(b).replace(/;\s+/g, ';').trim()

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

export interface RecordSetWrite {
  type: 'MX' | 'TXT'
  name: string
  /** Every value the name should hold afterwards; empty means delete the name. */
  records: Array<{ data: string; ttl: number; priority?: number }>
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
  /** A fingerprint of the zone and the writes: apply refuses when the zone changed since the preview. */
  planId: string
}

const recSet = (records: ZoneRecord[], type: string, name: string) => records.filter(r => r.type === type && r.name === name)
const keepRec = (r: ZoneRecord) => ({ data: r.data, ttl: r.ttl || NEW_TTL, ...(r.type === 'MX' ? { priority: r.priority ?? 0 } : {}) })

export function buildPlan(domain: string, provider: DnsProviderId, records: ZoneRecord[], input: GwsInput): GwsPlan {
  const changes: PlanChange[] = []
  const writes: RecordSetWrite[] = []
  const notes: string[] = []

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
    writes.push({ type: 'MX', name: '@', records: [{ data: GOOGLE_MX.data, ttl: NEW_TTL, priority: GOOGLE_MX.priority }] })
  }

  // TXT at the apex: SPF and the verification code share the name, so they are one write.
  const apexTxt = recSet(records, 'TXT', '@')
  const spfs = apexTxt.filter(r => isSpf(r.data))
  const nextApex = apexTxt.map(keepRec)
  let apexChanged = false
  if (spfs.length > 1) {
    notes.push(`${domain} already has ${spfs.length} SPF records, which breaks SPF for every sender. HyperProx will not guess which to keep: merge them into one on the DNS page, then run this again.`)
  } else if (spfs.length === 1) {
    const before = txtJoin(spfs[0].data)
    const merged = mergeSpf(before)
    if (merged === before.trim().split(/\s+/).join(' ') && /include:_spf\.google\.com/i.test(before)) {
      changes.push({ action: 'keep', type: 'TXT', name: '@', value: before, why: 'The SPF record already lets Google send for this domain.' })
    } else {
      const i = apexTxt.indexOf(spfs[0])
      nextApex[i] = { ...nextApex[i], data: merged }
      apexChanged = true
      changes.push({ action: 'change', type: 'TXT', name: '@', value: merged, was: before, why: "Google's servers are added to the existing SPF record; everything else in it stays." })
    }
  } else {
    const spf = `v=spf1 ${SPF_INCLUDE} ~all`
    nextApex.push({ data: spf, ttl: NEW_TTL })
    apexChanged = true
    changes.push({ action: 'add', type: 'TXT', name: '@', value: spf, why: 'SPF: tells other mail servers that Google may send mail for this domain.' })
  }
  if (apexTxt.some(r => sameTxt(r.data, input.verification))) {
    changes.push({ action: 'keep', type: 'TXT', name: '@', value: input.verification, why: 'The verification code is already here.' })
  } else {
    nextApex.push({ data: input.verification, ttl: NEW_TTL })
    apexChanged = true
    changes.push({ action: 'add', type: 'TXT', name: '@', value: input.verification, why: 'Proves to Google that you own the domain. Other verification records stay.' })
  }
  if (apexChanged) writes.push({ type: 'TXT', name: '@', records: nextApex })

  // DKIM at <selector>._domainkey.
  if (input.dkim) {
    const name = `${input.dkim.selector}._domainkey`
    const cur = recSet(records, 'TXT', name)
    if (cur.length === 1 && sameTxt(cur[0].data, input.dkim.value)) {
      changes.push({ action: 'keep', type: 'TXT', name, value: input.dkim.value, why: 'The DKIM key is already here.' })
    } else {
      for (const r of cur) changes.push({ action: 'remove', type: 'TXT', name, value: txtJoin(r.data), why: 'An older key under the same selector, replaced by the one from Google Admin.' })
      changes.push({ action: 'add', type: 'TXT', name, value: input.dkim.value,
        why: provider === 'godaddy' && input.dkim.value.length > TXT_CHUNK
          ? `DKIM: signs outgoing mail. The key is longer than ${TXT_CHUNK} characters, so it is saved as ${Math.ceil(input.dkim.value.length / TXT_CHUNK)} strings, as GoDaddy needs.`
          : 'DKIM: signs outgoing mail so other servers can trust it.' })
      writes.push({ type: 'TXT', name, records: [{ data: txtForProvider(provider, input.dkim.value), ttl: NEW_TTL }] })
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
      writes.push({ type: 'TXT', name: '_dmarc', records: [...others, { data: value, ttl: NEW_TTL }] })
    }
  }

  const planId = createHash('sha256').update(JSON.stringify([domain, provider,
    records.filter(r => r.type === 'MX' || r.type === 'TXT').map(r => [r.type, r.name, r.data, r.priority ?? null]).sort(), writes])).digest('hex').slice(0, 32)
  return { domain, provider, changes, foreignMx, legacyMx, needsMxConfirm: foreignMx.length > 0 && writes.some(w => w.type === 'MX'), notes, writes, planId }
}

/** The plan as the browser sees it: the writes stay on the server. */
export function planView(p: GwsPlan) {
  const { writes: _w, ...rest } = p
  return { ...rest, nothingToDo: p.writes.length === 0 }
}

// --- The snapshot ------------------------------------------------------------------------

export interface GwsSnapshot {
  domain: string
  provider: DnsProviderId
  at: string
  by: string
  /** Every record of the zone when setup first wrote, for the record (and a person, if it ever comes to that). */
  zone: ZoneRecord[]
  /** Each record set setup changed, as it was before setup first touched it. */
  sets: Array<{ type: 'MX' | 'TXT'; name: string; before: Array<{ data: string; ttl: number; priority?: number }> }>
  /** What was set up, for the Check panel. */
  setup: { verification: string; selector: string | null; dkim: string | null; dmarc: boolean }
}

const ROW = (domain: string) => `dns-gworkspace:${domain}`
const MAX_ZONE = 2000

export async function readSnapshot(domain: string, store: WizardStore = wizardStore()): Promise<GwsSnapshot | null> {
  const r = await store.get(ROW(domain))
  return r && r.kind === 'setting' && r.data && typeof r.data === 'object' ? r.data as GwsSnapshot : null
}

// --- Apply and undo ----------------------------------------------------------------------

export interface GwsDeps {
  router: DnsRouter
  store?: WizardStore
  now?: () => Date
}

export interface ApplyOptions { replaceMx: boolean; planId?: string; by: string }

export async function currentPlan(router: DnsRouter, domain: string, input: GwsInput): Promise<GwsPlan> {
  const d = plainDomain(domain)
  const provider = await router.providerOf(d)
  const records = (await router.getRecords(d)) ?? []
  return buildPlan(d, provider, records, input)
}

export async function applySetup(deps: GwsDeps, domain: string, input: GwsInput, opts: ApplyOptions) {
  const store = deps.store ?? wizardStore()
  const d = plainDomain(domain)
  const provider = await deps.router.providerOf(d)
  const records = (await deps.router.getRecords(d)) ?? []
  const plan = buildPlan(d, provider, records, input)
  if (opts.planId && opts.planId !== plan.planId) {
    throw new GwsRefusal(409, 'plan_changed', "The domain's records changed since the preview. Look at the new preview before applying.", { plan: planView(plan) })
  }
  if (plan.needsMxConfirm && !opts.replaceMx) {
    throw new GwsRefusal(409, 'mx_confirm_required', `Mail for ${d} goes to ${plan.foreignMx.map(m => m.data).join(', ')} today. Tick "Replace them" to send it to Google instead.`, { plan: planView(plan) })
  }
  if (!plan.writes.length) return { plan: planView(plan), written: [] as string[] }

  // The snapshot first: nothing is written unless the way back is saved.
  const prev = await readSnapshot(d, store)
  const sets = [...(prev?.sets ?? [])]
  for (const w of plan.writes) {
    if (sets.some(s => s.type === w.type && s.name === w.name)) continue
    sets.push({ type: w.type, name: w.name, before: recSet(records, w.type, w.name).map(keepRec) })
  }
  const snap: GwsSnapshot = {
    domain: d, provider,
    at: prev?.at ?? (deps.now?.() ?? new Date()).toISOString(),
    by: prev?.by ?? opts.by,
    zone: prev?.zone ?? records.slice(0, MAX_ZONE),
    sets,
    setup: { verification: input.verification, selector: input.dkim?.selector ?? prev?.setup.selector ?? null,
      dkim: input.dkim?.value ?? prev?.setup.dkim ?? null, dmarc: !!input.dmarc || !!prev?.setup.dmarc },
  }
  await store.put({ id: ROW(d), kind: 'setting', owner: opts.by, data: snap, expiresAt: null })

  const written: string[] = []
  for (const w of plan.writes) {
    await deps.router.replaceRecords(d, w.type, w.name, w.records)
    written.push(`${w.type} ${w.name}`)
  }
  return { plan: planView(plan), written }
}

export async function undoSetup(deps: GwsDeps, domain: string) {
  const store = deps.store ?? wizardStore()
  const d = plainDomain(domain)
  const snap = await readSnapshot(d, store)
  if (!snap) throw new GwsRefusal(404, 'no_snapshot', `HyperProx has not set up Google Workspace on ${d}, so there is nothing to undo.`)
  const restored: string[] = []
  for (const s of snap.sets) {
    if (!s.before.length) {
      // A name setup created: delete it if it is still there. A failed read stops the undo (the snapshot stays, so
      // pressing Undo again finishes it) rather than leaving a record behind silently.
      if ((await deps.router.getRecordsByName(d, s.type, s.name)).length) await deps.router.deleteRecord(d, s.type, s.name)
    } else {
      await deps.router.replaceRecords(d, s.type, s.name, s.before)
    }
    restored.push(`${s.type} ${s.name}`)
  }
  await store.delete(ROW(d))
  return { restored, at: snap.at }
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
  const out: Array<{ key: CheckRow['key']; label: string; type: 'MX' | 'TXT'; name: string; optional?: boolean; judge: Judge }> = [
    { key: 'mx', label: 'Mail server (MX)', type: 'MX', name: '@', judge: vals => {
      const hs = vals.map(v => host(v.split(/\s+/).pop() ?? ''))
      if (!hs.length) return { state: 'missing', words: 'No mail server is set, so mail to this domain bounces.' }
      const foreign = hs.filter(h => !GOOGLE_MX_HOSTS.has(h))
      if (foreign.length) return { state: 'wrong', words: `Mail still goes to ${foreign.join(', ')}, not to Google.` }
      return { state: 'ok', words: hs.includes('aspmx.l.google.com') ? "Mail goes to Google (the older five-server set)." : 'Mail goes to Google.' }
    } },
    { key: 'spf', label: 'Sender check (SPF)', type: 'TXT', name: '@', judge: vals => {
      const spfs = vals.filter(isSpf)
      if (!spfs.length) return { state: 'missing', words: 'No SPF record: mail from Google may land in spam.' }
      if (spfs.length > 1) return { state: 'wrong', words: 'There are two SPF records; mail servers then ignore both.' }
      return /(^|\s)\+?include:_spf\.google\.com(\s|$)/i.test(txtJoin(spfs[0])) ? { state: 'ok', words: 'Google is allowed to send for this domain.' }
        : { state: 'wrong', words: 'The SPF record does not include Google yet.' }
    } },
    { key: 'verification', label: 'Google verification', type: 'TXT', name: '@', judge: vals => {
      const codes = vals.map(txtJoin).filter(v => /^google-site-verification=/.test(v))
      if (setup?.verification) return codes.some(c => c === setup.verification) ? { state: 'ok', words: 'Google can see the verification code.' }
        : codes.length ? { state: 'wrong', words: 'A different verification code is there, not the one set up here.' } : { state: 'missing', words: 'The verification code is not there.' }
      return codes.length ? { state: 'ok', words: 'A Google verification code is there.' } : { state: 'missing', words: 'No Google verification code.' }
    } },
  ]
  const sel = selector ?? setup?.selector ?? null
  if (sel) out.push({ key: 'dkim', label: 'Mail signing (DKIM)', type: 'TXT', name: `${sel}._domainkey`, judge: vals => {
    const keys = vals.map(txtJoin).filter(v => /^v=DKIM1/i.test(v))
    if (!keys.length) return { state: 'missing', words: `No DKIM key under the selector "${sel}".` }
    if (setup?.dkim && sel === setup.selector) return keys.some(k => sameTxt(k, setup.dkim!)) ? { state: 'ok', words: 'The DKIM key matches the one from Google Admin.' } : { state: 'wrong', words: 'A different DKIM key is there.' }
    return { state: 'ok', words: 'A DKIM key is there.' }
  } })
  out.push({ key: 'dmarc', label: 'DMARC', type: 'TXT', name: '_dmarc', optional: !setup?.dmarc, judge: vals => {
    const d = vals.map(txtJoin).filter(v => /^v=DMARC1/i.test(v))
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
  const records = (await router.getRecords(d)) ?? []
  const lookup = opts.lookup ?? resolverLookup
  const rows: CheckRow[] = []
  // One lookup per resolver, name and type, shared by the rows that read the same name.
  const cache = new Map<string, Promise<string[] | null>>()
  const ask = (server: string, type: 'MX' | 'TXT', name: string) => {
    const k = `${server} ${type} ${name}`
    if (!cache.has(k)) cache.set(k, lookup(server, type, fqdn(d, name)).catch(() => null))
    return cache.get(k)!
  }
  for (const j of judges(snap?.setup ?? null, selector)) {
    const zoneVals = recSet(records, j.type, j.name).map(r => (j.type === 'MX' ? `${r.priority ?? 0} ${host(r.data)}` : txtJoin(r.data)))
    const atZone = j.judge(zoneVals)
    const resolvers = await Promise.all(PUBLIC_RESOLVERS.map(async r => {
      const vals = await ask(r.id, j.type, j.name)
      return { id: r.id, label: r.label, state: vals === null ? null : j.judge(vals).state }
    }))
    rows.push({ key: j.key, label: j.label, name: j.name, state: atZone.state, words: atZone.words, optional: j.optional, resolvers })
  }
  return { domain: d, setUp: !!snap, setUpAt: snap?.at ?? null, rows }
}
