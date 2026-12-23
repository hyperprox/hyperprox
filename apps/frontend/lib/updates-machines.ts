// The Updates page as plain functions: one list of machines (nodes and guests together) built from ONE inventory, the
// status line over it, what a run is doing to each row, and the summary after it. No state of its own, so every
// sentence is tested without a browser.
//
// One source of truth: the numbers on top and the rows below are both computed here from the same inventory, so they can
// never disagree. The server replaces a machine's row the moment it has read it again (after a check, after each guest a
// run finishes, after a cancel), and `applyMachine` / `applyInventory` put that into the page's copy.

import type { UpdatesGuest, UpdatesInventory, UpdatesJob, UpdatesNode, UpdatesRebootStatus, UpdatesStep, UpdatesTarget, UpdatesWsPayload } from '@hyperprox/types'
import { whenText } from '@/lib/auto-reboots'
import { skipReason } from '@/lib/skip-reasons'
import { isNoLoginText } from '@/lib/node-login'
import { imageNewer } from '@/lib/updates-overview'

const plural = (n: number, w: string, many = `${w}s`) => `${n} ${n === 1 ? w : many}`

export type MachineKind = 'node' | 'ct' | 'vm'
export type MachineGroup = 'needs' | 'current' | 'skipped'

export interface Machine {
  /** `node:<name>` or `guest:<vmid>`, the same keys the server and the check use. */
  key: string
  kind: MachineKind
  name: string
  /** The node it is (nodes) or runs on (guests). */
  node: string
  vmid?: number
  group: MachineGroup
  /** The one plain status: "18 security updates", "Kernel update: needs a restart", "Up to date", why it is skipped. */
  status: string
  security: number
  packages: number
  /** Programs and images with a newer version (counted apart from apt packages). */
  apps: number
  kernel: boolean
  restart: boolean
  /** When its automatic restart is scheduled, as people say it ("Mon 09:00"); null when none is. */
  restartWhen?: string | null
  /** It needs a restart and nothing else: no updates, nothing to install. */
  restartOnly?: boolean
  /** A policy hold or a pinned kernel, in words, for the row's details. */
  held: string | null
  /** When this machine was last read (ISO). */
  checkedAt: string | null
  /** Only for skipped machines: what it is and what can be done. */
  skip?: { text: string; fixable: boolean }
  node_?: UpdatesNode
  guest_?: UpdatesGuest
}

const kindOfGuest = (g: UpdatesGuest): MachineKind => (g.type === 'lxc' ? 'ct' : 'vm')

function nodeMachine(n: UpdatesNode): Machine {
  // Held by policy is not "behind": it never installs, so it is not a reason to press Update.
  const offered = n.pending.filter(p => !(n.heldPending ?? []).includes(p.name))
  const security = offered.filter(p => p.security).length
  const kept = n.keptBack?.length ?? 0
  const kernel = !!(n.preview?.kernel || n.kernelPending)
  const restart = !!(n.rebootRequired || n.rebootPending)
  const held = n.pinned ? `Kernel pinned to ${n.pinned}: it never changes, and a distribution upgrade is never run.`
    : (n.held?.length ? `${plural(n.held.length, 'package')} on hold: never installed.` : (n.policy.upgrade === 'upgrade' ? 'Upgrades only, never a distribution upgrade.' : null))
  const base = { key: `node:${n.node}`, kind: 'node' as const, name: n.node, node: n.node, security, packages: offered.length, apps: 0, kernel, restart, held, checkedAt: n.checkedAt ?? null, node_: n }
  if (!n.online) return { ...base, group: 'skipped', status: 'Offline', skip: { text: 'The node is offline.', fixable: false } }
  if (n.error && !n.pending.length) return { ...base, group: 'skipped', status: 'Could not be read', skip: { text: isNoLoginText(n.error) ? 'No saved node login.' : n.error, fixable: isNoLoginText(n.error) } }
  if (offered.length || kept) {
    const status = kernel ? 'Kernel update: needs a restart'
      : security ? plural(security, 'security update')
      : plural(offered.length || kept, 'update')
    return { ...base, group: 'needs', status }
  }
  if (restart) return { ...base, group: 'needs', status: 'Restart needed', restartOnly: true }
  return { ...base, group: 'current', status: 'Up to date' }
}

