'use client'

// =============================================================================
//  HyperProx — MeshCentral "Manage": device groups and users on one server (admins only)
//
//  Offered only where HyperProx can act as a full site administrator (GET /api/plugins/meshcentral/manage): its own
//  login is one, or the server came from the Catalogue and the administrator login the install made is in the vault.
//  Otherwise the reason shows in one line with the next step and its button. Groups are cards with rename / delete and
//  member chips whose rights are plain presets (or a raw MeshCentral number); users are cards with reset password,
//  remove 2FA and remove. Every change is confirmed in the page and audited by the API; a password HyperProx makes is
//  shown here once (it is also kept in the vault). Forcing 2FA on one user is not something MeshCentral can do, so the
//  page says so and offers the server-wide setting instead.
// =============================================================================

import { useCallback, useEffect, useState } from 'react'
import { apiJson } from '@/lib/api'
import { CANCELLED_CODE } from '@/lib/confirm-bus'
import { Pill, styles as s } from '@/components/visual/kit'

export interface ManageInfo {
  available: boolean; reason: string; via: 'siteadmin' | 'catalogue-admin' | null
  next?: { text: string; fix?: 'retest' | 'login' }; account?: string; limits: { force2fa: string }
}
export interface Preset { id: string; label: string; rights: number; says: string }
export interface Member { userId: string; name: string; rights: number; preset: string; protected: boolean }
export interface Group { id: string; name: string; desc: string; members: Member[] }
export interface User { id: string; name: string; email: string | null; admin: boolean; twoFactor: boolean; protected: boolean }
export interface Overview { server: { id: string; name: string; origin: string }; manage: ManageInfo; presets: Preset[]; groups: Group[]; users: User[] }

export type ManageState =
  | { step: 'loading' }
  | { step: 'error'; error: string }
  | { step: 'unavailable'; server: string; manage: ManageInfo }
  /** A Catalogue server: reading needs the administrator login, so it waits for the admin to ask. */
  | { step: 'elevate'; server: string; manage: ManageInfo; presets: Preset[] }
  | { step: 'ready'; data: Overview; stale?: boolean }

export type ManageAction =
  | { kind: 'group.create'; name: string }
  | { kind: 'group.rename'; groupId: string; name: string }
  | { kind: 'group.delete'; groupId: string; name: string }
  | { kind: 'member.set'; groupId: string; userId: string; preset?: string; rights?: number }
  | { kind: 'member.remove'; groupId: string; userId: string; name: string }
  | { kind: 'user.add'; username: string; email: string }
  | { kind: 'user.remove'; userId: string; name: string }
  | { kind: 'user.password'; userId: string; name: string; mustChange: boolean }
  | { kind: 'user.2fa'; userId: string; name: string }

export const FORCE_2FA_SNIPPET = '"passwordrequirements": { "force2factor": true }'

