// The Deck's session sources.
//
// Everything the session tree lists comes from a SessionSource: the cluster's guests, hosts added by hand, connected
// remote servers, and (separately built) device sources such as MeshCentral. A source is plain data plus an `open`
// hook, so adding one means returning one more object from the page, with no change to the tree, the details pane or
// the saved-session bookkeeping, which all work on DeckEntry.

/** What can be done with an entry. A source lists only the actions it supports. */
export type DeckAction = 'terminal' | 'files' | 'desktop'

export type DeckKind = 'node' | 'lxc' | 'qemu' | 'manual' | 'device'

export interface DeckEntry {
  /** Unique across all sources. Saved sessions (favourites, folders, tags) are keyed on it, so it must be stable. */
  id: string
  sourceId: string
  name: string
  /** Heading inside the source: a node name, a remote's name, a device group. */
  group: string
  kind: DeckKind
  /** 'running' | 'stopped' | anything else the source reports; drawn as the status dot. */
  status: string
  address: string | null
  port: number
  /** One line under the name: "CT 101", "10.20.0.5:22". */
  subtitle?: string
  /** True when connecting needs a login or access that is not set up yet. */
  needsSetup?: boolean
  actions: DeckAction[]
}

export interface SessionSource {
  id: string
  label: string
  /** Lower sorts first in the tree. */
  order: number
  loading?: boolean
  /** Shown under the heading while the source has nothing. A source without one is hidden when empty. */
  emptyHint?: string
  entries: DeckEntry[]
  /** Called when the person picks an action on one of this source's entries. Return false if not handled. */
  open: (entry: DeckEntry, action: DeckAction) => boolean | void
}

export function allEntries(sources: SessionSource[]): DeckEntry[] {
  return sources.flatMap(s => s.entries)
}

export function findEntry(sources: SessionSource[], id: string | null): DeckEntry | null {
  if (!id) return null
  return allEntries(sources).find(e => e.id === id) ?? null
}
