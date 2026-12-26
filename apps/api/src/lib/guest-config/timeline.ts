// =============================================================================
//  HyperProx — a guest's real timeline (the History tab)
//
//  Merges four sources into one newest-first list of plain-English events:
//  Proxmox tasks (every node), HA decisions derived from those tasks, HyperProx's
//  own audit rows, and the config diffs HyperProx made (kept with their revert).
//  Pure functions: the route fetches, this file turns rows into events.
// =============================================================================

import { taskOk } from '../pve-task'

export type TimelineCategory = 'power' | 'moves' | 'backups' | 'config' | 'hyperprox'
export const TIMELINE_CATEGORIES: TimelineCategory[] = ['power', 'moves', 'backups', 'config', 'hyperprox']

export interface TimelineEvent {
  id: string
  /** ISO time the event started. */
  at: string
  category: TimelineCategory
  source: 'task' | 'audit' | 'config'
  words: string
  /** Who did it: a user, an API token, or "HyperProx". Null when Proxmox did not say. */
  actor: string | null
  node: string | null
  outcome: 'ok' | 'failed' | 'running' | null
  /** The failure text, when it failed. */
  problem?: string
  /** A Proxmox task id: the UI reads its log on demand. */
  upid?: string
  /** Set when HA chose the node. */
  ha?: 'rebalance' | 'recovery'
  from?: string
  size?: string
  /** A config diff, with the id that revert works on. */
  config?: { id: string; kind: string; tag: string | null; changes: Array<{ key: string; words: string }>; problems: string[] }
}

export interface PveTask { upid: string; node: string; type: string; id?: string; user?: string; starttime: number; endtime?: number; status?: string; pid?: number }

interface TaskKind { words: string; category: TimelineCategory; start?: boolean; leave?: boolean }

const KINDS: Record<string, TaskKind> = {
  start: { words: 'Started', category: 'power', start: true },
  stop: { words: 'Stopped (forced)', category: 'power', leave: true },
  shutdown: { words: 'Shut down', category: 'power', leave: true },
  reboot: { words: 'Rebooted', category: 'power' },
  reset: { words: 'Reset', category: 'power' },
  suspend: { words: 'Suspended', category: 'power' },
  resume: { words: 'Resumed', category: 'power' },
  migrate: { words: 'Migrated', category: 'moves', leave: true },
  dump: { words: 'Backed up', category: 'backups' },
  snapshot: { words: 'Snapshot taken', category: 'backups' },
  delsnapshot: { words: 'Snapshot deleted', category: 'backups' },
  rollback: { words: 'Rolled back to a snapshot', category: 'backups' },
  restore: { words: 'Restored from a backup', category: 'backups' },
  resize: { words: 'Disk resized', category: 'config' },
  move_volume: { words: 'Disk moved to other storage', category: 'config' },
  create: { words: 'Created', category: 'config' },
  destroy: { words: 'Destroyed', category: 'config' },
  clone: { words: 'Cloned', category: 'config' },
  template: { words: 'Converted to a template', category: 'config' },
  config: { words: 'Config changed', category: 'config' },
  unlock: { words: 'Lock cleared', category: 'config' },
}
const FAILED: Record<string, string> = { Started: 'Start failed', 'Stopped (forced)': 'Stop failed', 'Shut down': 'Shutdown failed', Rebooted: 'Reboot failed', Migrated: 'Migration failed', 'Snapshot taken': 'Snapshot failed', 'Restored from a backup': 'Restore failed' }
/** Console and similar sessions are noise in a history. */
const SKIP = /^(vncproxy|vncshell|spiceproxy|termproxy|vncwebsocket|qmgetmsg|imgcopy|download|aptupdate)$/

function kindOf(type: string): TaskKind | null {
  if (type === 'vzdump') return KINDS.dump
  if (SKIP.test(type)) return null
  const m = /^(?:qm|vz|pct)(.+)$/.exec(type)
  const key = m ? m[1] : type
  if (key === 'migrate' || key === 'hamigrate') return KINDS.migrate
  return KINDS[key] ?? { words: `Proxmox task: ${type}`, category: 'config' }
}

