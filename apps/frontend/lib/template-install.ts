// The guided template install: the small pure rules the card and the wizard share.
//   Where a template can go, what the card says about it, and the choice remembered between visits.

export interface StoreOption { storage: string; node: string; shared: boolean; freeGb: number; type: string; count: number; discouraged: boolean; why: string }
export interface Copy { volid: string; storage: string; ctime: number }
export interface Downloaded { storage: string; node: string; size: number; ctime?: number }

/** A template's volume id. A copy already on a storage is used as it is (the download is skipped); otherwise the chosen storage's. */
export function sourceVolid(file: string, existing: Copy[], storage: string): string {
  return existing.find(c => c.storage === storage)?.volid ?? existing[0]?.volid ?? `${storage}:vztmpl/${file}`
}

/** True when the template is already on a storage the chosen node can use, so the install goes straight to creating. */
export const skipsDownload = (existing: Copy[]): boolean => existing.length > 0

const KEY = 'hyperprox.templates.where'
export interface Remembered { node?: string; storage?: string }

export function recall(store: Pick<Storage, 'getItem'> | null | undefined): Remembered {
  try { const v = JSON.parse(store?.getItem(KEY) ?? '{}'); return { ...(typeof v.node === 'string' ? { node: v.node } : {}), ...(typeof v.storage === 'string' ? { storage: v.storage } : {}) } } catch { return {} }
}
export function remember(store: Pick<Storage, 'setItem'> | null | undefined, v: Remembered): void {
  try { store?.setItem(KEY, JSON.stringify({ node: v.node, storage: v.storage })) } catch { /* a private window: nothing is remembered */ }
}

/** The storage to start on: the last choice if it is still offered, else the server's default, else the first listed. */
export function startStorage(stores: StoreOption[], serverDefault: string | null, last: Remembered): string {
  if (last.storage && stores.some(s => s.storage === last.storage && !s.discouraged)) return last.storage
  return serverDefault && stores.some(s => s.storage === serverDefault) ? serverDefault : stores.find(s => !s.discouraged)?.storage ?? ''
}

/** What the card says: where it is and when it was downloaded, or that it is not downloaded. */
export function downloadedText(on: Downloaded[]): string {
  if (!on.length) return 'Not downloaded'
  const d = on[0]
  const when = d.ctime ? ` · ${new Date(d.ctime * 1000).toLocaleDateString()}` : ''
  return `Downloaded on ${d.storage}${on.length > 1 ? ` (+${on.length - 1} more)` : ''}${when}`
}

/** A storage whose name says it is for media, backups or a PBS datastore: never offered for a guest's disk. */
export const mediaLike = (name: string): boolean => /(^|[-_.\s])(media|backups?|bak|pbs|movies?|tv|music|photos?|archive|plex)([-_.\s\d]|$)|^(media|backup|pbs)/i.test(name)
