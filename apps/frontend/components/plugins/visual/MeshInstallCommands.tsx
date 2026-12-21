'use client'

// =============================================================================
//  HyperProx — MeshCentral "Add a machine": copy-paste install commands, per server
//
//  Pick a device group, then one card each for Linux, Windows, macOS and an expiring invite link. Every command is
//  MeshCentral's own installer for that group (built by the API: GET /api/plugins/meshcentral/install-commands), shown
//  in a mono block with a Copy button; each copy is recorded in the audit log (POST .../install-commands/copied).
//  Operators and admins only; the API refuses viewers and API tokens. A server with no usable address gets the fix
//  (set the address) or, for an operator, the next step (ask an admin).
// =============================================================================

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { apiJson } from '@/lib/api'
import { Pill, styles as s } from '@/components/visual/kit'

export type CommandKind = 'linux' | 'windows' | 'mac' | 'invite'
export interface CommandsListing {
  server: { id: string; name: string }; address: string; reachable: boolean; warning: string | null
  groups: Array<{ id: string; name: string }>
}
export interface CommandsResult extends CommandsListing {
  group: { id: string; name: string }; sentence: string
  commands: { linux: string; windows: string; mac: string }
  invite: { url: string; hours: number; expires: number } | null
  fallback: { reason: string | null; windows: string; mac: string; note: string } | null
}
export const HOUR_CHOICES = [[1, '1 hour'], [24, '1 day'], [168, '1 week']] as const

export type CommandsState =
  | { step: 'loading' }
  | { step: 'error'; error: string; fix?: 'address' }
  | { step: 'ready'; listing: CommandsListing; pick: string; hours: number; result: CommandsResult | null; busy: boolean; error?: string; copied?: CommandKind }

const card = { border: '1px solid var(--border-strong)', borderRadius: 10, padding: '12px 14px', background: 'var(--ground)', minWidth: 0 } as const
const mono = { display: 'block', margin: '8px 0 0', padding: 8, borderRadius: 6, background: 'var(--surface)', fontFamily: 'var(--font-mono, monospace)', fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: 'var(--text)' } as const
const field = { background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border-strong)', borderRadius: 6, padding: '6px 8px', fontSize: 13, minWidth: 0 } as const
const lab = { display: 'block', fontSize: 11, letterSpacing: '.08em', textTransform: 'uppercase', color: 'var(--text-dim)', margin: '10px 0 4px' } as const

function CommandCard({ kind, title, badge, text, sentence, copied, onCopy, children }: {
  kind: CommandKind; title: string; badge: string; text: string; sentence: string; copied: boolean; onCopy: (k: CommandKind, t: string) => void; children?: ReactNode
}) {
  return (
    <section data-testid={`mesh-cmd-${kind}`} aria-label={`${title} install command`} style={card}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <b style={{ flex: 1, minWidth: 90, fontSize: 14 }}>{title}</b>
        <Pill tone="accent">{badge}</Pill>
      </div>
      <code style={mono}>{text}</code>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
        <button type="button" className={s.btn} onClick={() => onCopy(kind, text)}>{copied ? 'Copied' : 'Copy'}</button>
      </div>
      <p style={{ margin: '8px 0 0', fontSize: 12.5, color: 'var(--text-soft)' }}>{sentence}</p>
      {children}
    </section>
  )
}

