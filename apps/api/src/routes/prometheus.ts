// =============================================================================
//  HyperProx — Prometheus Query Proxy
//  Proxies requests to Prometheus so the frontend doesn't need direct access
// =============================================================================

import { FastifyInstance } from 'fastify'
import axios from 'axios'

import { clusterPower }  from '../lib/power'
import { prometheusBase } from '../lib/service-health'
import { sendFailure } from '../lib/failure'
import { livePve, pveFromEnv } from '../lib/pve-env'
import { cpuBusyExpr } from '../lib/cpu-busy'
import { withCephMon } from '../lib/ceph'
import { reconcileNodeAlerts, readNodeLists, nodeDownClusters, HOME_CLUSTER } from '../lib/node-scrape'
import { runInCluster } from '../lib/clusters/context'

// Prometheus listens on 127.0.0.1 only; this used to be HOST_IP, which it no longer answers on.
const PROMETHEUS = prometheusBase()

/**
 * The node an alert is about, or '' for one about the whole cluster (scope="cluster", Ceph health): a cluster-wide
 * alert carried the instance of whichever node's exporter reported it, and was shown as that node's.
 */
export function alertNode(labels: Record<string, string> | undefined): string {
  if (!labels || labels.scope === 'cluster' || /^CephHealth/.test(labels.alertname ?? '')) return ''
  return labels.node || labels.instance || ''
}

/**
 * Ceph's own alert names a pool by number ("CEPH pool 13 is 82.1% full"), which means nothing to a person. With the
 * pool list in hand the number becomes the name ("media-hdd is 82% full"). Anything that is not a pool alert, or a
 * pool that is not in the list, is returned unchanged.
 */
export function namePoolText(text: string, labels: Record<string, string> | undefined, pools: Array<{ pool?: number; pool_name?: string }>): string {
  if (!text) return text
  const nameOf = (id: string | number) => pools.find(p => String(p.pool) === String(id))?.pool_name
  return text.replace(/\b(?:CEPH|Ceph) pool (\d+) is (\d+(?:\.\d+)?)% full/g, (whole, id, pct) => {
    const name = nameOf(labels?.pool_id ?? id)
    return name ? `${name} is ${Math.round(Number(pct))}% full` : whole
  })
}

let poolCache: { at: number; pools: Array<{ pool?: number; pool_name?: string }> } | null = null
async function cephPools(): Promise<Array<{ pool?: number; pool_name?: string }>> {
  if (poolCache && Date.now() - poolCache.at < 60_000) return poolCache.pools
  try {
    const pve = livePve()
    const pools = await withCephMon(pve, n => pve.getCephPools(n))
    poolCache = { at: Date.now(), pools: Array.isArray(pools) ? pools : [] }
  } catch { poolCache = { at: Date.now(), pools: [] } }   // no Ceph, or it did not answer: the number stays
  return poolCache.pools
}

/** Longest window and densest sampling a range query may ask of Prometheus (the dashboards use an hour at 60 s). */
export const MAX_RANGE_SECONDS = 7 * 24 * 3600
export const MIN_STEP_SECONDS = 15
export const MAX_RANGE_POINTS = 11000

/**
 * The step to ask Prometheus for, or why the request is refused. Unix seconds only. A window over 7 days is refused;
 * a step finer than the minimum, or one that would return too many points, is widened rather than refused, so no
 * chart selection fails.
 */
export function rangeStep(start: unknown, end: unknown, step: unknown): { step: number } | { error: string } {
  const [s, e, st] = [start, end, step].map(v => (typeof v === 'string' && /^\d{1,12}(\.\d+)?$/.test(v) ? Number(v) : NaN))
  if (![s, e, st].every(Number.isFinite)) return { error: 'start, end and step must be numbers (Unix seconds).' }
  if (e <= s) return { error: 'end must be after start.' }
  if (e - s > MAX_RANGE_SECONDS) return { error: 'That time range is too long: at most 7 days.' }
  return { step: Math.ceil(Math.max(st, MIN_STEP_SECONDS, (e - s) / MAX_RANGE_POINTS)) }
}

