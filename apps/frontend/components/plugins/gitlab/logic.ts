// Pure helpers for the GitLab & Runners page: words, tones and the one rule for when a fix button may work.

export type JobState = 'running' | 'passed' | 'failed' | 'pending' | 'skipped' | 'canceled' | 'manual'
export interface Job { id: number; name: string; stage: string; state: JobState; stuck: boolean; durationSec: number | null; runner: string | null; runnerId: number | null; tags: string[]; elapsedSec: number | null }
export interface Pipeline { id: number; ref: string; state: 'running' | 'pending' | 'passed' | 'failed' | 'canceled' | 'other'; ageSec: number | null; durationSec: number | null; stuck: boolean; stages: Array<{ name: string; jobs: Job[] }> }
export interface Project { id: number; name: string; priv: boolean; hasCi?: boolean | null; pipelines: Pipeline[] }
export interface CiProposal { stack: string; stackName: string; defaultBranch: string; plain: string[]; yaml: string }
export interface GuestFacts { vmid: number; name: string; kind: 'lxc' | 'qemu'; cores: number | null; memMb: number | null; gpu: boolean }
export interface RunnerJob { id: number; name: string; project: { id: number; name: string }; pipeline: number | null; ref: string; elapsedSec: number | null; typicalSec: number | null }
export interface QueuedJob { id: number; name: string; project: string; tags: string[]; ageSec: number }
export interface Runner { id: number; name: string; state: 'online' | 'paused' | 'offline'; tags: string[]; running: number; slots: number | null; runUntagged?: boolean; jobs: RunnerJob[]; machines: number; offlineMin: number | null; pausedNote: string | null; where: { cluster: string; node: string | null; vmid: number | null } | null; remote: { id: string; name: string } | null; cpu?: number | null; guest?: GuestFacts | null }
export interface NodeTile { cluster: string; node: string; online: boolean; cpu: number | null; ram: number | null; cores?: number | null; memMb?: number | null; runners: Runner[]; remote: boolean; clusterName: string; nodeKnown: boolean }
export interface Group { id: string; name: string; remote: boolean; readable: boolean; nodes: NodeTile[] }
export interface Hero { running: number; slots: number | null; queueByProject: Array<{ project: string; count: number }>; runners: number; queue: number; waitingForTag: number; medianWaitSec: number | null; failures24h: number; jobs24h: number; stuck: number; busiest: { node: string; cpu: number | null; running: number; slots: number | null } | null }
export interface Overview { hero: Hero; queued?: QueuedJob[]; clusters: Group[]; unplaced: Runner[]; projects: Project[]; actionsAllowed: boolean; readAt: number }

