// =============================================================================
//  HyperProx — GitLab & Runners: what the plug-in reads, and what its fix buttons do
//
//  Reads (through lib/gitlab/client.ts, which holds the token): runners and what each is running, projects with their
//  latest pipelines and the jobs inside them, the queue. Runners are joined to Proxmox nodes by address or name, so each
//  one is drawn on the node it runs on with that node's live load. Wait times and failure counts are computed here from
//  GitLab's own timestamps, never typed in.
//
//  Fixes: retry or cancel a job, cancel a pipeline, pause or resume a runner, clear a stuck job, run a pipeline on a
//  branch. All are off unless "actions" is switched on in the plug-in's settings; each is audited before it runs and read
//  back after. The token never appears in an answer, and job logs are masked for anything that looks like a secret.
// =============================================================================

import { createSetupMr } from './ci-setup'

export interface GitlabClient {
  get(path: string, timeoutMs?: number): Promise<any>
  text(path: string, timeoutMs?: number, maxBytes?: number): Promise<string>
  bytes(path: string, timeoutMs?: number, maxBytes?: number): Promise<{ contentType: string; body: Buffer }>
  post(path: string, body: Record<string, unknown> | null, timeoutMs?: number): Promise<any>
  put(path: string, body: Record<string, unknown>, timeoutMs?: number): Promise<any>
  del(path: string, timeoutMs?: number): Promise<void>
}

// ── What the page gets ───────────────────────────────────────────────────────
export type RunnerState = 'online' | 'paused' | 'offline'
export type JobState = 'running' | 'passed' | 'failed' | 'pending' | 'skipped' | 'canceled' | 'manual'

export interface JobView { id: number; name: string; stage: string; state: JobState; stuck: boolean; durationSec: number | null; runner: string | null; runnerId: number | null; tags: string[]
  /** Seconds since a running job started (read at the same moment as the rest), else null. */
  elapsedSec: number | null }
export interface PipelineView { id: number; ref: string; state: 'running' | 'pending' | 'passed' | 'failed' | 'canceled' | 'other'; ageSec: number | null; durationSec: number | null; stuck: boolean; stages: Array<{ name: string; jobs: JobView[] }> }
/** `hasCi` is whether the default branch holds a .gitlab-ci.yml; null when it could not be told (no default branch, GitLab did not answer). */
export interface ProjectView { id: number; name: string; priv: boolean; hasCi: boolean | null; pipelines: PipelineView[] }
/** A job a runner is running now, with the project and pipeline it belongs to. */
export interface RunnerJobView { id: number; name: string; project: { id: number; name: string }; pipeline: number | null; ref: string; elapsedSec: number | null
  /** How long this job last took to pass in the same project, from pipelines already read; null when there is no history. */
  typicalSec: number | null }
export interface RunnerView {
  id: number; name: string; state: RunnerState; tags: string[]; running: number
  /** The runner's job limit, only when a `slots-N` tag states it: GitLab's API does not expose the runner's `concurrent`. Null means unknown. */
  slots: number | null
  /** Whether GitLab lets it take jobs that ask for no label. */
  runUntagged: boolean
  /** What it is running now, one entry per busy slot. */
  jobs: RunnerJobView[]
  /** How many machines run under this one runner entry (GitLab shares one runner id across them). */
  machines: number
  offlineMin: number | null; pausedNote: string | null
  /** Where it runs: cluster id, node and guest, when its address or name matched one. */
  where: { cluster: string; node: string | null; vmid: number | null } | null
  /** The remote cluster a `remote-<id>` tag names (id and display name), else null. Never set for a home runner. */
  remote: { id: string; name: string } | null
  /** The runner's own guest CPU use (0..1), when its guest was found; null when not known. */
  cpu: number | null
  /** The guest (container or VM) the runner was matched to, from that guest's own config; null when no guest was matched. Never the node's figures. */
  guest: GuestFacts | null
}
export interface GuestFacts { vmid: number; name: string; kind: 'lxc' | 'qemu'; cores: number | null; memMb: number | null; gpu: boolean }
/** `node` is the cluster's own name when `nodeKnown` is false (a remote runner whose node could not be found). */
export interface NodeTile { cluster: string; node: string; online: boolean; cpu: number | null; ram: number | null; cores: number | null; memMb: number | null; runners: RunnerView[]; remote: boolean; clusterName: string; nodeKnown: boolean }
export interface ClusterGroup { id: string; name: string; remote: boolean; readable: boolean; nodes: NodeTile[] }
export interface Hero { running: number; slots: number | null; queueByProject: Array<{ project: string; count: number }>; runners: number; queue: number; waitingForTag: number; medianWaitSec: number | null; failures24h: number; jobs24h: number; stuck: number; busiest: { node: string; cpu: number | null; running: number; slots: number | null } | null }
/** A job waiting in GitLab's queue, with the labels (tags) a runner must carry to take it. */
export interface QueuedJob { id: number; name: string; project: string; tags: string[]; ageSec: number }
export interface Overview {
  hero: Hero
  queued: QueuedJob[]
  clusters: ClusterGroup[]
  unplaced: RunnerView[]
  projects: ProjectView[]
  actionsAllowed: boolean
  readAt: number
}

