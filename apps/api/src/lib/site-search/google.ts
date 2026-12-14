// =============================================================================
//  HyperProx — Google Search Console client (read-only)
//
//  A Google service account signs a short-lived token request (RS256, with Node's own crypto) and the
//  Search Analytics API is read with the one scope that cannot change anything:
//  https://www.googleapis.com/auth/webmasters.readonly. The key never leaves this module except as the
//  signed request to Google's own token address (the key file's own token_uri is ignored on purpose).
//
//  Errors are turned into plain words (GoogleError.plain) and never carry the key, a token or a response body.
// =============================================================================

import { createSign } from 'node:crypto'

export const SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly'
export const TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const API = 'https://www.googleapis.com/webmasters/v3'

export interface ServiceAccount { email: string; privateKey: string }

export type GoogleErrorKind = 'bad-key' | 'auth' | 'api-disabled' | 'denied' | 'not-found' | 'quota' | 'network' | 'other'

export class GoogleError extends Error {
  constructor(public kind: GoogleErrorKind, public plain: string, public status = 0) { super(plain); this.name = 'GoogleError' }
}

/** Read a pasted or uploaded service-account JSON key. Returns plain-word problems, never the key. */
export function parseServiceAccount(raw: unknown): { ok: true; account: ServiceAccount } | { ok: false; error: string } {
  let o: any = raw
  if (typeof raw === 'string') {
    if (raw.length > 20_000) return { ok: false, error: 'That is too large to be a Google key file.' }
    try { o = JSON.parse(raw) } catch { return { ok: false, error: 'That is not a JSON file. Paste the whole contents of the key file you downloaded from Google Cloud.' } }
  }
  if (!o || typeof o !== 'object') return { ok: false, error: 'That is not a Google key file.' }
  if (o.type !== 'service_account') return { ok: false, error: 'This is not a service-account key. In Google Cloud, create a service account and download its key as JSON.' }
  const email = typeof o.client_email === 'string' ? o.client_email.trim() : ''
  const key = typeof o.private_key === 'string' ? o.private_key : ''
  if (!/^[^\s@]+@[^\s@]+\.gserviceaccount\.com$/i.test(email)) return { ok: false, error: 'The key file has no service-account email (client_email).' }
  if (!/-----BEGIN (RSA )?PRIVATE KEY-----/.test(key)) return { ok: false, error: 'The key file has no private key. Download a new JSON key for the service account.' }
  return { ok: true, account: { email, privateKey: key } }
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')

/** The signed assertion Google exchanges for an access token. Exported for tests. */
export function signAssertion(a: ServiceAccount, nowSec: number): string {
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = b64u(JSON.stringify({ iss: a.email, scope: SCOPE, aud: TOKEN_URL, iat: nowSec, exp: nowSec + 3600 }))
  const sig = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(a.privateKey)
  return `${head}.${claims}.${b64u(sig)}`
}

export interface GoogleDeps {
  fetch: typeof fetch
  now(): number
  sleep(ms: number): Promise<void>
}
export const realGoogleDeps = (): GoogleDeps => ({ fetch: (u, i) => fetch(u, i), now: () => Date.now(), sleep: ms => new Promise(r => setTimeout(r, ms)) })

export interface Property { siteUrl: string; permissionLevel: string }
export interface SearchRow { keys: string[]; clicks: number; impressions: number; ctr: number; position: number }
export interface QueryBody { startDate: string; endDate: string; dimensions: string[]; rowLimit: number; startRow: number; dataState?: 'final' | 'all' }

/** What the sync and the routes need from Google; tests pass a fake. */
export interface SearchClient {
  listProperties(): Promise<Property[]>
  query(property: string, body: QueryBody): Promise<SearchRow[]>
}

function reasonOf(body: any): string {
  const e = body?.error
  const r = e?.errors?.[0]?.reason ?? e?.details?.[0]?.reason ?? ''
  return `${r} ${e?.status ?? ''} ${e?.message ?? ''}`.toLowerCase()
}

export class GoogleSearchClient implements SearchClient {
  private tok: { value: string; exp: number } | null = null
  constructor(private account: ServiceAccount, private deps: GoogleDeps = realGoogleDeps()) {}

  async token(): Promise<string> {
    if (this.tok && this.tok.exp - 60_000 > this.deps.now()) return this.tok.value
    const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signAssertion(this.account, Math.floor(this.deps.now() / 1000)) })
    let r: Response
    try { r = await this.deps.fetch(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(20_000) }) }
    catch { throw new GoogleError('network', 'HyperProx could not reach Google. Check this server\'s internet connection.') }
    const j: any = await r.json().catch(() => null)
    if (!r.ok || typeof j?.access_token !== 'string') {
      const why = String(j?.error ?? '')
      throw new GoogleError('auth', why === 'invalid_grant'
        ? 'Google rejected this key. It may have been deleted or disabled in Google Cloud, or this server\'s clock is wrong. Download a new key and paste it again.'
        : 'Google did not accept this key. Download a new JSON key for the service account and paste it again.', r.status)
    }
    this.tok = { value: j.access_token, exp: this.deps.now() + Number(j.expires_in ?? 3600) * 1000 }
    return this.tok.value
  }

  private async call(url: string, init: { method: string; body?: string }): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.token()
      let r: Response
      try {
        r = await this.deps.fetch(url, { method: init.method, headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) }, body: init.body, signal: AbortSignal.timeout(60_000) })
      } catch {
        if (attempt < 2) { await this.deps.sleep(1000 * 2 ** attempt); continue }
        throw new GoogleError('network', 'HyperProx could not reach Google. Check this server\'s internet connection.')
      }
      if ((r.status === 429 || r.status >= 500) && attempt < 3) { await this.deps.sleep(1000 * 2 ** attempt); continue }
      const j: any = await r.json().catch(() => null)
      if (r.ok) return j
      const why = reasonOf(j)
      if (r.status === 429) throw new GoogleError('quota', 'Google\'s request limit was reached. HyperProx will try again later.', 429)
      if (r.status === 403 && /(accessnotconfigured|has not been used|is disabled|service_disabled|api.*not.*enabled)/.test(why))
        throw new GoogleError('api-disabled', 'The Google Search Console API is not turned on for this Google Cloud project. Open the API page, press Enable, then check again.', 403)
      if (r.status === 403) throw new GoogleError('denied', 'Google says this service account is not allowed to read that property. Add its email as a user in Search Console, then check again.', 403)
      if (r.status === 404) throw new GoogleError('not-found', 'Google does not know that property. Check it is spelled the same way in Search Console.', 404)
      if (r.status === 401) { this.tok = null; if (attempt < 1) continue; throw new GoogleError('auth', 'Google did not accept this key. Download a new JSON key for the service account and paste it again.', 401) }
      throw new GoogleError('other', `Google answered with an error (${r.status}).`, r.status)
    }
  }

  async listProperties(): Promise<Property[]> {
    const j = await this.call(`${API}/sites`, { method: 'GET' })
    return (Array.isArray(j?.siteEntry) ? j.siteEntry : []).map((s: any) => ({ siteUrl: String(s.siteUrl), permissionLevel: String(s.permissionLevel ?? '') }))
  }

  async query(property: string, body: QueryBody): Promise<SearchRow[]> {
    const j = await this.call(`${API}/sites/${encodeURIComponent(property)}/searchAnalytics/query`, { method: 'POST', body: JSON.stringify(body) })
    return (Array.isArray(j?.rows) ? j.rows : []).map((r: any) => ({
      keys: (r.keys ?? []).map(String), clicks: Number(r.clicks ?? 0), impressions: Number(r.impressions ?? 0), ctr: Number(r.ctr ?? 0), position: Number(r.position ?? 0),
    }))
  }
}
