'use client'

// Create container on <cluster>: the Command center's way to make a container on a remote server. The form is filled
// from what that server lists (nodes with their room, templates, storage, bridges), never from a fixed list. A server
// whose token can only watch is not a dead end: the page says so and shows what to run there, then "Check again".
// The dialog is the confirmation (Review, then Create); the API still requires an admin and re-checks everything.

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiJson, atLeast } from '@/lib/api'
import { IN_PAGE } from '@/lib/confirm-bus'
import { useSession } from '@/lib/session'
import { INPUT, LABEL, Notice, BusyNote, Modal, CopyButton } from '@/components/vault/ui'

export interface RoomNode {
  node: string; online: boolean; memTotalMb: number; maxNewMb: number
  templates: Array<{ volid: string; name: string }>; storages: Array<{ storage: string; type: string; availGb: number }>
  bridges: string[]; suggestedTemplate: string; suggestedStorage: string
}
export interface Options {
  clusterName: string; nextId: number | null; nodes: RoomNode[]
  permission: { canCreate: boolean; missing: string[] }
  watchOnly: string | null; help: { commands: string[]; note: string } | null
}
export interface Draft {
  hostname: string; node: string; template: string; storage: string; cores: number; memoryMb: number; diskGb: number
  bridge: string; fixedIp: boolean; cidr: string; gateway: string; nesting: boolean; start: boolean; sshPublicKey: string
}

const BTN = { height: 40, background: 'var(--remote)', color: 'var(--remote-ink)' } as React.CSSProperties
const GHOST = { height: 40, borderColor: 'var(--border-strong)', color: 'var(--text-soft)' } as React.CSSProperties

/** The first node that can still take the memory, as the starting choice. */
export function startingDraft(o: Options): Draft {
  const n = [...o.nodes].filter(x => x.online).sort((a, b) => b.maxNewMb - a.maxNewMb)[0]
  return {
    hostname: '', node: n?.node ?? '', template: n?.suggestedTemplate ?? '', storage: n?.suggestedStorage ?? '', cores: 2, memoryMb: Math.min(2048, Math.max(128, n?.maxNewMb ?? 2048)),
    diskGb: 16, bridge: n?.bridges.includes('vmbr0') ? 'vmbr0' : n?.bridges[0] ?? 'vmbr0', fixedIp: false, cidr: '', gateway: '', nesting: false, start: true, sshPublicKey: '',
  }
}

/** Plain words when the chosen memory would break the 25% rule on the chosen node, else null. */
export function headroomWords(n: RoomNode | undefined, memoryMb: number): string | null {
  if (!n) return null
  if (memoryMb <= n.maxNewMb) return null
  return `${n.node} keeps 25% of its memory free, so it can take at most ${n.maxNewMb} MB for a new container. Lower the memory or pick another node.`
}

export function toRequest(d: Draft) {
  return {
    node: d.node, hostname: d.hostname.trim(), template: d.template, storage: d.storage, cores: d.cores, memoryMb: d.memoryMb, diskGb: d.diskGb, bridge: d.bridge,
    ip: d.fixedIp ? { cidr: d.cidr.trim(), ...(d.gateway.trim() ? { gateway: d.gateway.trim() } : {}) } : 'dhcp',
    nesting: d.nesting, start: d.start, ...(d.sshPublicKey.trim() ? { sshPublicKey: d.sshPublicKey.trim() } : {}),
  }
}

/** Shown instead of the form when the server's token can only watch. */
export function WatchOnlyHelp({ words, help, onCheck, busy }: { words: string; help: Options['help']; onCheck: () => void; busy: boolean }) {
  const text = (help?.commands ?? []).join('\n')
  return (
    <div className="flex flex-col gap-3" data-testid="watch-only">
      <Notice kind="warn">This server can only watch for now. {words}</Notice>
      {help && (
        <>
          <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Run these on that server, as root, in a shell on any of its nodes:</p>
          <pre className="text-xs font-mono rounded-md p-3 overflow-x-auto whitespace-pre" style={{ background: 'var(--ground-deep)', border: '1px solid var(--border-strong)', color: 'var(--text-bright)', margin: 0 }}>{text}</pre>
          <p className="text-xs" style={{ color: 'var(--text-dimmer)' }}>{help.note}</p>
          <div className="flex gap-2 flex-wrap items-center"><CopyButton text={text} label="Copy commands" /></div>
        </>
      )}
      <div className="flex gap-2 flex-wrap items-center">
        <button onClick={onCheck} disabled={busy} className="px-4 rounded-md text-sm font-semibold disabled:opacity-40" style={BTN}>{busy ? 'Checking…' : 'Check again'}</button>
        <span className="text-xs" style={{ color: 'var(--text-dimmer)' }}>Nothing is changed by checking.</span>
      </div>
    </div>
  )
}