export function duration(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return '--'
  if (sec < 60) return `${Math.round(sec)} s`
  const m = Math.floor(sec / 60)
  if (m < 60) return `${m}m ${String(Math.round(sec % 60)).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}
export const pct = (v: number | null): string => (v === null ? '--' : `${Math.round(v * 100)}%`)
export const hot = (v: number | null): boolean => v !== null && v >= 0.75

export function runnerWord(r: Runner): string {
  if (r.state === 'paused') return 'Paused'
  if (r.state === 'offline') return r.offlineMin !== null ? `Offline, no contact for ${r.offlineMin} min` : 'Offline'
  return 'Online'
}

/** The one rule for a fix button: it needs the setting on, and says why when it cannot work. */
export function fixState(actionsAllowed: boolean, canAct: boolean): { enabled: boolean; why: string | null } {
  if (!canAct) return { enabled: false, why: 'This needs the operator role.' }
  if (!actionsAllowed) return { enabled: false, why: 'Actions are off. Turn on "Allow actions" in the plug-in settings.' }
  return { enabled: true, why: null }
}

export const chipClass = (s: JobState, stuck: boolean): 'ok' | 'run' | 'pen' | 'fail' | 'skip' | 'man' =>
  s === 'manual' ? 'man' : s === 'passed' ? 'ok' : s === 'running' ? 'run' : s === 'pending' || stuck ? 'pen' : s === 'failed' ? 'fail' : 'skip'

/** The fix a pipeline offers, if any: failed job retry, stuck clear, running cancel. */
export function pipelineFix(p: Pipeline): { kind: 'retry-job' | 'clear-stuck' | 'cancel-pipeline' | 'run'; job?: Job } {
  const stuck = p.stages.flatMap(s => s.jobs).find(j => j.stuck)
  if (stuck) return { kind: 'clear-stuck', job: stuck }
  if (p.state === 'running' || p.state === 'pending') return { kind: 'cancel-pipeline' }
  const failed = p.stages.flatMap(s => s.jobs).find(j => j.state === 'failed')
  if (failed) return { kind: 'retry-job', job: failed }
  return { kind: 'run' }
}

/** "N/M busy" when the limit is known (from the runner's slots-N tag), else just "N busy": the limit is never guessed. */
export const busyWord = (r: Runner): string => (r.slots === null ? `${r.running} busy` : `${r.running}/${r.slots} busy`)

/** Rows for a runner card: one per busy slot, then ghost "idle" rows up to the known limit. */
export function slotRows(r: Runner): Array<{ job: RunnerJob | null }> {
  const rows: Array<{ job: RunnerJob | null }> = r.jobs.slice(0, Math.max(r.running, r.jobs.length)).map(job => ({ job }))
  for (let i = rows.length; i < (r.slots ?? 0); i++) rows.push({ job: null })
  return rows
}

/** Elapsed seconds now: the server's reading plus the time since the page received it. Never negative. */
export const liveElapsed = (base: number | null, readAt: number, now: number): number | null => (base === null ? null : Math.max(0, base + Math.round((now - readAt) / 1000)))

/** Short name for the runner a job is on: the node it sits on when known, else its own name. */
export function runnerLabel(o: Pick<Overview, 'clusters' | 'unplaced'>, id: number | null, name: string | null): string | null {
  if (id === null && !name) return null
  for (const n of o.clusters.flatMap(g => g.nodes)) if (n.runners.some(r => r.id === id)) return n.remote ? `${n.clusterName}${n.nodeKnown ? ` · ${n.node}` : ''}` : n.node
  return name
}

/** A runner's tags as a person reads them: the raw `remote-<id>` tag becomes "on <remote's name>". */
export function tagWords(r: Pick<Runner, 'tags' | 'remote'>): string[] {
  return r.tags.map(t => (/^remote-/i.test(t) ? `on ${r.remote?.name ?? 'a remote cluster'}` : t))
}

/** What a card calls itself and what sits under the name: a remote card is the remote's own name, with its node and guest when known. */
export function cardWords(n: NodeTile): { title: string; sub: string | null } {
  if (!n.remote) return { title: n.node, sub: null }
  const g = n.runners.find(r => r.where?.vmid != null)?.where?.vmid
  return { title: n.clusterName, sub: n.nodeKnown ? `node ${n.node}${g != null ? ` · guest ${g}` : ''}` : 'node not known' }
}

/** The job-to-runner mapping the page draws: which runner holds each busy job, by job id. */
export function jobRunnerMap(o: Pick<Overview, 'clusters' | 'unplaced'>): Map<number, Runner> {
  const m = new Map<number, Runner>()
  for (const r of [...o.clusters.flatMap(g => g.nodes.flatMap(n => n.runners)), ...o.unplaced]) for (const j of r.jobs) m.set(j.id, r)
  return m
}

/** Progress of a running job against how long it last took: elapsed / typical, held under 95%. Null (no history) means show an indeterminate pulse, never a made-up fill. */
export function jobProgress(elapsed: number | null, typical: number | null): { pct: number; left: string } | null {
  if (elapsed === null || typical === null || typical <= 0) return null
  const pct = Math.min(95, Math.round((elapsed / typical) * 100))
  const left = typical - elapsed
  return { pct, left: left > 0 ? `~${duration(Math.max(left, 1)).replace(/ (\d+)s$/, '')} left` : 'longer than usual' }
}

/** The "Set up CI" button is offered only when GitLab said, for certain, that the default branch has no .gitlab-ci.yml. */
export const needsCi = (p: Pick<Project, 'hasCi'>): boolean => p.hasCi === false
