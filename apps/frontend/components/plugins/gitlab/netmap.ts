// Pure rules for the live runner network map: where each runner is drawn, which queued jobs nobody can take, and which
// packets to send when the state between two polls really changed. No timers and no drawing here.

import type { Group, Job, NodeTile, Overview, QueuedJob, Runner } from './logic'

export type Zone = 'home' | 'remote' | 'elsewhere'
export interface NetNode {
  key: string; zone: Zone; label: string; sub: string | null
  cores: number | null; memMb: number | null
  /** The runner's own CPU use (0..1), averaged over the runners whose guest was found; null when none was. */
  cpu: number | null
  /** The whole node's CPU use (0..1); null when not read. */
  nodeCpu: number | null
  online: boolean
  runners: Runner[]
  /** How many job ports to draw: the known slot limit, else what is running, at least one. */
  ports: number
}

const avg = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null)
const portsOf = (rs: Runner[]) => Math.max(1, rs.reduce((n, r) => n + Math.max(r.slots ?? 0, r.running, r.jobs.length), 0))
const sum = (xs: Array<number | null | undefined>): number | null => { const k = xs.filter((x): x is number => typeof x === 'number'); return k.length ? k.reduce((a, b) => a + b, 0) : null }

function homeNode(t: NodeTile): NetNode {
  return { key: `${t.cluster}/${t.node}`, zone: 'home', label: t.node, sub: null, cores: t.cores ?? null, memMb: t.memMb ?? null, cpu: avg(t.runners.map(r => r.cpu).filter((x): x is number => typeof x === 'number')), nodeCpu: t.online ? t.cpu : null, online: t.online, runners: t.runners, ports: portsOf(t.runners) }
}
/** A remote is one dot on the map however many of its nodes carry a runner: it is read, and drawn, once. */
function remoteNode(g: Group): NetNode {
  const rs = g.nodes.flatMap(n => n.runners)
  const known = g.nodes.filter(n => n.nodeKnown)
  return {
    key: `remote:${g.id}`, zone: 'remote', label: g.name, sub: known.length ? `node ${known.map(n => n.node).join(', ')}` : g.readable ? 'node not known' : 'cluster not readable now',
    cores: sum(known.map(n => n.cores)), memMb: sum(known.map(n => n.memMb)), cpu: avg(rs.map(r => r.cpu).filter((x): x is number => typeof x === 'number')),
    nodeCpu: avg(known.map(n => n.cpu).filter((x): x is number => typeof x === 'number')), online: g.readable && g.nodes.some(n => n.online), runners: rs, ports: portsOf(rs),
  }
}

/** Home nodes, then remotes (one each), then "Elsewhere" for runners HyperProx could not place. A remote with no runners yet is still drawn. */
export function placeNodes(o: Pick<Overview, 'clusters' | 'unplaced'>): NetNode[] {
  const out: NetNode[] = []
  for (const g of o.clusters) if (!g.remote) for (const t of g.nodes) out.push(homeNode(t))
  for (const g of o.clusters) if (g.remote) out.push(remoteNode(g))
  if (o.unplaced.length) out.push({ key: 'elsewhere', zone: 'elsewhere', label: 'Elsewhere', sub: 'location not known', cores: null, memMb: null, cpu: avg(o.unplaced.map(r => r.cpu).filter((x): x is number => typeof x === 'number')), nodeCpu: null, online: o.unplaced.some(r => r.state === 'online'), runners: o.unplaced, ports: portsOf(o.unplaced) })
  return out
}

/** Why no runner can take a queued job, in words, or null when one can. Only online runners count. */
export function labelMismatch(job: Pick<QueuedJob, 'tags'>, runners: Pick<Runner, 'state' | 'tags'>[]): string | null {
  const live = runners.filter(r => r.state === 'online')
  if (!job.tags.length) return null
  if (live.some(r => job.tags.every(t => r.tags.includes(t)))) return null
  const missing = job.tags.filter(t => !live.some(r => r.tags.includes(t)))
  if (missing.length) return `no runner has label ${missing.join(', ')}`
  return `no single runner has all of ${job.tags.join(' + ')}`
}
export function queueView(o: Pick<Overview, 'queued' | 'clusters' | 'unplaced'>): Array<QueuedJob & { problem: string | null }> {
  const rs = [...o.clusters.flatMap(g => g.nodes.flatMap(n => n.runners)), ...o.unplaced]
  return (o.queued ?? []).map(j => ({ ...j, problem: labelMismatch(j, rs) }))
}