export async function prometheusRoutes(fastify: FastifyInstance) {

  // -------------------------------------------------------------------------
  // GET /api/prometheus/alerts — active firing alerts
  // -------------------------------------------------------------------------
  fastify.get('/api/prometheus/alerts', async (req, reply) => {
    try {
      const { data } = await axios.get(`${PROMETHEUS}/api/v1/alerts`, { timeout: 5000 })
      const alerts = data?.data?.alerts || []

      const pools = alerts.some((a: any) => /pool \d+/i.test(a.annotations?.summary ?? '')) ? await cephPools() : []
      // Map to clean format
      const mapped = alerts.map((a: any) => ({
        name:        a.labels?.alertname || 'Unknown',
        severity:    a.labels?.severity  || 'info',
        state:       a.state,
        node:        alertNode(a.labels),
        summary:     namePoolText(a.annotations?.summary || '', a.labels, pools),
        description: namePoolText(a.annotations?.description || '', a.labels, pools),
        firedAt:     a.activeAt,
        cluster:     a.labels?.hpx_cluster || HOME_CLUSTER,
        source:      a.labels?.source,
      }))

      // A NodeDown for a node its own cluster's Proxmox reports online is a notice. Each cluster's list is read in
      // that cluster's context (home's too: this request may be scoped to a remote); one that cannot be read is null.
      const clusters = nodeDownClusters(mapped)
      if (!clusters.length) return reply.send({ success: true, data: mapped })
      const lists = await readNodeLists(clusters, c => runInCluster(c, () => pveFromEnv().getNodes() as any))
      return reply.send({ success: true, data: reconcileNodeAlerts(mapped, lists) })
    } catch (err: any) {
      return sendFailure(reply.request, reply, err)
    }
  })

  // -------------------------------------------------------------------------
  /**
   * GET /api/prometheus/power — what the cluster is drawing, per node.
   *
   * Deliberately not a single sum: RAPL is absent on most CPUs here, and a
   * bare total cannot distinguish a node drawing nothing from a node measuring
   * nothing. The breakdown and the `silent` list are the point.
   */
  fastify.get('/api/prometheus/power', async (_req, reply) => {
    try {
      // A failed read is an error, not an empty list: "no power data" must not look like "nothing is drawing power".
      const names = (await livePve().getNodes())
        .filter((n: any) => n.status === 'online').map((n: any) => n.node)

      return reply.send({ success: true, data: await clusterPower(names) })
    } catch (e: any) {
      return sendFailure(reply.request, reply, e)
    }
  })

  // GET /api/prometheus/query?q=<expr> — instant query
  // -------------------------------------------------------------------------
  fastify.get<{ Querystring: { q: string } }>('/api/prometheus/query', async (req, reply) => {
    try {
      const { q } = req.query
      if (typeof q !== 'string' || !q || q.length > 2000) return reply.status(400).send({ error: 'Missing query param q' })

      const { data } = await axios.get(`${PROMETHEUS}/api/v1/query`, {
        params: { query: q },
        timeout: 5000,
      })
      return reply.send({ success: true, data: data.data })
    } catch (err: any) {
      return sendFailure(reply.request, reply, err)
    }
  })

  // -------------------------------------------------------------------------
  // GET /api/prometheus/range?q=<expr>&start=<>&end=<>&step=<>
  // -------------------------------------------------------------------------
  fastify.get<{ Querystring: { q: string; start: string; end: string; step?: string } }>(
    '/api/prometheus/range',
    async (req, reply) => {
      try {
        const { q, start, end, step = '60' } = req.query
        if (typeof q !== 'string' || !q || q.length > 2000 || !start || !end) return reply.status(400).send({ error: 'Missing params' })
        const asked = rangeStep(start, end, step)
        if ('error' in asked) return reply.status(400).send({ error: asked.error })

        const { data } = await axios.get(`${PROMETHEUS}/api/v1/query_range`, {
          params: { query: q, start, end, step: asked.step },
          timeout: 10000,
        })
        return reply.send({ success: true, data: data.data })
      } catch (err: any) {
        return sendFailure(reply.request, reply, err)
      }
    }
  )

  // -------------------------------------------------------------------------
  // GET /api/prometheus/nodes — current per-node stats from Prometheus
  // -------------------------------------------------------------------------
  fastify.get('/api/prometheus/nodes', async (req, reply) => {
    try {
      const queries = {
        // CPU busy leaves out iowait (waiting on a disk), the same as the NodeHighCPU alert; iowait is its own figure.
        cpu:    cpuBusyExpr(),
        iowait: '100 * avg by(node) (rate(node_cpu_seconds_total{mode="iowait"}[5m]))',
        memory: '(1 - (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)) * 100',
        disk:   '(1 - node_filesystem_avail_bytes{mountpoint="/"} / node_filesystem_size_bytes{mountpoint="/"}) * 100',
        load:   'node_load1',
      }

      const results = await Promise.all(
        Object.entries(queries).map(async ([key, expr]) => {
          const { data } = await axios.get(`${PROMETHEUS}/api/v1/query`, {
            params: { query: expr },
            timeout: 5000,
          })
          return { key, result: data.data.result }
        })
      )

      // Merge into per-node object
      const nodes: Record<string, any> = {}
      for (const { key, result } of results) {
        for (const r of result) {
          const node = r.metric.node || r.metric.instance
          if (!node) continue
          if (!nodes[node]) nodes[node] = { node }
          nodes[node][key] = parseFloat(r.value[1])
        }
      }

      return reply.send({ success: true, data: Object.values(nodes) })
    } catch (err: any) {
      return sendFailure(reply.request, reply, err)
    }
  })
}
