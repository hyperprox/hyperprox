// =============================================================================
//  HyperProx — CrowdSec: the plug-in's own connection to a Local API
//
//  CrowdSec's Local API signs a machine in with a login and a password and hands back a short-lived token. Both are
//  read from the vault here and go only to the address saved beside them (redirects are never followed, see
//  fetchWithTimeout). The token is kept in memory for a few minutes and is never returned, logged or put in an error.
//  Only /v1/ paths are ever asked for.
// =============================================================================

import { fetchWithTimeout, getSettings } from '../plugin-host'
import type { LapiClient } from './service'

type Fetcher = typeof fetchWithTimeout

const API = /^\/v1\/[A-Za-z0-9._~%!$&'()*+,;=:@\/?-]*$/

export function makeClient(baseUrl: string, machine: string, password: string, fetcher: Fetcher = fetchWithTimeout): LapiClient {
  const base = baseUrl.trim().replace(/\/+$/, '')
  let token: { value: string; until: number } | null = null
  const url = (path: string) => {
    if (!API.test(path) || path.includes('..') || path.includes('//')) throw new Error('CrowdSec was asked for something outside its API.')
    return base + path
  }
  async function login(): Promise<string> {
    const res = await fetcher(`${base}/v1/watchers/login`, { 'Content-Type': 'application/json', Accept: 'application/json' }, false, 'POST',
      { machine_id: machine, password, scenarios: [] }, 15_000)
    if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? 'CrowdSec refused the login. Check the machine name and password in the plug-in\'s settings.' : `CrowdSec returned HTTP ${res.status}`)
    let t: unknown
    try { t = JSON.parse(await res.text())?.token } catch { t = null }
    if (typeof t !== 'string' || !t) throw new Error('CrowdSec did not return a sign-in token.')
    token = { value: t, until: Date.now() + 10 * 60_000 }
    return t
  }
  async function call(method: 'GET' | 'POST' | 'DELETE', path: string, body: Record<string, unknown> | Array<Record<string, unknown>> | undefined, t: number, maxBytes: number, again = true): Promise<any> {
    const tk = token && token.until > Date.now() ? token.value : await login()
    const res = await fetcher(url(path), { Authorization: `Bearer ${tk}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, false, method, body as Record<string, unknown> | undefined, t, maxBytes)
    if (res.status === 401 && again) { token = null; return call(method, path, body, t, maxBytes, false) }
    if (!res.ok) throw new Error(`CrowdSec returned HTTP ${res.status}`)
    const text = (await res.buffer()).toString('utf8')
    if (!text.trim()) return null
    try { return JSON.parse(text) } catch { return null }
  }
  return {
    get: (path, t = 20_000, maxBytes = 8 * 1024 * 1024) => call('GET', path, undefined, t, maxBytes),
    post: (path, body, t = 20_000) => call('POST', path, body, t, 1024 * 1024),
    del: (path, t = 20_000) => call('DELETE', path, undefined, t, 1024 * 1024),
  }
}

export interface Connection { client: LapiClient; url: string; guest: { node: string; vmid: number } | null }

/** The connection the vault holds, or null when the address, machine or password is missing. */
export async function realConnection(): Promise<Connection | null> {
  const s = await getSettings('crowdsec')
  if (!s.url?.trim() || !s.machine?.trim() || !s.password) return null
  const g = /^([A-Za-z0-9][A-Za-z0-9.-]{0,62}):(\d{3,9})$/.exec(String(s.guest ?? '').trim())
  return { client: makeClient(s.url, s.machine.trim(), s.password), url: s.url.trim(), guest: g ? { node: g[1], vmid: Number(g[2]) } : null }
}
