'use client'
// MeshCentral plug-in: "Add a machine" and each machine's "ask first / show a notice" setting.
//
// Add a machine puts a device group's own Mesh Agent on a machine. Proxmox containers and VMs (home and remote
// clusters) and hand-added Linux hosts are installed by HyperProx itself; Windows and Mac get MeshCentral's install
// page for the group as a link and a QR code; "Copy a command" gives MeshCentral's own install commands to paste
// (MeshInstallCommands.tsx). Everything here is confirmed, needs the operator role, and is audited
// by the API. The page never sees the MeshCentral login.

import { useEffect, useMemo, useState } from 'react'
import QRCode from 'qrcode'
import { apiJson } from '@/lib/api'
import { followJob } from '@/lib/follow-job'
import { styles as s } from '@/components/visual/kit'
import { MeshInstallCommands } from './MeshInstallCommands'

export interface MeshGroup { id: string; name: string; server?: string; serverName?: string }
/** A group is told apart across servers by its server too (ids are only unique within one MeshCentral). */
export const groupKey = (g: { id: string; server?: string }) => `${g.server ?? ''}|${g.id}`
interface Target { id: string; name: string; kind: 'lxc' | 'qemu' | 'host'; cluster: string | null; running: boolean; via: string }
interface Job {
  id: string; machine: string; group: string; state: 'running' | 'waiting' | 'done' | 'failed'; detail: string; log: string[]
  device: { id: string; name: string; os: string | null; group: string } | null
}
export interface Privacy { ask: boolean; notice: boolean; group: { ask: boolean; notice: boolean } }

type Tab = 'proxmox' | 'linux' | 'link' | 'commands'

const field = { background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border-strong)', borderRadius: 6, padding: '6px 8px', fontSize: 13, minWidth: 0 } as const
const label = { display: 'block', fontSize: 11, letterSpacing: '.08em', textTransform: 'uppercase', color: 'var(--text-dim)', margin: '10px 0 4px' } as const