function guestMachine(g: UpdatesGuest): Machine {
  const base = { key: `guest:${g.vmid}`, kind: kindOfGuest(g), name: g.name || String(g.vmid), node: g.node, vmid: g.vmid, kernel: false, held: null, checkedAt: g.checkedAt ?? null, guest_: g }
  if (!g.managed) {
    const r = skipReason(g)
    return { ...base, group: 'skipped', status: r.text, security: 0, packages: 0, apps: 0, restart: false, skip: { text: [r.text, r.note].filter(Boolean).join(' — '), fixable: !!r.fix } }
  }
  const security = g.pending.filter(p => p.security).length
  const apps = (g.apps ?? []).filter(a => a.latest !== null && a.latest !== a.installed).length + (g.dockerImages ?? []).filter(i => i.latest !== null && i.latest !== i.current).length
    + (g.compose ?? []).reduce((n, p) => n + p.images.filter(i => i.latest !== null && i.latest !== i.current).length, 0)
  const restart = !!g.rebootRequired
  const m = { ...base, security, packages: g.pending.length, apps, restart }
  if (g.error && !g.pending.length && !apps) return { ...m, group: 'skipped', status: 'Could not be read', skip: { text: g.error, fixable: false } }
  if (g.pending.length || apps || imageNewer(g)) {
    const status = security ? plural(security, 'security update')
      : g.pending.length ? plural(g.pending.length, 'update')
      : plural(apps, 'app update')
    return { ...m, group: 'needs', status }
  }
  if (restart) return { ...m, group: 'needs', status: 'Restart needed', restartOnly: true }
  return { ...m, group: 'current', status: 'Up to date' }
}

/** Every machine of the inventory, nodes then guests. */
export function machinesOf(inv: UpdatesInventory | null, reboots?: UpdatesRebootStatus | null): Machine[] {
  if (!inv) return []
  const ms = [...inv.nodes.map(nodeMachine), ...inv.guests.map(guestMachine)]
  if (!reboots?.available) return ms
  const tz = reboots.settings.timezone
  return ms.map(m => {
    if (!m.restart) return m
    const at = m.kind === 'node'
      ? (reboots.waiting.nodes.some(n => n.node === m.node) ? reboots.waiting.at : null)
      : (reboots.waiting.guests.some(g => g.vmid === m.vmid) ? reboots.waiting.guestsAt : null)
    return at ? { ...m, restartWhen: whenText(at, tz) } : m
  })
}

/** The badge of a machine that needs a restart: "Restart waiting · Mon 09:00" when one is scheduled, else "Restart needed". Null when it needs none. */
export function restartBadge(m: Pick<Machine, 'restart' | 'restartWhen'>): string | null {
  if (!m.restart) return null
  return m.restartWhen ? `Restart waiting · ${m.restartWhen}` : 'Restart needed'
}

/** The details line: "Restart needed, scheduled Mon 09:00" or just "Restart needed". */
export function restartLine(m: Pick<Machine, 'restart' | 'restartWhen'>): string | null {
  if (!m.restart) return null
  return m.restartWhen ? `Restart needed, scheduled ${m.restartWhen}` : 'Restart needed'
}

/** Security first, then the rest; nodes before guests; by name. */
function needsOrder(a: Machine, b: Machine): number {
  const rank = (m: Machine) => (m.security > 0 ? 0 : 1)
  return rank(a) - rank(b) || Number(a.kind !== 'node') - Number(b.kind !== 'node') || a.name.localeCompare(b.name)
}

export interface Groups { needs: Machine[]; current: Machine[]; skipped: Machine[] }
export function groupMachines(ms: Machine[]): Groups {
  return {
    needs: ms.filter(m => m.group === 'needs').sort(needsOrder),
    current: ms.filter(m => m.group === 'current').sort((a, b) => Number(a.kind !== 'node') - Number(b.kind !== 'node') || a.name.localeCompare(b.name)),
    skipped: ms.filter(m => m.group === 'skipped').sort((a, b) => a.name.localeCompare(b.name)),
  }
}