/** What the server does, in order; the real read-back lines come back with the answer and replace this. */
export const PLAN = [
  'Check the node keeps 25% of its memory free after this.',
  'Create the container and read it back from Proxmox.',
  'Start it, if you chose that, and read that back too.',
  'If a step fails, remove only the container this request made.',
]

/** The answer: what was read back, step by step, and the way to the new guest in that server's list. */
export function CreateResult({ clusterId, ok, text, steps, vmid, onClose, onAgain }: { clusterId: string; ok: boolean; text: string; steps: string[]; vmid: number | null; onClose: () => void; onAgain?: () => void }) {
  return (
    <div className="flex flex-col gap-3" data-testid="result">
      <Notice kind={ok ? 'info' : 'error'}>{text}</Notice>
      {steps.length > 0 && (
        <ol className="text-xs flex flex-col gap-1 pl-4 list-decimal" data-testid="steps" style={{ color: 'var(--text-dim)' }}>{steps.map((x, i) => <li key={i}>{x}</li>)}</ol>
      )}
      <div className="flex gap-2 flex-wrap items-center">
        {ok && <Link href={`/clusters/${clusterId}?tab=guests${vmid ? `&q=${vmid}` : ''}`} onClick={onClose} className="px-4 rounded-md text-sm font-semibold inline-flex items-center" style={{ ...BTN, textDecoration: 'none' }}>See it in the guest list{vmid ? ` (${vmid})` : ''}</Link>}
        <button onClick={onClose} className="px-4 rounded-md text-sm border" style={GHOST}>Close</button>
        {!ok && onAgain && <button onClick={onAgain} className="px-4 rounded-md text-sm border" style={GHOST}>Back to the form</button>}
      </div>
    </div>
  )
}

