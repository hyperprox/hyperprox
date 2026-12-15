/**
 * The one definition of "CPU busy": time the processor is doing work, so idle and iowait (waiting on a disk) are both
 * left out. The NodeHighCPU alert (config/prometheus/rules/cluster.yml), the Grafana cluster panel and the frontend
 * dashboard (apps/frontend/lib/cpu-busy.ts) must all say the same thing; test/cpu-busy-consistency.test.ts checks it.
 */
export function cpuBusyExpr(by = 'node'): string {
  return `100 * (1 - avg by(${by}) (rate(node_cpu_seconds_total{mode="idle"}[5m])) - avg by(${by}) (rate(node_cpu_seconds_total{mode="iowait"}[5m])))`
}
