// Remote-desktop providers: plug-ins that give the Deck screens beyond the Proxmox console. MeshCentral is one; others
// can implement the same small interface. The Deck never calls a provider's routes unless the provider says it is
// available (its plug-in set up), so without any provider the Deck still has terminals, the VM console and the
// "no desktop, open its terminal" logic, all from Proxmox data.

import type { MeshDevice } from './desktop'
import { openMeshLink } from './mesh-links'

export type DesktopState = 'yes' | 'no' | 'unknown'

export interface RemoteDesktopProvider<D extends { id: string }> {
  id: string
  label: string
  /** True when the provider's plug-in is set up. Nothing else is called until it is. */
  available(): Promise<boolean>
  /** The machines it can reach, or null when it cannot be read now. */
  devices(): Promise<D[] | null>
  /** Whether a machine has a screen. */
  hasDesktop(d: D): DesktopState
  /** Shows the machine's screen; the Deck passes its own way of showing it (the Desktop panel). */
  openDesktop(d: D, show: (d: D) => void): void
  /** Opens the machine's own terminal (for MeshCentral, its page in a new tab). */
  openTerminal(d: D): Promise<void>
  openFiles?(d: D): Promise<void>
}

/**
 * Whether a plug-in is set up and connected in GET /api/plugins's list (its server, from the Catalogue or run
 * elsewhere, has an address and a login). Not connected counts as absent.
 */
export function pluginAvailable(list: unknown, id: string): boolean {
  if (!Array.isArray(list)) return false
  const p = list.find((x: any) => x?.id === id)
  return !!p && p.configured === true && p.connected !== false && p.enabled !== false
}

/** GET /api/plugins once per page load; providers share it. */
let pluginList: Promise<unknown> | null = null
const plugins = (): Promise<unknown> => (pluginList ??= fetch('/api/plugins').then(r => r.json()).then(j => (j?.success ? j.data : null)).catch(() => null))
/** For tests: forget the cached list. */
export const resetPluginList = () => { pluginList = null }

export const meshcentralProvider: RemoteDesktopProvider<MeshDevice> = {
  id: 'meshcentral',
  label: 'MeshCentral',
  available: async () => pluginAvailable(await plugins(), 'meshcentral'),
  devices: async () => {
    const r = await fetch('/api/plugins/meshcentral/devices').then(x => x.json()).catch(() => null)
    return r?.success && r.data?.ok ? r.data.devices : null
  },
  hasDesktop: d => d.desktop ?? 'unknown',
  openDesktop: (d, show) => show(d),
  openTerminal: d => openMeshLink(d.server, d.id, 'terminal'),
  openFiles: d => openMeshLink(d.server, d.id, 'files'),
}