/** The panel as plain markup from its state (rendered and tested on its own; MeshInstallCommands drives it). */
export function InstallCommandsView({ state, onPick, onHours, onCopy, onRetry, onSetAddress, fixedGroup }: {
  state: CommandsState; onPick: (id: string) => void; onHours: (h: number) => void; onCopy: (k: CommandKind, text: string) => void
  onRetry: () => void; onSetAddress?: () => void; fixedGroup?: boolean
}) {
  if (state.step === 'loading') return <p role="status" style={{ margin: 0, fontSize: 13 }}>Reading the device groups...</p>
  if (state.step === 'error') {
    return (
      <div role="alert" style={{ fontSize: 13, color: 'var(--crit-soft)' }}>
        <p style={{ margin: 0 }}>{state.error}</p>
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          {state.fix === 'address' && (onSetAddress
            ? <button type="button" className={s.btn} onClick={onSetAddress}>Set the address</button>
            : <span style={{ color: 'var(--text-muted)' }}>Ask an admin to set the server&apos;s public address under MeshCentral servers.</span>)}
          <button type="button" className={s.btn} onClick={onRetry}>Try again</button>
        </div>
      </div>
    )
  }
  const { listing, pick, hours, result, busy, error, copied } = state
  const server = listing.server.name
  const addressFix = onSetAddress
    ? <button type="button" className={s.btn} onClick={onSetAddress}>Set the address</button>
    : <span style={{ color: 'var(--text-muted)' }}>An admin can change it under MeshCentral servers.</span>
  return (
    <div data-testid="mesh-install-commands" style={{ display: 'grid', gap: 10 }}>
      {!listing.reachable && (
        <div role="note" style={{ fontSize: 12.5, color: 'var(--warn)', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ flex: 1, minWidth: 200 }}>{listing.address} works only on your own network: machines elsewhere cannot reach it. Set a public address to add those.</span>
          {addressFix}
        </div>
      )}
      {listing.warning && (
        <div role="note" style={{ fontSize: 12.5, color: 'var(--warn)', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ flex: 1, minWidth: 200 }}>{listing.warning}</span>
          {addressFix}
        </div>
      )}
      {listing.groups.length === 0 ? (
        <p style={{ margin: 0, fontSize: 13 }}>HyperProx&apos;s MeshCentral login sees no device group on {server}. Create a group in MeshCentral, or give the login access to one, then <button type="button" className={s.btn} onClick={onRetry}>Read again</button></p>
      ) : (
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          {!fixedGroup && (
            <div style={{ flex: '1 1 12rem' }}>
              <label style={lab} htmlFor={`mesh-cmd-group-${listing.server.id}`}>Device group</label>
              <select id={`mesh-cmd-group-${listing.server.id}`} value={pick} onChange={e => onPick(e.target.value)} style={{ ...field, width: '100%' }}>
                {listing.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
              </select>
            </div>
          )}
          <div>
            <label style={lab} htmlFor={`mesh-cmd-hours-${listing.server.id}`}>Invite link lasts</label>
            <select id={`mesh-cmd-hours-${listing.server.id}`} value={hours} onChange={e => onHours(Number(e.target.value))} style={field}>
              {HOUR_CHOICES.map(([h, t]) => <option key={h} value={h}>{t}</option>)}
            </select>
          </div>
        </div>
      )}
      {busy && <p role="status" style={{ margin: 0, fontSize: 13 }}>Making the commands...</p>}
      {error && (
        <p role="alert" style={{ margin: 0, fontSize: 13, color: 'var(--crit-soft)' }}>{error} <button type="button" className={s.btn} onClick={onRetry}>Try again</button></p>
      )}
      {result && !busy && (
        <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(16rem, 1fr))' }}>
          <CommandCard kind="linux" title="Linux" badge="Run as root" text={result.commands.linux} sentence={result.sentence} copied={copied === 'linux'} onCopy={onCopy} />
          <CommandCard kind="windows" title="Windows" badge="PowerShell as Administrator" text={result.commands.windows} sentence={result.sentence} copied={copied === 'windows'} onCopy={onCopy}>
            <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--text-dim)' }}>Right-click PowerShell, choose Run as administrator, paste and press Enter. This installs the 64-bit agent as a service.</p>
          </CommandCard>
          <CommandCard kind="mac" title="macOS" badge="Terminal" text={result.commands.mac} sentence={result.sentence} copied={copied === 'mac'} onCopy={onCopy}>
            <ol style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 12, color: 'var(--text-dim)' }}>
              <li>Paste this in Terminal: it downloads MeshCentral&apos;s installer for the group and opens Downloads.</li>
              <li>Open the installer and follow it (it asks for an administrator password).</li>
              <li>In System Settings, Privacy &amp; Security, allow the Mesh Agent under Screen Recording and Accessibility, so its screen can be seen and controlled.</li>
            </ol>
          </CommandCard>
          {result.invite ? (
            <CommandCard kind="invite" title="Invite link" badge={`Expires in ${HOUR_CHOICES.find(([h]) => h === result.invite!.hours)?.[1] ?? `${result.invite.hours} hours`}`} text={result.invite.url}
              sentence={`Opening this link on a computer offers MeshCentral's installers; running one adds it to the ${result.group.name} group on ${server}.`} copied={copied === 'invite'} onCopy={onCopy}>
              <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--text-dim)' }}>Anyone with the link can add a machine until {new Date(result.invite.expires).toLocaleString()}. Send it only to the person at that computer.</p>
            </CommandCard>
          ) : result.fallback && (
            <section data-testid="mesh-cmd-invite" aria-label="Download links" style={card}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <b style={{ flex: 1, minWidth: 90, fontSize: 14 }}>Download links</b>
                <Pill tone="warn">Do not expire</Pill>
              </div>
              <p style={{ margin: '6px 0 0', fontSize: 12.5, color: 'var(--warn)' }}>{result.fallback.reason ?? 'MeshCentral did not make an invite link.'} These are the group&apos;s own download addresses instead.</p>
              <span style={{ ...lab, marginTop: 8 }}>Windows agent</span>
              <code style={mono}>{result.fallback.windows}</code>
              <button type="button" className={s.btn} style={{ marginTop: 6 }} onClick={() => onCopy('invite', result.fallback!.windows)}>{copied === 'invite' ? 'Copied' : 'Copy'}</button>
              <span style={{ ...lab, marginTop: 8 }}>macOS installer</span>
              <code style={mono}>{result.fallback.mac}</code>
              <button type="button" className={s.btn} style={{ marginTop: 6 }} onClick={() => onCopy('invite', result.fallback!.mac)}>{copied === 'invite' ? 'Copied' : 'Copy'}</button>
              <p style={{ margin: '8px 0 0', fontSize: 12, color: 'var(--text-dim)' }}>{result.fallback.note}</p>
              <button type="button" className={s.btn} style={{ marginTop: 6 }} onClick={onRetry}>Try the invite link again</button>
            </section>
          )}
        </div>
      )}
    </div>
  )
}

