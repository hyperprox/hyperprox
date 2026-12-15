/** CPU busy per node, with idle and iowait both left out. Same definition as the NodeHighCPU alert (see apps/api/src/lib/cpu-busy.ts). */
export const CPU_BUSY_QUERY = '100 * (1 - avg by(node) (rate(node_cpu_seconds_total{mode="idle"}[5m])) - avg by(node) (rate(node_cpu_seconds_total{mode="iowait"}[5m])))'
