// The chips on a node's tile: which GPU the node has, and what its power figure measures. Kept free of components
// so it can be tested with fixtures. Nothing here invents a value: no reading, no chip.

/** A node's GPU, from Proxmox's PCI list (the API's `dedicated` flag): "iGPU" when every GPU is built in. */
export function gpuKinds(rows: Array<{ node: string; gpus?: Array<{ dedicated?: boolean }> }>): Map<string, 'GPU' | 'iGPU'> {
  const out = new Map<string, 'GPU' | 'iGPU'>()
  for (const r of rows ?? []) {
    const gpus = Array.isArray(r?.gpus) ? r.gpus : []
    if (!r?.node || gpus.length === 0) continue
    out.set(r.node, gpus.every(g => g?.dedicated === false) ? 'iGPU' : 'GPU')
  }
  return out
}

export interface PowerRow { node: string; total: number | null; cpu?: number | null; gpu?: number | null; source?: string }
export interface PowerChip { watts: number; title: string }

const MEASURES: Record<string, string> = {
  'rapl-psys': 'Platform power (RAPL psys), read on this node',
  'rapl': 'CPU package power (RAPL, built-in graphics included), read on this node',
  'intel-gpu-exporter': 'CPU package power (built-in graphics included), read on this node by intel_gpu_top',
  'gpu-only': 'Graphics card power only, read on this node',
}

/** One chip per node with a real reading, saying what it measures. A node with no reading gets no chip (never "0 W" or a default). */
export function powerChips(rows: PowerRow[]): Record<string, PowerChip> {
  const out: Record<string, PowerChip> = {}
  for (const r of rows ?? []) {
    if (!r?.node || r.total === null || r.total === undefined || !Number.isFinite(r.total) || r.total <= 0) continue
    const base = MEASURES[r.source ?? ''] ?? 'Power read on this node'
    const gpu = r.source !== 'gpu-only' && r.gpu ? `, plus the graphics card (${Math.round(r.gpu)} W)` : ''
    out[r.node] = { watts: r.total, title: `${base}${gpu}. Drives, fans and PSU losses are not measured.` }
  }
  return out
}