// ── Where a runner runs: one cluster's nodes and guests, read by the caller ─
export interface ClusterReading {
  id: string; name: string; remote: boolean; readable: boolean
  nodes: Array<{ node: string; online: boolean; cpu: number | null; ram: number | null; cores?: number | null; memMb?: number | null }>
  guests: Array<{ vmid: number; node: string; name: string; addresses: string[]; cpu?: number | null; kind?: 'lxc' | 'qemu'; cores?: number | null; memMb?: number | null; gpu?: boolean }>
}

const int = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : d)
const str = (v: unknown, max = 120) => (typeof v === 'string' ? v.slice(0, max) : '')
export const STUCK_MIN = 15

/** The cluster id a `remote-<id>` tag names (HyperProx puts it on a runner it deploys to a remote cluster), else null. */
export function remoteIdOf(tags: string[] | undefined): string | null {
  for (const t of tags ?? []) { const m = /^remote-([a-z0-9_-]{1,40})$/.exec(t.toLowerCase()); if (m) return m[1] }
  return null
}

/** Match a runner to a guest: its address is one the guest holds, else its name or description contains the guest's name.
 *  A `remote-<id>` tag pins the runner to that cluster only: it is never matched against another cluster's guests, and if
 *  the guest is not found it still belongs to that remote, node unknown. A `home` tag pins it to the home cluster. */
export function joinRunner(r: { name: string; ip: string | null; ips?: string[]; tags?: string[] }, all: ClusterReading[]): RunnerView['where'] {
  const name = r.name.toLowerCase()
  const rid = remoteIdOf(r.tags)
  const readings = rid ? all.filter(c => c.remote && c.id.toLowerCase() === rid) : (r.tags ?? []).includes('home') ? all.filter(c => !c.remote) : all
  if (rid && !readings.length) return null
  for (const c of readings) {
    for (const ip of [r.ip, ...(r.ips ?? [])]) if (ip) { const g = c.guests.find(g => g.addresses.includes(ip)); if (g) return { cluster: c.id, node: g.node, vmid: g.vmid } }
  }
  for (const c of readings) {
    const g = c.guests.filter(g => g.name.length >= 3 && name.includes(g.name.toLowerCase())).sort((a, b) => b.name.length - a.name.length)[0]
    if (g) return { cluster: c.id, node: g.node, vmid: g.vmid }
  }
  return rid ? { cluster: readings[0].id, node: null, vmid: null } : null
}

function remoteOf(tags: string[], readings: ClusterReading[]): RunnerView['remote'] {
  const rid = remoteIdOf(tags)
  if (!rid) return null
  const c = readings.find(x => x.remote && x.id.toLowerCase() === rid)
  return { id: c?.id ?? rid, name: c?.name ?? 'a remote cluster' }
}

export function runnerState(raw: any): RunnerState {
  if (raw?.paused === true || raw?.active === false) return 'paused'
  return raw?.online === true || raw?.status === 'online' ? 'online' : 'offline'
}

/** Slots come from a `slots-N` tag HyperProx puts on a runner it deploys. With no such tag the limit is unknown (null), never guessed. */
export function slotsOf(tags: string[], running: number): number | null {
  const t = tags.map(x => /^slots-(\d{1,2})$/.exec(x)).find(Boolean)
  return t ? Math.max(Number(t[1]), running) : null
}

