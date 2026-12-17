// =============================================================================
//  HyperProx — Monitoring history (Settings → Monitoring history)
//
//  How long Prometheus keeps its data and how much disk it may use. The two limits live in .env
//  (PROMETHEUS_RETENTION, PROMETHEUS_RETENTION_SIZE), which docker-compose.yml turns into Prometheus'
//  --storage.tsdb.retention.* flags. Applying a change writes .env and recreates the Prometheus container;
//  Prometheus deletes the blocks that are now too old itself. HyperProx never deletes TSDB files.
//  The figures come from Prometheus' own TSDB metrics.
// =============================================================================

import * as fs from 'fs'
import * as path from 'path'
import axios from 'axios'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { envGet, envSet } from './setup-checklist'
import { resolvePrometheusUrl } from './service-health'

const run = promisify(execFile)

export const RETENTION_DAYS = [14, 30, 90, 180] as const
export const DEFAULT_DAYS = 90
export const DEFAULT_MAX_GB = 40
export const MIN_MAX_GB = 5
export const MAX_MAX_GB = 2000

export interface HistoryLimits { days: number; maxGb: number }

export interface HistoryStats {
  reachable: boolean
  /** Disk the stored history uses: blocks plus the write-ahead log. */
  usedBytes: number | null
  /** Seconds since the oldest sample, or null while Prometheus has none. */
  historySeconds: number | null
  /** Estimated growth per day, from used bytes over the history so far; null under a day of data. */
  growthBytesPerDay: number | null
  headSeries: number | null
}

export interface PurgeNote { at: string; days: number; usedBytesBefore: number }

export interface HistoryView {
  limits: HistoryLimits
  defaults: HistoryLimits
  options: readonly number[]
  maxGbRange: { min: number; max: number }
  stats: HistoryStats
  /** The last purge, with the disk freed so far (usedBytesBefore less usedBytes now); null before the first. */
  lastPurge: (PurgeNote & { freedBytes: number | null }) | null
}

export interface HistoryDeps {
  envFile: string
  stateFile: string
  now(): number
  query(expr: string): Promise<number | null>
  compose(args: string[]): Promise<void>
}

/** Whole days from the list, and a whole number of gigabytes in range; anything else is null. */
export function parseLimits(body: unknown): HistoryLimits | null {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const days = Number(b.days), maxGb = Number(b.maxGb)
  if (!(RETENTION_DAYS as readonly number[]).includes(days)) return null
  if (!Number.isInteger(maxGb) || maxGb < MIN_MAX_GB || maxGb > MAX_MAX_GB) return null
  return { days, maxGb }
}

export function readLimits(envFile: string): HistoryLimits {
  const d = /^(\d+)d$/.exec(envGet(envFile, 'PROMETHEUS_RETENTION') ?? '')
  const g = /^(\d+)GB$/.exec(envGet(envFile, 'PROMETHEUS_RETENTION_SIZE') ?? '')
  return { days: d ? Number(d[1]) : DEFAULT_DAYS, maxGb: g ? Number(g[1]) : DEFAULT_MAX_GB }
}

function readNote(file: string): PurgeNote | null {
  try {
    const n = JSON.parse(fs.readFileSync(file, 'utf8'))
    return typeof n?.at === 'string' && Number.isFinite(n.days) && Number.isFinite(n.usedBytesBefore) ? n : null
  } catch { return null }
}

export async function readStats(deps: Pick<HistoryDeps, 'query' | 'now'>): Promise<HistoryStats> {
  const [blocks, wal, lowestMs, head] = await Promise.all([
    deps.query('prometheus_tsdb_storage_blocks_bytes'),
    deps.query('prometheus_tsdb_wal_storage_size_bytes'),
    deps.query('prometheus_tsdb_lowest_timestamp'),
    deps.query('prometheus_tsdb_head_series'),
  ])
  if (blocks === null && lowestMs === null) return { reachable: false, usedBytes: null, historySeconds: null, growthBytesPerDay: null, headSeries: null }
  const usedBytes = blocks === null ? null : blocks + (wal ?? 0)
  // prometheus_tsdb_lowest_timestamp is 9223372036854775 (int64 max) while the database holds no samples.
  const historySeconds = lowestMs !== null && lowestMs > 0 && lowestMs < 4e12 ? Math.max(0, (deps.now() - lowestMs) / 1000) : null
  const growthBytesPerDay = usedBytes !== null && historySeconds !== null && historySeconds >= 86_400 ? Math.round(usedBytes / (historySeconds / 86_400)) : null
  return { reachable: true, usedBytes, historySeconds, growthBytesPerDay, headSeries: head }
}

export async function view(deps: HistoryDeps): Promise<HistoryView> {
  const stats = await readStats(deps)
  const note = readNote(deps.stateFile)
  return {
    limits: readLimits(deps.envFile),
    defaults: { days: DEFAULT_DAYS, maxGb: DEFAULT_MAX_GB },
    options: RETENTION_DAYS,
    maxGbRange: { min: MIN_MAX_GB, max: MAX_MAX_GB },
    stats,
    lastPurge: note ? { ...note, freedBytes: stats.usedBytes === null ? null : Math.max(0, note.usedBytesBefore - stats.usedBytes) } : null,
  }
}

/**
 * Write the two limits and recreate Prometheus so it starts with the new flags. Prometheus removes the blocks
 * outside the new window itself. With `purge`, the disk in use right before is kept so the page can report the
 * disk freed once Prometheus has made its retention pass.
 */
export async function apply(deps: HistoryDeps, limits: HistoryLimits, opts: { purge?: boolean } = {}): Promise<HistoryView> {
  if (opts.purge) {
    const before = (await readStats(deps)).usedBytes
    if (before !== null) {
      const note: PurgeNote = { at: new Date(deps.now()).toISOString(), days: limits.days, usedBytesBefore: before }
      fs.mkdirSync(path.dirname(deps.stateFile), { recursive: true })
      fs.writeFileSync(deps.stateFile, JSON.stringify(note))
    }
  }
  envSet(deps.envFile, 'PROMETHEUS_RETENTION', `${limits.days}d`)
  envSet(deps.envFile, 'PROMETHEUS_RETENTION_SIZE', `${limits.maxGb}GB`)
  await deps.compose(['up', '-d', '--no-deps', 'prometheus'])
  return view(deps)
}

export function productionHistoryDeps(): HistoryDeps {
  const dir = process.env.HYPERPROX_DIR || '/opt/hyperprox'
  const data = process.env.HYPERPROX_DATA_DIR || path.join(dir, 'data')
  return {
    envFile: process.env.ENV_FILE_PATH || path.join(dir, '.env'),
    stateFile: path.join(data, 'monitoring-history.json'),
    now: () => Date.now(),
    async query(expr) {
      try {
        const base = await resolvePrometheusUrl()
        const { data: d } = await axios.get(`${base}/api/v1/query`, { params: { query: expr }, timeout: 5000 })
        const v = Number(d?.data?.result?.[0]?.value?.[1])
        return d?.status === 'success' && Number.isFinite(v) ? v : null
      } catch { return null }
    },
    async compose(args) { await run('docker', ['compose', ...args], { cwd: dir, timeout: 5 * 60_000 }) },
  }
}
