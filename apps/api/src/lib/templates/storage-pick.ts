// =============================================================================
//  HyperProx — Templates: which storage a container template is downloaded to
//
//  Proxmox lists every storage that has "Container template" ticked, and on a cluster with a media library or a
//  backup target that includes shares nobody wants a template on. This keeps those out of the list, never picks
//  one by default, and defaults to the storage that already holds the most templates (so a new download lands
//  beside the others, not on a store chosen by free space). Pure: the routes read the cluster, this ranks.
// =============================================================================

import type { Target } from './service'
import type { Volume } from './model'

/** A storage whose name says what it is for, and it is not for templates: never listed. */
export const NOT_FOR_TEMPLATES = /(^|[-_.\s])(media|backups?|bak|pbs|movies?|tv|music|photos?|archive|plex|jellyfin|immich)([-_.\s\d]|$)|^(media|backup|pbs)/i
/** Ceph data pools and their file systems: listed last with a warning, never the default. */
export const CEPH_DATA = /ceph/i

export interface StoreChoice {
  storage: string; node: string; shared: boolean; freeGb: number; type: string
  /** Container templates already on it (on this node, or anywhere for a shared one). */
  count: number
  /** Listed, but a poor place for templates: Ceph data. Never the default. */
  discouraged: boolean
  why: string
}

export interface StorePick { stores: StoreChoice[]; default: string | null; hidden: string[] }

/**
 * Rank the template stores usable on `node`. `targets` are the active storages with container templates ticked;
 * `volumes` the templates found on them. Shared stores first, then the ones with the most templates, then the most
 * free space. A storage whose name suggests media or backups is dropped (and named in `hidden`).
 */
export function pickTemplateStores(targets: Target[], volumes: Pick<Volume, 'storage' | 'node' | 'shared' | 'name'>[], node: string): StorePick {
  const hidden: string[] = []
  const stores: StoreChoice[] = []
  for (const t of targets) {
    if (!t.active || !t.content.includes('vztmpl')) continue
    if (!t.shared && t.node !== node) continue
    if (stores.some(s => s.storage === t.storage)) continue
    if (NOT_FOR_TEMPLATES.test(t.storage)) { hidden.push(t.storage); continue }
    const discouraged = CEPH_DATA.test(t.storage) || CEPH_DATA.test(t.type ?? '')
    const count = volumes.filter(v => v.storage === t.storage && /\.tar\.(gz|xz|zst)$/.test(v.name) && (v.shared || v.node === node)).length
    stores.push({
      storage: t.storage, node: t.shared ? node : t.node, shared: t.shared, freeGb: t.freeGb, type: t.type ?? '', count, discouraged,
      why: discouraged ? 'Ceph data: templates fit better on a plain template storage.' : count ? `${count} template${count === 1 ? '' : 's'} already here` : t.shared ? 'shared by every node' : `local to ${t.node}`,
    })
  }
  stores.sort((a, b) =>
    Number(a.discouraged) - Number(b.discouraged) || Number(b.shared) - Number(a.shared) || b.count - a.count || b.freeGb - a.freeGb || a.storage.localeCompare(b.storage))
  // The default is the store holding most templates; with none anywhere, the first in order. Never a discouraged one.
  const usable = stores.filter(s => !s.discouraged)
  const best = [...usable].sort((a, b) => b.count - a.count || Number(b.shared) - Number(a.shared) || b.freeGb - a.freeGb || a.storage.localeCompare(b.storage))[0]
  return { stores, default: best?.storage ?? null, hidden }
}

/** Where a template is already downloaded and usable on `node` (a shared storage counts on every node). */
export function existingCopies(file: string, volumes: Array<Pick<Volume, 'storage' | 'node' | 'shared' | 'name' | 'volid' | 'ctime'>>, node: string): Array<{ volid: string; storage: string; ctime: number }> {
  return volumes.filter(v => v.name === file && (v.shared || v.node === node)).map(v => ({ volid: v.volid, storage: v.storage, ctime: v.ctime }))
}
