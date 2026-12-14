// =============================================================================
//  HyperProx — Search Console numbers: where they live
//
//  Postgres in production (SiteSearchRow, SiteSearchState), memory in tests. One row per site, day, dimension
//  and key: dimension "total" (key "") is the whole day; "query", "page", "country" and "device" are its parts.
//  Rows older than 16 months (Google's own limit) are pruned.
// =============================================================================

import type { PrismaClient } from '@prisma/client'

export const DIMS = ['total', 'query', 'page', 'country', 'device'] as const
export type Dim = typeof DIMS[number]
export const KEEP_DAYS = 500
const DAY = 86_400_000

export interface SearchRowOut { day: string; key: string; clicks: number; impressions: number; position: number }

export type SyncCode = 'ok' | 'no-key' | 'locked' | 'no-property' | 'bad-key' | 'auth' | 'api-disabled' | 'denied' | 'not-found' | 'quota' | 'network' | 'other'

export interface SearchState {
  /** The property this site reads ("sc-domain:example.com" or a URL prefix); null until one matches. */
  property: string | null
  status: 'idle' | 'syncing'
  progress: { done: number; total: number; what: string } | null
  /** Last attempt (ms) and last success (ms). */
  lastTryAt: number | null
  lastOkAt: number | null
  /** Newest day Google has given us (YYYY-MM-DD). */
  dataThrough: string | null
  /** The 16-month history has been read once. */
  backfilled: boolean
  /** What went wrong on the last attempt, in plain words. */
  problem: { code: SyncCode; message: string } | null
}
export const emptyState = (): SearchState => ({ property: null, status: 'idle', progress: null, lastTryAt: null, lastOkAt: null, dataThrough: null, backfilled: false, problem: null })

/** The service account, shared by every site: only its email (not secret) is kept here, the key is in the vault. */
export interface AccountInfo { email: string; savedAt: number }
export const ACCOUNT_ID = '__account'

export interface SearchStore {
  getState(siteId: string): Promise<SearchState | null>
  putState(siteId: string, s: SearchState): Promise<void>
  getAccount(): Promise<AccountInfo | null>
  putAccount(a: AccountInfo | null): Promise<void>
  /** Replace every row of a dimension in [from, to] (YYYY-MM-DD) with `rows`. */
  replaceRange(siteId: string, dim: Dim, from: string, to: string, rows: SearchRowOut[]): Promise<void>
  rows(siteId: string, dim: Dim, from: string, to: string): Promise<SearchRowOut[]>
  prune(now: Date): Promise<number>
  deleteSite(siteId: string): Promise<void>
  deleteAll(): Promise<void>
}