export function AddMachine({ groups, onInstalled }: { groups: MeshGroup[]; onInstalled: () => void }) {
  const [open, setOpen] = useState(false)
  const [group, setGroup] = useState(groups[0] ? groupKey(groups[0]) : '')
  const [tab, setTab] = useState<Tab>('proxmox')
  const [targets, setTargets] = useState<Target[] | null>(null)
  const [problems, setProblems] = useState<string[]>([])
  const [pick, setPick] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [job, setJob] = useState<Job | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => { if (!group && groups[0]) setGroup(groupKey(groups[0])) }, [groups, group])
  useEffect(() => {
    if (!open || targets) return
    void apiJson<{ data: { targets: Target[]; problems: string[] } }>('/api/plugins/meshcentral/install/targets').then(r => {
      if (r.ok && r.body?.data) { setTargets(r.body.data.targets); setProblems(r.body.data.problems) } else setErr(r.error ?? 'The machines could not be listed.')
    })
  }, [open, targets])
  // Follow a running install until it is done or failed.
  useEffect(() => {
    if (!job || job.state === 'done' || job.state === 'failed') return
    return followJob<Job>({
      read: async () => {
        const r = await apiJson<{ data: Job }>(`/api/plugins/meshcentral/install/jobs/${job.id}`)
        return r.ok && r.body?.data ? { ok: true, value: r.body.data } : { ok: false, error: r.error ?? 'Lost track of the install; trying again.' }
      },
      onJob: j => { setJob(j); if (j.state === 'done') onInstalled() },
      onError: setErr,
      isDone: j => j.state === 'done' || j.state === 'failed',
      delayMs: 2000, retryMs: 4000,
    })
  }, [job, onInstalled])

  const list = useMemo(() => (targets ?? []).filter(t => (tab === 'linux' ? t.kind === 'host' : t.kind !== 'host')), [targets, tab])
  const chosen = list.find(t => t.id === pick) ?? null
  const sel = groups.find(g => groupKey(g) === group)
  const groupName = sel ? `${sel.name}${sel.serverName && groups.some(g => g.server !== sel.server) ? ` on ${sel.serverName}` : ''}` : ''
  const groupId = sel?.id ?? ''
  const serverId = sel?.server

  const install = async () => {
    setBusy(true); setErr(null); setConfirm(false)
    const r = await apiJson<{ data: Job }>('/api/plugins/meshcentral/install', 'POST', { groupId, target: pick, ...(serverId ? { serverId } : {}) })
    setBusy(false)
    if (r.ok && r.body?.data) setJob(r.body.data); else setErr(r.error ?? 'The install did not start.')
  }

  if (!open) {
    return (
      <div style={{ margin: '0 0 12px' }}>
        <button type="button" className={s.btn} onClick={() => setOpen(true)} disabled={!groups.length} title={groups.length ? undefined : 'HyperProx\'s MeshCentral login sees no device group.'}>+ Add a machine</button>
      </div>
    )
  }
  return (
    <section aria-label="Add a machine" style={{ border: '1px solid var(--border-strong)', borderRadius: 12, padding: 14, margin: '0 0 14px', background: 'var(--surface)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <h3 style={{ margin: 0, flex: 1, font: '700 1rem var(--font-display)', letterSpacing: '.08em', textTransform: 'uppercase', color: 'var(--hx-accent)' }}>Add a machine</h3>
        <button type="button" className={s.btn} onClick={() => { setOpen(false); setJob(null); setConfirm(false); setErr(null) }}>Close</button>
      </div>

      <label style={label} htmlFor="mesh-add-group">Device group</label>
      <select id="mesh-add-group" value={group} onChange={e => { setGroup(e.target.value); setJob(null) }} style={{ ...field, width: '100%' }}>
        {groups.map(g => <option key={groupKey(g)} value={groupKey(g)}>{g.name}{g.serverName && groups.some(x => x.server !== g.server) ? ` · ${g.serverName}` : ''}</option>)}
      </select>

      <div role="tablist" aria-label="Kind of machine" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '12px 0 4px' }}>
        {([['proxmox', 'Proxmox guest'], ['linux', 'Other Linux'], ['link', 'Windows / Mac'], ['commands', 'Copy a command']] as const).map(([id, text]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={s.btn} onClick={() => { setTab(id); setPick(''); setConfirm(false); setJob(null) }}
            style={tab === id ? { borderColor: 'var(--hx-accent)', color: 'var(--hx-accent)' } : undefined}>{text}</button>
        ))}
      </div>

      {tab === 'commands' ? (groupId ? <div style={{ marginTop: 8 }}><MeshInstallCommands key={group} serverId={serverId} groupId={groupId} /></div> : null) : tab === 'link' ? <InstallLink group={group} groupId={groupId} serverId={serverId} groupName={groupName} /> : (
        <>
          <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--text-soft)' }}>
            {tab === 'proxmox'
              ? 'HyperProx installs the agent through the guest\'s node: a container with pct exec, a VM through its QEMU guest agent, or over SSH with its saved Deck login when it has no guest agent.'
              : 'HyperProx installs the agent over SSH with the host\'s saved Deck login. Add the host and its login in the Deck first.'}
          </p>
          <label style={label} htmlFor="mesh-add-target">Machine</label>
          {!targets ? <p role="status" style={{ margin: 0, fontSize: 13 }}>Listing machines...</p> : list.length === 0
            ? <p style={{ margin: 0, fontSize: 13 }}>{tab === 'linux' ? 'No hosts were added by hand in the Deck.' : 'No containers or VMs were found.'}</p>
            : (
              <select id="mesh-add-target" value={pick} onChange={e => { setPick(e.target.value); setConfirm(false); setJob(null) }} style={{ ...field, width: '100%' }}>
                <option value="">Choose a machine...</option>
                {list.map(t => (
                  <option key={t.id} value={t.id} disabled={!t.running}>
                    {t.name} · {t.kind === 'lxc' ? 'container' : t.kind === 'qemu' ? 'VM' : 'host'}{t.cluster ? ` · ${t.cluster}` : ''}{t.running ? '' : ' (stopped)'}
                  </option>
                ))}
              </select>
            )}
          {problems.map(p => <p key={p} style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--warn)' }}>{p}</p>)}
          {chosen && !job && !confirm && (
            <div style={{ marginTop: 10 }}>
              <small style={{ display: 'block', color: 'var(--text-dim)', marginBottom: 6 }}>{chosen.via}</small>
              <button type="button" className={s.btn} disabled={busy} onClick={() => setConfirm(true)}>Install the agent...</button>
            </div>
          )}
          {chosen && confirm && (
            <div role="dialog" aria-label="Confirm the install" style={{ marginTop: 10, border: '1px solid var(--warn)', borderRadius: 8, padding: 10, fontSize: 13, color: 'var(--text-soft)' }}>
              <p style={{ margin: 0 }}>Install MeshCentral&apos;s agent for <b>{groupName}</b> on <b>{chosen.name}</b>? It runs as root and lets anyone with access to that group see and control this machine&apos;s screen. Taking control is invisible unless you turn on &ldquo;Ask first&rdquo; or &ldquo;Show a notice&rdquo; for it. This is recorded in the audit log.</p>
              <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                <button type="button" className={s.btn} style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }} disabled={busy} onClick={() => void install()}>Install</button>
                <button type="button" className={s.btn} onClick={() => setConfirm(false)}>Cancel</button>
              </div>
            </div>
          )}
          {job && <JobView job={job} />}
        </>
      )}
      {err && <p role="alert" style={{ margin: '8px 0 0', fontSize: 13, color: 'var(--crit)' }}>{err}</p>}
    </section>
  )
}

