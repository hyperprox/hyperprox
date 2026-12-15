// Pure rules for the live runner network map: where each runner is drawn, which queued jobs nobody can take, and which
// packets to send when the state between two polls really changed. No timers and no drawing here.

import type { GuestFacts, Group, Job, NodeTile, Overview, QueuedJob, Runner } from './logic'

export type Zone = 'home' | 'remote' | 'elsewhere'
export interface NetNode {
  key: string; zone: Zone; label: string; sub: string | null
  /** The runner guest's own cores and memory (what the circle's size and the panel's headline show); null when no guest was matched. */
  cores: number | null; memMb: number | null
  /** The runner guests found for this node (one per distinct container or VM); empty means "runner container not found". */
  guests: GuestFacts[]
  /** The whole Proxmox node's totals: secondary information only. */
  nodeCores: number | null; nodeMemMb: number | null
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
/** The guests the runners were matched to, once each. Their own figures; a node's totals are never stood in for them. */
export function guestsOf(rs: Runner[]): GuestFacts[] { const m = new Map<number, GuestFacts>(); for (const r of rs) if (r.guest) m.set(r.guest.vmid, r.guest); return [...m.values()] }
const sum = (xs: Array<number | null | undefined>): number | null => { const k = xs.filter((x): x is number => typeof x === 'number'); return k.length ? k.reduce((a, b) => a + b, 0) : null }

function homeNode(t: NodeTile): NetNode {
  return { key: `${t.cluster}/${t.node}`, zone: 'home', label: t.node, sub: null, cores: sum(guestsOf(t.runners).map(g => g.cores)), memMb: sum(guestsOf(t.runners).map(g => g.memMb)), guests: guestsOf(t.runners), nodeCores: t.cores ?? null, nodeMemMb: t.memMb ?? null, cpu: avg(t.runners.map(r => r.cpu).filter((x): x is number => typeof x === 'number')), nodeCpu: t.online ? t.cpu : null, online: t.online, runners: t.runners, ports: portsOf(t.runners) }
}
/** A remote is one dot on the map however many of its nodes carry a runner: it is read, and drawn, once. */
function remoteNode(g: Group): NetNode {
  const rs = g.nodes.flatMap(n => n.runners)
  const known = g.nodes.filter(n => n.nodeKnown)
  return {
    key: `remote:${g.id}`, zone: 'remote', label: g.name, sub: known.length ? `node ${known.map(n => n.node).join(', ')}` : g.readable ? 'node not known' : 'cluster not readable now',
    cores: sum(guestsOf(rs).map(g => g.cores)), memMb: sum(guestsOf(rs).map(g => g.memMb)), guests: guestsOf(rs), nodeCores: sum(known.map(n => n.cores)), nodeMemMb: sum(known.map(n => n.memMb)), cpu: avg(rs.map(r => r.cpu).filter((x): x is number => typeof x === 'number')),
    nodeCpu: avg(known.map(n => n.cpu).filter((x): x is number => typeof x === 'number')), online: g.readable && g.nodes.some(n => n.online), runners: rs, ports: portsOf(rs),
  }
}

/** Home nodes, then remotes (one each), then "Elsewhere" for runners HyperProx could not place. A remote with no runners yet is still drawn. */
export function placeNodes(o: Pick<Overview, 'clusters' | 'unplaced'>): NetNode[] {
  const out: NetNode[] = []
  for (const g of o.clusters) if (!g.remote) for (const t of g.nodes) out.push(homeNode(t))
  for (const g of o.clusters) if (g.remote) out.push(remoteNode(g))
  if (o.unplaced.length) out.push({ key: 'elsewhere', zone: 'elsewhere', label: 'Elsewhere', sub: 'location not known', cores: sum(guestsOf(o.unplaced).map(g => g.cores)), memMb: sum(guestsOf(o.unplaced).map(g => g.memMb)), guests: guestsOf(o.unplaced), nodeCores: null, nodeMemMb: null, cpu: avg(o.unplaced.map(r => r.cpu).filter((x): x is number => typeof x === 'number')), nodeCpu: null, online: o.unplaced.some(r => r.state === 'online'), runners: o.unplaced, ports: portsOf(o.unplaced) })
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
export function labelWords(tag: string, r?: Pick<Runner, 'remote' | 'guest'>, nodes: string[] = []): { chip: string; says: string; warn?: true } {
  const t = tag.toLowerCase()
  if (nodes.some(n => n.toLowerCase() === t)) return { chip: tag, says: `jobs that must run on ${tag}` }
  if (t === 'gpu') return r?.guest?.gpu ? { chip: 'gpu', says: 'has a graphics card for GPU jobs' } : { chip: 'gpu', says: r?.guest ? 'labelled gpu, but no GPU found in this container' : 'labelled gpu, but the runner container was not found to check', warn: true }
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
/** Radius from cores alone: bigger with more cores, held between a readable minimum and a maximum. */
export const coreRadius = (cores: number | null): number => (cores === null ? 44 : Math.max(42, Math.min(64, 30 + cores * 2.2)))

export interface NameFit { lines: string[]; size: number; fits: boolean }
const CHAR = 0.52 // width of one capital in the name face, in em, letter spacing included
const STATS_H = 25 // the two figure lines under the name
/** Split a name into two balanced lines at a space, or through the middle when it is one word. */
function splitTwo(name: string): string[] {
  const words = name.split(/\s+/).filter(Boolean)
  if (words.length < 2) { const h = Math.ceil(name.length / 2); return [name.slice(0, h), name.slice(h)].filter(Boolean) }
  let best = [name, ''], gap = Infinity
  for (let i = 1; i < words.length; i++) { const a = words.slice(0, i).join(' '), b = words.slice(i).join(' '), d = Math.abs(a.length - b.length); if (d < gap) { gap = d; best = [a, b] } }
  return best
}
/** The room inside a circle of radius r for one text line of a block centred on it: the chord at the line's farthest edge. */
const chord = (r: number, blockH: number, lineH: number, row: number): number => {
  const top = -blockH / 2 + row * lineH, far = Math.max(Math.abs(top), Math.abs(top + lineH))
  return 2 * Math.sqrt(Math.max(0, r * r - far * far)) - 8
}
/** How a node's name sits inside it: one line when it fits at a readable size, else two, else smaller. Cut only as a last resort. */
export function fitName(label: string, r: number): NameFit {
  const name = label.toUpperCase(), max = r > 45 ? 21 : 17
  const tryLines = (lines: string[], lo: number, hi: number): NameFit | null => {
    for (let size = hi; size >= lo; size--) {
      const lineH = size + 3, blockH = lines.length * lineH + STATS_H
      if (lines.every((l, i) => l.length * size * CHAR <= chord(r, blockH, lineH, i))) return { lines, size, fits: true }
    }
    return null
  }
  const two = name.length > 1 ? splitTwo(name) : [name]
  const found = tryLines([name], 13, max) ?? tryLines(two, 11, 15) ?? tryLines([name], 10, 12) ?? tryLines(two, 9, 10)
  if (found) return found
  const cut = (l: string) => (l.length > 12 ? `${l.slice(0, 11)}…` : l)
  return { lines: two.map(cut), size: 9, fits: false }
}
/** Radius for a node: set by its cores, grown (to a cap) until its whole name fits without cutting. */
export function nodeRadius(cores: number | null, label?: string): number {
  let r = coreRadius(cores)
  if (!label) return r
  while (r < 76 && !fitName(label, r).fits) r += 2
  return r
}
/** The two figure lines every node carries, always both: the runner's own CPU use, then the whole node's. */
export function nodeStats(n: Pick<NetNode, 'cpu' | 'nodeCpu'>): [string, string] {
  const f = (x: number | null) => (x === null ? '--' : `${Math.round(x * 100)}%`)
  return [`runner ${f(n.cpu)}`, `node ${f(n.nodeCpu)}`]
}

export function layout(nodes: NetNode[], narrow: boolean): Layout {
  const homeish = nodes.filter(n => n.zone !== 'remote'), rem = nodes.filter(n => n.zone === 'remote')
  const pos = new Map<string, Pos>()
  const rad = (n: NetNode) => nodeRadius(n.cores, n.label)
  if (!narrow) {
    const W = rem.length ? 1200 : 880, H = 600, hub = { x: 440, y: 300, k: 1 }
    const n = homeish.length
    // Spread evenly round the whole core, so no quarter of the map is left empty.
    homeish.forEach((nd, i) => {
      const a = ((n === 1 ? -20 : -110 - 180 / n + (i * 360) / n) * Math.PI) / 180
      pos.set(nd.key, { x: Math.round(hub.x + 250 * Math.cos(a)), y: Math.round(hub.y + 185 * Math.sin(a)), k: 1 })
    })
    // The remote zone is only as tall as its nodes need, centred on the core.
    let remote: Layout['remote'] = null
    if (rem.length) {
      const rr = Math.max(...rem.map(rad)), sp = Math.min(2 * (rr + 42), (H - 100) / rem.length), h = rem.length * sp + 20
      rem.forEach((nd, i) => pos.set(nd.key, { x: 1050, y: Math.round(hub.y + (i - (rem.length - 1) / 2) * sp), k: 1 }))
      remote = [930, Math.round(hub.y - h / 2), 240, Math.round(h)]
    }
    return { vb: [W, H], hub, orbit: 114, amber: { x: hub.x - 215, y: hub.y + 70 }, pos, home: [30, 40, 835, 520], remote, bound: rem.length ? { vert: true, x: 892 } : null }
  }
  const K = 0.9, ROW = 200
  const above = homeish.filter((_, i) => i % 2 === 0), below = homeish.filter((_, i) => i % 2 === 1)
  const row = (list: NetNode[], y0: number) => list.forEach((nd, i) => {
    const r = Math.floor(i / 2), inRow = Math.min(2, list.length - r * 2)
    pos.set(nd.key, { x: inRow === 1 ? 200 : i % 2 === 0 ? 100 : 300, y: y0 + r * ROW, k: K })
  })
  const ar = Math.ceil(above.length / 2), br = Math.ceil(below.length / 2)
  const y0 = 160, hubY = ar ? y0 + (ar - 1) * ROW + 160 : 120
  row(above, y0); row(below, hubY + 160)
  const lastY = br ? hubY + 160 + (br - 1) * ROW : hubY
  const homeBottom = lastY + 110
  let bound: Layout['bound'] = null, remote: Layout['remote'] = null, H = homeBottom + 14
  if (rem.length) {
    const by = homeBottom + 22, ry = by + 14
    rem.forEach((nd, i) => { const r = Math.floor(i / 2), inRow = Math.min(2, rem.length - r * 2); pos.set(nd.key, { x: inRow === 1 ? 200 : i % 2 === 0 ? 100 : 300, y: ry + 110 + r * ROW, k: K }) })
    const rr = Math.ceil(rem.length / 2), rh = 150 + rr * ROW - 40
    bound = { vert: false, y: by }; remote = [14, ry, 372, rh]; H = ry + rh + 14
  }
  return { vb: [400, H], hub: { x: 200, y: hubY, k: 0.8 }, orbit: 80, amber: { x: 296, y: hubY + 70 }, pos, home: [14, 36, 372, homeBottom - 36], remote, bound }
}

/** Where a job port sits on a node's circle: spread evenly round the ring, leaving a gap where the link to the core arrives (angles in radians, node-local). */
export function portSpot(r: number, towardHub: { dx: number; dy: number }, i: number, count: number): { x: number; y: number; ca: number; sa: number } {
  const GAP = 40, arc = 360 - 2 * GAP, base = Math.atan2(towardHub.dy, towardHub.dx) // base points away from the core
  const a = base + ((-arc / 2 + ((i + 0.5) * arc) / Math.max(1, count)) * Math.PI) / 180
  return { x: (r + 25) * Math.cos(a), y: (r + 25) * Math.sin(a), ca: Math.cos(a), sa: Math.sin(a) }
}