export function CreateForm({ o, d, set, review, setReview, busy, onCreate, onCancel }: {
  o: Options; d: Draft; set: (p: Partial<Draft>) => void; review: boolean; setReview: (v: boolean) => void; busy: boolean; onCreate: () => void; onCancel: () => void
}) {
  const node = o.nodes.find(n => n.node === d.node)
  const tight = headroomWords(node, d.memoryMb)
  const nameOk = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(d.hostname.trim())
  const ready = nameOk && !!d.template && !!d.storage && !tight && (!d.fixedIp || /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(d.cidr.trim()))
  const pick = (n: RoomNode) => ({ node: n.node, template: n.suggestedTemplate, storage: n.suggestedStorage, bridge: n.bridges.includes(d.bridge) ? d.bridge : n.bridges[0] ?? 'vmbr0' })
  const field = { minWidth: 0 } as React.CSSProperties
  if (review) {
    return (
      <div className="flex flex-col gap-3" data-testid="review">
        <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
          This creates <b style={{ color: 'var(--text-bright)' }}>{d.hostname}</b> on <b style={{ color: 'var(--remote)' }}>{o.clusterName}</b> ({d.node}): {d.cores} cores, {d.memoryMb} MB memory,
          {' '}{d.diskGb} GB disk on {d.storage}, from {d.template.split('/').pop()}, {d.fixedIp ? `address ${d.cidr}` : 'an address from DHCP'}{d.nesting ? ', with Docker support' : ''}.
          {d.start ? ' It is started when it is made.' : ' It is left stopped.'} HyperProx reads it back from Proxmox. If a step fails, only the container this made is removed.
        </p>
        <ol className="text-xs flex flex-col gap-1 pl-4 list-decimal" data-testid="plan" style={{ color: 'var(--text-dim)' }}>
          {PLAN.map(x => <li key={x}>{x}</li>)}
        </ol>
        {busy && <BusyNote>Working on {o.clusterName}. Each step is read back from Proxmox; the steps are listed here when it finishes.</BusyNote>}
        <div className="flex gap-2 items-center flex-wrap">
          <button disabled={busy} onClick={onCreate} className="px-4 rounded-md text-sm font-semibold disabled:opacity-40" style={BTN}>{busy ? 'Creating…' : 'Create container'}</button>
          <button disabled={busy} onClick={() => setReview(false)} className="px-4 rounded-md text-sm border" style={GHOST}>Back</button>
          <button disabled={busy} onClick={onCancel} className="px-4 rounded-md text-sm border" style={GHOST}>Cancel</button>
        </div>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-3" data-testid="form">
      <div style={field}><label style={LABEL} htmlFor="cc-name">Name</label>
        <input id="cc-name" style={INPUT} value={d.hostname} onChange={e => set({ hostname: e.target.value.toLowerCase() })} placeholder="runner-1" autoComplete="off" />
        {d.hostname && !nameOk && <small style={{ color: 'var(--warn-2)' }}>Lowercase letters, digits and dashes only.</small>}</div>
      <div style={field}><label style={LABEL} htmlFor="cc-node">Node</label>
        <select id="cc-node" style={INPUT} value={d.node} onChange={e => { const n = o.nodes.find(x => x.node === e.target.value); if (n) set(pick(n)) }}>
          {o.nodes.filter(n => n.online).map(n => <option key={n.node} value={n.node}>{n.node}: room for {n.maxNewMb} MB</option>)}
        </select></div>
      <div style={field}><label style={LABEL} htmlFor="cc-tpl">Template</label>
        {node && node.templates.length === 0
          ? <Notice kind="warn">{node.node} has no container template. Download one in Proxmox (the storage&apos;s CT Templates), then check again.</Notice>
          : <select id="cc-tpl" style={INPUT} value={d.template} onChange={e => set({ template: e.target.value })}>
              {!d.template && <option value="">Choose a template…</option>}
              {(node?.templates ?? []).map(t => <option key={t.volid} value={t.volid}>{t.name}</option>)}
            </select>}</div>
      <div style={field}><label style={LABEL} htmlFor="cc-store">Disk on</label>
        <select id="cc-store" style={INPUT} value={d.storage} onChange={e => set({ storage: e.target.value })}>
          {!d.storage && <option value="">Choose storage…</option>}
          {(node?.storages ?? []).map(s => <option key={s.storage} value={s.storage}>{s.storage} ({s.type}, {s.availGb} GB free)</option>)}
        </select></div>
      <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,8rem),1fr))' }}>
        <div style={field}><label style={LABEL} htmlFor="cc-cores">Cores</label><input id="cc-cores" type="number" min={1} max={16} style={INPUT} value={d.cores} onChange={e => set({ cores: Number(e.target.value) })} /></div>
        <div style={field}><label style={LABEL} htmlFor="cc-mem">Memory MB</label><input id="cc-mem" type="number" min={128} step={128} style={INPUT} value={d.memoryMb} onChange={e => set({ memoryMb: Number(e.target.value) })} /></div>
        <div style={field}><label style={LABEL} htmlFor="cc-disk">Disk GB</label><input id="cc-disk" type="number" min={1} style={INPUT} value={d.diskGb} onChange={e => set({ diskGb: Number(e.target.value) })} /></div>
      </div>
      {tight && <Notice kind="warn">{tight}</Notice>}
      <div style={field}><label style={LABEL} htmlFor="cc-br">Network bridge</label>
        {node && node.bridges.length > 0
          ? <select id="cc-br" style={INPUT} value={d.bridge} onChange={e => set({ bridge: e.target.value })}>{node.bridges.map(b => <option key={b} value={b}>{b}</option>)}</select>
          : <input id="cc-br" style={INPUT} value={d.bridge} onChange={e => set({ bridge: e.target.value })} />}</div>
      <label className="flex items-start gap-2 text-sm" style={{ color: 'var(--text-soft)' }}><input type="checkbox" checked={d.fixedIp} onChange={e => set({ fixedIp: e.target.checked })} /><span>Give it a fixed address (otherwise DHCP)</span></label>
      {d.fixedIp && (
        <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,10rem),1fr))' }}>
          <div style={field}><label style={LABEL} htmlFor="cc-ip">Address / prefix</label><input id="cc-ip" style={INPUT} value={d.cidr} onChange={e => set({ cidr: e.target.value })} placeholder="192.0.2.10/24" /></div>
          <div style={field}><label style={LABEL} htmlFor="cc-gw">Gateway</label><input id="cc-gw" style={INPUT} value={d.gateway} onChange={e => set({ gateway: e.target.value })} placeholder="192.0.2.1" /></div>
        </div>
      )}
      <div style={field}><label style={LABEL} htmlFor="cc-key">SSH public key (optional)</label>
        <textarea id="cc-key" rows={2} className="text-xs font-mono rounded-md p-2 w-full" style={{ background: 'var(--ground-deep)', border: '1px solid var(--border-strong)', color: 'var(--text-bright)' }} value={d.sshPublicKey} onChange={e => set({ sshPublicKey: e.target.value })} placeholder="ssh-ed25519 AAAA…" />
        <small style={{ color: 'var(--text-dimmer)' }}>No password is set. Only a public key can be added here.</small></div>
      <label className="flex items-start gap-2 text-sm" style={{ color: 'var(--text-soft)' }}><input type="checkbox" checked={d.nesting} onChange={e => set({ nesting: e.target.checked })} /><span>Allow Docker inside it</span></label>
      <label className="flex items-start gap-2 text-sm" style={{ color: 'var(--text-soft)' }}><input type="checkbox" checked={d.start} onChange={e => set({ start: e.target.checked })} /><span>Start it when it is made</span></label>
      <div className="flex gap-2 items-center flex-wrap">
        <button disabled={!ready} onClick={() => setReview(true)} className="px-4 rounded-md text-sm font-semibold disabled:opacity-40" style={BTN}>Review</button>
        <button onClick={onCancel} className="px-4 rounded-md text-sm border" style={GHOST}>Cancel</button>
      </div>
    </div>
  )
}