export interface Summary { total: number; behind: number; securityMachines: number; skipped: number; restarts: number; restartOnly: number }
export function summarize(ms: Machine[]): Summary {
  const managed = ms.filter(m => m.group !== 'skipped')
  const needs = managed.filter(m => m.group === 'needs')
  return {
    total: managed.length, behind: needs.length, securityMachines: needs.filter(m => m.security > 0).length,
    skipped: ms.length - managed.length, restarts: managed.filter(m => m.restart).length, restartOnly: needs.filter(m => m.restartOnly).length,
  }
}

/** "13 of 32 machines need updates · 13 have security fixes", or that everything is current. */
export function countsLine(s: Summary): string {
  if (!s.total) return 'No machines read yet'
  if (!s.behind) return `All ${plural(s.total, 'machine')} up to date`
  const updates = s.behind - s.restartOnly
  const rest = s.restartOnly ? `${s.restartOnly} ${s.restartOnly === 1 ? 'needs' : 'need'} a restart` : ''
  if (!updates) return `${s.restartOnly} of ${plural(s.total, 'machine')} ${s.restartOnly === 1 ? 'needs' : 'need'} a restart`
  if (rest) {
    const sec2 = s.securityMachines ? ` · ${s.securityMachines} ${s.securityMachines === 1 ? 'has' : 'have'} security fixes` : ''
    return `${updates} of ${plural(s.total, 'machine')} ${updates === 1 ? 'needs' : 'need'} updates${sec2} · ${rest}`
  }
  const sec = s.securityMachines ? ` · ${s.securityMachines} ${s.securityMachines === 1 ? 'has' : 'have'} security fixes` : ''
  return `${s.behind} of ${plural(s.total, 'machine')} ${s.behind === 1 ? 'needs' : 'need'} updates${sec}`
}

/** "checked 2 min ago": the oldest read among the machines on the page, so no row is younger than the words say. Never "before the last update". */
export function checkedText(inv: UpdatesInventory | null, now = Date.now()): string {
  if (!inv) return ''
  const stamps = machinesOf(inv).filter(m => m.group !== 'skipped').map(m => (m.checkedAt ? Date.parse(m.checkedAt) : NaN)).filter(Number.isFinite)
  const at = stamps.length ? Math.min(...stamps) : Date.parse(inv.refreshedAt)
  if (!Number.isFinite(at)) return ''
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 90) return 'checked just now'
  const m = Math.round(s / 60)
  if (m < 90) return `checked ${m} min ago`
  const h = Math.round(m / 60)
  if (h < 36) return `checked ${h} h ago`
  return `checked ${Math.round(h / 24)} days ago`
}

// --- Keeping the one copy current -----------------------------------------------------------------

/** One machine read again: its row replaces the old one. A row for a machine the page does not know yet is added. */
export function applyMachine(inv: UpdatesInventory | null, e: Extract<UpdatesWsPayload, { kind: 'machine' }>): UpdatesInventory | null {
  if (!inv) return inv
  const nodes = e.node ? [...inv.nodes.filter(n => n.node !== e.node!.node), e.node].sort((a, b) => a.node.localeCompare(b.node)) : inv.nodes
  const guests = e.guest ? [...inv.guests.filter(g => g.vmid !== e.guest!.vmid), e.guest].sort((a, b) => a.vmid - b.vmid) : inv.guests
  return { ...inv, nodes, guests, refreshedAt: e.refreshedAt }
}

// --- A run, shown in the rows ------------------------------------------------------------------------

export type RowRun =
  | { state: 'waiting' }
  | { state: 'running'; step: string }
  | { state: 'done'; applied: number | null; restarted?: boolean }
  | { state: 'skipped'; reason: string }
  | { state: 'failed'; reason: string }

