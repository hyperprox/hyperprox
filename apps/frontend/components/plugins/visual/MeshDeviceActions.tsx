'use client'
// The buttons under one MeshCentral machine on the plug-in page: Open desktop (the Deck's remote-desktop viewer, only
// when the machine has a screen), Open terminal (the Deck host's own terminal when the machine is a Deck host, such as a
// Proxmox guest; otherwise MeshCentral's terminal) and Files (MeshCentral's file browser, when the agent can).
// Operators only, like the desktop itself; MeshCentral's terminal and files are audited by the API.

import { useState } from 'react'
import { NO_DESKTOP } from '@/lib/deck/console'
import { deckDesktopHref, deckTerminalHref, openMeshLink } from '@/lib/deck/mesh-links'
import { styles as s } from '@/components/visual/kit'

export interface MeshActionDevice {
  id: string; server?: string; name: string; online: boolean
  desktop?: 'yes' | 'no' | 'unknown'; terminal?: boolean; files?: boolean; openable?: boolean
}

const ROLE = 'Needs the operator role'

export function MeshDeviceActions({ d, hostId, operator }: {
  d: MeshActionDevice
  /** The Deck host this machine is (matched by network card or name), when there is one. */
  hostId: string | null
  operator: boolean
}) {
  const [err, setErr] = useState<string | null>(null)
  const noDesktop = d.desktop === 'no'
  const link = (view: 'terminal' | 'files') => { setErr(null); openMeshLink(d.server, d.id, view).catch((e: any) => setErr(e?.message ?? 'That did not open.')) }
  const off = d.openable === false ? 'Not in a device group HyperProx may open' : !d.online ? `${d.name} is offline` : null
  const btn = (label: string, why: string | null, act: (() => void) | string, title: string) => {
    const blocked = !operator ? ROLE : why
    if (blocked) return <button type="button" className={s.btn} disabled aria-disabled="true" title={blocked}>{label}</button>
    return typeof act === 'string'
      ? <a className={s.btn} href={act} title={title}>{label}</a>
      : <button type="button" className={s.btn} onClick={act} title={title}>{label}</button>
  }
  const terminalAct = hostId ? deckTerminalHref(hostId) : d.terminal !== false ? () => link('terminal') : null
  return (
    <div role="group" aria-label={`Open ${d.name}`} style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 6 }}>
      {noDesktop && <small role="note" style={{ color: 'var(--text-muted)' }}>{NO_DESKTOP}</small>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        {!noDesktop && btn('Open desktop', off, deckDesktopHref(d.server, d.id), 'Its screen in HyperProx, view-only until you take control')}
        {terminalAct && btn('Open terminal', hostId ? null : off, terminalAct, hostId ? 'Its terminal in the Deck' : 'Its terminal in MeshCentral, in a new tab')}
        {d.files && btn('Files', off, () => link('files'), 'Its files in MeshCentral, in a new tab')}
      </div>
      {err && <small role="alert" style={{ color: 'var(--crit)' }}>{err}</small>}
    </div>
  )
}
