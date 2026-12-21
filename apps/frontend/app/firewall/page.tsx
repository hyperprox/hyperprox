'use client'

// =============================================================================
//  /firewall — the Proxmox firewall, cluster-wide
//
//  Datacenter, node, guest and security-group levels: options, rules, aliases and IP sets. Edits are staged in a tray;
//  "Check" asks the server whether HyperProx, the nodes and Ceph can still reach each other afterwards; "Apply" makes
//  the change and starts a 3-minute countdown on the server (and an undo on the node itself): unless someone presses
//  Keep, it is undone. The countdown comes from the server, so it survives a reload or a closed browser.
// =============================================================================

import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiJson, atLeast } from '@/lib/api'
import { useSession } from '@/lib/session'
import { GhostButton, Notice, PrimaryButton } from '@/components/vault/ui'
import { HudHeader, Page, Panel, Pill } from '@/components/visual/kit'
import {
  NO_UNDO_TIMER, levelQuery, problemsOf, sameLevel, stage as stageInto, tabsFor, errorWords, scopeOf, type Level, type LevelKind, type Op, type Outcome, type Overview, type Pending, type PendingAnswer, type Preview, type State, type TabId,
} from '@/lib/firewall-view'
import { API, Card, ErrorLine, Field, Row, SEL, Small, useBusy, write } from '@/components/firewall/ui'
import { PendingBanner } from '@/components/firewall/PendingBanner'
import { Tray } from '@/components/firewall/Tray'
import { AliasesTab, GroupsTab, IpSetsTab, OptionsTab, RulesTab, type TabProps } from '@/components/firewall/Tabs'

const CLUSTER: Level = { kind: 'cluster' }