/** One busy slot, from a job GitLab lists under a runner. */
export function runnerJobOf(raw: any, now: number): RunnerJobView {
  return {
    id: int(raw?.id), name: str(raw?.name, 60), project: { id: int(raw?.project?.id), name: str(raw?.project?.path ?? raw?.project?.name, 80) },
    pipeline: Number.isInteger(raw?.pipeline?.id) ? raw.pipeline.id : null, ref: str(raw?.ref, 100), elapsedSec: secs(raw?.started_at, now), typicalSec: null,
  }
}

export function jobStateOf(s: unknown): JobState {
  switch (s) {
    case 'running': return 'running'
    case 'success': return 'passed'
    case 'failed': return 'failed'
    case 'pending': case 'created': case 'waiting_for_resource': case 'preparing': case 'scheduled': return 'pending'
    case 'skipped': return 'skipped'
    case 'canceled': case 'canceling': return 'canceled'
    case 'manual': return 'manual'
    default: return 'skipped'
  }
}

/** Waiting jobs counted per project, biggest first. */
export function queueByProject(pending: Array<{ project: string }>): Array<{ project: string; count: number }> {
  const m = new Map<string, number>()
  for (const j of pending) m.set(j.project, (m.get(j.project) ?? 0) + 1)
  return [...m].map(([project, count]) => ({ project, count })).sort((a, b) => b.count - a.count || a.project.localeCompare(b.project)).slice(0, 8)
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2)
}

const secs = (iso: unknown, now: number): number | null => { const t = typeof iso === 'string' ? Date.parse(iso) : NaN; return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 1000)) : null }

export function jobOf(raw: any, now: number): JobView {
  const state = jobStateOf(raw?.status)
  const age = state === 'pending' ? secs(raw?.created_at, now) : state === 'running' ? secs(raw?.started_at, now) : null
  return {
    id: int(raw?.id), name: str(raw?.name, 60), stage: str(raw?.stage, 40) || 'jobs', state,
    stuck: state === 'pending' && age !== null && age >= STUCK_MIN * 60,
    durationSec: Number.isFinite(raw?.duration) ? Math.round(raw.duration) : null,
    runner: raw?.runner ? str(raw.runner.description, 60) || null : null, runnerId: Number.isInteger(raw?.runner?.id) ? raw.runner.id : null,
    tags: Array.isArray(raw?.tag_list) ? raw.tag_list.filter((t: unknown) => typeof t === 'string').slice(0, 8) : [],
    elapsedSec: state === 'running' ? age : null,
  }
}

export function pipelineOf(raw: any, jobs: any[], now: number): PipelineView {
  const order: string[] = []
  const by = new Map<string, JobView[]>()
  for (const j of [...jobs].sort((a, b) => int(a?.id) - int(b?.id))) {
    const v = jobOf(j, now)
    if (!by.has(v.stage)) { by.set(v.stage, []); order.push(v.stage) }
    by.get(v.stage)!.push(v)
  }
  const stages = order.map(name => ({ name, jobs: by.get(name)! }))
  const all = stages.flatMap(s => s.jobs)
  const s = raw?.status
  const state: PipelineView['state'] = s === 'running' ? 'running' : s === 'pending' || s === 'created' || s === 'waiting_for_resource' || s === 'preparing' ? 'pending'
    : s === 'success' ? 'passed' : s === 'failed' ? 'failed' : s === 'canceled' || s === 'canceling' ? 'canceled' : 'other'
  return { id: int(raw?.id), ref: str(raw?.ref, 100), state, ageSec: secs(raw?.created_at, now), durationSec: Number.isFinite(raw?.duration) ? Math.round(raw.duration) : null, stuck: all.some(j => j.stuck), stages }
}

async function mapLimit<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length)
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => { while (i < xs.length) { const k = i++; out[k] = await f(xs[k]) } }))
  return out
}

export const MAX_PROJECTS = 8
export const MAX_RUNNERS = 40