// ── Packets: only what really changed between two polls ───────────────────────
export interface Held { id: number; name: string; project: string; nodeKey: string; elapsedSec: number | null }
export type Snapshot = { readAt: number; held: Map<number, Held>; outcome: Map<number, 'passed' | 'failed'> }
export type PacketEvent =
  | { kind: 'start'; jobId: number; name: string; nodeKey: string }
  | { kind: 'finish'; jobId: number; name: string; nodeKey: string; ok: boolean; tookSec: number | null }

export function snapshotOf(o: Overview): Snapshot {
  const held = new Map<number, Held>()
  for (const n of placeNodes(o)) for (const r of n.runners) for (const j of r.jobs) held.set(j.id, { id: j.id, name: j.name, project: j.project.name, nodeKey: n.key, elapsedSec: j.elapsedSec })
  const outcome = new Map<number, 'passed' | 'failed'>()
  for (const p of o.projects) for (const pl of p.pipelines) for (const st of pl.stages) for (const j of st.jobs) if (j.state === 'passed' || j.state === 'failed') outcome.set(j.id, j.state)
  return { readAt: o.readAt, held, outcome }
}

/** Jobs that appeared are starts; jobs that vanished are finishes (a tick unless GitLab now lists them failed). No previous poll, or no change, means no events. */
export function diffRuns(prev: Snapshot | null, next: Snapshot): PacketEvent[] {
  if (!prev) return []
  const ev: PacketEvent[] = []
  for (const [id, h] of next.held) if (!prev.held.has(id)) ev.push({ kind: 'start', jobId: id, name: h.name, nodeKey: h.nodeKey })
  for (const [id, h] of prev.held) if (!next.held.has(id)) {
    const took = h.elapsedSec === null ? null : Math.max(0, Math.round(h.elapsedSec + (next.readAt - prev.readAt) / 1000))
    ev.push({ kind: 'finish', jobId: id, name: h.name, nodeKey: h.nodeKey, ok: next.outcome.get(id) !== 'failed', tookSec: took })
  }
  return ev
}

/** The last finished jobs GitLab lists, newest first, to fill the ticker before anything has finished while the page is open. */
export function recentFinished(o: Pick<Overview, 'projects' | 'clusters' | 'unplaced'>, max = 8): Array<{ id: number; name: string; ok: boolean; where: string | null; tookSec: number | null }> {
  const where = new Map<number, string>()
  for (const n of placeNodes(o as Overview)) for (const r of n.runners) where.set(r.id, n.label)
  const js: Job[] = o.projects.flatMap(p => p.pipelines.flatMap(pl => pl.stages.flatMap(st => st.jobs))).filter(j => (j.state === 'passed' || j.state === 'failed') && j.durationSec !== null)
  return js.sort((a, b) => b.id - a.id).slice(0, max).map(j => ({ id: j.id, name: j.name, ok: j.state === 'passed', where: j.runnerId !== null ? where.get(j.runnerId) ?? null : null, tookSec: j.durationSec }))
}

/** Keep a running job on the same port while it runs; a new job takes the lowest free one. Jobs beyond the ports are not shown on a port. */
export function assignPorts(prev: Map<number, number>, jobIds: number[], ports: number): Map<number, number> {
  const next = new Map<number, number>(), used = new Set<number>()
  for (const id of jobIds) { const p = prev.get(id); if (p !== undefined && p < ports && !used.has(p)) { next.set(id, p); used.add(p) } }
  for (const id of jobIds) { if (next.has(id)) continue; let p = 0; while (p < ports && used.has(p)) p++; if (p < ports) { next.set(id, p); used.add(p) } }
  return next
}

// ── Words for a label (tag) ───────────────────────────────────────────────────
export function labelWords(tag: string, r?: Pick<Runner, 'remote'>): { chip: string; says: string } {
  const t = tag.toLowerCase()
  if (t === 'cpu') return { chip: 'cpu', says: 'builds on the processor' }
  if (t === 'big') return { chip: 'big', says: '8 GB+, can take heavy test runs' }
  const m = /^slots-(\d{1,2})$/.exec(t)
  if (m) return { chip: `slots-${m[1]}`, says: `${m[1]} job${m[1] === '1' ? '' : 's'} at once` }
  if (/^remote-/.test(t)) return { chip: r?.remote?.name ?? 'a remote', says: "shown as the remote's name; reached over the internet" }
  if (t === 'home') return { chip: 'home', says: 'runs on the home cluster' }
  if (t === 'hyperprox') return { chip: 'hyperprox', says: 'set up by HyperProx' }
  return { chip: tag, says: 'a label jobs can ask for' }
}

