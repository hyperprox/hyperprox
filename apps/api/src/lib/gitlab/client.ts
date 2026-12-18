// =============================================================================
//  HyperProx — GitLab: the plug-in's own connection
//
//  The token is read from the vault here and goes only in the PRIVATE-TOKEN header of a request to the address saved
//  next to it. It is never returned, logged or put in an error. Redirects are not followed (fetchWithTimeout), so the
//  token cannot be carried off to another address. Plain text (job logs) and bytes (artifact archives, screenshots)
//  are read through the same one door.
// =============================================================================

import { fetchWithTimeout, getSettings } from '../plugin-host'
import type { GitlabClient } from './service'

type Fetcher = typeof fetchWithTimeout

const API = /^\/api\/v4\/[A-Za-z0-9._~%!$&'()*+,;=:@\/?[\]-]*$/

export function makeClient(baseUrl: string, token: string, fetcher: Fetcher = fetchWithTimeout, insecure = false): GitlabClient {
  const base = baseUrl.trim().replace(/\/+$/, '')
  const url = (path: string) => {
    if (!API.test(path) || path.includes('..') || path.includes('//')) throw new Error('GitLab was asked for something outside its API.')
    return base + path
  }
  const headers = (extra: Record<string, string> = {}) => ({ 'PRIVATE-TOKEN': token, Accept: 'application/json', ...extra })
  // A refusal keeps GitLab's own reason (its JSON "message" or "error"), so callers can say why, not just the status.
  const need = async (res: { ok: boolean; status: number; text?: () => Promise<string> }) => {
    if (res.ok) return
    const body = await Promise.resolve().then(() => res.text?.() ?? '').catch(() => '')
    throw gitlabHttpError(res.status, body)
  }
  return {
    async get(path, t = 15_000) {
      const res = await fetcher(url(path), headers(), insecure, 'GET', undefined, t, 8 * 1024 * 1024)
      await need(res)
      try { return JSON.parse((await res.buffer()).toString('utf8')) } catch { throw new Error('GitLab did not return JSON') }
    },
    async text(path, t = 15_000, maxBytes = 2 * 1024 * 1024) {
      const res = await fetcher(url(path), headers({ Accept: 'text/plain' }), insecure, 'GET', undefined, t, maxBytes)
      await need(res)
      return (await res.buffer()).toString('utf8')
    },
    async bytes(path, t = 20_000, maxBytes = 4 * 1024 * 1024) {
      const res = await fetcher(url(path), headers({ Accept: '*/*' }), insecure, 'GET', undefined, t, maxBytes)
      await need(res)
      return { contentType: res.contentType ?? 'application/octet-stream', body: await res.buffer() }
    },
    async post(path, body, t = 20_000) {
      const res = await fetcher(url(path), headers(body ? { 'Content-Type': 'application/json' } : {}), insecure, 'POST', body ?? undefined, t)
      await need(res)
      const text = await res.text()
      if (!text.trim()) return null
      try { return JSON.parse(text) } catch { return null }
    },
    async del(path, t = 20_000) {
      const res = await fetcher(url(path), headers(), insecure, 'DELETE', undefined, t)
      await need(res)
    },
    async put(path, body, t = 20_000) {
      const res = await fetcher(url(path), headers({ 'Content-Type': 'application/json' }), insecure, 'PUT', body, t)
      await need(res)
      const text = await res.text()
      if (!text.trim()) return null
      try { return JSON.parse(text) } catch { return null }
    },
  }
}

/** GitLab's reason for a refusal, flattened to one short line: {"message":{"url":["is blocked: ..."]}} -> "url is blocked: ...". */
export function gitlabReason(body: string): string {
  let j: any
  try { j = JSON.parse(body) } catch { return '' }
  const flat = (v: unknown, key = ''): string[] => typeof v === 'string' ? [key ? `${key} ${v}` : v]
    : Array.isArray(v) ? v.flatMap(x => flat(x, key))
    : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => flat(x, k === 'base' ? '' : k)) : []
  const parts = flat(j?.message ?? j?.error ?? '')
  // eslint-disable-next-line no-control-regex
  return parts.join('; ').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200)
}

/** The error a refused GitLab call throws: the message keeps its "GitLab returned HTTP n" shape; status and reason ride along. */
export function gitlabHttpError(status: number, body: string): Error & { status: number; reason: string } {
  return Object.assign(new Error(`GitLab returned HTTP ${status}`), { status, reason: gitlabReason(body) })
}

export interface Connection { client: GitlabClient; actionsAllowed: boolean; url: string }

/** The connection the vault holds, or null when the address or token is missing. Throws only when the vault cannot be read. */
export async function realConnection(): Promise<Connection | null> {
  const s = await getSettings('gitlab')
  if (!s.url?.trim() || !s.token) return null
  return { client: makeClient(s.url, s.token), actionsAllowed: s.actions === 'yes', url: s.url.trim() }
}

