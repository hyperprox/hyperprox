// MeshCentral's own terminal or file browser for one machine, opened in a new tab. HyperProx asks its API for the
// address (operator only, audited); the person signs in to MeshCentral there, and HyperProx's login is never in it.

/**
 * Opens the tab first, while the click still counts as the person's own (a browser blocks a tab opened after an
 * await), then points it at the address. Throws with the API's reason, after closing the empty tab.
 */
export async function openMeshLink(server: string | undefined, deviceId: string, view: 'terminal' | 'files'): Promise<void> {
  const tab = typeof window !== 'undefined' ? window.open('', '_blank') : null
  try {
    const r = await fetch('/api/plugins/meshcentral/devices/link', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId, view, ...(server ? { serverId: server } : {}) }),
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok || !j?.success || typeof j.data?.url !== 'string') throw new Error(j?.error ?? `HTTP ${r.status}`)
    if (tab) { tab.opener = null; tab.location.href = j.data.url } else window.location.href = j.data.url
  } catch (e) {
    tab?.close()
    throw e
  }
}

/** The Deck address that opens a Deck host's terminal (`?open=`) or a MeshCentral machine's desktop (`?desktop=`). */
export const deckTerminalHref = (hostId: string) => `/terminal?open=${encodeURIComponent(hostId)}`
/** `server` is the MeshCentral server's id; links made before several servers existed have none and still work with one server. */
export const deckDesktopHref = (server: string | undefined, deviceId: string) => `/terminal?desktop=${encodeURIComponent(deviceId)}${server ? `&server=${encodeURIComponent(server)}` : ''}`