function JobView({ job }: { job: Job }) {
  const tone = job.state === 'done' ? 'var(--good)' : job.state === 'failed' ? 'var(--crit)' : 'var(--warn)'
  return (
    <div aria-live="polite" style={{ marginTop: 10, fontSize: 13 }}>
      <p style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
        <span aria-hidden style={{ width: 8, height: 8, borderRadius: 8, background: tone, display: 'inline-block' }} />
        <span>{job.detail}</span>
      </p>
      {job.device && <p style={{ margin: '6px 0 0' }}><b>{job.device.name}</b> · {job.device.os ?? 'unknown OS'} · online in {job.device.group}. Open it from the Deck&apos;s Desktop button.</p>}
      {job.log.length > 0 && (
        <pre style={{ margin: '8px 0 0', maxHeight: 180, overflow: 'auto', fontSize: 11, background: 'var(--ground)', padding: 8, borderRadius: 6, color: 'var(--text-soft)', whiteSpace: 'pre-wrap' }}>{job.log.join('\n')}</pre>
      )}
    </div>
  )
}

function InstallLink({ group, groupId, serverId, groupName }: { group: string; groupId: string; serverId?: string; groupName: string }) {
  const [hours, setHours] = useState(24)
  const [link, setLink] = useState<{ url: string; expires: number } | null>(null)
  const [qr, setQr] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  useEffect(() => { setLink(null); setQr(null) }, [group])
  useEffect(() => { if (link) QRCode.toDataURL(link.url, { margin: 1, width: 200 }).then(setQr).catch(() => setQr(null)) }, [link])
  const make = async () => {
    setBusy(true); setErr(null)
    const r = await apiJson<{ data: { url: string; expires: number } }>('/api/plugins/meshcentral/install/link', 'POST', { groupId, hours, ...(serverId ? { serverId } : {}) })
    setBusy(false)
    if (r.ok && r.body?.data) setLink(r.body.data); else setErr(r.error ?? 'MeshCentral did not make a link.')
  }
  return (
    <div style={{ fontSize: 13, color: 'var(--text-soft)' }}>
      <p style={{ margin: '6px 0 0' }}>A link to MeshCentral&apos;s install page for <b>{groupName || 'this group'}</b>. Open it on the Windows PC or Mac (or scan the code with a phone and send it on), download the agent and run it once. Anyone with the link can add a machine to this group until it expires, so share it only with that person.</p>
      <label style={label} htmlFor="mesh-link-hours">Link lasts</label>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <select id="mesh-link-hours" value={hours} onChange={e => setHours(Number(e.target.value))} style={field}>
          <option value={1}>1 hour</option><option value={24}>1 day</option><option value={168}>1 week</option>
        </select>
        <button type="button" className={s.btn} disabled={busy || !group} onClick={() => void make()}>{busy ? 'Making...' : link ? 'Make a new link' : 'Make install link'}</button>
      </div>
      {link && (
        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-start', marginTop: 10 }}>
          {qr && <img src={qr} alt={`QR code for the ${groupName} install link`} width={160} height={160} style={{ borderRadius: 6, background: '#fff' }} />}
          <div style={{ flex: '1 1 14rem', minWidth: 0 }}>
            <code style={{ display: 'block', wordBreak: 'break-all', fontSize: 12, background: 'var(--ground)', padding: 8, borderRadius: 6 }}>{link.url}</code>
            <div style={{ display: 'flex', gap: 8, marginTop: 6, alignItems: 'center' }}>
              <button type="button" className={s.btn} onClick={() => { void navigator.clipboard?.writeText(link.url).then(() => setCopied(true)) }}>{copied ? 'Copied' : 'Copy link'}</button>
              <small>Expires {new Date(link.expires).toLocaleString()}</small>
            </div>
          </div>
        </div>
      )}
      <p style={{ margin: '10px 0 0', fontSize: 12, color: 'var(--text-dim)' }}>
        Pushing the agent to Windows from here (over WinRM, with a saved admin password) is not offered: it needs WinRM opened to the network on every PC and an administrator password sent to each one, which is a bigger risk than running the link once.
      </p>
      {err && <p role="alert" style={{ margin: '8px 0 0', color: 'var(--crit)' }}>{err}</p>}
    </div>
  )
}