/** "root@pam" -> "root"; a token "ci@pve!deploy" -> "ci (token deploy)". */
export function whoWords(user: string | undefined): string | null {
  if (!user) return null
  const [u, token] = user.split('!')
  const name = u.replace(/@pam$/, '')
  return token ? `${name} (token ${token})` : name
}

const isoOf = (sec: number) => new Date(sec * 1000).toISOString()
const failedText = (t: PveTask): string | undefined => {
  const s = (t.status ?? '').trim()
  return s && !taskOk(s) ? s : undefined
}

export interface TimelineInputs {
  tasks: PveTask[]
  /** True when the guest is an HA resource. */
  haManaged: boolean
  /** vzdump sizes by upid, read from a few recent logs. */
  sizes?: Record<string, string>
}

/** Orderly leave of a node within this long before a start on another node is a move; none at all is a recovery. */
const ORDERLY_WINDOW = 30 * 60

/** Proxmox tasks -> events, with HA decisions read from node changes between starts. */
export function taskEvents(inp: TimelineInputs): TimelineEvent[] {
  const seen = new Set<string>()
  const tasks = inp.tasks.filter(t => t?.upid && !seen.has(t.upid) && (seen.add(t.upid), true)).sort((a, b) => a.starttime - b.starttime)
  const out: TimelineEvent[] = []
  let prevNode: string | null = null
  for (const t of tasks) {
    const k = kindOf(t.type)
    if (!k) continue
    const running = t.endtime === undefined || t.endtime === null
    const failed = running ? undefined : failedText(t)   // a running one has the status RUNNING
    const ev: TimelineEvent = {
      id: `task:${t.upid}`, at: isoOf(t.starttime), category: k.category, source: 'task', words: k.words,
      actor: whoWords(t.user), node: t.node, outcome: running ? 'running' : failed ? 'failed' : 'ok', upid: t.upid,
    }
    if (failed) ev.problem = failed
    if (t.type === 'vzdump') {
      ev.words = failed ? 'Backup failed' : running ? 'Backup running' : 'Backed up'
      if (inp.sizes?.[t.upid]) { ev.size = inp.sizes[t.upid]; ev.words += ` (${ev.size})` }
    } else if (failed) ev.words = FAILED[k.words] ?? `${k.words} (failed)`
    if (k.start && !failed && !running) {
      if (prevNode && prevNode !== t.node) {
        ev.category = 'moves'; ev.from = prevNode
        if (inp.haManaged) {
          const orderly = out.some(e => e.source === 'task' && e.node === prevNode && e.category !== 'backups'
            && /^(Stopped|Shut down|Migrated)/.test(e.words) && e.outcome !== 'failed'
            && t.starttime - Date.parse(e.at) / 1000 <= ORDERLY_WINDOW)
          ev.ha = orderly ? 'rebalance' : 'recovery'
          ev.words = orderly ? `Started on ${t.node}, chosen by HA rebalance (was on ${prevNode})` : `Recovered by HA and started on ${t.node} (was on ${prevNode})`
        } else ev.words = `Started on ${t.node} (was on ${prevNode})`
      } else ev.words = `Started on ${t.node}`
    } else if (k.leave && !failed && t.type.endsWith('migrate')) {
      ev.words = inp.haManaged ? `Moved off ${t.node} by HA` : `Migrated off ${t.node}`
      if (inp.haManaged) ev.ha = 'rebalance'
    } else if (!failed && !running && k.category === 'power') ev.words = `${k.words} on ${t.node}`
    if (!failed && !running && k.start) prevNode = t.node
    else if (!failed && !running && !prevNode && t.node) prevNode = t.node
    out.push(ev)
  }
  return out
}

// ── HyperProx audit rows ──────────────────────────────────────────────────────

export interface AuditLike { id: string; action: string; resource: string; details: unknown; createdAt: Date | string }

/** Audit rows that are already shown elsewhere in the timeline, or are internal bookkeeping. */
const AUDIT_SKIP = /^(guest_config\.apply|guest_config\.preview|node_login\.use|guest_config\.clean_temp)$/
const AUDIT_WORDS: Record<string, string> = {
  'guest_config.reveal': 'A secret value was revealed',
  'updates.job.confirm': 'Update run approved',
  'updates.node.reboot': 'Node rebooted by an update run',
}
const humanize = (action: string) => {
  const w = action.replace(/[._-]+/g, ' ').trim()
  return w.charAt(0).toUpperCase() + w.slice(1)
}