const card = { border: '1px solid var(--border-strong)', borderRadius: 10, padding: '12px 14px', background: 'var(--ground)', minWidth: 0 } as const
const chip = { display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', border: '1px solid var(--border-strong)', borderRadius: 999, padding: '4px 10px', background: 'var(--surface)', fontSize: 12.5 } as const
const field = { background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border-strong)', borderRadius: 6, padding: '5px 8px', fontSize: 13, minWidth: 0 } as const
const mono = { fontFamily: 'var(--font-mono, monospace)', fontSize: 12.5, padding: '6px 8px', borderRadius: 6, background: 'var(--surface)', wordBreak: 'break-all' } as const
const heading = { fontSize: 11, letterSpacing: '.08em', textTransform: 'uppercase', color: 'var(--text-dim)', margin: '4px 0 0' } as const

/** The rights a member has, in words. */
export function rightsLabel(m: Pick<Member, 'preset' | 'rights'>, presets: Preset[]): string {
  return presets.find(p => p.id === m.preset)?.label ?? `Custom (${m.rights})`
}

function RightsPick({ id, label, value, presets, disabled, onPick }: { id: string; label: string; value: { preset: string; rights: number }; presets: Preset[]; disabled: boolean; onPick: (v: { preset?: string; rights?: number }) => void }) {
  const [raw, setRaw] = useState(value.preset === 'custom' ? String(value.rights) : '')
  const [custom, setCustom] = useState(value.preset === 'custom')
  return (
    <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
      <select aria-label={label} id={id} style={field} disabled={disabled} value={custom ? 'custom' : value.preset}
        onChange={e => { if (e.target.value === 'custom') setCustom(true); else { setCustom(false); onPick({ preset: e.target.value }) } }}>
        {presets.map(p => <option key={p.id} value={p.id} title={p.says}>{p.label}</option>)}
        <option value="custom">Custom number</option>
      </select>
      {custom && (
        <>
          <input aria-label={`${label}, as a MeshCentral number`} inputMode="numeric" style={{ ...field, width: '8rem' }} value={raw} onChange={e => setRaw(e.target.value.replace(/\D/g, ''))} placeholder="MeshCentral rights" />
          <button type="button" className={s.btn} disabled={disabled || !raw} onClick={() => onPick({ rights: Number(raw) })}>Set</button>
        </>
      )}
    </span>
  )
}

function GroupCard({ g, users, presets, busy, onAction }: { g: Group; users: User[]; presets: Preset[]; busy: boolean; onAction: (a: ManageAction) => void }) {
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState(g.name)
  const [addUser, setAddUser] = useState('')
  const [addPreset, setAddPreset] = useState(presets.find(p => p.id === 'desktop')?.id ?? presets[0]?.id ?? '')
  const outside = users.filter(u => !g.members.some(m => m.userId === u.id) && !u.protected)
  return (
    <section data-testid="mesh-manage-group" aria-label={`Device group ${g.name}`} style={card}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {renaming ? (
          <>
            <input aria-label={`New name for ${g.name}`} style={{ ...field, flex: 1 }} value={name} onChange={e => setName(e.target.value)} maxLength={64} />
            <button type="button" className={s.btn} disabled={busy || !name.trim() || name.trim() === g.name} onClick={() => { onAction({ kind: 'group.rename', groupId: g.id, name: name.trim() }); setRenaming(false) }}>Save name</button>
            <button type="button" className={s.btn} onClick={() => { setRenaming(false); setName(g.name) }}>Cancel</button>
          </>
        ) : (
          <>
            <b style={{ flex: 1, minWidth: 120, fontSize: 15 }}>{g.name}</b>
            <Pill>{g.members.length} {g.members.length === 1 ? 'person' : 'people'}</Pill>
            <button type="button" className={s.btn} disabled={busy} onClick={() => setRenaming(true)}>Rename</button>
            <button type="button" className={s.btn} disabled={busy} onClick={() => onAction({ kind: 'group.delete', groupId: g.id, name: g.name })}>Delete</button>
          </>
        )}
      </div>
      {g.desc && <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-soft)' }}>{g.desc}</p>}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
        {g.members.length === 0 && <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Nobody can open this group&apos;s machines yet. Add someone below.</span>}
        {g.members.map(m => (
          <span key={m.userId} data-testid="mesh-manage-member" style={chip}>
            <b>{m.name}</b>
            {m.protected ? (
              <Pill tone="accent" title="HyperProx signs in with this account, so it is changed only in MeshCentral itself">HyperProx · {rightsLabel(m, presets)}</Pill>
            ) : (
              <>
                <RightsPick id={`r-${g.id}-${m.userId}`} label={`Rights for ${m.name} in ${g.name}`} value={m} presets={presets} disabled={busy} onPick={v => onAction({ kind: 'member.set', groupId: g.id, userId: m.userId, ...v })} />
                <button type="button" className={s.btn} disabled={busy} aria-label={`Take ${m.name} out of ${g.name}`} onClick={() => onAction({ kind: 'member.remove', groupId: g.id, userId: m.userId, name: m.name })}>Remove</button>
              </>
            )}
          </span>
        ))}
      </div>
      {outside.length > 0 && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 }}>
          <select aria-label={`Person to add to ${g.name}`} style={field} value={addUser} onChange={e => setAddUser(e.target.value)}>
            <option value="">Add a person...</option>
            {outside.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
          <select aria-label="Their rights" style={field} value={addPreset} onChange={e => setAddPreset(e.target.value)}>
            {presets.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
          <button type="button" className={s.btn} disabled={busy || !addUser} onClick={() => { onAction({ kind: 'member.set', groupId: g.id, userId: addUser, preset: addPreset }); setAddUser('') }}>Add</button>
        </div>
      )}
    </section>
  )
}

