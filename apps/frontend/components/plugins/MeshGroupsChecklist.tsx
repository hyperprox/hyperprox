'use client'
// "Device groups HyperProx may open", in the MeshCentral plug-in's settings (admins only). HyperProx opens desktops,
// terminals and files only in the ticked groups. The list was seeded with every group the login could see when it was
// first used, so nothing that worked stops working; groups HyperProx's own account creates are always ticked. Saving
// is confirmed in the page and written to the audit log (POST /api/plugins/meshcentral/groups/allowed). Shown only
// while the plug-in is connected to a MeshCentral server (one from the Catalogue or one run elsewhere).

import { useEffect, useState } from 'react'
import { apiJson, atLeast } from '@/lib/api'
import { useSession } from '@/lib/session'
import { CANCELLED_CODE } from '@/lib/confirm-bus'

export interface MeshGroupRow { id: string; name: string; total: number; allowed: boolean; auto: boolean }

export function MeshGroupsChecklistView({ title, groups, ticked, onTick, onSave, busy, note }: {
  title?: string; groups: MeshGroupRow[]; ticked: Set<string>; onTick: (id: string, on: boolean) => void; onSave: () => void; busy: boolean; note?: string | null
}) {
  return (
    <fieldset aria-label="Device groups HyperProx may open" className="border-t px-6 py-4 text-[13px]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text-soft)' }}>
      <div className="mb-1 font-mono text-[11px] uppercase tracking-wide" style={{ color: 'var(--text-dim)' }}>Device groups HyperProx may open{title ? ` · ${title}` : ''}</div>
      <p className="mb-2 text-[12px]">Desktop, terminal and files open only on machines in the ticked groups. Groups HyperProx creates are always included.</p>
      <ul className="space-y-1">
        {groups.map(g => (
          <li key={g.id}>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={g.auto || ticked.has(g.id)} disabled={g.auto || busy} onChange={e => onTick(g.id, e.target.checked)} />
              <span>{g.name}</span>
              <span style={{ color: 'var(--text-dim)' }}>· {g.total} machine{g.total === 1 ? '' : 's'}{g.auto ? ' · created by HyperProx' : ''}</span>
            </label>
          </li>
        ))}
      </ul>
      <div className="mt-2 flex items-center gap-2">
        <button type="button" className="rounded border px-3 py-1" style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }} disabled={busy} onClick={onSave}>Save groups</button>
        {note && <span role="status" className="text-[12px]">{note}</span>}
      </div>
    </fieldset>
  )
}

export function MeshGroupsChecklist({ serverId, serverName }: { serverId?: string; serverName?: string } = {}) {
  const admin = atLeast(useSession().role, 'admin')
  const [groups, setGroups] = useState<MeshGroupRow[] | null>(null)
  const [ticked, setTicked] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  useEffect(() => {
    if (!admin) return
    void apiJson<{ data: { groups: MeshGroupRow[] } }>(`/api/plugins/meshcentral/groups${serverId ? `?serverId=${encodeURIComponent(serverId)}` : ''}`).then(r => {
      if (r.ok && r.body?.data) { setGroups(r.body.data.groups); setTicked(new Set(r.body.data.groups.filter(g => g.allowed && !g.auto).map(g => g.id))) }
    })
  }, [admin, serverId])
  // Not an admin, or MeshCentral cannot be read right now: nothing is shown (the settings above still work).
  if (!admin || !groups || groups.length === 0) return null
  return <MeshGroupsChecklistView title={serverName} groups={groups} ticked={ticked} busy={busy} note={note}
    onTick={(id, on) => setTicked(prev => { const n = new Set(prev); if (on) n.add(id); else n.delete(id); return n })}
    onSave={async () => {
      setBusy(true); setNote(null)
      const r = await apiJson('/api/plugins/meshcentral/groups/allowed', 'POST', { groupIds: [...ticked], ...(serverId ? { serverId } : {}) })
      setBusy(false)
      setNote(r.code === CANCELLED_CODE ? null : r.ok ? 'Saved.' : r.error ?? 'That did not save.')
    }} />
}