/** Steps around the work, not the work itself. */
const SIDE_STEPS = ['snapshot', 'check', 'kernel-cleanup']
/** Skipped because there was nothing left to do: that machine is fine. */
const ALREADY_FINE = /^no (reboot needed|Ceph packages pending)/
const isRestartStep = (s: Pick<UpdatesStep, 'action' | 'detail'>) => s.action === 'node-reboot' || s.action === 'guest-reboot' || (s.action === 'self' && (s.detail ?? '').startsWith('node-reboot'))

/** A run that only restarts machines and installs nothing, or one that updates. Older runs are told by their plan. */
export function runKindOf(job: Pick<UpdatesJob, 'kind' | 'plan'> | null | undefined): 'update' | 'restart' {
  if (job?.kind) return job.kind
  if (job?.plan?.reboots) return 'restart'
  const steps = job?.plan?.steps ?? []
  return steps.length && steps.every(isRestartStep) ? 'restart' : 'update'
}

/** What a run is called wherever it is shown, so a restart is never taken for an update. */
export const RUN_NAME = { update: 'Package updates', restart: 'Restarts only' } as const

const keyOfTarget = (t: string) => (/^\d+$/.test(t) ? `guest:${t}` : `node:${t}`)

/** What a step is doing, in a few plain words. A running step that is waiting for viewers says so, with the next check time. */
export function stepWords(s: Pick<UpdatesStep, 'action' | 'detail'> & { status?: string; output?: string | null }): string {
  if (s.status === 'running' && s.output && /^Waiting: [^\n]{1,200}$/.test(s.output.trim())) return s.output.trim()
  const n = /(\d+)\s+package/.exec(s.detail ?? '')?.[1]
  switch (s.action) {
    case 'snapshot': return 'taking a snapshot'
    case 'apt': case 'apt-packages': return n ? `upgrading ${n} packages` : 'upgrading packages'
    case 'node-upgrade': case 'node-packages': return n ? `upgrading ${n} packages` : 'upgrading packages'
    case 'node-reboot': case 'guest-reboot': return 'restarting'
    case 'kernel-cleanup': return 'cleaning up old kernels'
    case 'docker': return 'updating containers'
    case 'app': case 'app-config': return 'updating a program'
    case 'check': return 'checking it works'
    case 'ceph': return 'updating Ceph'
    case 'self': return 'updating HyperProx\'s own machine'
    default: return s.action.replace(/-/g, ' ')
  }
}

/** Each machine the job touches, by key, with what it is doing now. Cluster-wide steps (preflight, refresh) belong to no row. */
export function runRows(job: Pick<UpdatesJob, 'steps' | 'report'> | null): Map<string, RowRun> {
  const out = new Map<string, RowRun>()
  if (!job) return out
  const by = new Map<string, UpdatesStep[]>()
  for (const s of [...job.steps].sort((a, b) => a.seq - b.seq)) { if (s.target === 'cluster') continue; by.set(keyOfTarget(s.target), [...(by.get(keyOfTarget(s.target)) ?? []), s]) }
  for (const [key, steps] of by) {
    const failed = steps.find(s => s.status === 'failed')
    if (failed) { out.set(key, { state: 'failed', reason: failed.reason ?? 'a step failed' }); continue }
    const running = steps.find(s => s.status === 'running')
    if (running) { out.set(key, { state: 'running', step: stepWords(running) }); continue }
    if (steps.every(s => s.status === 'pending')) { out.set(key, { state: 'waiting' }); continue }
    if (steps.some(s => s.status === 'pending')) {
      const next = steps.find(s => s.status === 'pending')!
      // A restart still queued behind other work has not begun: it is waiting, not "restarting".
      if (next.action === 'node-reboot' || next.action === 'guest-reboot') { out.set(key, { state: 'waiting' }); continue }
      out.set(key, { state: 'running', step: stepWords(next) }); continue
    }
    // Every step passed over: nothing was done to it, and it says why. Never shown as done.
    const did = steps.filter(s => !SIDE_STEPS.includes(s.action))
    if (did.length && did.every(s => s.status === 'skipped')) {
      const why = did.find(s => s.reason)?.reason ?? 'not run'
      if (!ALREADY_FINE.test(why)) { out.set(key, { state: 'skipped', reason: why }); continue }
    }
    const main = steps.find(s => ['apt', 'node-upgrade', 'apt-packages', 'node-packages'].includes(s.action))
    const n = /(\d+)\s+package/.exec(main?.detail ?? '')?.[1]
    out.set(key, { state: 'done', applied: n ? Number(n) : null, ...(did.length && did.every(isRestartStep) ? { restarted: true } : {}) })
  }
  return out
}