/** A machine's "ask first / show a notice" setting. Off (invisible) unless set; the group's own setting adds to it. */
export function PrivacyControl({ deviceId, serverId, name, privacy, onChanged }: { deviceId: string; serverId?: string; name: string; privacy?: Privacy; onChanged: () => void }) {
  const [p, setP] = useState(privacy ?? { ask: false, notice: false, group: { ask: false, notice: false } })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => { if (privacy) setP(privacy) }, [privacy])
  const save = async (next: { ask: boolean; notice: boolean }) => {
    setBusy(true); setErr(null)
    const r = await apiJson<{ data: { privacy: Privacy } }>('/api/plugins/meshcentral/devices/privacy', 'POST', { deviceId, ...(serverId ? { serverId } : {}), ...next })
    setBusy(false)
    if (r.ok && r.body?.data) { setP(r.body.data.privacy); onChanged() } else setErr(r.error ?? 'That did not work.')
  }
  const box = (key: 'ask' | 'notice', text: string, hint: string) => (
    <label title={hint} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-soft)' }}>
      <input type="checkbox" checked={p[key] || p.group[key]} disabled={busy || p.group[key]} aria-label={`${text} on ${name}`}
        onChange={e => void save({ ask: p.ask, notice: p.notice, [key]: e.target.checked })} />
      {text}{p.group[key] ? ' (set by its group)' : ''}
    </label>
  )
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      {box('ask', 'Ask first', 'The person at the screen must allow each session before it starts.')}
      {box('notice', 'Show a notice', 'The person at the screen is told when a session starts.')}
      {err && <small role="alert" style={{ color: 'var(--crit)' }}>{err}</small>}
    </div>
  )
}