export default function FirewallPage() {
  const { role } = useSession()
  const admin = atLeast(role, 'admin')
  const [ov, setOv] = useState<Overview | null>(null)
  const [error, setError] = useState('')
  const [level, setLevel] = useState<Level>(CLUSTER)
  const [tab, setTab] = useState<TabId>('rules')
  const [state, setState] = useState<State | null>(null)
  const [levelError, setLevelError] = useState('')
  const [tray, setTray] = useState<Op[]>([])
  const [trayMsg, setTrayMsg] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [overrides, setOverrides] = useState<string[]>([])
  const [phrase, setPhrase] = useState('')
  const [needNoUndo, setNeedNoUndo] = useState(false)
  const [noUndo, setNoUndo] = useState(false)
  const [pending, setPending] = useState<Pending | null>(null)
  const [last, setLast] = useState<Outcome | null>(null)
  const [skew, setSkew] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [q, setQ] = useState('')
  const b = useBusy()

  const loadOv = useCallback(async () => {
    const r = await apiJson<{ data: Overview }>(`${API}/overview`)
    if (r.ok && r.body) { setOv(r.body.data); setError('') }
    else setError(r.status === 409 ? 'The firewall is for the home cluster for now. Open the page on that cluster.' : r.status === 403 ? 'Seeing the firewall needs the operator role.' : errorWords(r.status, r.code, r.error))
  }, [])
  const loadLevel = useCallback(async (l: Level) => {
    const r = await apiJson<{ data: State }>(`${API}/level?${levelQuery(l)}`)
    if (r.ok && r.body) { setState(r.body.data); setLevelError('') } else { setState(null); setLevelError(errorWords(r.status, r.code, r.error)) }
  }, [])
  const loadPending = useCallback(async () => {
    const r = await apiJson<{ data: PendingAnswer }>(`${API}/pending`)
    if (!r.ok || !r.body) return
    const d = r.body.data
    setPending(d.pending ?? null); setLast(d.last ?? null)
    if (d.pending?.now) setSkew(d.pending.now - Date.now())
  }, [])

  useEffect(() => { void loadOv(); const t = setInterval(loadOv, 30_000); return () => clearInterval(t) }, [loadOv])
  useEffect(() => { void loadPending(); const t = setInterval(loadPending, 5_000); return () => clearInterval(t) }, [loadPending])
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1_000); return () => clearInterval(t) }, [])
  useEffect(() => { void loadLevel(level) }, [level, loadLevel])
  useEffect(() => { if (!tabsFor(level).some(([k]) => k === tab)) setTab('rules') }, [level, tab])

  const guestName = useCallback((vmid: number) => ov?.guests.find(g => g.vmid === vmid)?.name, [ov])
  const stage = (o: Op): boolean => {
    const r = stageInto(tray, o)
    if (!r.ok) { setTrayMsg(r.words); return false }
    setTrayMsg(''); setTray(r.tray); setPreview(null); setOverrides([]); setPhrase(''); setNeedNoUndo(false); setNoUndo(false)
    return true
  }
  const done = () => { void loadPending(); void loadOv(); void loadLevel(level) }

  const check = async () => {
    setTrayMsg('')
    const r = await b.run(async () => { const x = await apiJson<{ data: Preview }>(`${API}/preview`, 'POST', { ops: tray }); return { ok: x.ok, data: x.body?.data, error: x.ok ? undefined : errorWords(x.status, x.code, x.error), cancelled: false } })
    if (r.ok && r.data) { setPreview(r.data); setOverrides([]); setPhrase(''); setNeedNoUndo(false); setNoUndo(false) }
  }
  const apply = async () => {
    if (!preview) return
    const r = await b.run(() => write<any>('/apply', 'POST', { previewId: preview.previewId, overrides: noUndo ? [...overrides, NO_UNDO_TIMER] : overrides, ...(preview.needsPhrase ? { phrase: phrase.trim() } : {}) }))
    if (r.ok) { setTray([]); setPreview(null); setOverrides([]); setPhrase(''); setNeedNoUndo(false); setNoUndo(false); done() }
    else if (r.code === 'changed') setPreview(null)
    else if (r.code === 'no_undo_timer') setNeedNoUndo(true)
    else if (r.code === 'apply_conflict') { setTray([]); setPreview(null); done() }
  }
  const pick = (l: Level) => { setLevel(l); setTab('rules') }
  const fix = (action: string, p: { vmid?: number; node?: string }) => {
    if (action === 'enable_datacenter') { pick(CLUSTER); setTab('options'); if (admin && tray.length === 0) stage({ op: 'options.set', level: CLUSTER, set: { enable: 1 } }) }
    else if (action === 'open_guest') { const g = ov?.guests.find(x => x.vmid === p.vmid); if (g) { pick({ kind: 'guest', node: g.node, vmid: g.vmid, type: g.type }); setTab('options') } }
    else if (action === 'open_node' && p.node) { pick({ kind: 'node', node: p.node }); setTab('options') }
  }

  const kind: LevelKind = level.kind
  const problems = useMemo(() => (ov ? problemsOf(ov) : []), [ov])
  const guests = useMemo(() => (ov?.guests ?? []).filter(g => !q || `${g.vmid} ${g.name}`.toLowerCase().includes(q.toLowerCase())), [ov, q])
  const tp: TabProps | null = ov && state ? { level, state, tray, ov, canChange: admin, stage } : null

  return (
    <Page>
      <HudHeader level={1} eyebrow="Cluster · firewall" title={!ov ? 'Reading the firewall' : !ov.enabled ? 'The firewall is off' : problems.length ? 'The firewall needs a look' : 'The firewall is on'} label="Firewall overview" icon="lock"
        chips={ov ? [
          { label: 'datacenter', value: ov.enabled ? 'on' : 'off', tone: ov.enabled ? 'good' : 'warn' },
          { label: 'nodes with it on', value: `${ov.nodes.filter(n => n.enabled).length}/${ov.nodes.length}` },
          { label: 'guests with it on', value: ov.guests.filter(g => g.enabled && g.nicFirewall).length },
          { label: 'problems', value: problems.length, tone: problems.length ? 'warn' : 'good' },
        ] : undefined}
        intro={<>The Proxmox firewall at every level: the datacenter, each node, each guest and security groups. Changes wait in a tray, get a lock-out check, and are undone on their own after 3 minutes unless you press Keep. {admin ? '' : 'Only an admin can change it.'}</>} />
      {error && <Notice kind="error">{error}</Notice>}
      <PendingBanner pending={pending} now={now + skew} role={role} last={last} onDone={done} />
      {!admin && ov && <Notice kind="info">You can look at the firewall but not change it. Only an admin can stage, check and apply changes.</Notice>}
      {ov && problems.length > 0 && (
        <Panel title="Needs attention" sub={`${problems.length} to look at`}>
          <div className="flex flex-col gap-2">
            {problems.map((p, i) => (
              <Card key={`${p.code}-${i}`} tone="warn">
                <span style={{ overflowWrap: 'anywhere' }}>{p.words}</span>
                {p.fix ? <Row><PrimaryButton onClick={() => fix(p.fix!.action, p.fix!)}>{p.fix.label}</PrimaryButton>{!admin && <Small>An admin can apply the fix.</Small>}</Row> : <Small>{p.who ?? 'An admin can fix this.'}</Small>}
              </Card>
            ))}
          </div>
        </Panel>
      )}
      {ov && (
        <Panel title="Where" sub={ov.self?.address ? `HyperProx reaches Proxmox from ${ov.self.address}` : undefined}>
          <div className="flex flex-col gap-3">
            <div role="tablist" aria-label="Firewall level" className="flex flex-wrap gap-2">
              {([['cluster', 'Datacenter'], ['node', 'Node'], ['guest', 'Guest'], ['group', 'Security group']] as Array<[LevelKind, string]>).map(([k, label]) => (
                <button key={k} role="tab" aria-selected={kind === k} onClick={() => {
                  if (k === 'cluster') pick(CLUSTER)
                  else if (k === 'node' && ov.nodes[0]) pick({ kind: 'node', node: ov.nodes[0].node })
                  else if (k === 'guest' && ov.guests[0]) pick({ kind: 'guest', node: ov.guests[0].node, vmid: ov.guests[0].vmid, type: ov.guests[0].type })
                  else if (k === 'group' && ov.cluster.groups[0]) pick({ kind: 'group', group: ov.cluster.groups[0].group })
                }} className="px-4" style={{ height: 42, borderRadius: 9, border: '1px solid var(--border-strong)', background: kind === k ? 'var(--accent)' : 'transparent', color: kind === k ? 'var(--accent-ink)' : 'var(--text-soft)', fontWeight: 600 }}>{label}</button>
              ))}
            </div>
            {kind === 'node' && level.kind === 'node' && (
              <Field label="Node"><select style={SEL} value={level.node} onChange={e => pick({ kind: 'node', node: e.target.value })}>{ov.nodes.map(n => <option key={n.node} value={n.node}>{n.node} · firewall {n.enabled ? 'on' : 'off'} · {n.ruleCount ?? 0} rules{n.online ? '' : ' · offline'}</option>)}</select></Field>
            )}
            {kind === 'guest' && level.kind === 'guest' && (
              <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))' }}>
                <Field label="Search guests"><input style={SEL} value={q} onChange={e => setQ(e.target.value)} placeholder="Name or number" /></Field>
                <Field label="Guest"><select style={SEL} value={level.vmid} onChange={e => { const g = ov.guests.find(x => x.vmid === Number(e.target.value)); if (g) pick({ kind: 'guest', node: g.node, vmid: g.vmid, type: g.type }) }}>
                  {(guests.some(g => g.vmid === level.vmid) ? guests : [...ov.guests.filter(g => g.vmid === (level as any).vmid), ...guests]).map(g => <option key={g.vmid} value={g.vmid}>{g.vmid} · {g.name} · {g.node}{g.enabled ? '' : ' · firewall off'}</option>)}
                </select></Field>
              </div>
            )}
            {kind === 'group' && level.kind === 'group' && (
              <Field label="Security group"><select style={SEL} value={level.group} onChange={e => pick({ kind: 'group', group: e.target.value })}>{ov.cluster.groups.map(g => <option key={g.group}>{g.group}</option>)}</select></Field>
            )}
            <Row>
              <Pill tone="accent">{level.kind === 'cluster' ? 'Datacenter' : level.kind === 'node' ? `Node ${level.node}` : level.kind === 'guest' ? `Guest ${level.vmid}` : `Group ${level.group}`}</Pill>
              {level.kind === 'cluster' && <Small>Rules here apply to the nodes. They do not apply to guests.</Small>}
              {level.kind === 'guest' && <Small>Only this guest's own rules apply to it. The datacenter rules do not.</Small>}
            </Row>
          </div>
        </Panel>
      )}
      {ov && (
        <Panel title="Rules and options" sub={levelWords(level, ov)}>
          <div className="flex flex-col gap-3">
            <div role="tablist" aria-label="Firewall sections" className="flex flex-wrap gap-2">
              {tabsFor(level).map(([k, label]) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className="px-3" style={{ height: 38, borderRadius: 9, border: '1px solid var(--border-strong)', background: tab === k ? 'var(--accent)' : 'transparent', color: tab === k ? 'var(--accent-ink)' : 'var(--text-soft)', fontWeight: 600 }}>{label}</button>)}
            </div>
            {levelError && <Notice kind="error">{levelError} <GhostButton onClick={() => loadLevel(level)}>Try again</GhostButton></Notice>}
            {state?.problems?.map(p => <Notice key={p.code} kind="warn">{p.words}</Notice>)}
            {!state && !levelError && <Small>Reading…</Small>}
            {tp && tab === 'rules' && <RulesTab {...tp} />}
            {tp && tab === 'options' && <OptionsTab {...tp} />}
            {tp && tab === 'aliases' && <AliasesTab {...tp} />}
            {tp && tab === 'ipsets' && <IpSetsTab {...tp} />}
            {tab === 'groups' && <GroupsTab ov={ov} canChange={admin} stage={stage} open={g => pick({ kind: 'group', group: g })} />}
          </div>
        </Panel>
      )}
      {ov && (
        <Panel title="Your changes" sub={tray.length ? `${tray.length} waiting` : 'none waiting'} id="tray">
          {trayMsg && <Notice kind="warn">{trayMsg}</Notice>}
          {pending && <Notice kind="info">A change is waiting for Keep or Undo (above). Another one can be applied once that is settled.</Notice>}
          <Tray tray={tray} name={guestName} canChange={admin} preview={preview} overrides={overrides} setOverrides={setOverrides} phrase={phrase} setPhrase={setPhrase} noUndo={{ needed: needNoUndo, on: noUndo, set: setNoUndo }}
            busy={b.busy} error={b.error} onRemove={i => { setTray(t => t.filter((_, j) => j !== i)); setPreview(null); setOverrides([]) }}
            onClear={() => { setTray([]); setPreview(null); setOverrides([]); setPhrase(''); setTrayMsg(''); setNeedNoUndo(false); setNoUndo(false) }} onCheck={check} onApply={apply} />
        </Panel>
      )}
    </Page>
  )
}

function levelWords(l: Level, ov: Overview): string {
  if (l.kind === 'cluster') return 'datacenter'
  if (l.kind === 'node') return `node ${l.node}`
  if (l.kind === 'group') return `security group ${l.group}`
  return `guest ${l.vmid} ${ov.guests.find(g => g.vmid === l.vmid)?.name ?? ''}`.trim()
}