export interface RunBar {
  /** "Updating 5 of 13 · pve-node3: upgrading 87 packages", or what it is doing before the machines. */
  text: string
  done: number
  total: number
  failed: number
  kind?: 'update' | 'restart'
  /** It is waiting, for what and until when: drawn as waiting, not as work. */
  waiting?: string
  /** People watching hold back this restart: how many (not who), why it matters to them, and whether an admin may go on. */
  viewers?: { target: string; count: string; why: string; canSkip: boolean }
  /** Paused, but it carries on by itself: no one has to press anything. */
  held?: boolean
}

/** The slim bar over the list while a run is live. */
export function runBar(job: (Pick<UpdatesJob, 'steps' | 'status' | 'pauseReason' | 'cancelling'> & Partial<Pick<UpdatesJob, 'plan' | 'kind' | 'waiting' | 'viewerWait'>>) | null, names: (key: string) => string): RunBar | null {
  if (!job) return null
  const kind = runKindOf(job as Pick<UpdatesJob, 'kind' | 'plan'>)
  const rows = runRows(job as Pick<UpdatesJob, 'steps' | 'report'>)
  const total = rows.size
  const failed = [...rows.values()].filter(r => r.state === 'failed').length
  const done = [...rows.values()].filter(r => r.state === 'done' || r.state === 'failed' || r.state === 'skipped').length
  if (job.status === 'awaiting-confirm') return { text: 'The plan changed. Look it over, then confirm.', done: 0, total, failed, kind }
  if (job.status === 'paused') return { text: `${job.plan?.hold ? 'Waiting' : 'Paused'}${job.pauseReason ? `: ${job.pauseReason.replace(/\.$/, '')}` : ''}`, done, total, failed, kind, ...(job.plan?.hold ? { held: true } : {}) }
  const pre = job.steps.find(s => s.target === 'cluster' && s.status === 'running')
  if (pre && !total) return { text: pre.action === 'refresh' ? 'Refreshing package lists…' : 'Checking the cluster is ready…', done: 0, total: 0, failed, kind }
  if (pre?.action === 'refresh') return { text: 'Refreshing package lists…', done: 0, total, failed, kind }
  const now = [...rows.entries()].find(([, r]) => r.state === 'running')
  // Cancel pressed: said at once and kept live until the step in progress is over and the run stops.
  if (job.cancelling && /own update/.test(job.pauseReason ?? '')) return { text: job.pauseReason!, done, total, failed, kind }
  if (job.cancelling) return { text: `Cancelling… finishing ${now ? names(now[0]) : 'the step in progress'} first`, done, total, failed, kind }
  if (job.waiting && job.viewerWait) {
    const v = job.viewerWait, clock = /Next check [^.]*/.exec(job.waiting)?.[0]
    const count = v.viewers === null ? 'viewers (Plex did not say how many)' : `${v.viewers} viewer${v.viewers === 1 ? '' : 's'}`
    return { text: `Waiting for ${count} before restarting ${names(v.target)}${clock ? `. ${clock}` : ''}`, done, total, failed, kind, waiting: job.waiting, viewers: { target: v.target, count, why: v.why, canSkip: v.canSkip } }
  }
  if (job.waiting) return { text: `Waiting for ${job.waiting.replace(/\.$/, '')}`, done, total, failed, kind, waiting: job.waiting }
  const where = now ? ` · ${names(now[0])}: ${(now[1] as { step: string }).step}` : ''
  return { text: total ? `${kind === 'restart' ? 'Restarting' : 'Updating'} ${Math.min(done + (now ? 1 : 0), total)} of ${total}${where}` : 'Starting…', done, total, failed, kind }
}