function UserCard({ u, busy, onAction }: { u: User; busy: boolean; onAction: (a: ManageAction) => void }) {
  const [mustChange, setMustChange] = useState(true)
  return (
    <section data-testid="mesh-manage-user" aria-label={`User ${u.name}`} style={card}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <b style={{ flex: 1, minWidth: 100, fontSize: 14 }}>{u.name}</b>
        {u.admin && <Pill tone="violet">Site admin</Pill>}
        {u.twoFactor ? <Pill tone="good">2FA on</Pill> : <Pill tone="warn">No 2FA</Pill>}
        {u.protected && <Pill tone="accent">HyperProx signs in with this</Pill>}
      </div>
      {u.email && <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-soft)' }}>{u.email}</p>}
      {u.protected ? (
        <p style={{ margin: '8px 0 0', fontSize: 12.5, color: 'var(--text-muted)' }}>HyperProx uses this account, so it is changed only in MeshCentral itself.</p>
      ) : (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 }}>
          <button type="button" className={s.btn} disabled={busy} onClick={() => onAction({ kind: 'user.password', userId: u.id, name: u.name, mustChange })}>Reset password</button>
          <label style={{ fontSize: 12.5, display: 'inline-flex', gap: 4, alignItems: 'center' }}>
            <input type="checkbox" checked={mustChange} onChange={e => setMustChange(e.target.checked)} /> must change it at next sign-in
          </label>
          {u.twoFactor && <button type="button" className={s.btn} disabled={busy} onClick={() => onAction({ kind: 'user.2fa', userId: u.id, name: u.name })}>Remove 2FA</button>}
          <button type="button" className={s.btn} disabled={busy} onClick={() => onAction({ kind: 'user.remove', userId: u.id, name: u.name })}>Remove user</button>
        </div>
      )}
    </section>
  )
}