/** The live panel for one server. `groupId` fixes the group (the caller already picked one); otherwise it offers a pick. */
export function MeshInstallCommands({ serverId, groupId, onSetAddress }: { serverId?: string; groupId?: string; onSetAddress?: () => void }) {
  const [state, setState] = useState<CommandsState>({ step: 'loading' })
  const q = (extra: Record<string, string | number>) => {
    const p = new URLSearchParams()
    if (serverId) p.set('serverId', serverId)
    for (const [k, v] of Object.entries(extra)) p.set(k, String(v))
    const s = p.toString()
    return `/api/plugins/meshcentral/install-commands${s ? `?${s}` : ''}`
  }
  const make = useCallback(async (listing: CommandsListing, pick: string, hours: number) => {
    setState({ step: 'ready', listing, pick, hours, result: null, busy: true })
    const r = await apiJson<{ data: CommandsResult }>(q({ groupId: pick, hours }))
    if (r.ok && r.body?.data) setState({ step: 'ready', listing: r.body.data, pick, hours, result: r.body.data, busy: false })
    else setState({ step: 'ready', listing, pick, hours, result: null, busy: false, error: r.error ?? 'The commands could not be made.' })
  }, [serverId]) // eslint-disable-line react-hooks/exhaustive-deps
  const load = useCallback(async () => {
    setState({ step: 'loading' })
    const r = await apiJson<{ data: CommandsListing }>(q({}))
    if (!r.ok || !r.body?.data) return setState({ step: 'error', error: r.error ?? 'The device groups could not be read.', ...((r.code === 'no_address' || r.code === 'bad_address') ? { fix: 'address' as const } : {}) })
    const listing = r.body.data
    const pick = groupId && listing.groups.some(g => g.id === groupId) ? groupId : listing.groups[0]?.id ?? ''
    if (pick) await make(listing, pick, 24)
    else setState({ step: 'ready', listing, pick, hours: 24, result: null, busy: false })
  }, [serverId, groupId, make]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void load() }, [load])

  const copy = async (kind: CommandKind, text: string) => {
    if (state.step !== 'ready' || !state.pick) return
    let ok = false
    try { await navigator.clipboard.writeText(text); ok = true } catch { ok = false }
    if (!ok) return setState({ ...state, error: 'The browser would not copy. Select the text in the box and copy it by hand.' })
    setState({ ...state, copied: kind, error: undefined })
    await apiJson('/api/plugins/meshcentral/install-commands/copied', 'POST', { groupId: state.pick, kind, ...(serverId ? { serverId } : {}) })
  }
  return (
    <InstallCommandsView state={state} fixedGroup={!!groupId} onSetAddress={onSetAddress}
      onPick={id => { if (state.step === 'ready') void make(state.listing, id, state.hours) }}
      onHours={h => { if (state.step === 'ready' && state.pick) void make(state.listing, state.pick, h) }}
      onCopy={(k, t) => void copy(k, t)}
      onRetry={() => { if (state.step === 'ready' && state.pick) void make(state.listing, state.pick, state.hours); else void load() }} />
  )
}
