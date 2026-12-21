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
//  When HyperProx cannot find an address to reach the server (another proxy in front, or unreadable), the account is
//  still made and its login waits in the vault: the admin enters the address (and pins its certificate if it is its
//  own) and POST /account/address finishes the connection.
// =============================================================================

import { useState } from 'react'
import { apiJson } from '@/lib/api'
import { CANCELLED_CODE } from '@/lib/confirm-bus'
import { styles as s } from '@/components/visual/kit'
import { TrustPanel, type Certificate } from './MeshConnections'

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
  /** The account was made but HyperProx found no address to reach it: the admin enters one. */
  | { step: 'address'; server: MeshServerView; message: string; url: string; busy: boolean; error: string | null; cert: Certificate | null; certBusy: boolean; certError: string | null }
  | { step: 'connected'; server: MeshServerView; name: string }
  | { step: 'failed'; error: string }

export const AUTO_LABEL = 'Connect automatically'
export const MODE_LABELS: Record<NewMode, string> = {
  full: 'Full control of the device groups the admin account created (recommended)',
  limited: 'Limited: remote control only',
}
export const DEFAULT_MODE: NewMode = 'full'
/** Said when the API gave no words of its own. */
export const NO_ADDRESS_TEXT = (name: string) =>
  `HyperProx made the account on ${name} but couldn't find an address to reach this server. Its login is kept in the vault: enter the address you open MeshCentral on and press Connect.`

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

const noop = () => {}

export function MeshAutoConnectView({ state, onStart, onServer, onMode, onPick, onCreate, onClose, onUrl = noop, onReadCert = noop, onConnectAddress = noop }: {
  state: AutoConnectState
  onStart: () => void
  onServer: (vmid: number) => void
  onMode: (mode: NewMode) => void
  onPick: (groupId: string) => void
  onCreate: () => void
  onClose: () => void
  onUrl?: (url: string) => void
  onReadCert?: () => void
  onConnectAddress?: () => void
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
      {state.step === 'address' && (
        <div role="group" aria-label="Enter the address" data-testid="mesh-auto-address"
          style={{ border: '1px solid var(--border-strong)', borderRadius: 8, padding: '10px 12px', background: 'var(--ground)' }}>
          <p style={{ margin: '0 0 6px' }}>{state.message}</p>
          <label htmlFor="mesh-auto-url" style={{ display: 'block', fontSize: 12.5, color: 'var(--text-muted)', marginBottom: 4 }}>Enter address</label>
          <input id="mesh-auto-url" value={state.url} disabled={state.busy} placeholder="https://mesh.example.com" autoComplete="off"
            onChange={e => onUrl(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && state.url.trim() && !state.busy) { e.preventDefault(); onConnectAddress() } }}
            style={{ background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border-strong)', borderRadius: 6, padding: '6px 8px', fontSize: 13, width: '100%', boxSizing: 'border-box' }} />
          {state.url.trim().startsWith('https://') && (
            <>
              <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--text-muted)' }}>Own or self-signed certificate? Show it here and pin it before connecting. Otherwise the server's certificate must be a trusted one.</p>
              <TrustPanel url={state.url.trim()} busy={state.certBusy} cert={state.cert} error={state.certError} onRead={onReadCert} onTrust={noop} trustLabel="" />
              {state.cert && <p role="status" style={{ margin: '6px 0 0', color: 'var(--good)', fontSize: 13 }}>This certificate will be pinned when you connect.</p>}
            </>
          )}
          {state.error && <p role="alert" style={{ margin: '8px 0 0', color: 'var(--crit-soft)', fontSize: 13 }}>{state.error}</p>}
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <button type="button" className={`${s.btn} ${s.btnPri ?? ''}`} disabled={state.busy || !state.url.trim()} onClick={onConnectAddress}>{state.busy ? 'Connecting...' : 'Connect'}</button>
            <button type="button" className={s.btn} disabled={state.busy} onClick={onClose}>Cancel</button>
          </div>
        </div>
      )}
      {state.step === 'connected' && (
        <>
          <p role="status" style={{ margin: 0, color: 'var(--good)' }}>Connected. HyperProx added {state.name} with the login it made on {state.server.name}.</p>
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
    // The account is made and its login waits in the vault: ask for the address instead of ending here.
    if (r.code === 'no_address') {
      return setState({ step: 'address', server, message: r.error ?? NO_ADDRESS_TEXT(server.name), url: '', busy: false, error: null, cert: null, certBusy: false, certError: null })
    }
    if (!r.ok || !r.body?.data) return setState({ step: 'failed', error: r.error ?? 'The account was not made.' })
    setState({ step: 'done', done: r.body.data })
    onConnected()
  }

  const readCert = async () => {
    if (state.step !== 'address') return
    const url = state.url.trim()
    setState(x => x.step === 'address' ? { ...x, certBusy: true, certError: null } : x)
    const r = await apiJson<{ data: Certificate }>('/api/plugins/meshcentral/connections/certificate', 'POST', { url })
    setState(x => x.step !== 'address' || x.url.trim() !== url ? x
      : r.ok && r.body?.data ? { ...x, certBusy: false, cert: r.body.data } : { ...x, certBusy: false, cert: null, certError: r.error ?? 'Could not read a certificate from that address.' })
  }

  const connectAddress = async () => {
    if (state.step !== 'address') return
    const { server, url, cert } = state
    setState(x => x.step === 'address' ? { ...x, busy: true, error: null } : x)
    const r = await apiJson<{ data: { connection: { id: string; name: string } } }>('/api/plugins/meshcentral/account/address', 'POST',
      { vmid: server.vmid, url: url.trim(), ...(cert ? { fingerprint: cert.fingerprint } : {}) })
    if (r.code === CANCELLED_CODE) return setState(x => x.step === 'address' ? { ...x, busy: false } : x)
    if (!r.ok || !r.body?.data) return setState(x => x.step === 'address' ? { ...x, busy: false, error: r.error ?? 'That address did not work. Check it and press Connect again.' } : x)
    setState({ step: 'connected', server, name: r.body.data.connection.name })
    onConnected()
  }

  return (
    <MeshAutoConnectView
      state={state}
      onUrl={url => setState(x => x.step === 'address' ? { ...x, url, cert: null, certError: null } : x)}
      onReadCert={() => void readCert()}
      onConnectAddress={() => void connectAddress()}
      onStart={() => void look()}
      onServer={vmid => void look(vmid)}
      onMode={mode => setState(x => x.step === 'groups' ? { ...x, mode } : x)}
      onPick={pick => setState(x => x.step === 'groups' ? { ...x, pick } : x)}
      onCreate={() => void create()}
      onClose={() => setState({ step: 'idle' })}
    />
  )
}