const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`)
const dayStr = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export class MemorySearchStore implements SearchStore {
  states = new Map<string, any>()
  data = new Map<string, SearchRowOut>()   // site|dim|day|key
  private k = (s: string, d: string, day: string, key: string) => `${s}|${d}|${day}|${key}`
  async getState(id: string) { const s = this.states.get(id); return s ? structuredClone(s) as SearchState : null }
  async putState(id: string, s: SearchState) { this.states.set(id, structuredClone(s)) }
  async getAccount() { const a = this.states.get(ACCOUNT_ID); return a ? structuredClone(a) as AccountInfo : null }
  async putAccount(a: AccountInfo | null) { if (a) this.states.set(ACCOUNT_ID, structuredClone(a)); else this.states.delete(ACCOUNT_ID) }
  async replaceRange(siteId: string, dim: Dim, from: string, to: string, rows: SearchRowOut[]) {
    for (const [k, v] of [...this.data]) { const [s, d] = k.split('|'); if (s === siteId && d === dim && v.day >= from && v.day <= to) this.data.delete(k) }
    for (const r of rows) this.data.set(this.k(siteId, dim, r.day, r.key), { ...r })
  }
  async rows(siteId: string, dim: Dim, from: string, to: string) {
    const out: SearchRowOut[] = []
    for (const [k, v] of this.data) { const [s, d] = k.split('|'); if (s === siteId && d === dim && v.day >= from && v.day <= to) out.push({ ...v }) }
    return out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
  }
  async prune(now: Date) {
    const cut = dayStr(now.getTime() - KEEP_DAYS * DAY); let n = 0
    for (const [k, v] of [...this.data]) if (v.day < cut) { this.data.delete(k); n++ }
    return n
  }
  async deleteSite(siteId: string) {
    this.states.delete(siteId)
    for (const k of [...this.data.keys()]) if (k.startsWith(`${siteId}|`)) this.data.delete(k)
  }
  async deleteAll() { this.states.clear(); this.data.clear() }
}

export class PrismaSearchStore implements SearchStore {
  constructor(private db: PrismaClient) {}
  private get p(): any { return this.db as any }
  async getState(siteId: string) {
    const r = await this.p.siteSearchState.findUnique({ where: { siteId } })
    return r ? ({ ...emptyState(), ...(r.data as object) } as SearchState) : null
  }
  async putState(siteId: string, s: SearchState) {
    await this.p.siteSearchState.upsert({ where: { siteId }, create: { siteId, data: s as any }, update: { data: s as any } })
  }
  async getAccount() {
    const r = await this.p.siteSearchState.findUnique({ where: { siteId: ACCOUNT_ID } })
    return r ? (r.data as AccountInfo) : null
  }
  async putAccount(a: AccountInfo | null) {
    if (!a) { await this.p.siteSearchState.deleteMany({ where: { siteId: ACCOUNT_ID } }); return }
    await this.p.siteSearchState.upsert({ where: { siteId: ACCOUNT_ID }, create: { siteId: ACCOUNT_ID, data: a as any }, update: { data: a as any } })
  }
  async replaceRange(siteId: string, dim: Dim, from: string, to: string, rows: SearchRowOut[]) {
    await this.db.$transaction(async (tx: any) => {
      await tx.siteSearchRow.deleteMany({ where: { siteId, dim, day: { gte: new Date(dayMs(from)), lte: new Date(dayMs(to)) } } })
      for (let i = 0; i < rows.length; i += 2000) {
        await tx.siteSearchRow.createMany({
          data: rows.slice(i, i + 2000).map(r => ({ siteId, dim, day: new Date(dayMs(r.day)), key: r.key, clicks: Math.round(r.clicks), impressions: Math.round(r.impressions), position: r.position })),
          skipDuplicates: true,
        })
      }
    }, { timeout: 120_000 })
  }
  async rows(siteId: string, dim: Dim, from: string, to: string) {
    const rs = await this.p.siteSearchRow.findMany({ where: { siteId, dim, day: { gte: new Date(dayMs(from)), lte: new Date(dayMs(to)) } }, orderBy: { day: 'asc' } })
    return rs.map((r: any) => ({ day: (r.day as Date).toISOString().slice(0, 10), key: r.key as string, clicks: r.clicks as number, impressions: r.impressions as number, position: r.position as number }))
  }
  async prune(now: Date) {
    const r = await this.p.siteSearchRow.deleteMany({ where: { day: { lt: new Date(now.getTime() - KEEP_DAYS * DAY) } } })
    return Number(r.count ?? 0)
  }
  async deleteSite(siteId: string) {
    await this.p.siteSearchRow.deleteMany({ where: { siteId } })
    await this.p.siteSearchState.deleteMany({ where: { siteId } })
  }
  async deleteAll() { await this.p.siteSearchRow.deleteMany({}); await this.p.siteSearchState.deleteMany({ where: { NOT: { siteId: ACCOUNT_ID } } }) }
}

let store: SearchStore = new MemorySearchStore()
export const searchStore = (): SearchStore => store
export const setSearchStore = (s: SearchStore): void => { store = s }