export async function readOverview(c: GitlabClient, readings: ClusterReading[], opts: { actionsAllowed: boolean; now?: number }): Promise<Overview> {
  const now = opts.now ?? Date.now()
  const [rawRunners, rawProjects] = await Promise.all([
    c.get(`/api/v4/runners/all?per_page=${MAX_RUNNERS}`, 20_000),
    c.get(`/api/v4/projects?membership=true&order_by=last_activity_at&per_page=${MAX_PROJECTS}&simple=true`, 20_000).catch(() => [] as unknown[]),
  ])
  const runnersRaw: any[] = Array.isArray(rawRunners) ? rawRunners : []
  const projectsRaw: any[] = Array.isArray(rawProjects) ? rawProjects : []

  const runners: RunnerView[] = await mapLimit(runnersRaw, 6, async (r): Promise<RunnerView> => {
    const detail = await c.get(`/api/v4/runners/${int(r.id)}`, 15_000).catch(() => r)
    const jobs = await c.get(`/api/v4/runners/${int(r.id)}/jobs?status=running&per_page=100`, 15_000).catch(() => [] as unknown[])
    const managers: any[] = await c.get(`/api/v4/runners/${int(r.id)}/managers`, 10_000).catch(() => [])
    const tags: string[] = (Array.isArray(detail?.tag_list) ? detail.tag_list : []).filter((t: unknown) => typeof t === 'string').slice(0, 12)
    const running = Array.isArray(jobs) ? jobs.length : 0
    const state = runnerState(detail)
    const contact = secs(detail?.contacted_at, now)
    const name = str(detail?.description, 80) || str(detail?.name, 80) || `runner-${int(r.id)}`
    return {
      id: int(r.id), name, state, tags, running, slots: slotsOf(tags, running), runUntagged: detail?.run_untagged === true, jobs: (Array.isArray(jobs) ? jobs : []).slice(0, 20).map(j => runnerJobOf(j, now)), machines: Array.isArray(managers) ? managers.length : 0,
      offlineMin: state === 'offline' && contact !== null ? Math.round(contact / 60) : null,
      pausedNote: state === 'paused' ? 'Paused: running jobs finish, no new ones start' : null,
      where: joinRunner({ name, ip: str(detail?.ip_address, 64) || null, ips: (Array.isArray(managers) ? managers : []).map(m => str(m?.ip_address, 64)).filter(Boolean), tags }, readings),
      remote: remoteOf(tags, readings),
      cpu: null, guest: null,
    }
  })
  // The runner's own CPU: the guest it was matched to, read from the cluster it was matched in (a remote's guest from that remote's reading only).
  for (const r of runners) if (r.where?.vmid != null) {
    const g = readings.find(x => x.id === r.where!.cluster)?.guests.find(g => g.vmid === r.where!.vmid)
    r.cpu = g?.cpu ?? null
    r.guest = g ? { vmid: g.vmid, name: g.name, kind: g.kind ?? 'lxc', cores: g.cores ?? null, memMb: g.memMb ?? null, gpu: g.gpu === true } : null
  }

  const projects: ProjectView[] = []
  const pendingAll: Array<{ id: number; name: string; tags: string[]; ageSec: number; project: string }> = []
  const queued: number[] = []
  let failed24 = 0, jobs24 = 0
  const dayAgo = now - 24 * 3600_000
  await mapLimit(projectsRaw.filter(p => Number.isInteger(p?.id)), 4, async p => {
    const pid = p.id as number
    const pls: any[] = await c.get(`/api/v4/projects/${pid}/pipelines?per_page=4&order_by=id&sort=desc`, 15_000).catch(() => [])
    const pipelines: PipelineView[] = []
    for (const pl of (Array.isArray(pls) ? pls : []).slice(0, 4)) {
      const jobs: any[] = await c.get(`/api/v4/projects/${pid}/pipelines/${int(pl.id)}/jobs?per_page=100`, 15_000).catch(() => [])
      const js = Array.isArray(jobs) ? jobs : []
      pipelines.push(pipelineOf(pl, js, now))
      for (const j of js) {
        const created = Date.parse(j?.created_at)
        if (Number.isFinite(created) && created >= dayAgo) { if (jobStateOf(j.status) !== 'skipped' && jobStateOf(j.status) !== 'manual') jobs24++; if (j.status === 'failed') failed24++ }
        if (jobStateOf(j.status) === 'pending') pendingAll.push({ id: int(j.id), name: str(j.name, 60), tags: (Array.isArray(j.tag_list) ? j.tag_list : []).filter((t: unknown) => typeof t === 'string').slice(0, 12), ageSec: secs(j.created_at, now) ?? 0, project: str(p.path ?? p.name, 80) })
        else if (Number.isFinite(j?.queued_duration) && created >= dayAgo) queued.push(Math.round(j.queued_duration))
      }
    }
    let hasCi: boolean | null = null
    if (typeof p.default_branch === 'string' && p.default_branch) {
      try { await c.get(`/api/v4/projects/${pid}/repository/files/.gitlab-ci.yml?ref=${encodeURIComponent(p.default_branch)}`, 10_000); hasCi = true } catch (e) { hasCi = /HTTP 404/.test(String((e as any)?.message ?? e)) ? false : null }
    }
    projects.push({ id: pid, name: str(p.path ?? p.name, 80), priv: p.visibility !== 'public', hasCi, pipelines })
  })
  projects.sort((a, b) => a.name.localeCompare(b.name))
  // A job's typical time: the latest passed run of the same name in the same project (its duration, from pipelines already read).
  for (const r of runners) for (const j of r.jobs) {
    const done = projects.filter(p => p.id === j.project.id).flatMap(p => p.pipelines.flatMap(pl => pl.stages.flatMap(st => st.jobs)))
      .filter(x => x.name === j.name && x.state === 'passed' && x.durationSec !== null && x.durationSec > 0).sort((a, b) => b.id - a.id)[0]
    j.typicalSec = done?.durationSec ?? null
  }

  const live = runners.filter(r => r.state !== 'offline')
  const covered = (tags: string[]) => !tags.length || live.some(r => r.state === 'online' && tags.every(t => r.tags.includes(t)))
  const waitingForTag = pendingAll.filter(j => !covered(j.tags)).length
  const waits = [...queued, ...pendingAll.map(j => j.ageSec)]

  // Group runners by cluster and node; a runner that matched nothing is listed on its own.
  const clusters: ClusterGroup[] = readings.map(rd => ({ id: rd.id, name: rd.name, remote: rd.remote, readable: rd.readable, nodes: [] }))
  const unplaced: RunnerView[] = []
  for (const r of runners) {
    const g = r.where ? clusters.find(c2 => c2.id === r.where!.cluster) : null
    if (!r.where || !g) { unplaced.push(r); continue }
    const nodeKnown = r.where.node !== null
    const key = r.where.node ?? g.name
    let tile = g.nodes.find(n => n.node === key && n.nodeKnown === nodeKnown)
    if (!tile) {
      const rd = nodeKnown ? readings.find(x => x.id === g.id)!.nodes.find(n => n.node === key) : undefined
      tile = { cluster: g.id, node: key, online: nodeKnown ? rd?.online ?? false : g.readable, cpu: rd?.cpu ?? null, ram: rd?.ram ?? null, cores: rd?.cores ?? null, memMb: rd?.memMb ?? null, runners: [], remote: g.remote, clusterName: g.name, nodeKnown }
      g.nodes.push(tile)
    }
    tile.runners.push(r)
  }
  for (const g of clusters) g.nodes.sort((a, b) => a.node.localeCompare(b.node))
  const tiles = clusters.flatMap(g => g.nodes).filter(n => n.nodeKnown)
  const busiest = tiles.length ? [...tiles].sort((a, b) => (b.cpu ?? -1) - (a.cpu ?? -1))[0] : null

  return {
    queued: pendingAll.slice().sort((a, b) => b.ageSec - a.ageSec).slice(0, 40).map(j => ({ id: j.id, name: j.name, project: j.project, tags: j.tags, ageSec: j.ageSec })),
    hero: {
      running: runners.reduce((n, r) => n + r.running, 0), slots: live.some(r => r.slots === null) ? null : live.reduce((n, r) => n + (r.slots ?? 0), 0), queueByProject: queueByProject(pendingAll), runners: runners.length,
      queue: pendingAll.length, waitingForTag, medianWaitSec: median(waits),
      failures24h: failed24, jobs24h: jobs24, stuck: projects.reduce((n, p) => n + p.pipelines.filter(x => x.stuck).length, 0),
      busiest: busiest ? { node: busiest.node, cpu: busiest.cpu, running: busiest.runners.reduce((n, r) => n + r.running, 0), slots: busiest.runners.some(r => r.slots === null) ? null : busiest.runners.reduce((n, r) => n + (r.slots ?? 0), 0) } : null,
    },
    clusters: clusters.filter(g => g.nodes.length || g.readable === false || !g.remote), unplaced, projects, actionsAllowed: opts.actionsAllowed, readAt: now,
  }
}

