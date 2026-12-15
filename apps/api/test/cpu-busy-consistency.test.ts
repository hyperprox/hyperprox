// "CPU busy" has one definition (idle and iowait both left out). The alert, the Grafana panel, the monitoring
// API and the frontend dashboard each carry a copy of the query; this fails if any of them drifts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { cpuBusyExpr } from '../src/lib/cpu-busy'

const root = path.join(__dirname, '../../..')
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8')
/** The grouping labels differ (the alert also keeps `instance`); everything else must match. */
const shape = (q: string) => q.replace(/avg by\([^)]*\)/g, 'avg by(L)').replace(/\\"/g, '"').replace(/\s+/g, ' ').trim()
const canonical = shape(cpuBusyExpr())

test('the NodeHighCPU alert uses the shared CPU-busy definition', () => {
  const m = /alert: NodeHighCPU\n\s+expr: (.*) > \d+\n/.exec(read('config/prometheus/rules/cluster.yml'))!
  assert.equal(shape(m[1]), canonical)
})

test('the Grafana cluster CPU panel uses the shared definition', () => {
  const dash = JSON.parse(read('config/grafana/dashboards/hyperprox-cluster.json'))
  const exprs: string[] = []
  const walk = (o: any): void => { if (o && typeof o === 'object') { if (typeof o.expr === 'string' && o.expr.includes('node_cpu_seconds_total')) exprs.push(o.expr); Object.values(o).forEach(walk) } }
  walk(dash)
  assert.ok(exprs.length > 0)
  for (const e of exprs) assert.equal(shape(e), canonical)
})

test('the dashboard and monitoring page take their query from the one frontend constant, which matches', () => {
  const lib = read('apps/frontend/lib/cpu-busy.ts')
  assert.equal(shape(/'(100 \* .*)'/.exec(lib)![1]), canonical)
  for (const f of ['apps/frontend/components/dashboard/Glance.tsx', 'apps/frontend/app/monitoring/page.tsx']) {
    const src = read(f)
    assert.match(src, /CPU_BUSY_QUERY/, f)
    assert.ok(!/mode="iowait"/.test(src), `${f} has its own copy of the CPU query`)
  }
})

test('the /api/prometheus/nodes cpu figure is built from the shared function', () => {
  const src = read('apps/api/src/routes/prometheus.ts')
  assert.match(src, /cpu:\s+cpuBusyExpr\(\)/)
})