/** The view from its state (rendered and tested on its own; MeshManage drives it). */
export function ManageView({ state, busy, note, error, secret, onAction, onRetry, onElevate, onEditLogin, onDismissSecret, onCopy }: {
  state: ManageState; busy: boolean; note?: string | null; error?: string | null
  secret?: { user: string; password: string; note?: string } | null
  onAction: (a: ManageAction) => void; onRetry: () => void; onElevate: () => void; onEditLogin?: () => void
  onDismissSecret: () => void; onCopy: (text: string) => void
}) {
  const [groupName, setGroupName] = useState('')
  const [newUser, setNewUser] = useState({ username: '', email: '' })
  if (state.step === 'loading') return <p role="status" style={{ margin: 0, fontSize: 13 }}>Checking what HyperProx may manage on this server...</p>
  if (state.step === 'error') {
    return (
      <p role="alert" style={{ margin: 0, fontSize: 13, color: 'var(--crit-soft)' }}>{state.error} <button type="button" className={s.btn} onClick={onRetry}>Try again</button></p>
    )
  }
  if (state.step === 'unavailable') {
    const n = state.manage.next
    return (
      <div data-testid="mesh-manage-unavailable" role="note" style={{ ...card, fontSize: 13 }}>
        <p style={{ margin: 0 }}>{state.manage.reason}</p>
        {n && <p style={{ margin: '6px 0 0', color: 'var(--text-soft)' }}>{n.text}</p>}
        <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
          <button type="button" className={s.btn} onClick={onRetry}>Check again</button>
          {n?.fix === 'login' && onEditLogin && <button type="button" className={s.btn} onClick={onEditLogin}>Use an administrator&apos;s login</button>}
        </div>
      </div>
    )
  }
  if (state.step === 'elevate') {
    return (
      <div data-testid="mesh-manage-elevate" style={{ ...card, fontSize: 13 }}>
        <p style={{ margin: 0 }}>{state.manage.reason}</p>
        <button type="button" className={s.btn} style={{ marginTop: 8 }} onClick={onElevate}>Sign in as {state.manage.account ?? 'the administrator'} and read</button>
      </div>
    )
  }
  const { data, stale } = state
  const { presets, groups, users, manage } = data
  return (
    <div data-testid="mesh-manage" style={{ display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <Pill tone={manage.via === 'siteadmin' ? 'good' : 'warn'}>{manage.via === 'siteadmin' ? 'Site administrator' : `Signs in as ${manage.account ?? 'the administrator'}`}</Pill>
        <span style={{ flex: 1, minWidth: 200, fontSize: 12.5, color: 'var(--text-soft)' }}>{manage.reason}</span>
        <button type="button" className={s.btn} disabled={busy} onClick={onRetry}>{stale ? 'Read again' : 'Refresh'}</button>
      </div>
      {stale && <p role="note" style={{ margin: 0, fontSize: 12.5, color: 'var(--text-muted)' }}>What you see is from before your last change. Read again to see it as MeshCentral has it now.</p>}
      {busy && <p role="status" style={{ margin: 0, fontSize: 13 }}>Working...</p>}
      {note && <p role="status" style={{ margin: 0, fontSize: 13, color: 'var(--good)' }}>{note}</p>}
      {error && <p role="alert" style={{ margin: 0, fontSize: 13, color: 'var(--crit-soft)' }}>{error} <button type="button" className={s.btn} onClick={onRetry}>Read again</button></p>}
      {secret && (
        <section data-testid="mesh-manage-secret" aria-label={`New password for ${secret.user}`} style={{ ...card, borderColor: 'var(--warn)' }}>
          <b style={{ fontSize: 14 }}>New password for {secret.user}</b>
          <code style={{ ...mono, display: 'block', marginTop: 6 }}>{secret.password}</code>
          <p style={{ margin: '6px 0 0', fontSize: 12.5, color: 'var(--warn)' }}>This is the only time HyperProx shows it. It is also kept in HyperProx&apos;s vault. Give it to {secret.user} privately.</p>
          {secret.note && <p style={{ margin: '6px 0 0', fontSize: 12.5, color: 'var(--text-soft)' }}>{secret.note}</p>}
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button type="button" className={s.btn} onClick={() => onCopy(secret.password)}>Copy</button>
            <button type="button" className={s.btn} onClick={onDismissSecret}>I have it, hide it</button>
          </div>
        </section>
      )}

      <p style={heading}>Device groups</p>
      {groups.length === 0 && <p style={{ margin: 0, fontSize: 13 }}>This login is in no device group yet. Create one below.</p>}
      <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(18rem, 1fr))' }}>
        {groups.map(g => <GroupCard key={g.id} g={g} users={users} presets={presets} busy={busy} onAction={onAction} />)}
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <input aria-label="New device group name" style={field} value={groupName} onChange={e => setGroupName(e.target.value)} placeholder="New group, such as Laptops" maxLength={64} />
        <button type="button" className={s.btn} disabled={busy || !groupName.trim()} onClick={() => { onAction({ kind: 'group.create', name: groupName.trim() }); setGroupName('') }}>Create group</button>
      </div>

      <p style={heading}>Users</p>
      <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(16rem, 1fr))' }}>
        {users.map(u => <UserCard key={u.id} u={u} busy={busy} onAction={onAction} />)}
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <input aria-label="New user name" style={field} value={newUser.username} onChange={e => setNewUser(v => ({ ...v, username: e.target.value }))} placeholder="User name" autoComplete="off" />
        <input aria-label="New user email (optional)" style={field} value={newUser.email} onChange={e => setNewUser(v => ({ ...v, email: e.target.value }))} placeholder="Email (optional)" autoComplete="off" />
        <button type="button" className={s.btn} disabled={busy || !newUser.username.trim()} onClick={() => { onAction({ kind: 'user.add', username: newUser.username.trim(), email: newUser.email.trim() }); setNewUser({ username: '', email: '' }) }}>Add user</button>
        <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>HyperProx makes the password and shows it once.</span>
      </div>

      <section data-testid="mesh-manage-force2fa" aria-label="Requiring 2FA" style={{ ...card, fontSize: 12.5 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <b style={{ flex: 1, minWidth: 120, fontSize: 13 }}>Requiring 2FA</b>
          <Pill tone="warn">Server-wide only</Pill>
        </div>
        <p style={{ margin: '6px 0 0', color: 'var(--text-soft)' }}>{manage.limits.force2fa}</p>
        <code style={{ ...mono, display: 'block', marginTop: 6 }}>{FORCE_2FA_SNIPPET}</code>
        <button type="button" className={s.btn} style={{ marginTop: 6 }} onClick={() => onCopy(FORCE_2FA_SNIPPET)}>Copy the setting</button>
      </section>
    </div>
  )
}

/** The request and the plain-words result for one action. */
export function requestFor(a: ManageAction): { path: string; body: Record<string, unknown>; done: string } {
  switch (a.kind) {
    case 'group.create': return { path: 'groups', body: { name: a.name }, done: `The group "${a.name}" was created.` }
    case 'group.rename': return { path: 'groups/rename', body: { groupId: a.groupId, name: a.name }, done: `The group is now called "${a.name}".` }
    case 'group.delete': return { path: 'groups/delete', body: { groupId: a.groupId }, done: `The group "${a.name}" was deleted.` }
    case 'member.set': return { path: 'members', body: { groupId: a.groupId, userId: a.userId, ...(a.preset ? { preset: a.preset } : { rights: a.rights }) }, done: 'The rights were set.' }
    case 'member.remove': return { path: 'members/remove', body: { groupId: a.groupId, userId: a.userId }, done: `${a.name} was taken out of the group.` }
    case 'user.add': return { path: 'users', body: { username: a.username, ...(a.email ? { email: a.email } : {}) }, done: `${a.username} was added.` }
    case 'user.remove': return { path: 'users/remove', body: { userId: a.userId }, done: `${a.name} was removed.` }
    case 'user.password': return { path: 'users/password', body: { userId: a.userId, mustChange: a.mustChange }, done: `${a.name} has a new password.` }
    case 'user.2fa': return { path: 'users/2fa/remove', body: { userId: a.userId }, done: `${a.name}'s two-factor sign-in was removed. They can set it up again after signing in.` }
  }
}

/** The live view for one server. */
export function MeshManage({ serverId, onEditLogin }: { serverId: string; onEditLogin?: () => void }) {
  const [state, setState] = useState<ManageState>({ step: 'loading' })
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [secret, setSecret] = useState<{ user: string; password: string; note?: string } | null>(null)
  const base = '/api/plugins/meshcentral/manage'
  const q = `serverId=${encodeURIComponent(serverId)}`

  const read = useCallback(async () => {
    setError(null)
    const r = await apiJson<{ data: Overview; manage?: ManageInfo }>(`${base}/overview?${q}`)
    if (r.code === CANCELLED_CODE) return
    if (r.ok && r.body?.data) setState({ step: 'ready', data: r.body.data })
    else if (r.code === 'manage_unavailable' && r.body?.manage) setState({ step: 'unavailable', server: '', manage: r.body.manage })
    else setState({ step: 'error', error: r.error ?? 'The groups and users could not be read.' })
  }, [q])
  const load = useCallback(async (fresh = false) => {
    setState({ step: 'loading' }); setNote(null); setError(null)
    const r = await apiJson<{ data: { server: { name: string }; manage: ManageInfo; presets: Preset[] } }>(`${base}?${q}${fresh ? '&fresh=1' : ''}`)
    if (!r.ok || !r.body?.data) return setState({ step: 'error', error: r.error ?? 'HyperProx could not check its rights on this server.' })
    const { server, manage, presets } = r.body.data
    if (!manage.available) return setState({ step: 'unavailable', server: server.name, manage })
    if (manage.via === 'catalogue-admin') return setState({ step: 'elevate', server: server.name, manage, presets })
    await read()
  }, [q, read])
  useEffect(() => { void load() }, [load])

  const act = async (a: ManageAction) => {
    const { path, body, done } = requestFor(a)
    setBusy(true); setNote(null); setError(null)
    const r = await apiJson<{ data?: { password?: string; note?: string; user?: { name: string } } }>(`${base}/${path}`, 'POST', { serverId, ...body })
    setBusy(false)
    if (r.code === CANCELLED_CODE) return
    if (!r.ok) return setError(r.error ?? 'That did not work.')
    setNote(done)
    const d = r.body?.data
    if (d?.password) setSecret({ user: d.user?.name ?? '', password: d.password, ...(d.note ? { note: d.note } : {}) })
    // A Catalogue server reads with the administrator login, which asks first: leave the reading to the admin.
    if (state.step === 'ready' && state.data.manage.via === 'catalogue-admin') setState({ ...state, stale: true })
    else await read()
  }
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text) } catch { setError('The browser would not copy. Select the text and copy it by hand.') }
  }
  return (
    <ManageView state={state} busy={busy} note={note} error={error} secret={secret} onAction={a => void act(a)}
      onRetry={() => { if (state.step === 'ready') void read(); else void load(true) }} onElevate={() => void read()}
      onEditLogin={onEditLogin} onDismissSecret={() => setSecret(null)} onCopy={t => void copy(t)} />
  )
}