// ── A job's drawer: log tail and artifacts ──────────────────────────────────
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
const SECRETS: Array<[RegExp, string]> = [
  [/\b(glpat|glrt|glptt|gldt|glsoat|glft|glcbt|glimt|gloas|glagent)-[A-Za-z0-9_.-]{8,}/g, '[masked]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, '$1 [masked]'],
  [/\b((?:private-token|authorization|x-api-key|api[_-]?key|token|secret|passw(?:or)?d|pwd)\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s"',;]+)/gi, '$1[masked]'],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[masked]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[masked key]'],
  [/\b[A-Za-z0-9+\/_-]{40,}={0,2}\b/g, '[masked]'],
]

/** Job output as safe text: colour codes gone, anything that looks like a secret masked, only the last lines kept. */
export function logTail(raw: string, maxLines = 80, maxChars = 12_000): string {
  let t = raw.replace(ANSI, '').replace(/\r\n?/g, '\n')
  for (const [re, to] of SECRETS) t = t.replace(re, to)
  const lines = t.split('\n').slice(-maxLines).join('\n')
  return lines.length > maxChars ? lines.slice(-maxChars) : lines
}

export interface JobDetail {
  id: number; project: number; name: string; stage: string; state: JobState; ref: string; pipeline: number | null
  durationSec: number | null; runner: string | null; tags: string[]; log: string
  artifacts: Array<{ name: string; image: boolean }>; artifactsExpired: boolean
}

const IMG = /\.(png|jpe?g|webp|gif)$/i
const SAFE_ARTIFACT = /^[A-Za-z0-9._\/ -]{1,200}$/
export const safeArtifactPath = (p: unknown): p is string => typeof p === 'string' && SAFE_ARTIFACT.test(p) && !p.split('/').some(s => s === '..' || s === '')

/** The file names in a ZIP, read from its central directory (the archive is not unpacked). Empty when it is not a ZIP. */
export function zipNames(buf: Buffer): string[] {
  const min = Math.max(0, buf.length - 65_557)
  let e = -1
  for (let i = buf.length - 22; i >= min; i--) if (buf.readUInt32LE(i) === 0x06054b50) { e = i; break }
  if (e < 0) return []
  const total = buf.readUInt16LE(e + 10)
  let p = buf.readUInt32LE(e + 16)
  const out: string[] = []
  for (let n = 0; n < total && n < 5000 && p + 46 <= buf.length && buf.readUInt32LE(p) === 0x02014b50; n++) {
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32)
    if (p + 46 + nl > buf.length) break
    out.push(buf.toString('utf8', p + 46, p + 46 + nl))
    p += 46 + nl + xl + cl
  }
  return out
}

export const MAX_ARCHIVE = 25 * 1024 * 1024

/** A job's log tail and the screenshots among its artifacts (listed from the archive's own directory, never unpacked). */
export async function readJobDetail(c: GitlabClient, project: number, job: number, now = Date.now()): Promise<JobDetail> {
  const raw = await c.get(`/api/v4/projects/${project}/jobs/${job}`, 15_000)
  const trace = await c.text(`/api/v4/projects/${project}/jobs/${job}/trace`, 20_000, 2 * 1024 * 1024).catch(() => '')
  const j = jobOf(raw, now)
  const has = Array.isArray(raw?.artifacts) && raw.artifacts.some((f: any) => f?.file_type === 'archive')
  let names: string[] = []
  if (has) {
    const z = await c.bytes(`/api/v4/projects/${project}/jobs/${job}/artifacts`, 30_000, MAX_ARCHIVE).catch(() => null)
    if (z) names = zipNames(z.body).filter(n => safeArtifactPath(n) && IMG.test(n))
  }
  return {
    id: j.id, project, name: j.name, stage: j.stage, state: j.state, ref: str(raw?.ref, 100), pipeline: Number.isInteger(raw?.pipeline?.id) ? raw.pipeline.id : null,
    durationSec: j.durationSec, runner: j.runner, tags: j.tags, log: logTail(trace),
    artifacts: names.slice(0, 12).map(n => ({ name: n, image: true })),
    artifactsExpired: raw?.artifacts_expire_at ? Date.parse(raw.artifacts_expire_at) < now : false,
  }
}

// ── Actions ──────────────────────────────────────────────────────────────────
export const ACTIONS = ['play-job', 'retry-job', 'cancel-job', 'clear-stuck', 'cancel-pipeline', 'pause-runner', 'resume-runner', 'set-labels', 'setup-ci', 'run-pipeline'] as const
export type GitlabAction = typeof ACTIONS[number]

export class GitlabRefusal extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); this.name = 'GitlabRefusal' }
}