export function auditEvents(rows: AuditLike[], clusterId: string | null): TimelineEvent[] {
  const out: TimelineEvent[] = []
  for (const r of rows) {
    if (AUDIT_SKIP.test(r.action)) continue
    const d = (r.details && typeof r.details === 'object' ? r.details : {}) as Record<string, unknown>
    const c = typeof d.cluster === 'string' ? d.cluster : null
    if (c !== clusterId) continue
    const failed = /\.failed$|\.fail$/.test(r.action) || d.ok === false || d.outcome === 'failed'
    const by = typeof d.token === 'string' && d.token ? `token ${d.token}` : typeof d.by === 'string' ? d.by : typeof d.email === 'string' ? d.email : typeof d.actor === 'string' ? d.actor : null
    const what = AUDIT_WORDS[r.action] ?? humanize(r.action)
    out.push({
      id: `audit:${r.id}`, at: new Date(r.createdAt).toISOString(), category: 'hyperprox', source: 'audit',
      words: failed ? `${what} (failed)` : what, actor: by ?? 'HyperProx', node: typeof d.node === 'string' ? d.node : null,
      outcome: failed ? 'failed' : null,
    })
  }
  return out
}

export interface ConfigRowLike { id: string; kind: string; tag: string | null; actor: string; outcome: 'ok' | 'failed'; createdAt: string | Date; node?: string; changes: Array<{ key: string; words: string }>; problems: string[] }

export function configEvents(rows: ConfigRowLike[]): TimelineEvent[] {
  return rows.map(r => ({
    id: `config:${r.id}`, at: new Date(r.createdAt).toISOString(), category: 'config' as const, source: 'config' as const,
    words: r.tag ? `Config changed: ${r.tag}` : r.kind === 'revert' ? 'Config reverted' : 'Config changed',
    actor: r.actor, node: r.node ?? null, outcome: r.outcome,
    config: { id: r.id, kind: r.kind, tag: r.tag, changes: r.changes, problems: r.problems },
  }))
}

// ── merge, filter, page ───────────────────────────────────────────────────────

/** Newest first; an audit row that repeats a config diff (same time, same guest) is not shown twice. */
export function mergeTimeline(...lists: TimelineEvent[][]): TimelineEvent[] {
  const seen = new Set<string>()
  return lists.flat().filter(e => !seen.has(e.id) && (seen.add(e.id), true))
    .sort((a, b) => b.at < a.at ? -1 : b.at > a.at ? 1 : a.id < b.id ? -1 : 1)
}

export function filterTimeline(events: TimelineEvent[], category: TimelineCategory | 'all'): TimelineEvent[] {
  return category === 'all' ? events : events.filter(e => e.category === category)
}

export interface TimelinePage { events: TimelineEvent[]; counts: Record<TimelineCategory | 'all', number>; nextBefore: string | null }

/** One page of `limit` events strictly older than `before` (ISO). `counts` cover the whole timeline. */
export function pageTimeline(all: TimelineEvent[], o: { before?: string | null; limit?: number } = {}): TimelinePage {
  const limit = Math.min(Math.max(Math.trunc(o.limit ?? 60) || 60, 1), 200)
  const counts = { all: all.length, power: 0, moves: 0, backups: 0, config: 0, hyperprox: 0 } as TimelinePage['counts']
  for (const e of all) counts[e.category]++
  const older = o.before ? all.filter(e => e.at < o.before!) : all
  const events = older.slice(0, limit)
  return { events, counts, nextBefore: older.length > limit ? events[events.length - 1].at : null }
}

/** "Transferred 1.5 GiB" / "archive file size: 1.55GB" out of a vzdump log's lines. */
export function backupSizeOf(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /archive file size:\s*([\d.]+\s*\w+)/i.exec(lines[i]) ?? /transferred\s+([\d.]+\s*[KMGTP]i?B)/i.exec(lines[i])
    if (m) return m[1].replace(/\s+/, ' ')
  }
  return null
}
