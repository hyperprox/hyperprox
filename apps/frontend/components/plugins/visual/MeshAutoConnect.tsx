'use client'

// =============================================================================
//  HyperProx — MeshCentral "Connect automatically" (admin)
//
//  One button instead of a login token to copy: HyperProx finds MeshCentral in its guest and its device groups. When
//  its own `hyperprox` account already exists, it keeps its rights and HyperProx only renews its password; a new one
//  gets full control of the device groups MeshCentral's admin account created (recommended, the default) or remote
//  control of one group. Never a site
//  administrator. POST /api/plugins/meshcentral/account/auto asks for the in-page confirmation itself
//  (lib/confirm-bus.ts shows it); the login goes straight into the vault and never comes to the browser.
// =============================================================================

import { useState } from 'react'
import { apiJson } from '@/lib/api'
import { CANCELLED_CODE } from '@/lib/confirm-bus'
import { styles as s } from '@/components/visual/kit'

export interface MeshServerView { vmid: number; name: string; node: string; /** A connection already follows this guest. */ known?: boolean }
export interface MeshGroupView { id: string; name: string }
/** kept: the account existed and keeps its rights; full / limited: a new account. */
export type AccountMode = 'kept' | 'full' | 'limited'
export type NewMode = Exclude<AccountMode, 'kept'>
export interface AutoConnectDone { user: string; mode: AccountMode; group?: string; groups?: number; server: MeshServerView; publicUrl: boolean }

interface Pick { server: MeshServerView; groups: MeshGroupView[]; exists: boolean; mode: NewMode; pick: string }
export type AutoConnectState =
  | { step: 'idle' }
  | { step: 'looking' }
  | { step: 'servers'; servers: MeshServerView[] }
  | ({ step: 'groups' } & Pick)
  | ({ step: 'working' } & Pick)
  | { step: 'done'; done: AutoConnectDone }
  | { step: 'failed'; error: string }

export const AUTO_LABEL = 'Connect automatically'
export const MODE_LABELS: Record<NewMode, string> = {
  full: 'Full control of the device groups the admin account created (recommended)',
  limited: 'Limited: remote control only',
}
export const DEFAULT_MODE: NewMode = 'full'

/** What the admin is told once it worked. */
export function autoConnectResultText(d: AutoConnectDone): string {
  const n = d.groups ?? 0
  const head = d.mode === 'kept'
    ? `Connected. HyperProx's MeshCentral account "${d.user}" on ${d.server.name} kept its rights, has a new password, and its login is in the vault.`
    : d.mode === 'full'
      ? `Connected. HyperProx created its own MeshCentral account "${d.user}" on ${d.server.name} with full control of the ${n} device group${n === 1 ? '' : 's'} the admin account created, and keeps its login in the vault.`
      : `Connected. HyperProx created its own MeshCentral account "${d.user}" on ${d.server.name}, allowed remote control of "${d.group ?? ''}" only, and keeps its login in the vault.`
  return d.publicUrl ? head : `${head} Add MeshCentral's public URL in the plug-in's settings so HyperProx can sign in.`
}