/** One machine of a finished run, as the summary lists it. */
export interface OutcomeRow { target: string; name: string; outcome: 'updated' | 'restarted' | 'skipped' | 'failed'; reason?: string }
export interface AfterRun { updated: number; left: number; failed: number; text: string; kind?: 'update' | 'restart'; rows?: OutcomeRow[] }

/** "Updated 6 · 7 left · 0 failed": what is true now, from the job's rows and the machines still needing updates. */
export function afterRun(job: (Pick<UpdatesJob, 'steps' | 'report' | 'status'> & Partial<Pick<UpdatesJob, 'plan' | 'kind'>>) | null, ms: Machine[]): AfterRun | null {
  if (!job || ['running', 'paused', 'awaiting-confirm', 'planned'].includes(job.status)) return null
  const rows = runRows(job)
  const failed = [...rows.values()].filter(r => r.state === 'failed').length
  const touched = [...rows.entries()].filter(([, r]) => r.state === 'done').map(([k]) => k)
  const stillNeed = new Set(ms.filter(m => m.group === 'needs').map(m => m.key))
  // Updated means it ran and is no longer behind; a machine that ran but needs only a restart counts as updated too.
  const updated = touched.filter(k => !stillNeed.has(k) || ms.find(m => m.key === k)?.packages === 0).length
  const left = ms.filter(m => m.group === 'needs' && !(rows.get(m.key)?.state === 'failed')).length
  const kind = runKindOf(job as Pick<UpdatesJob, 'kind' | 'plan'>)
  const listed = job.report?.targets
  if (kind === 'restart') {
    const n = (o: OutcomeRow['outcome']) => (listed ?? []).filter(t => t.outcome === o).length
    const did = listed ? n('restarted') : [...rows.values()].filter(r => r.state === 'done').length
    const not = listed ? n('skipped') : [...rows.values()].filter(r => r.state === 'skipped').length
    // What is left is updates to install; machines that still need a restart have their own card.
    const packages = ms.filter(m => m.group === 'needs' && !m.restartOnly).length
    return { updated: did, left: packages, failed, kind, rows: listed, text: `${did ? `Restarted ${did}` : 'Nothing was restarted'}${not ? ` · ${not} not restarted` : ''} · ${failed} failed` }
  }
  const skipped = (listed ?? []).filter(t => t.outcome === 'skipped').length
  return { updated, left, failed, kind, rows: listed, text: `Updated ${updated} · ${left} left · ${failed} failed${skipped ? ` · ${skipped} skipped` : ''}` }
}

/** The run's ids for the machines that are still behind (never failed ones: Retry is its own button). */
export function idsForMachines(targets: UpdatesTarget[], ms: Machine[], keys: Set<string>): string[] {
  const picked = ms.filter(m => keys.has(m.key))
  const guests = new Set(picked.filter(m => m.vmid !== undefined).map(m => m.vmid!))
  const nodes = new Set(picked.filter(m => m.kind === 'node').map(m => m.node))
  const ceph = picked.some(m => m.node_?.cephPending)
  return targets.filter(t => t.selectable && t.everything
    && ((t.vmid !== undefined && guests.has(t.vmid)) || (t.kind === 'node' && t.node !== undefined && nodes.has(t.node)) || (t.kind === 'ceph' && ceph))).map(t => t.id)
}

/** Machines needing a restart, for the list with "Restart now / at the next quiet window". Nodes first. */
export function restartList(ms: Machine[]): Machine[] {
  return ms.filter(m => m.group !== 'skipped' && m.restart).sort((a, b) => Number(a.kind !== 'node') - Number(b.kind !== 'node') || a.name.localeCompare(b.name))
}

// --- The automatic install: when, whether it can run, and how the last one went -----------------------

