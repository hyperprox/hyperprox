// Pure helpers for the GitLab & Runners page: words, tones and the one rule for when a fix button may work.

export type JobState = 'running' | 'passed' | 'failed' | 'pending' | 'skipped' | 'canceled' | 'manual'
export interface Job { id: number; name: string; stage: string; state: JobState; stuck: boolean; durationSec: number | null; runner: string | null; runnerId: number | null; tags: string[] }
export interface Pipeline { id: number; ref: string; state: 'running' | 'pending' | 'passed' | 'failed' | 'canceled' | 'other'; ageSec: number | null; durationSec: number | null; stuck: boolean; stages: Array<{ name: string; jobs: Job[] }> }
export interface Project { id: number; name: string; priv: boolean; pipelines: Pipeline[] }
export interface Runner { id: number; name: string; state: 'online' | 'paused' | 'offline'; tags: string[]; running: number; slots: number; machines: number; offlineMin: number | null; pausedNote: string | null; where: { cluster: string; node: string; vmid: number | null } | null }
export interface NodeTile { cluster: string; node: string; online: boolean; cpu: number | null; ram: number | null; runners: Runner[] }
export interface Group { id: string; name: string; remote: boolean; readable: boolean; nodes: NodeTile[] }
export interface Hero { running: number; slots: number; runners: number; queue: number; waitingForTag: number; medianWaitSec: number | null; failures24h: number; jobs24h: number; stuck: number; busiest: { node: string; cpu: number | null; running: number; slots: number } | null }
export interface Overview { hero: Hero; clusters: Group[]; unplaced: Runner[]; projects: Project[]; actionsAllowed: boolean; readAt: number }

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

export const chipClass = (s: JobState, stuck: boolean): 'ok' | 'run' | 'pen' | 'fail' | 'skip' =>
  s === 'passed' ? 'ok' : s === 'running' ? 'run' : s === 'pending' || stuck ? 'pen' : s === 'failed' ? 'fail' : 'skip'

/** The fix a pipeline offers, if any: failed job retry, stuck clear, running cancel. */
export function pipelineFix(p: Pipeline): { kind: 'retry-job' | 'clear-stuck' | 'cancel-pipeline' | 'run'; job?: Job } {
  const stuck = p.stages.flatMap(s => s.jobs).find(j => j.stuck)
  if (stuck) return { kind: 'clear-stuck', job: stuck }
  if (p.state === 'running' || p.state === 'pending') return { kind: 'cancel-pipeline' }
  const failed = p.stages.flatMap(s => s.jobs).find(j => j.state === 'failed')
  if (failed) return { kind: 'retry-job', job: failed }
  return { kind: 'run' }
}

export const slotsArray = (r: Runner): boolean[] => Array.from({ length: Math.max(r.slots, 1) }, (_, i) => i < r.running)