export function MeshAutoConnectView({ state, onStart, onServer, onMode, onPick, onCreate, onClose }: {
  state: AutoConnectState
  onStart: () => void
  onServer: (vmid: number) => void
  onMode: (mode: NewMode) => void
  onPick: (groupId: string) => void
  onCreate: () => void
  onClose: () => void
}) {
  const busy = state.step === 'looking' || state.step === 'working'
  const picking = state.step === 'groups' || state.step === 'working' ? state : null
  const canGo = !!picking && (picking.exists || (picking.groups.length > 0 && (picking.mode === 'full' || !!picking.pick)))
  return (
    <div data-testid="mesh-auto-connect" style={{ marginTop: 12 }}>
      {(state.step === 'idle' || state.step === 'looking' || state.step === 'failed') && (
        <>
          <button type="button" className={s.btn} disabled={busy} onClick={onStart}>{state.step === 'looking' ? 'Looking for MeshCentral...' : AUTO_LABEL}</button>
          <p className={s.note} style={{ color: 'var(--text-muted)', margin: '6px 0 0' }}>
            HyperProx makes its own MeshCentral account (or renews the password of the one it has, keeping its rights) and keeps the login in the vault. Nothing to type.
          </p>
        </>
      )}
      {state.step === 'servers' && (
        <div role="group" aria-label="Which MeshCentral">
          <p style={{ margin: '0 0 6px' }}>HyperProx found MeshCentral in {state.servers.length} guests. Pick the ones to connect; each is added as its own server.</p>
          <ul style={{ listStyle: 'none', margin: '0 0 8px', padding: 0, display: 'grid', gap: 6 }}>
            {state.servers.map(x => (
              <li key={x.vmid} data-testid="mesh-found-server" data-known={x.known ? 'yes' : 'no'}
                style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', border: '1px solid var(--border-strong)', borderRadius: 8, padding: '8px 10px', background: 'var(--ground)' }}>
                <span className={s.hdot} data-tone={x.known ? 'good' : 'unknown'} aria-hidden />
                <b style={{ flex: 1, minWidth: 140 }}>{x.name}<small style={{ color: 'var(--text-dim)', fontWeight: 400 }}> · guest {x.vmid} on {x.node}</small></b>
                {x.known && <span className={s.note} style={{ color: 'var(--good)' }}>Already added</span>}
                <button type="button" className={s.btn} aria-label={`${x.known ? 'Renew the login of' : 'Add'} ${x.name}`} onClick={() => onServer(x.vmid)}>{x.known ? 'Renew its login' : 'Add this server'}</button>
              </li>
            ))}
          </ul>
          <button type="button" className={s.btn} onClick={onClose}>Cancel</button>
        </div>
      )}
      {picking && (
        <div role="group" aria-label="What HyperProx may do">
          {picking.exists
            ? <p style={{ margin: '0 0 6px' }}>HyperProx's account "hyperprox" already exists on {picking.server.name}. It keeps its rights and device groups; HyperProx renews its password and keeps the new login in the vault.</p>
            : picking.groups.length === 0
              ? <p style={{ margin: '0 0 6px' }}>MeshCentral on {picking.server.name} has no device groups yet. Make one in MeshCentral, then try again.</p>
              : (
                <fieldset style={{ border: 0, padding: 0, margin: '0 0 6px' }}>
                  <legend style={{ marginBottom: 4 }}>What may HyperProx do?</legend>
                  {(['full', 'limited'] as const).map(m => (
                    <label key={m} style={{ display: 'block' }}>
                      <input type="radio" name="mesh-account-mode" value={m} checked={picking.mode === m} disabled={busy} onChange={() => onMode(m)} />{' '}
                      {MODE_LABELS[m]}
                    </label>
                  ))}
                  {picking.mode === 'limited' && (
                    <label style={{ display: 'block', marginTop: 6 }}>
                      Which device group may HyperProx control?{' '}
                      <select value={picking.pick} disabled={busy} onChange={e => onPick(e.target.value)} aria-label="Device group">
                        {picking.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                      </select>
                    </label>
                  )}
                </fieldset>
              )}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {(picking.exists || picking.groups.length > 0) && (
              <button type="button" className={s.btn} disabled={busy || !canGo} onClick={onCreate}>
                {state.step === 'working' ? 'Connecting...' : picking.exists ? 'Renew the hyperprox password' : 'Create the hyperprox account'}
              </button>
            )}
            <button type="button" className={s.btn} disabled={busy} onClick={onClose}>Cancel</button>
          </div>
        </div>
      )}
      {state.step === 'done' && (
        <>
          <p role="status" style={{ margin: 0, color: 'var(--good)' }}>{autoConnectResultText(state.done)}</p>
          <button type="button" className={s.btn} style={{ marginTop: 8 }} onClick={onStart}>Look for another MeshCentral</button>
        </>
      )}
      {state.step === 'failed' && <p role="alert" style={{ margin: '6px 0 0', color: 'var(--crit-soft)' }}>{state.error}</p>}
    </div>
  )
}

export function MeshAutoConnect({ onConnected }: { onConnected: () => void }) {
  const [state, setState] = useState<AutoConnectState>({ step: 'idle' })

  const look = async (vmid?: number) => {
    setState({ step: 'looking' })
    const r = await apiJson<{ data: { server?: MeshServerView; servers: MeshServerView[]; groups: MeshGroupView[]; exists?: boolean } }>(
      '/api/plugins/meshcentral/account/groups', 'POST', vmid ? { vmid } : {})
    const d = r.body?.data
    if (!r.ok || !d) return setState({ step: 'failed', error: r.error ?? 'HyperProx could not find MeshCentral.' })
    if (!d.server) return setState({ step: 'servers', servers: d.servers })
    setState({ step: 'groups', server: d.server, groups: d.groups, exists: d.exists === true, mode: DEFAULT_MODE, pick: d.groups[0]?.id ?? '' })
  }

  const create = async () => {
    if (state.step !== 'groups') return
    const { step: _s, ...picked } = state
    const { server, groups, exists, mode, pick } = picked
    setState({ step: 'working', ...picked })
    const groupName = groups.find(g => g.id === pick)?.name
    const body = exists ? { vmid: server.vmid, existing: true }
      : mode === 'limited' ? { vmid: server.vmid, existing: false, mode, groupId: pick, groupName }
        : { vmid: server.vmid, existing: false, mode }
    // The API answers confirm_required first; the shared dialog shows what will happen and sends it again on Confirm.
    const r = await apiJson<{ data: AutoConnectDone }>('/api/plugins/meshcentral/account/auto', 'POST', body)
    if (r.code === CANCELLED_CODE) return setState({ step: 'groups', ...picked })
    if (!r.ok || !r.body?.data) {
      const hint = r.code === 'no_address' ? ' Add it by its public address instead: use Add a server in this plug-in\'s settings.' : ''
      return setState({ step: 'failed', error: `${r.error ?? 'The account was not made.'}${hint}` })
    }
    setState({ step: 'done', done: r.body.data })
    onConnected()
  }

  return (
    <MeshAutoConnectView
      state={state}
      onStart={() => void look()}
      onServer={vmid => void look(vmid)}
      onMode={mode => setState(x => x.step === 'groups' ? { ...x, mode } : x)}
      onPick={pick => setState(x => x.step === 'groups' ? { ...x, pick } : x)}
      onCreate={() => void create()}
      onClose={() => setState({ step: 'idle' })}
    />
  )
}