export interface AutoOutlookView { certain: boolean; why: 'ok' | 'locked' | 'idle' | 'restart'; keyholder: boolean; idleMinutes: number; idleLocksAt: string | null; nextWhen: string; runsWhileLocked?: boolean }
export interface AutoLast { at: string; when: string; outcome: 'started' | 'skipped-locked' | 'skipped-busy' | 'error'; result: string | null; jobId: string | null }
export interface AutoState { runsWhileLocked?: { runsWhileLocked: boolean; ready: boolean; text: string }; enabled: boolean; time: string; nextRun?: string | null; outlook?: AutoOutlookView | null; last?: AutoLast | null; failing?: { count: number; since: string; reason: string } | null }

/**
 * The top line's third part. A time is promised only when the install can really run: it needs HyperProx unlocked then,
 * and a restart, a deploy or the idle lock can lock it first. So an install that is not certain says so, in words.
 */
export function autoNextText(auto: AutoState | null, remote: boolean): { text: string; caveat: string | null; settingsLink: boolean } | null {
  if (remote) return null
  if (!auto) return null
  if (!auto.enabled) return { text: 'automatic installs are off', caveat: null, settingsLink: false }
  const o = auto.outlook
  if (!o) return { text: 'no automatic install is scheduled', caveat: null, settingsLink: false }
  if (o.runsWhileLocked) return { text: `next automatic install ${o.nextWhen}`, caveat: auto.runsWhileLocked?.text ?? 'Runs while locked: on', settingsLink: false }
  if (o.certain) return { text: `next automatic install ${o.nextWhen}`, caveat: null, settingsLink: false }
  const parts: string[] = ['Runs while locked: off, so this install is skipped if HyperProx is locked then']
  if (o.why === 'idle' || o.why === 'locked') parts.push(`HyperProx locks itself after ${o.idleMinutes} minutes without use, so it will be locked by then unless someone is signed in`)
  if (!o.keyholder) parts.push('a restart or deploy locks it; turn on the keyholder to keep it open')
  else if (o.why === 'restart') parts.push('a restart locks it')
  return { text: `next automatic install ${o.nextWhen}`, caveat: parts.length ? `${parts.join('. ').replace(/^./, c => c.toUpperCase())}.` : null, settingsLink: !o.keyholder || o.why === 'idle' }
}

/** Two or more automatic installs failed in a row: said on the page as strongly as in the alert. Null otherwise. */
export function failingText(auto: AutoState | null): string | null {
  const f = auto?.failing
  return f && f.count > 1 ? `Automatic installs have failed ${f.count} times in a row, since ${f.since}. Last reason: ${f.reason.replace(/\.$/, '')}.` : null
}

/** "Last automatic install: skipped Mon 08:00, HyperProx was locked" / "ran Mon 08:00, finished". Null when none ever came due. */
export function lastAutoText(last: AutoLast | null | undefined): { text: string; tone: 'warn' | 'good' | 'muted' } | null {
  if (!last) return null
  const when = last.when
  switch (last.outcome) {
    case 'skipped-locked': return { text: `Last automatic install: skipped ${when}, HyperProx was locked`, tone: 'warn' }
    case 'skipped-busy': return { text: `Last automatic install: skipped ${when}, another update was running`, tone: 'warn' }
    case 'error': return { text: `Last automatic install: could not start ${when}`, tone: 'warn' }
    default: {
      const r = last.result
      const how = r === 'done' ? 'finished' : r === 'failed' ? 'failed' : r === 'cancelled' ? 'was cancelled' : r === 'paused' ? 'paused and needs you' : r ? r : 'started'
      return { text: `Last automatic install: ran ${when}, ${how}`, tone: r === 'done' ? 'good' : r === 'failed' || r === 'paused' ? 'warn' : 'muted' }
    }
  }
}

/** The held-by-policy notice, short: which nodes hold something back and why, in one line. Null when none. */
export function heldShort(nodes: UpdatesNode[]): string | null {
  const held = nodes.filter(n => (n.held?.length ?? 0) > 0 || !!n.pinned)
  if (!held.length) return null
  const why = [held.some(n => n.pinned) ? 'kernel pinned' : '', held.some(n => (n.held?.length ?? 0) > 0) ? 'packages on hold' : ''].filter(Boolean).join(', ')
  return `Held by policy: ${held.map(n => n.node).join(', ')} (${why}). Those never change.`
}