// ── Layout: where each node sits, for a wide and a narrow map ────────────────
export interface Pos { x: number; y: number; k: number }
export interface Layout {
  vb: [number, number]; hub: Pos; orbit: number; amber: { x: number; y: number }
  pos: Map<string, Pos>; home: [number, number, number, number]; remote: [number, number, number, number] | null
  bound: { vert: true; x: number } | { vert: false; y: number } | null
}
/** Radius of a node's circle: bigger with more cores, held between a readable minimum and a maximum. */
export const nodeRadius = (cores: number | null): number => (cores === null ? 40 : Math.max(34, Math.min(64, 24 + cores * 2.6)))

export function layout(nodes: NetNode[], narrow: boolean): Layout {
  const homeish = nodes.filter(n => n.zone !== 'remote'), rem = nodes.filter(n => n.zone === 'remote')
  const pos = new Map<string, Pos>()
  if (!narrow) {
    const W = rem.length ? 1200 : 880, hub = { x: 400, y: 360, k: 1 }
    const n = homeish.length
    homeish.forEach((nd, i) => {
      const a = ((n === 1 ? -20 : -145 + (i * 200) / (n - 1)) * Math.PI) / 180
      pos.set(nd.key, { x: Math.round(hub.x + 285 * Math.cos(a)), y: Math.round(hub.y + 235 * Math.sin(a)), k: 1 })
    })
    rem.forEach((nd, i) => pos.set(nd.key, { x: 1020, y: rem.length === 1 ? 360 : Math.round(170 + (i * 380) / (rem.length - 1)), k: 1 }))
    return { vb: [W, 720], hub, orbit: 114, amber: { x: hub.x - 220, y: hub.y + 145 }, pos, home: [30, 60, 835, 620], remote: rem.length ? [930, 60, 240, 620] : null, bound: rem.length ? { vert: true, x: 892 } : null }
  }
  const K = 0.78, ROW = 175
  const above = homeish.filter((_, i) => i % 2 === 0), below = homeish.filter((_, i) => i % 2 === 1)
  const row = (list: NetNode[], y0: number) => list.forEach((nd, i) => {
    const r = Math.floor(i / 2), inRow = Math.min(2, list.length - r * 2)
    pos.set(nd.key, { x: inRow === 1 ? 200 : i % 2 === 0 ? 100 : 300, y: y0 + r * ROW, k: K })
  })
  const ar = Math.ceil(above.length / 2), br = Math.ceil(below.length / 2)
  const y0 = 150, hubY = ar ? y0 + (ar - 1) * ROW + 150 : 120
  row(above, y0); row(below, hubY + 150)
  const lastY = br ? hubY + 150 + (br - 1) * ROW : hubY
  const homeBottom = lastY + 100
  let bound: Layout['bound'] = null, remote: Layout['remote'] = null, H = homeBottom + 14
  if (rem.length) {
    const by = homeBottom + 22, ry = by + 14
    rem.forEach((nd, i) => { const r = Math.floor(i / 2), inRow = Math.min(2, rem.length - r * 2); pos.set(nd.key, { x: inRow === 1 ? 200 : i % 2 === 0 ? 100 : 300, y: ry + 110 + r * ROW, k: K }) })
    const rr = Math.ceil(rem.length / 2), rh = 150 + rr * ROW - 40
    bound = { vert: false, y: by }; remote = [14, ry, 372, rh]; H = ry + rh + 14
  }
  return { vb: [400, H], hub: { x: 200, y: hubY, k: 0.8 }, orbit: 80, amber: { x: 296, y: hubY + 70 }, pos, home: [14, 36, 372, homeBottom - 36], remote, bound }
}

/** Where a job port sits on a node's circle, facing away from the hub, spread over an arc (angles in radians, node-local). */
export function portSpot(r: number, towardHub: { dx: number; dy: number }, i: number, count: number): { x: number; y: number; ca: number; sa: number } {
  const base = Math.atan2(towardHub.dy, towardHub.dx), span = count <= 1 ? 0 : Math.min(150, 36 * (count - 1)), a = base + (((count <= 1 ? 0 : -span / 2 + (i * span) / (count - 1)) * Math.PI) / 180)
  return { x: (r + 25) * Math.cos(a), y: (r + 25) * Math.sin(a), ca: Math.cos(a), sa: Math.sin(a) }
}