const id = (v: unknown, what: string): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 2 ** 31) throw new GitlabRefusal('bad_request', `Name a valid ${what}.`)
  return v
}
const REF = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}$/
/** A label GitLab accepts as a tag: short, plain characters. */
export const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._:\/+-]{0,59}$/
const VAR_KEY = /^[A-Z][A-Z0-9_]{0,63}$/

export interface ParsedAction { action: GitlabAction; project?: number; job?: number; pipeline?: number; runner?: number; tags?: string[]; ref?: string; variables?: Array<{ key: string; value: string }> }

/** The body, checked field by field: only an action from the list and the ids or branch it needs are passed on. */
export function parseAction(b: unknown): ParsedAction {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new GitlabRefusal('bad_request', 'Send a JSON body.')
  const o = b as Record<string, unknown>
  if (!(ACTIONS as readonly string[]).includes(o.action as string)) throw new GitlabRefusal('bad_request', 'Unknown action.')
  const action = o.action as GitlabAction
  if (action === 'play-job' || action === 'retry-job' || action === 'cancel-job' || action === 'clear-stuck') return { action, project: id(o.project, 'project'), job: id(o.job, 'job') }
  if (action === 'setup-ci') return { action, project: id(o.project, 'project') }
  if (action === 'cancel-pipeline') return { action, project: id(o.project, 'project'), pipeline: id(o.pipeline, 'pipeline') }
  if (action === 'pause-runner' || action === 'resume-runner') return { action, runner: id(o.runner, 'runner') }
  if (action === 'set-labels') {
    const t = o.tags
    if (!Array.isArray(t) || t.length < 1 || t.length > 20 || t.some(x => typeof x !== 'string' || !LABEL.test(x))) throw new GitlabRefusal('bad_request', 'Give one to twenty labels made of letters, digits and dashes.')
    return { action, runner: id(o.runner, 'runner'), tags: [...new Set(t as string[])] }
  }
  const ref = o.ref
  if (typeof ref !== 'string' || !REF.test(ref) || ref.includes('..')) throw new GitlabRefusal('bad_request', 'Pick a branch from the list.')
  const vars = o.variables === undefined ? [] : o.variables
  if (!Array.isArray(vars) || vars.length > 10) throw new GitlabRefusal('bad_request', 'At most ten variables.')
  const variables = vars.map(v => {
    if (!v || typeof v !== 'object' || typeof (v as any).key !== 'string' || !VAR_KEY.test((v as any).key) || typeof (v as any).value !== 'string' || (v as any).value.length > 500) throw new GitlabRefusal('bad_request', 'A variable needs a name in capitals and a short value.')
    return { key: (v as any).key as string, value: (v as any).value as string }
  })
  return { action, project: id(o.project, 'project'), ref, variables }
}

