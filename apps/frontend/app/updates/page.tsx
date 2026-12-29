'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  UpdatesInventory, UpdatesJob, UpdatesNode, UpdatesPlan, UpdatesPolicyStatus, UpdatesWsPayload, UpdatesScope,
  UpdatesCheckStatus, UpdatesRebootPreview, UpdatesTargetTree, UpdatesRebootStatus, UpdatesRebootSettings, UpdatesRestartPlan } from '@hyperprox/types'
import { IN_PAGE } from '@/lib/confirm-bus'
import { apiJson, atLeast, type ApiResult } from '@/lib/api'
import { apiRead, isReading, isTransient } from '@/lib/updates-read'
import { wsBase } from '@/lib/ws'
import { useSession } from '@/lib/session'
import { Btn, ConfirmDialog, Empty, Notice, Panel, fmtTime } from '@/components/updates/ui'
import { PolicyStrip } from '@/components/updates/PolicyStrip'
import { NodeDetails } from '@/components/updates/NodeRows'
import { GuestDetails } from '@/components/updates/GuestRows'
import { MachineList } from '@/components/updates/MachineList'
import { AfterRunCard, RestartCard, RestartPlanView, RunBar, StatusTop } from '@/components/updates/UpdatesTop'
import { PolicyEditor } from '@/components/updates/PolicyEditor'
import { ScheduleCard } from '@/components/updates/ScheduleCard'
import { PlanList } from '@/components/updates/PlanList'
import { TargetTree } from '@/components/updates/TargetTree'
import { ItemOrder } from '@/components/updates/ItemList'
import { approvalsFor, helperSelection } from '@/lib/update-targets'
import { JobPanel, LogTail, StepList, type LogLine } from '@/components/updates/JobPanel'
import { History } from '@/components/updates/History'
import { SelfUpdatePanel } from '@/components/updates/SelfUpdatePanel'
import { ClusterHeader, ClusterTag, CheckPanel, RebootPreviewList, useUpdatesCluster } from '@/components/updates/ClusterBits'
import { Page } from '@/components/visual/kit'
import { clusterColor } from '@/lib/clusters'
import { NodeLoginAction } from '@/components/vault/NodeLoginAction'
import { isNoLoginText } from '@/lib/node-login'
import { updatesPageParts } from '@/lib/updates-cluster'
import { RebootsCard } from '@/components/updates/RebootsCard'
import { RulesCard } from '@/components/updates/RulesCard'
import type { Rules } from '@/lib/update-rules'
import { nodeWaitText, rebootLikely } from '@/lib/auto-reboots'
import { scheduleLines } from '@/lib/updates-overview'
import { planFacts, EMPTY_SELECTION_TEXT, UP_TO_DATE_TEXT, autoInstallLine, confirmSentence, plainRefusal } from '@/lib/updates-simple'
import { afterRun, applyMachine, autoNextText, checkedText, countsLine, failingText, heldShort, idsForMachines, lastAutoText, machinesOf, restartLine, restartList, runBar, runKindOf, runRows, summarize as summarizeMachines, type AutoState, type Machine } from '@/lib/updates-machines'
import { skipReason } from '@/lib/skip-reasons'
import { windowText } from '@/lib/auto-reboots'

const ACTIVE = ['running', 'paused', 'awaiting-confirm']
const LOG_CAP = 500

// The backend may land after this page; a 404 is "not there yet", not a failure to alarm about.
function apiError(r: ApiResult, what: string): string {
  if (r.status === 404) return `The Updates API is not available on this server yet (${what}).`
  return plainRefusal(r, `load ${what}`)
}