export function CreateContainerDialog({ clusterId, clusterName, onClose, onDone }: { clusterId: string; clusterName: string; onClose: () => void; onDone?: () => void }) {
  const [o, setO] = useState<Options | null>(null)
  const [d, setD] = useState<Draft | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [review, setReview] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string; steps: string[]; vmid: number | null } | null>(null)

  const load = useCallback(async () => {
    setBusy(true); setErr(null)
    const r = await apiJson<{ data: Options }>(`/api/clusters/${clusterId}/container-options`)
    setBusy(false)
    if (!r.ok) { setErr(r.error ?? 'Could not read what that server offers.'); return }
    setO(r.body!.data); setD(prev => prev ?? startingDraft(r.body!.data))
  }, [clusterId])
  useEffect(() => { void load() }, [load])

  const create = async () => {
    if (!d) return
    setBusy(true); setErr(null)
    const r = await apiJson<{ data: { words: string; ok: boolean; steps?: string[]; vmid?: number | null } }>(`/api/clusters/${clusterId}/containers`, 'POST', toRequest(d), IN_PAGE)
    setBusy(false)
    if (r.code === 'watch_only') { setReview(false); await load(); return }
    const dd = r.body?.data
    if (r.ok) { setResult({ ok: true, text: dd!.words, steps: dd!.steps ?? [], vmid: dd!.vmid ?? null }); onDone?.() } else { setReview(false); setResult({ ok: false, text: r.error ?? dd?.words ?? 'It did not work. Nothing was left behind by this request unless the message says so.', steps: dd?.steps ?? [], vmid: null }) }
  }

  const set = useMemo(() => (p: Partial<Draft>) => setD(prev => (prev ? { ...prev, ...p } : prev)), [])
  return (
    <Modal title={`Create container on ${clusterName}`} onClose={onClose}>
      {err && <Notice kind="error">{err}</Notice>}
      {!o && !err && <BusyNote>Reading what {clusterName} offers…</BusyNote>}
      {o && result && <CreateResult clusterId={clusterId} ok={result.ok} text={result.text} steps={result.steps} vmid={result.vmid} onClose={onClose} onAgain={() => setResult(null)} />}
      {o && !result && o.watchOnly && <WatchOnlyHelp words={o.watchOnly} help={o.help} onCheck={load} busy={busy} />}
      {o && !result && !o.watchOnly && d && <CreateForm o={o} d={d} set={set} review={review} setReview={setReview} busy={busy} onCreate={create} onCancel={onClose} />}
    </Modal>
  )
}

/** The button: on a remote's card, its dashboard, its guest list and its tools row. Admins only. */
export function CreateContainerButton({ clusterId, clusterName, compact = false, onDone }: { clusterId: string; clusterName: string; compact?: boolean; onDone?: () => void }) {
  const { role } = useSession()
  const [open, setOpen] = useState(false)
  if (!atLeast(role, 'admin')) return null
  return (
    <>
      <button onClick={() => setOpen(true)} className={compact ? 'text-xs font-semibold rounded-md px-2.5 py-1' : 'text-sm font-semibold rounded-md px-3 py-1.5'}
        title={`Create a container on ${clusterName}`} aria-label={`New container on ${clusterName}`} style={{ background: 'var(--remote)', color: 'var(--remote-ink)', minHeight: 34 }}>New container</button>
      {open && <CreateContainerDialog clusterId={clusterId} clusterName={clusterName} onClose={() => setOpen(false)} onDone={onDone} />}
    </>
  )
}