export interface ActionDeps { client: GitlabClient; audit(action: string, details: Record<string, unknown>): Promise<void>; actionsAllowed: boolean }

/** One fix, audited first, read back after. Returns what happened in words. */
export async function runAction(raw: unknown, actor: string, d: ActionDeps): Promise<{ message: string }> {
  const a = parseAction(raw)
  if (!d.actionsAllowed) throw new GitlabRefusal('actions_off', 'Actions are switched off for this plug-in. Turn on "Allow actions" in its settings first.', 403)
  const c = d.client
  const base = { by: actor, project: a.project, job: a.job, pipeline: a.pipeline, runner: a.runner, ref: a.ref }
  const jobPath = a.project && a.job ? `/api/v4/projects/${a.project}/jobs/${a.job}` : ''
  if (a.action === 'play-job') {
    await d.audit('gitlab.play-job', base)
    const n = await c.post(`${jobPath}/play`, null, 20_000)
    if (!Number.isInteger(n?.id)) throw new GitlabRefusal('not_applied', 'GitLab did not start the manual job.', 502)
    return { message: `${str(n.name, 60) || 'The manual job'} was started.` }
  }
  if (a.action === 'retry-job') {
    await d.audit('gitlab.retry-job', base)
    const n = await c.post(`${jobPath}/retry`, null, 20_000)
    if (!Number.isInteger(n?.id)) throw new GitlabRefusal('not_applied', 'GitLab did not start a new attempt.', 502)
    return { message: `A new attempt of ${str(n.name, 60) || 'the job'} is queued.` }
  }
  if (a.action === 'cancel-job' || a.action === 'clear-stuck') {
    await d.audit(`gitlab.${a.action}`, base)
    await c.post(`${jobPath}/cancel`, null, 20_000)
    const after = await c.get(jobPath, 15_000)
    if (!['canceled', 'canceling'].includes(after?.status)) throw new GitlabRefusal('not_applied', `GitLab still shows the job as ${str(after?.status, 20) || 'unknown'}.`, 502)
    return { message: a.action === 'clear-stuck' ? 'The stuck job was cancelled and the queue is unblocked.' : 'The job was cancelled.' }
  }
  if (a.action === 'cancel-pipeline') {
    await d.audit('gitlab.cancel-pipeline', base)
    await c.post(`/api/v4/projects/${a.project}/pipelines/${a.pipeline}/cancel`, null, 20_000)
    return { message: 'The pipeline was cancelled. Finished jobs are kept.' }
  }
  if (a.action === 'pause-runner' || a.action === 'resume-runner') {
    const want = a.action === 'resume-runner'
    await d.audit(`gitlab.${a.action}`, base)
    await c.put(`/api/v4/runners/${a.runner}`, { paused: !want }, 20_000)
    const after = await c.get(`/api/v4/runners/${a.runner}`, 15_000)
    if ((after?.paused === true || after?.active === false) === want) throw new GitlabRefusal('not_applied', `GitLab still shows the runner as ${want ? 'paused' : 'running'}.`, 502)
    return { message: want ? 'The runner takes jobs again.' : 'The runner is paused: running jobs finish, no new ones start.' }
  }
  if (a.action === 'set-labels') {
    await d.audit('gitlab.set-labels', { ...base, tags: a.tags })
    await c.put(`/api/v4/runners/${a.runner}`, { tag_list: a.tags }, 20_000)
    const after = await c.get(`/api/v4/runners/${a.runner}`, 15_000)
    const got: string[] = Array.isArray(after?.tag_list) ? after.tag_list.filter((t: unknown) => typeof t === 'string') : []
    if (got.length !== a.tags!.length || !a.tags!.every(t => got.includes(t))) throw new GitlabRefusal('not_applied', `GitLab shows the labels as ${got.join(', ') || 'none'}, not the ones asked for.`, 502)
    return { message: `The runner's labels are now ${got.join(', ')}.` }
  }
  if (a.action === 'setup-ci') {
    await d.audit('gitlab.setup-ci', { by: actor, project: a.project })
    try {
      const r = await createSetupMr(c, a.project!)
      await d.audit('gitlab.setup-ci.done', { by: actor, project: a.project, mergeRequest: r.iid, branch: r.branch }).catch(() => undefined)
      return { message: `Merge request !${r.iid} is open with the new pipeline: ${r.url}` }
    } catch (e) {
      await d.audit('gitlab.setup-ci.failed', { by: actor, project: a.project, error: logTail(String((e as any)?.message ?? e), 3, 300) }).catch(() => undefined)
      throw e
    }
  }
  // run-pipeline: the branch must exist in GitLab's own list.
  const branch = await c.get(`/api/v4/projects/${a.project}/repository/branches/${encodeURIComponent(a.ref!)}`, 15_000).catch(() => null)
  if (!branch?.name) throw new GitlabRefusal('bad_request', 'That branch does not exist in the project.')
  await d.audit('gitlab.run-pipeline', { ...base, variables: (a.variables ?? []).map(v => v.key) })
  const n = await c.post(`/api/v4/projects/${a.project}/pipeline`, { ref: a.ref, ...(a.variables?.length ? { variables: a.variables.map(v => ({ key: v.key, value: v.value, variable_type: 'env_var' })) } : {}) }, 30_000)
  if (!Number.isInteger(n?.id)) throw new GitlabRefusal('not_applied', 'GitLab did not start a pipeline.', 502)
  return { message: `Pipeline #${n.id} started on ${a.ref}.` }
}