// One page for every cluster: /updates is home, /clusters/<id>/updates a remote (same component). The cluster is
// named on every card, preview and confirmation, and every API call carries it (lib/api.ts).
export default function UpdatesPage() {
  const { role } = useSession()
  const allowed = atLeast(role, 'admin')
  const cluster = useUpdatesCluster()
  const remote = cluster.kind === 'remote'
  // What this cluster's page offers (lib/updates-cluster.ts): everything, except HyperProx's own update and plug-in
  // app updates on a remote.
  const parts = updatesPageParts(cluster)
  const tag = <ClusterTag c={cluster} />
  const edge = clusterColor(cluster.kind)
  const [check, setCheck] = useState<UpdatesCheckStatus | null>(null)
  const [checkErr, setCheckErr] = useState<string | null>(null)
  const [rebootPv, setRebootPv] = useState<UpdatesRebootPreview | null>(null)
  const [rebootPvErr, setRebootPvErr] = useState<string | null>(null)
  const [policy, setPolicy] = useState<UpdatesPolicyStatus | null>(null)
  const [inv, setInv] = useState<UpdatesInventory | null>(null)
  const [plan, setPlan] = useState<UpdatesPlan | null>(null)
  const [jobs, setJobs] = useState<UpdatesJob[]>([])
  const [detail, setDetail] = useState<Record<string, UpdatesJob>>({})
  const [errs, setErrs] = useState<{ policy?: string; inv?: string; plan?: string; jobs?: string }>({})
  const [active, setActive] = useState<UpdatesJob | null>(null)
  const [logs, setLogs] = useState<LogLine[]>([])
  const [expanded, setExpanded] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'warn' | 'crit' | 'info'; text: string } | null>(null)
  const [reboot, setReboot] = useState<UpdatesNode | null>(null)
  const [scope, setScope] = useState<UpdatesScope>('all')
  const [rollback, setRollback] = useState<string | null>(null)
  const [anyway, setAnyway] = useState<string | null>(null)
  // Everything that can be updated, as a tree, and what is ticked. A choice lives on this page only; it travels with
  // the run's start request, and approving one (an app's update, a guest updated without a snapshot) is ticking it.
  const [tree, setTree] = useState<UpdatesTargetTree | null>(null)
  const [treeErr, setTreeErr] = useState<string | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  // The order the ticked rows run in, read again whenever the ticks change; and the confirmation before a run.
  const [order, setOrder] = useState<UpdatesPlan | null>(null)
  const [confirmRun, setConfirmRun] = useState<{ ids: string[]; plan: UpdatesPlan } | null>(null)
  // Automatic reboots: the card, and "Reboot automatically in the next window" on the run's confirmation.
  const [reboots, setReboots] = useState<UpdatesRebootStatus | null>(null)
  const [rebootsErr, setRebootsErr] = useState<string | null>(null)
  const [rebootNext, setRebootNext] = useState(false)
  // The simple view: what "Update now" is doing, its one confirmation, the automatic-install switch, and Advanced.
  const [phase, setPhase] = useState<string | null>(null)
  // The update's own option: restart a guest right after its update when it says it needs one (on for guests by default).
  const [restartOpt, setRestartOpt] = useState(true)
  const restartOptRef = useRef(true)
  restartOptRef.current = restartOpt
  // "Restart everything that needs it": the plan the server worked out, shown before anything happens.
  const [restartPlan, setRestartPlan] = useState<UpdatesRestartPlan | null>(null)
  const [restartWhen, setRestartWhen] = useState<'now' | 'window'>('now')
  const [simpleConfirm, setSimpleConfirm] = useState<{ ids: string[]; plan: UpdatesPlan; planHash: string } | null>(null)
  const freshTree = useRef<UpdatesTargetTree | null>(null)
  const confirmAnswer = useRef<((yes: boolean) => void) | null>(null)
  const latestCheck = useRef<UpdatesCheckStatus | null>(null)
  const [auto, setAuto] = useState<AutoState | null>(null)
  // Choosing machines by hand: the ticked rows, by machine key.
  const [choosing, setChoosing] = useState(false)
  const [pickedKeys, setPickedKeys] = useState<Set<string>>(new Set())
  const [stopping, setStopping] = useState(false)
  const [confirmStop, setConfirmStop] = useState(false)
  // One source of truth: the numbers on top and the rows below are both worked out from this one inventory. The server
  // replaces a machine's row the moment it has read it again (after a check, after each guest a run finishes, after a cancel)
  // and pushes it here, so nothing on the page is ever older than the rest of it.
  const lastDone = jobs.find(j => j.trigger !== 'dry-run' && !ACTIVE.includes(j.status)) ?? null
  // Collapsed on every visit; the one link that points inside it (#hyperprox) opens it.
  const [advanced, setAdvanced] = useState(false)
  // The Policy editor drawer; `vmid` is the guest it was opened from (a skipped row's link).
  const [policyOpen, setPolicyOpen] = useState<{ vmid: number | null } | null>(null)
  // A plug-in's Updates card links here (`?policy=<guest id>`) to include an excluded guest: open the drawer on it.
  useEffect(() => {
    try { const v = new URLSearchParams(window.location.search).get('policy'); if (v && /^\d{1,9}$/.test(v)) setPolicyOpen({ vmid: Number(v) }) } catch { /* no address to read */ }
  }, [])
  useEffect(() => { if (typeof window !== 'undefined' && window.location.hash === '#hyperprox') setAdvanced(true) }, [])

  // The socket handlers outlive any one render, so they read the active job through a ref.
  const activeRef = useRef<UpdatesJob | null>(null)
  activeRef.current = active
  const clusterIdRef = useRef(cluster.id)
  clusterIdRef.current = cluster.id
  // The list of what can be updated is built from the server's one inventory: read again, cheaply, a moment after rows change.
  const treeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const scheduleTree = useCallback(() => {
    clearTimeout(treeTimer.current)
    treeTimer.current = setTimeout(async () => {
      const t = await apiRead<UpdatesTargetTree>('/api/updates/targets')
      if (!isReading(t) && t.ok && t.body) { setTree(t.body); setTreeErr(null) }
    }, 1500)
  }, [])

  const setErr = (k: keyof typeof errs, v: string | undefined) => setErrs(e => ({ ...e, [k]: v }))

  // The list of machines, and what the run (live, or the last one's failures) is doing to each row.
  const machines = useMemo(() => machinesOf(inv, reboots), [inv, reboots])
  const finishedJob = useMemo(() => jobs.find(j => j.trigger !== 'dry-run' && !ACTIVE.includes(j.status)) ?? null, [jobs])
  const finishedFull = finishedJob ? (detail[finishedJob.id] ?? null) : null
  const runMap = useMemo(() => {
    if (active) return runRows(active)
    // After a run, only what failed stays marked (with Retry), and only while that machine still needs updates.
    const out = new Map<string, ReturnType<typeof runRows> extends Map<string, infer V> ? V : never>()
    if (!finishedFull || !finishedJob?.finishedAt || Date.now() - Date.parse(finishedJob.finishedAt) > 6 * 3600_000) return out
    const needs = new Set(machines.filter(m => m.group === 'needs').map(m => m.key))
    for (const [k, v] of runRows(finishedFull)) if (v.state === 'failed' && needs.has(k)) out.set(k, v)
    return out
  }, [active, finishedFull, finishedJob, machines])

  const checkFails = useRef(0)
  const loadCheck = useCallback(async () => {
    const r = await apiJson<UpdatesCheckStatus>('/api/updates/check')
    if (r.ok && r.body) { checkFails.current = 0; latestCheck.current = r.body; setCheck(r.body); setCheckErr(null) }
    // A restart or a slow moment is not a failure: keep what the page shows and ask again on the next poll. Only a
    // connection that keeps failing (three asks in a row) is said out loud.
    else if (isTransient(r) && ++checkFails.current < 3) setCheckErr(null)
    else setCheckErr(apiError(r, 'the daily check'))
  }, [])

  const loadReboots = useCallback(async () => {
    const r = await apiJson<UpdatesRebootStatus>('/api/updates/reboots')
    if (r.ok && r.body) { setReboots(r.body); setRebootsErr(null) } else setRebootsErr(apiError(r, 'automatic reboots'))
  }, [])

  const loadAuto = useCallback(async () => {
    const r = await apiJson<AutoState>('/api/updates/auto-install')
    setAuto(r.ok && r.body ? r.body : null)
  }, [])

  const [rules, setRules] = useState<Rules | null>(null)
  const loadPolicy = useCallback(async () => {
    const r = await apiJson<UpdatesPolicyStatus>('/api/updates/policy')
    if (r.ok && r.body) { setPolicy(r.body); setErr('policy', undefined) } else setErr('policy', apiError(r, 'policy'))
  }, [])

  const loadPlan = useCallback(async () => {
    const q = new URLSearchParams()
    if (scope === 'guests') q.set('scope', 'guests')
    const qs = q.toString()
    const r = await apiRead<UpdatesPlan>('/api/updates/plan' + (qs ? `?${qs}` : ''))
    // Still reading after a long wait is not a failure: what is shown stays, and the next read fills it in.
    if (isReading(r)) return
    if (r.ok && r.body) { setPlan(r.body); setErr('plan', undefined) } else { setErr('plan', apiError(r, 'plan')); if (!isTransient(r)) setPlan(null) }
  }, [scope])

  // Compose projects are read only where the policy turns docker on, unless a person asks to look in every guest.
  const [discovering, setDiscovering] = useState(false)
  const discoverCompose = async () => {
    setDiscovering(true)
    const t = await apiRead<UpdatesTargetTree>('/api/updates/targets/discover', 'POST')
    if (t.ok && t.body) { setTree(t.body); setTreeErr(null) } else setTreeErr(apiError(t, 'the compose projects'))
    setDiscovering(false)
  }

  // A read of the machines takes minutes. The page never waits for it: it shows the last read (stamped), and a read that
  // is asked for runs behind it (one at a time, whoever asks), `bgRead` saying so.
  const [bgRead, setBgRead] = useState(false)
  const freshInv = useRef<Promise<void> | null>(null)
  const readInventory = useCallback(async (fresh: boolean) => {
    // Never a forced read except "Try again": the server keeps one current copy and pushes each row as it changes.
    const r = await apiRead<UpdatesInventory>('/api/updates/inventory' + (fresh ? '?refresh=1' : ''))
    if (isReading(r)) return
    if (r.ok && r.body) { setInv(r.body); setErr('inv', undefined) } else setErr('inv', apiError(r, 'inventory'))
    // The tree is built from the inventory just read (the API's cache): no second round of reads.
    const t = await apiRead<UpdatesTargetTree>('/api/updates/targets')
    if (isReading(t)) return
    if (t.ok && t.body) { setTree(t.body); setTreeErr(null) } else setTreeErr(apiError(t, 'the update targets'))
  }, [])
  const loadInventory = useCallback((fresh: boolean): Promise<void> => {
    if (!fresh) return readInventory(false)
    if (freshInv.current) return freshInv.current
    setBgRead(true)
    const p = readInventory(true).finally(() => { freshInv.current = null; setBgRead(false) })
    freshInv.current = p
    return p
  }, [readInventory])

  // Fetch one job in full. Still active: it becomes the live panel. Finished: the panel clears and the
  // run lands, open, in the history, with the inventory re-read because it has just changed.
  const loadJob = useCallback(async (id: string) => {
    const r = await apiJson<{ job: UpdatesJob }>(`/api/updates/jobs/${encodeURIComponent(id)}`)
    const job = r.body?.job
    if (!r.ok || !job) return
    setDetail(d => ({ ...d, [id]: job }))
    if (ACTIVE.includes(job.status)) {
      if (activeRef.current?.id !== id) setLogs([])
      setActive(job)
      return
    }
    if (activeRef.current?.id === id) {
      setActive(null)
      setExpanded(id)
      // The server reads the machines the run touched again, as it ends, and pushes each row here (socket). This asks
      // for the copy it keeps, now and once more shortly after, so a missed event never leaves a stale list.
      void loadInventory(false); void loadPlan(); void loadCheck()
      setStopping(false)
      setTimeout(() => { void loadInventory(false) }, 20_000)
    }
    const l = await apiJson<{ jobs: UpdatesJob[] }>('/api/updates/jobs?limit=20')
    if (l.ok && l.body) setJobs(l.body.jobs)
  }, [loadInventory, loadPlan, loadCheck])

  // The last finished run, in full, once: its rows and its summary come from its steps.
  useEffect(() => { if (allowed && finishedJob && !detail[finishedJob.id]) void loadJob(finishedJob.id) }, [allowed, finishedJob, detail, loadJob])

  const loadJobs = useCallback(async () => {
    const r = await apiJson<{ jobs: UpdatesJob[] }>('/api/updates/jobs?limit=20')
    if (!r.ok || !r.body) { setErr('jobs', apiError(r, 'history')); return }
    setErr('jobs', undefined)
    setJobs(r.body.jobs)
    const live = r.body.jobs.find(j => ACTIVE.includes(j.status))
    if (live) loadJob(live.id)
    else if (activeRef.current) loadJob(activeRef.current.id)
  }, [loadJob])

  useEffect(() => {
    if (!allowed) return
    loadPolicy(); loadInventory(false).then(() => loadReboots()); loadPlan(); loadJobs(); loadCheck(); loadAuto()
  }, [allowed, loadAuto, loadPolicy, loadInventory, loadPlan, loadJobs, loadCheck, loadReboots])

  // The reboot card follows a rolling reboot closely, and otherwise looks again every minute (the window moves on).
  useEffect(() => {
    if (!allowed) return
    const t = setInterval(loadReboots, reboots?.active || active ? 8000 : 60_000)
    return () => clearInterval(t)
  }, [allowed, loadReboots, reboots?.active, active])

  // While a check runs, or one is owed because an update just ended, follow it.
  useEffect(() => {
    if (!check?.running) return
    const t = setInterval(loadCheck, 2000)
    return () => clearInterval(t)
  }, [check?.running, loadCheck])

  // A check that just finished leaves the page's copy current: its machines were merged into the server's one inventory.
  const wasChecking = useRef(false)
  useEffect(() => {
    if (wasChecking.current && check && !check.running) { void loadInventory(false); void loadPlan() }
    wasChecking.current = !!check?.running
  }, [check?.running, check, loadInventory, loadPlan])

  useEffect(() => { if (allowed) loadPlan() }, [allowed, loadPlan])

  // A ticked row the tree no longer offers (its update landed, or it can no longer be chosen) is unticked.
  useEffect(() => {
    if (!tree) return
    const ok = new Set(tree.targets.filter(t => t.selectable).map(t => t.id))
    setChosen(c => ([...c].every(id => ok.has(id)) ? c : new Set([...c].filter(id => ok.has(id)))))
  }, [tree])

  // The order the ticked rows would run in, from the inventory as last read. Read-only; shown live under the tree.
  const previewOf = useCallback(async (ids: string[]): Promise<{ plan?: UpdatesPlan; error?: string }> => {
    if (!ids.length) return { error: EMPTY_SELECTION_TEXT }
    const approve = tree ? approvalsFor(tree.targets, new Set(ids)) : []
    const r = await apiRead<UpdatesPlan>('/api/updates/preview', 'POST', { select: ids, approve })
    return r.ok && r.body ? { plan: r.body } : { error: apiError(r, 'the order of the run') }
  }, [tree])
  useEffect(() => {
    if (!allowed || !chosen.size) { setOrder(null); return }
    const t = setTimeout(async () => { const r = await previewOf([...chosen]); setOrder(r.plan ?? null); if (r.error) setErr('plan', r.error) }, 300)
    return () => clearTimeout(t)
  }, [allowed, chosen, previewOf])

  // Live events. After any reconnect the job is re-read, since events sent while the socket was down are gone.
  useEffect(() => {
    if (!allowed) return
    let ws: WebSocket | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    let opened = false

    const onEvent = (p: UpdatesWsPayload) => {
      const cur = activeRef.current
      if (p.kind === 'job') {
        const j = p.job
        if (ACTIVE.includes(j.status)) {
          if (cur?.id === j.id) setActive(a => (a ? { ...a, waiting: undefined, viewerWait: undefined, ...j, steps: a.steps } : a))
          else loadJob(j.id)
        } else if (cur?.id === j.id) loadJob(j.id)
        else loadJobs()
      } else if (p.kind === 'step') {
        if (cur?.id !== p.jobId) return
        setActive(a => {
          if (!a) return a
          const has = a.steps.some(s => s.id === p.step.id)
          const steps = has ? a.steps.map(s => (s.id === p.step.id ? p.step : s)) : [...a.steps, p.step].sort((x, y) => x.seq - y.seq)
          return { ...a, steps }
        })
      } else if (p.kind === 'machine') {
        if (p.cluster !== clusterIdRef.current) return
        setInv(i => applyMachine(i, p)); scheduleTree()
      } else if (p.kind === 'inventory') {
        if (p.cluster !== clusterIdRef.current) return
        setInv(p.inventory); scheduleTree()
      } else if (p.kind === 'log') {
        if (cur?.id !== p.jobId) return
        setLogs(l => [...l, { stepId: p.stepId, line: p.line }].slice(-LOG_CAP))
      }
    }

    const connect = () => {
      // Admin-only channel: these frames carry step output and log lines from hosts.
      ws = new WebSocket(`${wsBase()}/updates`)
      ws.onopen = () => { if (opened) loadJobs(); opened = true }
      ws.onmessage = e => {
        try {
          const msg = JSON.parse(e.data)
          if (msg.type === 'updates' && msg.payload) onEvent(msg.payload)
        } catch { /* not ours */ }
      }
      ws.onclose = () => { if (!stopped) timer = setTimeout(connect, 3000) }
      ws.onerror = () => { ws?.close() }
    }
    connect()
    return () => { stopped = true; clearTimeout(timer); ws?.close() }
  }, [allowed, loadJob, loadJobs])

  // Belt and braces: if the socket is silently dead, a running job still moves on screen.
  useEffect(() => {
    if (!active) return
    const id = active.id
    const t = setInterval(() => loadJob(id), 10_000)
    return () => clearInterval(t)
  }, [active?.id, loadJob])

  // --- actions --------------------------------------------------------------------------------

  // 409 means a job is already active: show it instead of reporting a failure.
  const adoptConflict = (r: ApiResult): boolean => {
    if (r.status !== 409) return false
    // Other refusals are 409 too (HyperProx being updated, a check that is reading): they are said as what they are.
    const id = (r.body as { runningJobId?: string } | null)?.runningJobId
    if (!id) return false
    setNotice({ tone: 'info', text: 'A job is already active. Showing it.' })
    loadJob(id)
    return true
  }

  const refresh = async () => {
    setRefreshing(true); setNotice(null)
    await loadInventory(true)
    await loadPlan()
    setRefreshing(false)
  }

  // "Update this", "Update selected", and the old "Run updates" (now: choose everything, then the same): the order
  // first, in a confirmation, then the run once you confirm it.
  const askToRun = async (ids: string[]) => {
    if (!ids.length) { nothingToUpdate(); return }
    setBusy(true); setNotice(null)
    const r = await previewOf(ids)
    setBusy(false)
    // Never ticked for you: a person chooses it on the confirmation.
    if (r.plan) { setRebootNext(false); setConfirmRun({ ids, plan: r.plan }) }
    else setNotice({ tone: 'crit', text: r.error ?? 'Could not read the order of the run' })
  }

  const runChosen = async (given?: { ids: string[]; plan: UpdatesPlan }, autoReboot?: boolean) => {
    const c = given ?? confirmRun
    if (!c) return
    const rb = autoReboot ?? rebootNext
    setConfirmRun(null); setBusy(true); setNotice(null)
    const approve = tree ? approvalsFor(tree.targets, new Set(c.ids)) : []
    const r = await apiJson<{ job: UpdatesJob }>('/api/updates/jobs', 'POST', { mode: 'run', select: c.ids, approve, ...(rb && !remote ? { autoReboot: true } : {}) }, IN_PAGE)
    setBusy(false)
    if (!r.ok || !r.body?.job) {
      if (!adoptConflict(r)) setNotice({ tone: 'crit', text: apiError(r, 'the run') })
      return
    }
    setChosen(new Set())
    setLogs([]); setActive(r.body.job)
    if (rb) loadReboots()
  }

  // --- automatic reboots ---
  const saveReboots = async (patch: Partial<UpdatesRebootSettings>) => {
    setBusy(true); setNotice(null)
    // The API's own confirmation is shown (it says what turning this on means), then audited.
    const r = await apiJson<{ settings: UpdatesRebootSettings }>('/api/updates/reboots/settings', 'PUT', patch)
    setBusy(false)
    if (!r.ok) setNotice({ tone: 'crit', text: apiError(r, 'the reboot settings') })
    loadReboots()
  }
  const rebootNow = async (all: boolean) => {
    setBusy(true); setNotice(null)
    const r = await apiJson<{ job: UpdatesJob }>('/api/updates/reboots/now', 'POST', { all }, IN_PAGE)
    setBusy(false)
    if (!r.ok || !r.body?.job) { if (!adoptConflict(r)) setNotice({ tone: 'crit', text: apiError(r, 'the rolling reboot') }); return }
    setLogs([]); setActive(r.body.job); loadReboots()
  }
  const rebootGuest = async (vmid: number) => {
    setBusy(true); setNotice(null)
    const r = await apiJson<{ job: UpdatesJob }>('/api/updates/reboots/now', 'POST', { guest: vmid }, IN_PAGE)
    setBusy(false)
    if (!r.ok || !r.body?.job) { if (!adoptConflict(r)) setNotice({ tone: 'crit', text: apiError(r, 'the guest reboot') }); return }
    setLogs([]); setActive(r.body.job); loadReboots()
  }
  const makeSafe = async () => {
    setBusy(true); setNotice(null)
    const r = await apiJson<{ cleared: string[]; left: string[] }>('/api/updates/reboots/make-safe', 'POST')
    setBusy(false)
    if (!r.ok || !r.body) setNotice({ tone: 'crit', text: apiError(r, 'Make safe') })
    else setNotice({ tone: r.body.left.length ? 'warn' : 'info', text: [r.body.cleared.length ? `Cleared: ${r.body.cleared.join(', ')}.` : 'Nothing needed clearing.', r.body.left.length ? `Still on: ${r.body.left.join('; ')}.` : ''].filter(Boolean).join(' ') })
    loadReboots()
  }

  // Nothing to run: say so in plain words (the page's numbers are already current; Check now reads again on request).
  const nothingToUpdate = () => { setNotice({ tone: 'info', text: UP_TO_DATE_TEXT }) }

  const start = async (mode: 'run' | 'dry-run') => {
    if (mode === 'run') return updateNowPressed()
    if (tree && !helperSelection(tree.targets, scope === 'guests' ? 'guests' : 'everything').length) return nothingToUpdate()
    setBusy(true); setNotice(null)
    const r = await apiJson<{ job: UpdatesJob }>('/api/updates/jobs', 'POST', { mode, scope })
    setBusy(false)
    if (!r.ok || !r.body?.job) {
      if (!adoptConflict(r)) setNotice({ tone: 'crit', text: apiError(r, 'job start') })
      return
    }
    const job = r.body.job
    setDetail(d => ({ ...d, [job.id]: job }))
    if (ACTIVE.includes(job.status)) { setLogs([]); setActive(job) }
    else { setExpanded(job.id); loadJobs() }
  }

  // "Update while stopped?" on a skipped row: one confirmed, audited policy change made from the row itself.
  const stoppedChoice = async (vmid: number, on: boolean) => {
    setBusy(true); setNotice(null)
    const cur = await apiJson<{ etag: string }>('/api/updates/policy/editor')
    if (!cur.ok || !cur.body) { setBusy(false); setNotice({ tone: 'crit', text: apiError(cur, 'the policy') }); return }
    const r = await apiJson('/api/updates/policy/editor', 'PUT', { op: { kind: 'guest', vmid, updateWhileStopped: on }, etag: cur.body.etag })
    setBusy(false)
    if (!r.ok) { setNotice({ tone: 'crit', text: apiError(r, 'the policy') }); return }
    setNotice({ tone: 'info', text: on ? `Guest ${vmid} will be started, updated and shut down again in the next run.` : `Guest ${vmid} will be left stopped.` })
    void loadInventory(true)
  }
  const jobAction = async (verb: 'confirm' | 'resume' | 'cancel') => {
    if (!active) return
    setBusy(true); setNotice(null)
    const r = await apiJson<{ job: UpdatesJob }>(`/api/updates/jobs/${encodeURIComponent(active.id)}/${verb}`, 'POST', undefined, verb === 'confirm' ? IN_PAGE : undefined)
    setBusy(false)
    if (!r.ok || !r.body?.job) { setNotice({ tone: 'crit', text: apiError(r, verb) }); return }
    const job = r.body.job
    if (ACTIVE.includes(job.status)) setActive(a => (a ? { ...job, steps: job.steps?.length ? job.steps : a.steps } : job))
    else loadJob(job.id)
  }

  const openReboot = async (n: UpdatesNode) => {
    setReboot(n); setRebootPv(null); setRebootPvErr(null)
    if (!remote) return
    const r = await apiJson<UpdatesRebootPreview>(`/api/updates/nodes/${encodeURIComponent(n.node)}/reboot-preview`)
    if (r.ok && r.body) setRebootPv(r.body); else setRebootPvErr(apiError(r, 'what the reboot takes down'))
  }

  const doReboot = async (given?: UpdatesNode) => {
    const n = given ?? reboot
    if (!n) return
    setReboot(null); setBusy(true); setNotice(null)
    const r = await apiJson<{ job: UpdatesJob }>(`/api/updates/nodes/${encodeURIComponent(n.node)}/reboot`, 'POST', undefined, IN_PAGE)
    setBusy(false)
    if (!r.ok || !r.body?.job) {
      if (!adoptConflict(r)) setNotice({ tone: 'crit', text: apiError(r, 'reboot') })
      return
    }
    setLogs([]); setActive(r.body.job)
  }

  const restartAnyway = async () => {
    const target = anyway
    if (!target || !active) return
    setAnyway(null); setBusy(true); setNotice(null)
    const r = await apiJson<{ job: UpdatesJob }>(`/api/updates/jobs/${encodeURIComponent(active.id)}/restart-anyway`, 'POST', { target }, IN_PAGE)
    setBusy(false)
    setNotice(r.ok ? { tone: 'info', text: `${target} no longer waits for viewers. The other checks come first, then it restarts.` } : { tone: 'crit', text: apiError(r, 'restart') })
  }

  const doRollback = async (given?: string) => {
    const target = given ?? rollback
    if (!target || !active) return
    setRollback(null); setBusy(true); setNotice(null)
    const r = await apiJson<{ job: UpdatesJob }>(`/api/updates/jobs/${encodeURIComponent(active.id)}/rollback`, 'POST', { target }, IN_PAGE)
    setBusy(false)
    if (!r.ok || !r.body?.job) {
      setNotice({ tone: 'crit', text: apiError(r, 'rollback') }); return
    }
    setActive(a => (a ? { ...r.body!.job, steps: r.body!.job.steps?.length ? r.body!.job.steps : a.steps } : r.body!.job))
  }

  const checkNow = async (keepNotice = false) => {
    if (!keepNotice) setNotice(null)
    const r = await apiJson<UpdatesCheckStatus>('/api/updates/check', 'POST')
    if (r.ok && r.body) { latestCheck.current = r.body; setCheck(r.body) }
    else if (r.status === 409) loadCheck()
    else setNotice({ tone: 'crit', text: plainRefusal(r, 'start the check') })
    return r
  }

  // --- the simple view ---
  // Update now, Continue, Retry and Update chosen all come here with the ids of what to run: the order first, in one
  // confirmation (the plan hash makes it ask again if the plan changes before it starts), then the run. A run reuses
  // every machine read in the last 15 minutes, so it does not start by reading everything again.
  const confirmAndStart = async (ids: string[]) => {
    if (!ids.length) { setNotice({ tone: 'info', text: UP_TO_DATE_TEXT }); return }
    setBusy(true); setNotice(null); setPhase('Working out the order…')
    const approve = tree ? approvalsFor(tree.targets, new Set(ids)) : []
    const pv = await apiRead<UpdatesPlan & { planHash?: string }>('/api/updates/preview', 'POST', { select: ids, approve })
    setBusy(false); setPhase(null)
    if (!pv.ok || !pv.body?.planHash) { setNotice({ tone: 'crit', text: plainRefusal(pv, 'work out the plan') }); return }
    const plan = pv.body
    const yes = await new Promise<boolean>(res => { confirmAnswer.current = res; setSimpleConfirm({ ids, plan, planHash: plan.planHash! }) })
    if (!yes) return
    setBusy(true)
    const r = await apiJson<{ job: UpdatesJob }>('/api/updates/jobs', 'POST', { mode: 'run', select: ids, approve, planHash: plan.planHash, ...(!remote ? { autoReboot: true, ...(restartOptRef.current ? { restartGuests: true } : {}) } : {}) }, IN_PAGE)
    setBusy(false)
    if (!r.ok || !r.body?.job) { if (!adoptConflict(r)) setNotice({ tone: 'crit', text: plainRefusal(r, 'start the update') }); return }
    setChosen(new Set()); setPickedKeys(new Set()); setChoosing(false); setStopping(false); setLogs([]); setActive(r.body.job); loadReboots(); void loadAuto()
  }
  const updateNowPressed = async () => {
    if (busy || phase) return
    if (!tree) { setNotice({ tone: 'info', text: 'Still reading the machines. Try again in a moment.' }); return }
    await confirmAndStart(helperSelection(tree.targets, 'everything'))
  }
  const keysNeeding = () => new Set(machines.filter(m => m.group === 'needs' && runMap.get(m.key)?.state !== 'failed').map(m => m.key))
  const idsFor = (keys: Set<string>) => (tree ? idsForMachines(tree.targets, machines, keys) : [])
  const continueRemaining = () => void confirmAndStart(idsFor(keysNeeding()))
  const retryMachine = (m: Machine) => void confirmAndStart(idsFor(new Set([m.key])))
  const runPicked = () => void confirmAndStart(idsFor(pickedKeys))
  const togglePicked = (key: string) => setPickedKeys(p => { const n = new Set(p); if (n.has(key)) n.delete(key); else n.add(key); return n })
  const cancelRun = async () => { setConfirmStop(false); setStopping(true); await jobAction('cancel') }
  const openRestartAll = async () => {
    setNotice(null)
    const r = await apiJson<UpdatesRestartPlan>('/api/updates/reboots/plan')
    if (!r.ok || !r.body) { setNotice({ tone: 'crit', text: apiError(r, 'the restart plan') }); return }
    setRestartWhen('now'); setRestartPlan(r.body)
  }
  const runRestartAll = async () => {
    const when = restartWhen
    setRestartPlan(null); setBusy(true); setNotice(null)
    const r = await apiJson<{ job?: UpdatesJob; queued?: boolean }>('/api/updates/reboots/all', 'POST', { when }, IN_PAGE)
    setBusy(false)
    if (!r.ok) { if (!adoptConflict(r)) setNotice({ tone: 'crit', text: apiError(r, 'the restart') }); return }
    if (r.body?.job) { setLogs([]); setActive(r.body.job) } else setNotice({ tone: 'info', text: 'Queued: everything that needs it restarts in the next quiet window.' })
    loadReboots()
  }
  const answerSimple = (yes: boolean) => { const f = confirmAnswer.current; confirmAnswer.current = null; setSimpleConfirm(null); f?.(yes) }
  const toggleAuto = async (on: boolean) => {
    setBusy(true); setNotice(null)
    const r = await apiJson<{ enabled: boolean; time: string }>('/api/updates/auto-install', 'PUT', { enabled: on })
    setBusy(false)
    if (!r.ok) setNotice({ tone: 'crit', text: plainRefusal(r, 'change that setting') })
    loadAuto()
  }


  const toggleHistory = (id: string) => {
    const next = expanded === id ? null : id
    setExpanded(next)
    if (next) loadJob(next)
  }

  // --- render ---------------------------------------------------------------------------------

  if (role && !allowed) {
    return (
      <Page>
        <p className="max-w-xl rounded-md border px-3 py-2 text-sm"
           style={{ background: 'var(--surface-notice)', borderColor: 'var(--border-soft)', color: 'var(--text)' }}>
          Your role can&apos;t view updates. Ask an owner or admin.
        </p>
      </Page>
    )
  }

  const jobActive = !!active
  const canReboot = !!policy?.loaded && !jobActive && !busy
  const rebootWhy = !policy?.loaded ? 'Reboots are disabled until the policy file loads.' : jobActive ? 'A job is already active.' : undefined
  const inactiveJobs = jobs.filter(j => !(active && j.id === active.id))
  const needsLogin = !!inv && (inv.nodes.some(n => isNoLoginText(n.error)) || inv.guests.some(g => isNoLoginText(g.error)))

  // One list, one summary: both from the same inventory.
  const summary = summarizeMachines(machines)
  const machineName = (key: string) => machines.find(m => m.key === key)?.name ?? key.replace(/^(node|guest):/, '')
  const bar = active ? runBar(active, machineName) : null
  const lastJob = inactiveJobs.find(j => j.trigger !== 'dry-run') ?? null
  const lastFull = lastJob ? (detail[lastJob.id] ?? null) : null
  const recentlyDone = !!lastJob?.finishedAt && Date.now() - Date.parse(lastJob.finishedAt) < 6 * 3600_000
  const after = !active && recentlyDone && lastFull ? afterRun(lastFull, machines) : null
  const liveCheck = check?.running && check.progress && check.progress.cluster.id === cluster.id ? check.progress : null
  const checkingText = liveCheck ? `Checking ${liveCheck.items.filter(i => ['done', 'failed', 'skipped'].includes(i.state)).length} of ${liveCheck.items.length} machines…` : ''
  const sub = [inv ? checkedText(inv) : '', checkingText || (bgRead ? 'reading…' : '')].filter(Boolean).join(' · ')
  const headline = phase ?? (inv ? (summary.total ? countsLine(summary) : 'No machines read yet') : 'Reading the machines…')
  const autoText = autoNextText(auto, remote)
  const failing = remote ? null : failingText(auto)
  const lastAuto = remote ? null : failing ? { text: failing, tone: 'warn' as const } : lastAutoText(auto?.last)
  const buttonLabel = phase ?? (active?.status === 'running' ? (runKindOf(active) === 'restart' ? 'Restarting…' : 'Updating…') : check?.running ? 'Checking…' : 'Update now')
  const manualWait = !!check?.manualAfter && Date.parse(check.manualAfter) > Date.now()
  const canCheck = !busy && !check?.running && !check?.blocked && !manualWait && !jobActive
  const restarts = restartList(machines)
  const skipMachine = async (key: string) => {
    const r = await apiJson<UpdatesCheckStatus>('/api/updates/check/skip', 'POST', { key })
    if (r.ok && r.body) { latestCheck.current = r.body; setCheck(r.body) } else setNotice({ tone: 'warn', text: plainRefusal(r, 'skip that machine') })
  }

  const detailsFor = (m: Machine) => {
    if (m.group === 'skipped') {
      const g = m.guest_
      const r = g ? skipReason(g) : null
      return (
        <div className="space-y-1 pb-1 text-xs" style={{ color: 'var(--text-muted)' }}>
          <p style={{ overflowWrap: 'anywhere' }}>{m.skip?.text}</p>
          {r?.fix?.kind === 'policy' && <button type="button" className="underline" style={{ color: 'var(--accent)' }} onClick={() => setPolicyOpen({ vmid: g!.vmid })}>{r.fix.label} the policy for {m.name}</button>}
          {r?.fix?.kind === 'stopped-choice' && <button type="button" className="underline" style={{ color: 'var(--accent)' }} disabled={jobActive || busy} onClick={() => void stoppedChoice(g!.vmid, (r.fix as { on: boolean }).on)}>{r.fix.on ? 'Update while stopped?' : 'Turn off'}</button>}
          {r?.hint && <p>{r.hint}</p>}
          {m.node_ && isNoLoginText(m.node_.error) && <NodeLoginAction small href={parts.nodeLoginHref} />}
        </div>
      )
    }
    // The secondary facts live here, one quiet line, never as pills on every row.
    const facts = [
      m.guest_ ? (m.guest_.snapshotCapable ? 'A snapshot is taken first' : 'No snapshot possible: bind mounts or storage block it') : null,
      m.guest_?.haManaged ? 'Managed by HA' : null,
      m.apps ? `${m.apps} app or image update${m.apps === 1 ? '' : 's'}` : null,
      m.node_?.isSelf ? 'HyperProx runs on this node' : null,
      restartLine(m),
      m.checkedAt ? `Read ${fmtTime(m.checkedAt)}` : null,
    ].filter(Boolean)
    return (
      <div>
        {facts.length > 0 && <p className="pb-1 text-xs" style={{ color: 'var(--text-muted)' }}>{facts.join(' · ')}</p>}
        {m.held && <p className="pb-1 text-xs" style={{ color: 'var(--text-muted)' }}>{m.held}</p>}
        {m.restart && (
          <p className="pb-1">
            <Btn small disabled={!canReboot || busy || jobActive} aria-label={`Restart ${m.name} now`} onClick={() => {
              if (m.node_) { void openReboot(m.node_); return }
              if (m.vmid !== undefined && window.confirm(`Restart ${m.name} (${m.vmid}) now? It is down for a minute or so.`)) void rebootGuest(m.vmid)
            }}>Restart now</Btn>
          </p>
        )}
        {m.node_ && <NodeDetails n={m.node_} canReboot={canReboot} rebootWhy={rebootWhy} onReboot={n => void openReboot(n)} wait={nodeWaitText(reboots, m.node_.node)} className="space-y-2 pb-2 text-sm" />}
        {m.guest_ && <GuestDetails g={m.guest_} targets={tree?.targets ?? null} disabled={jobActive || busy || !policy?.loaded} onUpdate={ids => void confirmAndStart(ids)} onAppUpdated={() => { void loadInventory(false); void loadJobs() }} className="space-y-2 pb-2 text-sm" />}
      </div>
    )
  }

  return (
    <Page remote={remote}>
      <ClusterHeader c={cluster} />

      <StatusTop eyebrow="Updates" tag={tag} headline={headline} sub={sub} auto={autoText} last={lastAuto}
        held={inv ? heldShort(inv.nodes) : null}
        notice={notice ? <Notice tone={notice.tone}>{notice.text}</Notice> : undefined}
        buttonLabel={buttonLabel} canUpdate={!!policy?.loaded && !jobActive && !check?.running && !phase && !busy}
        onUpdateNow={() => void updateNowPressed()}
        choosing={choosing} chosenCount={pickedKeys.size} onChoose={() => setChoosing(true)} onRunChosen={runPicked} onStopChoosing={() => { setChoosing(false); setPickedKeys(new Set()) }}
        canCheck={canCheck} checking={!!check?.running} onCheck={() => void checkNow()} />
      {policy && !policy.loaded && <Notice tone="warn">Updates are off until the policy file loads.</Notice>}
      {check?.blocked && <Notice tone="crit">{check.blocked}</Notice>}
      {check?.resumed && <Notice tone="info">HyperProx restarted; check resumed.</Notice>}
      {inv?.notice && <Notice tone="warn">{inv.notice}</Notice>}
      {(errs.inv || checkErr) && (
        <Notice tone="warn">
          <div className="flex flex-wrap items-center gap-3">
            <span>{errs.inv ?? checkErr}</span>
            <Btn small onClick={() => void refresh()} disabled={refreshing || jobActive}>{refreshing ? 'Trying again…' : 'Try again'}</Btn>
          </div>
        </Notice>
      )}
      {needsLogin && (
        <Notice tone="warn">
          <div className="flex flex-wrap items-center gap-3">
            <span>Updates cannot read some machines: there is no saved node login.</span>
            <NodeLoginAction small href={parts.nodeLoginHref} />
          </div>
        </Notice>
      )}

      {active && bar && (
        <>
          {active.status === 'awaiting-confirm' || active.status === 'paused' ? (
            <JobPanel job={active} logs={logs} busy={busy}
                      onConfirm={() => jobAction('confirm')} onCancel={() => jobAction('cancel')} onResume={() => jobAction('resume')}
                      onRollback={setRollback} />
          ) : (
            <RunBar bar={bar} canStop={active.status === 'running'} stopping={stopping || !!active.cancelling} onCancel={() => setConfirmStop(true)} onAnyway={() => setAnyway(active.viewerWait?.target ?? null)}
                    output={<><LogTail lines={logs} steps={active.steps} selected={null} onClear={() => undefined} /><div className="mt-2"><StepList steps={active.steps} onRollback={undefined} /></div></>} />
          )}
        </>
      )}
      {after && (
        <AfterRunCard after={after} remaining={after.left} canContinue={!jobActive && !busy && !!tree && !!policy?.loaded} onContinue={continueRemaining}
          lead={lastJob?.status === 'cancelled' ? 'Cancelled.' : lastJob?.status === 'failed' ? `It stopped: ${(lastJob.pauseReason ?? 'on a problem').replace(/\.$/, '')}.` : undefined} />
      )}
      <RestartCard machines={restarts} reboots={reboots} canAct={canReboot} windowText={reboots?.available ? windowText(reboots.settings.window) : null}
        onRestartNode={m => m.node_ && void openReboot(m.node_)} onRestartGuest={m => m.vmid !== undefined && void rebootGuest(m.vmid)}
        onRestartEverything={() => void openRestartAll()} onRestartAllNodes={() => void rebootNow(false)} onTurnOn={what => void saveReboots({ [what]: true } as Partial<UpdatesRebootSettings>)} />

      <Panel title="Machines" tag={tag} edge={edge}>
        {errs.inv && !inv ? null
          : !inv ? <Empty>Reading the machines…</Empty>
          : machines.length === 0 ? <Empty>No machines reported.</Empty>
          : <MachineList machines={machines} run={runMap} choose={choosing} chosen={pickedKeys} onToggle={togglePicked} onRetry={retryMachine} detailsFor={detailsFor} restartRun={!!active && runKindOf(active) === 'restart'} />}
      </Panel>
      {!remote && inv && <div><Btn small onClick={() => setPolicyOpen({ vmid: null })} aria-label="Open the Updates policy editor">Policy</Btn></div>}
      {policyOpen && inv && <PolicyEditor guests={inv.guests} nodes={inv.nodes} focusVmid={policyOpen.vmid} onClose={() => setPolicyOpen(null)} onChanged={() => void loadInventory(true)} />}

      <ScheduleCard lines={scheduleLines({ policy, auto, reboots, remote })} tag={tag} showSelf={parts.selfUpdate}
        checkLabel={check?.running ? 'Checking…' : 'Check machines now'} canCheck={canCheck}
        checkWhy={manualWait ? `Manual checks are at least 15 minutes apart; the next can start ${fmtTime(check?.manualAfter)}.` : jobActive ? 'A job is already active.' : undefined}
        onCheck={() => void checkNow()} canEdit={!jobActive}
        auto={!remote && auto ? { enabled: auto.enabled, line: autoInstallLine(auto.time, reboots) } : null} onToggleAuto={on => void toggleAuto(on)}
        reboots={remote ? null : reboots} busy={busy} onSaveReboots={s => void saveReboots(s)} />

      {/* The HyperProx application's own card comes after the machines: the cluster is what this page is for. */}
      {parts.selfUpdate && <SelfUpdatePanel />}

      <details open={advanced} onToggle={e => setAdvanced((e.currentTarget as HTMLDetailsElement).open)}>
        <summary className="cursor-pointer select-none py-2 text-sm font-semibold" style={{ color: 'var(--text-soft)' }}>Advanced</summary>
        <div className="mt-3 space-y-5">
      <PolicyStrip policy={policy} error={errs.policy ?? null} busy={busy} activeJob={jobActive}
                   onRun={start} scope={scope} onScope={setScope} />

      {!remote && <RulesCard tag={tag} canEdit onRules={setRules} onChanged={() => { void loadPolicy(); void loadInventory(true) }} />}


      <RebootsCard rules={remote ? null : rules} status={reboots} error={rebootsErr} busy={busy} jobActive={jobActive} tag={tag}
                   onRebootNow={all => void rebootNow(all)} onRebootGuest={v => void rebootGuest(v)} onMakeSafe={() => void makeSafe()} />

      <Panel title="Pick individual packages" tag={tag} edge={edge} right={
        <span className="flex flex-wrap items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
          Tick any node, package, guest{parts.apps ? ', compose project or app' : ' or compose project'}. A reboot is only ever chosen on its own row.
          {parts.discoverCompose && (
            <Btn small onClick={() => void discoverCompose()} disabled={discovering || jobActive}
                 title={`Runs docker compose ls and reads image digests from the registries, in every running guest of ${cluster.name}`}>
              {discovering ? 'Looking…' : 'Find compose projects in every guest'}
            </Btn>
          )}
        </span>
      }>
        {treeErr ? <Notice tone="warn">{treeErr}</Notice>
          : !tree ? <Empty>Reading the machines…</Empty>
          : <TargetTree targets={tree.targets} clusterName={cluster.name} chosen={chosen} onChange={setChosen}
                        onUpdate={ids => void askToRun(ids)} disabled={jobActive || busy || !policy?.loaded} readAt={tree.refreshedAt} />}
        {policy && !policy.loaded && <p className="mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>Updates are paused until the rules file loads (see Update rules).</p>}
      </Panel>

      {!active && (
        <Panel title={chosen.size ? 'Order of the chosen run' : 'Plan preview'} tag={tag} edge={edge}>
          <div>
            {chosen.size
              ? (order ? <ItemOrder plan={order} /> : <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Working out the order...</p>)
              : errs.plan ? <Notice tone="warn">{errs.plan}</Notice>
              : !plan ? <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Building plan...</p>
              : <><p className="mb-2 text-xs" style={{ color: 'var(--text-muted)' }}>What a run of everything would do, from the read of {inv ? fmtTime(inv.refreshedAt) : 'the machines'}. Tick rows above to run only those.</p><PlanList plan={plan} /></>}
          </div>
        </Panel>
      )}

      <CheckPanel status={check} error={checkErr} busy={busy} current={cluster.id} />

      <Panel title="History" tag={tag}>
        {errs.jobs ? <Notice tone="warn">{errs.jobs}</Notice>
          : <History jobs={inactiveJobs} detail={detail} expanded={expanded} onToggle={toggleHistory} />}
      </Panel>
        </div>
      </details>

      {rollback && active && (
        <ConfirmDialog title={`Roll ${rollback} back on ${cluster.name}?`} onClose={() => setRollback(null)}>
          <div>{tag}</div>
          <ul className="list-disc space-y-1.5 pl-5 text-sm" style={{ color: 'var(--text-soft)' }}>
            <li>The guest is rolled back to the snapshot this run took before touching it, and started again.</li>
            <li>Everything this run did to it is undone: apt packages and images as well as the app.</li>
            <li>Anything written inside the guest since the snapshot is lost.</li>
            <li>The job stays paused; Resume then carries on with the rest of the run.</li>
          </ul>
          <div className="flex justify-end gap-2">
            <Btn kind="danger" onClick={() => void doRollback()}>Roll back {rollback}</Btn>
            <Btn onClick={() => setRollback(null)}>Cancel</Btn>
          </div>
        </ConfirmDialog>
      )}

      {reboot && (
        <ConfirmDialog title={`Reboot ${reboot.node} on ${cluster.name}?`} onClose={() => setReboot(null)}>
          <div>{tag}</div>
          {remote ? (
            rebootPvErr ? <Notice tone="crit">{rebootPvErr}</Notice>
              : !rebootPv ? <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Reading what this reboot takes down…</p>
              : <RebootPreviewList pv={rebootPv} />
          ) : (
          <ul className="list-disc space-y-1.5 pl-5 text-sm" style={{ color: 'var(--text-soft)' }}>
            <li>Ceph <span className="font-mono">noout</span> is set so data does not move while the node is away.</li>
            <li>The node enters HA maintenance and its HA guests move off first.</li>
            <li>The job waits for the node to return, with quorum, all OSDs up and placement groups clean, then clears both.</li>
            <li>Only this node. If it does not return within 15 minutes the job stops and leaves both set for you to clear.</li>
          </ul>
          )}
          {reboot.isSelf && (
            <Notice tone="warn">HyperProx runs on this node. It will be unavailable until the node is back.</Notice>
          )}
          {reboot.maybeSelf && (
            <Notice tone="warn">
              HyperProx could not check whether it runs on this node. If it does, it goes offline in the middle of this restart, and Ceph's noout
              and HA maintenance may stay on. When the node is back, clear them by hand on any other node:{' '}
              <span className="break-words font-mono">ceph osd unset noout</span> and{' '}
              <span className="break-words font-mono">ha-manager crm-command node-maintenance disable {reboot.node}</span>.
            </Notice>
          )}
          <div className="flex justify-end gap-2">
            <Btn kind="danger" onClick={() => void doReboot()} disabled={remote && (!rebootPv || !rebootPv.standalone)}>Reboot {reboot.node}</Btn>
            <Btn onClick={() => setReboot(null)}>Cancel</Btn>
          </div>
        </ConfirmDialog>
      )}

      {restartPlan && (
        <ConfirmDialog title="Restart everything that needs it?" onClose={() => setRestartPlan(null)}>
          <div>{tag}</div>
          <RestartPlanView plan={restartPlan} />
          <fieldset className="space-y-1 text-sm" style={{ color: 'var(--text-soft)' }}>
            <label className="flex items-center gap-2"><input type="radio" name="restart-when" checked={restartWhen === 'now'} onChange={() => setRestartWhen('now')} /> Now</label>
            <label className="flex items-center gap-2"><input type="radio" name="restart-when" checked={restartWhen === 'window'} onChange={() => setRestartWhen('window')} /> At the next quiet window{reboots?.available ? ` (${windowText(reboots.settings.window)})` : ''}</label>
          </fieldset>
          <div className="flex justify-end gap-2">
            <Btn kind="primary" onClick={() => void runRestartAll()} disabled={!restartPlan.nodes.length && !restartPlan.guests.length}>{restartWhen === 'now' ? 'Restart now' : 'Restart in the quiet window'}</Btn>
            <Btn onClick={() => setRestartPlan(null)}>Cancel</Btn>
          </div>
        </ConfirmDialog>
      )}

      {anyway && active && (
        <ConfirmDialog title={`Restart ${anyway} now?`} onClose={() => setAnyway(null)}>
          <p className="text-sm" style={{ color: 'var(--text-soft)' }}>
            {bar?.viewers?.count ?? 'People'} may be cut off: what they are playing stops until {anyway} is back.
            Running Proxmox tasks, quorum, Ceph and HA are still checked first. Only this restart stops waiting; a later one waits again.
          </p>
          <div className="flex justify-end gap-2">
            <Btn kind="danger" onClick={() => void restartAnyway()}>Restart now anyway</Btn>
            <Btn onClick={() => setAnyway(null)}>Keep waiting</Btn>
          </div>
        </ConfirmDialog>
      )}

      {confirmStop && active && (
        <ConfirmDialog title="Cancel this run?" onClose={() => setConfirmStop(false)}>
          <p className="text-sm" style={{ color: 'var(--text-soft)' }}>
            It finishes the step it is on first, and never stops in the middle of a package install, a restart or a guest move.
            Everything after that is skipped (cancelled). Nothing already done is rolled back.
          </p>
          <div className="flex justify-end gap-2">
            <Btn kind="danger" onClick={() => void cancelRun()}>Cancel the run</Btn>
            <Btn onClick={() => setConfirmStop(false)}>Keep running</Btn>
          </div>
        </ConfirmDialog>
      )}

      {simpleConfirm && (
        <ConfirmDialog title="Update now?" onClose={() => answerSimple(false)}>
          <div>{tag}</div>
          <p className="text-sm" style={{ color: 'var(--text-soft)' }}>
            {confirmSentence({ facts: planFacts(simpleConfirm.plan, t => { const g = (freshTree.current ?? tree)?.targets.find(x => String(x.vmid) === t); return g ? g.label : t }), remote, reboots })}
          </p>
          {simpleConfirm.plan.warnings.filter(w => w.startsWith('HyperProx could not check whether it runs in')).map(w => <Notice key={w} tone="warn">{w}</Notice>)}
          {!remote && (
            <label className="flex items-start gap-2 text-sm" style={{ color: 'var(--text-soft)' }}>
              <input type="checkbox" className="mt-1" checked={restartOpt} onChange={e => setRestartOpt(e.target.checked)} />
              <span>
                <span style={{ color: 'var(--text-bright)' }}>Restart guests that need it when their update finishes</span>
                <span className="block text-xs" style={{ color: 'var(--text-muted)' }}>One at a time per node, and the row is done only when the guest answers again. Not HyperProx's own guest, and not one your policy says never to restart; anything left out goes in the restart list. Nodes are not restarted by this: they stay with the planned node restart.</span>
              </span>
            </label>
          )}
          <div className="flex justify-end gap-2">
            <Btn kind="primary" onClick={() => answerSimple(true)}>Update now</Btn>
            <Btn onClick={() => answerSimple(false)}>Cancel</Btn>
          </div>
        </ConfirmDialog>
      )}

      {confirmRun && (
        <ConfirmDialog title={`Update ${confirmRun.plan.items?.length ?? 0} thing${confirmRun.plan.items?.length === 1 ? '' : 's'} on ${cluster.name}?`} onClose={() => setConfirmRun(null)}>
          <div>{tag}</div>
          <p className="text-sm" style={{ color: 'var(--text-soft)' }}>
            They run one after another in this order: guests before their node, Ceph before the nodes, one node at a time.
            A failure stops only that item and what waits for it. You confirm it; the list is then
            checked once more against the latest package lists, and you confirm it again before anything changes.
          </p>
          <ItemOrder plan={confirmRun.plan} />
          {!remote && (
            <label className="flex items-start gap-2 text-sm" style={{ color: 'var(--text-soft)' }}>
              <input type="checkbox" className="mt-1" checked={rebootNext} onChange={e => setRebootNext(e.target.checked)} />
              <span>
                <span style={{ color: 'var(--text-bright)' }}>Reboot automatically in the next window</span>
                <span className="block text-xs" style={{ color: 'var(--text-muted)' }}>
                  {rebootLikely(confirmRun.plan, inv) ? 'This run will probably need a reboot. ' : ''}
                  Only the nodes and guests in this run, one at a time{reboots?.nextWindow ? `, from ${new Date(reboots.nextWindow.start).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}, and only where your policy allows it (reboot: auto).
                </span>
              </span>
            </label>
          )}
          <div className="flex justify-end gap-2">
            <Btn kind="primary" onClick={() => void runChosen()} disabled={!confirmRun.plan.items?.length}>Start</Btn>
            <Btn onClick={() => setConfirmRun(null)}>Cancel</Btn>
          </div>
        </ConfirmDialog>
      )}

    </Page>
  )
}
