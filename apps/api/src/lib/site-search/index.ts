// =============================================================================
//  HyperProx — Search Console for sites: wiring
//
//  The key lives in the vault (category "search", provider "google-search-console"): the credential store reads it
//  from the unlock cache and never from disk. startSearchSync() is the daily read, started with the site
//  metrics collector.
// =============================================================================

import { getCredential, setCredential, deleteProviderCredentials } from '../credentials'
import { listSites } from '../sites'
import { GoogleSearchClient, parseServiceAccount, type SearchClient } from './google'
import { searchStore, type SearchStore } from './store'
import { syncSite, due, type SyncDeps } from './sync'

export const KEY_CATEGORY = 'search'
export const KEY_PROVIDER = 'google-search-console'
export const KEY_FIELD = 'service_account_json'

export const readKey = (): Promise<string | null> => getCredential(KEY_CATEGORY, KEY_PROVIDER, KEY_FIELD)
export const saveKey = (raw: string): Promise<void> => setCredential(KEY_CATEGORY, KEY_PROVIDER, KEY_FIELD, raw)
export const clearKey = (): Promise<void> => deleteProviderCredentials(KEY_CATEGORY, KEY_PROVIDER)

export function makeClient(raw: string): { client: SearchClient; email: string } | null {
  const p = parseServiceAccount(raw)
  return p.ok ? { client: new GoogleSearchClient(p.account), email: p.account.email } : null
}

export function realSyncDeps(log: (m: string) => void = () => {}, store: SearchStore = searchStore()): SyncDeps {
  return { store, key: readKey, client: makeClient, now: () => new Date(), sleep: ms => new Promise(r => setTimeout(r, ms)), log }
}

const HOUR = 3_600_000

/** An hour-by-hour look: every site that is due is read, one at a time. Returns the stop function. */
export function startSearchSync(log: (m: string) => void = () => {}, deps: () => SyncDeps = () => realSyncDeps(log)): () => void {
  let stopped = false
  const tick = async () => {
    try {
      const d = deps()
      if (stopped || !(await d.store.getAccount())) return
      for (const s of await listSites()) {
        if (stopped) return
        if (!s.domain && !s.url) continue
        if (due(await d.store.getState(s.id), d.now().getTime())) await syncSite(d, s)
      }
      await d.store.prune(d.now())
    } catch (e) { log(`[site-search] daily read failed: ${(e as Error).name}`) }
  }
  const first = setTimeout(() => void tick(), 2 * 60_000)
  const every = setInterval(() => void tick(), HOUR)
  first.unref?.(); every.unref?.()
  return () => { stopped = true; clearTimeout(first); clearInterval(every) }
}
