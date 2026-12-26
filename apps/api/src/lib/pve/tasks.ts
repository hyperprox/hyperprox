// =============================================================================
//  HyperProx — Proxmox task rows, and "is a backup running"
//
//  Three features ask whether a backup is running and each keeps its own policy for an answer it could not read
//  (Updates: counts as running; Load balancing: unknown; Nextcloud: unknown, and a backup that has not named
//  its guest blocks every guest). This file reads the rows; the policy stays with each caller.
//
//  Updates asks for more than backups: a node that goes down cuts off whatever Proxmox does on it or with it.
// =============================================================================

import type { ProxmoxClient } from '../proxmox-client'

/** True for a task that has not finished: no endtime, and no status (/cluster/tasks) or `RUNNING` (/nodes/<node>/tasks). */
export const taskRunning = (t: any): boolean => !t?.endtime && (!t?.status || /^running$/i.test(String(t.status)))

/** The guest a task names in its `id`, or null (a node-wide job has none). */
export function taskVmid(id: unknown): number | null {
  return /^\d{1,9}$/.test(String(id ?? '')) ? Number(id) : null
}

export interface RunningBackup {
  node: string
  /** The task's id as Proxmox sent it: '' when the job has not named its guest yet. */
  id: string
  vmid: number | null
}

/** The running vzdump tasks in a task list. */
export function backupRowsOf(tasks: unknown): RunningBackup[] {
  return (Array.isArray(tasks) ? tasks : [])
    .filter((t: any) => t?.type === 'vzdump' && taskRunning(t))
    .map((t: any) => ({ node: String(t.node), id: String(t.id ?? ''), vmid: taskVmid(t.id) }))
}

/** The cluster's running backups. `read` is false when the task list could not be read (rows is then empty). */
export async function runningBackups(pve: Pick<ProxmoxClient, 'fetchStrict'>): Promise<{ read: boolean; rows: RunningBackup[] }> {
  try {
    const tasks = await pve.fetchStrict<any[]>('/cluster/tasks')
    if (tasks !== undefined && tasks !== null && !Array.isArray(tasks)) return { read: false, rows: [] }
    return { read: true, rows: backupRowsOf(tasks) }
  } catch { return { read: false, rows: [] } }
}

/** Open consoles: the only tasks a restart may cut off. Everything else counts, a type nobody here has heard of too. */
export const HARMLESS_TASKS = ['vncproxy', 'vncshell', 'spiceproxy', 'spiceshell']

/** What a person calls a task, by the type names in Proxmox's source (its fork_worker calls). */
export const TASK_WORDS: Record<string, string> = {
  vzdump: 'a backup', vzrestore: 'a restore', qmrestore: 'a restore', 'restore-over': 'a restore by HyperProx', vzcreate: 'the creation of a guest', qmcreate: 'the creation of a guest',
  vzclone: 'a clone', qmclone: 'a clone', vzmigrate: 'a move to another node', qmigrate: 'a move to another node', hamigrate: 'a move to another node',
  vzmtunnel: 'a move from another cluster', qmtunnel: 'a move from another cluster', move_volume: 'a disk move', qmmove: 'a disk move', resize: 'a disk resize',
  imgcopy: 'a disk copy', download: 'a download', ociregistrypull: 'a download', 'pbs-download': 'a download',
}

/** `since` in ms. */
export interface RunningTask { node: string; type: string; vmid: number | null; since: number }

function howLong(ms: number): string {
  const m = Math.floor(ms / 60_000)
  if (!(m >= 1)) return ''
  const [n, unit] = m < 120 ? [m, 'minute'] : m < 2880 ? [Math.floor(m / 60), 'hour'] : [Math.floor(m / 1440), 'day']
  return `, for ${n} ${unit}${n === 1 ? '' : 's'}${unit === 'day' ? ': it may hang' : ''}`
}

/** "a restore is running (on pve2, guest 105, for 3 hours)". The own node's restart script says the same (updates/handoff.ts). */
export function taskInWords(t: RunningTask, now: number): string {
  return `${TASK_WORDS[t.type] ?? `a Proxmox task (${t.type})`} is running (on ${t.node}${t.vmid === null ? '' : `, guest ${t.vmid}`}${howLong(now - t.since)})`
}

const IN_WORDS = new RegExp(`(${[...new Set(Object.values(TASK_WORDS))].join('|')}|a Proxmox task \\([\\w-]{1,40}\\)) (?:is|was) running \\((on [A-Za-z0-9-]{1,63}(?:, guest \\d{1,9})?(?:, for \\d+ [a-z]+(?:: it may hang)?)?)`)
/** The running task a longer reason names, and nothing else of that reason; null when it names none. */
export function taskNamedIn(reason: string): string | null {
  const m = IN_WORDS.exec(reason)
  return m ? `${m[1]} was running (${m[2]})` : null
}
