'use client'

// =============================================================================
//  HyperProx — MeshCentral "Connect automatically" (admin)
//
//  One button instead of a login token to copy: HyperProx finds MeshCentral in its guest, lists the device groups,
//  and on the admin's pick creates (or resets) its own limited `hyperprox` account there (POST
//  /api/plugins/meshcentral/account/auto). The API asks for the in-page confirmation itself (lib/confirm-bus.ts shows
//  it); the login goes straight into the vault and never comes to the browser.
// =============================================================================

import { useState } from 'react'
import { apiJson } from '@/lib/api'
import { CANCELLED_CODE } from '@/lib/confirm-bus'
import { styles as s } from '@/components/visual/kit'

export interface MeshServerView { vmid: number; name: string; node: string }
export interface MeshGroupView { id: string; name: string }
export interface AutoConnectDone { user: string; group: string; server: MeshServerView; reset: boolean; publicUrl: boolean }

export type AutoConnectState =
  | { step: 'idle' }
  | { step: 'looking' }
  | { step: 'servers'; servers: MeshServerView[] }
  | { step: 'groups'; server: MeshServerView; groups: MeshGroupView[]; pick: string }
  | { step: 'working'; server: MeshServerView; groups: MeshGroupView[]; pick: string }
  | { step: 'done'; done: AutoConnectDone }
  | { step: 'failed'; error: string }

export const AUTO_LABEL = 'Connect automatically'

/** What the admin is told once it worked. */
export function autoConnectResultText(d: AutoConnectDone): string {
  const head = `Connected. HyperProx ${d.reset ? 'reset' : 'created'} its own MeshCentral account "${d.user}" on ${d.server.name}, `
    + `allowed remote control of "${d.group}" only, and keeps its login in the vault.`
  return d.publicUrl ? head : `${head} Add MeshCentral's public URL in the plug-in's settings so HyperProx can sign in.`
}

export function MeshAutoConnectView({ state, onStart, onServer, onPick, onCreate, onClose }: {
  state: AutoConnectState
  onStart: () => void
  onServer: (vmid: number) => void
  onPick: (groupId: string) => void
  onCreate: () => void
  onClose: () => void
}) {
  const busy = state.step === 'looking' || state.step === 'working'
  return (
    <div data-testid="mesh-auto-connect" style={{ marginTop: 12 }}>
      {(state.step === 'idle' || state.step === 'looking' || state.step === 'failed') && (
        <>
          <button type="button" className={s.btn} disabled={busy} onClick={onStart}>{state.step === 'looking' ? 'Looking for MeshCentral...' : AUTO_LABEL}</button>
          <p className={s.note} style={{ color: 'var(--text-muted)', margin: '6px 0 0' }}>
            HyperProx makes its own MeshCentral account, allowed only remote control of one device group, and keeps the login in the vault. Nothing to type.
          </p>
        </>
      )}
      {state.step === 'servers' && (
        <div role="group" aria-label="Which MeshCentral">
          <p style={{ margin: '0 0 6px' }}>MeshCentral runs in more than one guest. Which one?</p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {state.servers.map(x => <button key={x.vmid} type="button" className={s.btn} onClick={() => onServer(x.vmid)}>{x.name} ({x.vmid})</button>)}
            <button type="button" className={s.btn} onClick={onClose}>Cancel</button>
          </div>
        </div>
      )}
      {(state.step === 'groups' || state.step === 'working') && (
        <div role="group" aria-label="Device group for HyperProx">
          {state.groups.length === 0
            ? <p style={{ margin: '0 0 6px' }}>MeshCentral on {state.server.name} has no device groups yet. Make one in MeshCentral, then try again.</p>
            : (
              <label style={{ display: 'block', margin: '0 0 6px' }}>
                Which device group may HyperProx control?{' '}
                <select value={state.pick} disabled={busy} onChange={e => onPick(e.target.value)} aria-label="Device group">
                  {state.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                </select>
              </label>
            )}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {state.groups.length > 0 && (
              <button type="button" className={s.btn} disabled={busy || !state.pick} onClick={onCreate}>
                {state.step === 'working' ? 'Connecting...' : 'Create the hyperprox account'}
              </button>
            )}
            <button type="button" className={s.btn} disabled={busy} onClick={onClose}>Cancel</button>
          </div>
        </div>
      )}
      {state.step === 'done' && <p role="status" style={{ margin: 0, color: 'var(--good)' }}>{autoConnectResultText(state.done)}</p>}
      {state.step === 'failed' && <p role="alert" style={{ margin: '6px 0 0', color: 'var(--crit-soft)' }}>{state.error}</p>}
    </div>
  )
}

export function MeshAutoConnect({ onConnected }: { onConnected: () => void }) {
  const [state, setState] = useState<AutoConnectState>({ step: 'idle' })

  const look = async (vmid?: number) => {
    setState({ step: 'looking' })
    const r = await apiJson<{ data: { server?: MeshServerView; servers: MeshServerView[]; groups: MeshGroupView[] } }>(
      '/api/plugins/meshcentral/account/groups', 'POST', vmid ? { vmid } : {})
    const d = r.body?.data
    if (!r.ok || !d) return setState({ step: 'failed', error: r.error ?? 'HyperProx could not find MeshCentral.' })
    if (!d.server) return setState({ step: 'servers', servers: d.servers })
    setState({ step: 'groups', server: d.server, groups: d.groups, pick: d.groups[0]?.id ?? '' })
  }

  const create = async () => {
    if (state.step !== 'groups') return
    const { server, groups, pick } = state
    setState({ step: 'working', server, groups, pick })
    const groupName = groups.find(g => g.id === pick)?.name
    // The API answers confirm_required first; the shared dialog shows what will happen and sends it again on Confirm.
    const r = await apiJson<{ data: AutoConnectDone }>('/api/plugins/meshcentral/account/auto', 'POST', { vmid: server.vmid, groupId: pick, groupName })
    if (r.code === CANCELLED_CODE) return setState({ step: 'groups', server, groups, pick })
    if (!r.ok || !r.body?.data) return setState({ step: 'failed', error: r.error ?? 'The account was not made.' })
    setState({ step: 'done', done: r.body.data })
    onConnected()
  }

  return (
    <MeshAutoConnectView
      state={state}
      onStart={() => void look()}
      onServer={vmid => void look(vmid)}
      onPick={pick => setState(x => x.step === 'groups' ? { ...x, pick } : x)}
      onCreate={() => void create()}
      onClose={() => setState({ step: 'idle' })}
    />
  )
}
