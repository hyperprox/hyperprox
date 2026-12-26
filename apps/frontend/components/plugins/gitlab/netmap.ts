// Pure rules for the live runner network map: where each runner is drawn, which queued jobs nobody can take, and which
// packets to send when the state between two polls really changed. No timers and no drawing here.

import type { GuestFacts, Group, Job, NodeTile, Overview, QueuedJob, Runner, RunnerJob } from './logic'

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
/** A runner as the map reads it: a payload with no `jobs` or `tags` must never crash the page. */
export const safeRunner = (r: Runner): Runner => (Array.isArray(r.jobs) && Array.isArray(r.tags) ? r : { ...r, jobs: r.jobs ?? [], tags: r.tags ?? [] })
const portsOf = (rs: Runner[]) => Math.max(1, rs.reduce((n, r) => n + Math.max(r.slots ?? 0, r.running ?? 0, (r.jobs ?? []).length), 0))
/** The guests the runners were matched to, once each. Their own figures; a node's totals are never stood in for them. */
export function guestsOf(rs: Runner[]): GuestFacts[] { const m = new Map<number, GuestFacts>(); for (const r of rs) if (r.guest) m.set(r.guest.vmid, r.guest); return [...m.values()] }
const sum = (xs: Array<number | null | undefined>): number | null => { const k = xs.filter((x): x is number => typeof x === 'number'); return k.length ? k.reduce((a, b) => a + b, 0) : null }

function homeNode(t0: NodeTile): NetNode {
  const t = { ...t0, runners: (t0.runners ?? []).map(safeRunner) }
  return { key: `${t.cluster}/${t.node}`, zone: 'home', label: t.node, sub: null, cores: sum(guestsOf(t.runners).map(g => g.cores)), memMb: sum(guestsOf(t.runners).map(g => g.memMb)), guests: guestsOf(t.runners), nodeCores: t.cores ?? null, nodeMemMb: t.memMb ?? null, cpu: avg(t.runners.map(r => r.cpu).filter((x): x is number => typeof x === 'number')), nodeCpu: t.online ? t.cpu : null, online: t.online, runners: t.runners, ports: portsOf(t.runners) }
}
/** A remote is one dot on the map however many of its nodes carry a runner: it is read, and drawn, once. */
function remoteNode(g: Group): NetNode {
  const rs = g.nodes.flatMap(n => (n.runners ?? []).map(safeRunner))
  const known = g.nodes.filter(n => n.nodeKnown)
  return {
    key: `remote:${g.id}`, zone: 'remote', label: g.name, sub: known.length ? `node ${known.map(n => n.node).join(', ')}` : g.readable ? 'node not known' : 'cluster not readable now',
    cores: sum(guestsOf(rs).map(g => g.cores)), memMb: sum(guestsOf(rs).map(g => g.memMb)), guests: guestsOf(rs), nodeCores: sum(known.map(n => n.cores)), nodeMemMb: sum(known.map(n => n.memMb)), cpu: avg(rs.map(r => r.cpu).filter((x): x is number => typeof x === 'number')),
    nodeCpu: avg(known.map(n => n.cpu).filter((x): x is number => typeof x === 'number')), online: g.readable && g.nodes.some(n => n.online), runners: rs, ports: portsOf(rs),
  }
}

/** Home nodes, then remotes (one each), then "Elsewhere" for runners HyperProx could not place. A remote with no runners yet is still drawn. */
export function placeNodes(o0: Pick<Overview, 'clusters' | 'unplaced'>): NetNode[] {
  const out: NetNode[] = [], o = { clusters: o0.clusters ?? [], unplaced: (o0.unplaced ?? []).map(safeRunner) }
  for (const g of o.clusters) if (!g.remote) for (const t of g.nodes) out.push(homeNode(t))
  for (const g of o.clusters) if (g.remote) out.push(remoteNode(g))
  if (o.unplaced.length) out.push({ key: 'elsewhere', zone: 'elsewhere', label: 'Elsewhere', sub: 'location not known', cores: sum(guestsOf(o.unplaced).map(g => g.cores)), memMb: sum(guestsOf(o.unplaced).map(g => g.memMb)), guests: guestsOf(o.unplaced), nodeCores: null, nodeMemMb: null, cpu: avg(o.unplaced.map(r => r.cpu).filter((x): x is number => typeof x === 'number')), nodeCpu: null, online: o.unplaced.some(r => r.state === 'online'), runners: o.unplaced, ports: portsOf(o.unplaced) })
  return out
}

/** Why no runner can take a queued job, in words, or null when one can. Only online runners count. */
export function labelMismatch(job: Pick<QueuedJob, 'tags'>, runners: Pick<Runner, 'state' | 'tags'>[]): string | null {
  const live = runners.filter(r => r.state === 'online')
  const want = job.tags ?? [], has = (r: Pick<Runner, 'tags'>, t: string) => (r.tags ?? []).includes(t)
  if (!want.length) return null
  if (live.some(r => want.every(t => has(r, t)))) return null
  const missing = want.filter(t => !live.some(r => has(r, t)))
  if (missing.length) return `no runner has label ${missing.join(', ')}`
  return `no single runner has all of ${want.join(' + ')}`
}
export function queueView(o: Pick<Overview, 'queued' | 'clusters' | 'unplaced'>): Array<QueuedJob & { problem: string | null }> {
  const rs = [...(o.clusters ?? []).flatMap(g => (g.nodes ?? []).flatMap(n => n.runners ?? [])), ...(o.unplaced ?? [])]
  return (o.queued ?? []).map(j => ({ ...j, tags: j.tags ?? [], problem: labelMismatch(j, rs) }))
}

// ── Packets: only what really changed between two polls ───────────────────────
export interface Held { id: number; name: string; project: string; nodeKey: string; elapsedSec: number | null }
export type Snapshot = { readAt: number; held: Map<number, Held>; outcome: Map<number, 'passed' | 'failed'> }
export type PacketEvent =
  | { kind: 'start'; jobId: number; name: string; nodeKey: string }
  | { kind: 'finish'; jobId: number; name: string; nodeKey: string; ok: boolean; tookSec: number | null }

export function snapshotOf(o: Overview): Snapshot {
  const held = new Map<number, Held>()
  for (const n of placeNodes(o)) for (const r of n.runners) for (const j of r.jobs ?? []) held.set(j.id, { id: j.id, name: j.name, project: j.project.name, nodeKey: n.key, elapsedSec: j.elapsedSec })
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

// ── Warnings about a runner's labels ─────────────────────────────────────────
/** The label sets jobs ask for (every job the page has read, plus the waiting queue), lower-cased. Empty sets are jobs that ask for none. */
export function jobAsks(o: Pick<Overview, 'projects' | 'queued'>): string[][] {
  const sets = o.projects.flatMap(p => p.pipelines.flatMap(pl => pl.stages.flatMap(st => st.jobs))).map(j => j.tags.map(t => t.toLowerCase()))
  return [...sets, ...(o.queued ?? []).map(j => j.tags.map(t => t.toLowerCase()))]
}
export interface RunnerWarning { kind: 'idle' | 'no-cpu'; text: string; /** The label list a fix button would set, or null when no fix applies. */ fix: string[] | null }
const INFRA_LABEL = /^(hyperprox|home|slots-\d+|remote-.*)$/

/** Plain warnings for one runner: it matches no job anyone asks for, or it is online without the `cpu` label. Offline and paused runners are not warned about. */
export function runnerWarnings(r: Runner, asks: string[][]): RunnerWarning[] {
  if (r.state !== 'online') return []
  const own = r.tags.map(t => t.toLowerCase())
  const noCpu = !own.includes('cpu')
  const fix = noCpu ? [...r.tags, 'cpu'] : null
  const out: RunnerWarning[] = []
  if (asks.length > 0 && own.length > 0) {
    const canTake = (a: string[]) => (a.length === 0 ? r.runUntagged === true : a.every(t => own.includes(t)))
    if (!asks.some(canTake)) {
      const wanted = [...new Set(asks.flat())]
      const unasked = own.filter(t => !wanted.includes(t))
      const x = unasked.filter(t => !INFRA_LABEL.test(t))
      const named = x.length ? x : unasked
      out.push({ kind: 'idle', text: `This runner will sit idle: no job asks for label${named.length > 1 ? 's' : ''} ${named.join(', ')}.${wanted.length ? ` Jobs ask for ${wanted.slice(0, 4).join(', ')}.` : ''}`, fix: wanted.includes('cpu') ? fix : null })
    }
  }
  if (noCpu) out.push({ kind: 'no-cpu', text: 'This runner has no cpu label, so jobs that ask for cpu skip it.', fix })
  return out
}

// ── Layout: where each node sits, for a wide and a narrow map ────────────────
export interface Pos { x: number; y: number; k: number }
export interface Layout {
  vb: [number, number]; hub: Pos; orbit: number
  pos: Map<string, Pos>; home: [number, number, number, number]; remote: [number, number, number, number] | null
  bound: { vert: true; x: number } | { vert: false; y: number } | null
  wires: Wire[]
  /** The narrow map only: what stands beside each node's circle. */
  rows: Map<string, Row> | null
}
/** A drawn stretch of link, and the nodes whose jobs travel over it. */
export interface Wire { pts: Array<[number, number]>; keys: string[] }
/** One node's row on the narrow map: a ring and the whole name for every running job, small rings for the free slots. */
export interface Row { jobs: Array<{ job: RunnerJob; x: number; y: number; lines: string[]; box: Box }>; free: Array<{ x: number; y: number }>; more: { n: number; x: number; y: number } | null }
type Frame = Omit<Layout, 'wires' | 'rows'>
/** Radius from cores alone: bigger with more cores, held between a readable minimum and a maximum. */
export const coreRadius = (cores: number | null): number => (cores === null ? 44 : Math.max(42, Math.min(64, 30 + cores * 2.2)))

export interface NameFit { lines: string[]; size: number; fits: boolean }
const CHAR = 0.52 // width of one capital in the name face, in em, letter spacing included
export const STATS_H = 27 // the two figure lines under the name
/** Split a name into two balanced lines at a space, or through the middle when it is one word. */
function splitTwo(name: string): string[] {
  const words = name.split(/\s+/).filter(Boolean)
  if (words.length < 2) { const h = Math.ceil(name.length / 2); return [name.slice(0, h), name.slice(h)].filter(Boolean) }
  let best = [name, ''], gap = Infinity
  for (let i = 1; i < words.length; i++) { const a = words.slice(0, i).join(' '), b = words.slice(i).join(' '), d = Math.abs(a.length - b.length); if (d < gap) { gap = d; best = [a, b] } }
  return best
}
/** The room inside a circle of radius r for one text line of a block centred on it: the chord at the line's farthest edge. */
export const chord = (r: number, blockH: number, lineH: number, row: number): number => {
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

export const allPaused = (n: Pick<NetNode, 'runners'>): boolean => n.runners.length > 0 && n.runners.every(r => r.state === 'paused')

/** Names of nodes a core link passes too close to (within the node's ring and a little more). Empty means every link is clear. */
export function crossings(nodes: NetNode[], l: Layout): Array<{ link: string; node: string; gap: number }> {
  const out: Array<{ link: string; node: string; gap: number }> = []
  for (const a of nodes) for (const b of nodes) {
    const B = l.pos.get(b.key); if (b === a || !B) continue
    const d = Math.min(...linkSegs([a], l).map(g => {
      const vx = g.x2 - g.x1, vy = g.y2 - g.y1, t = Math.max(0, Math.min(1, ((B.x - g.x1) * vx + (B.y - g.y1) * vy) / (vx * vx + vy * vy || 1)))
      return Math.hypot(g.x1 + t * vx - B.x, g.y1 + t * vy - B.y)
    })), room = nodeRadius(b.cores, b.label) * B.k + 8
    if (d < room) out.push({ link: a.key, node: b.key, gap: Math.round(d - room) })
  }
  return out
}

/** Clear space kept between the top of the map (just under the legend row) and the top of any zone box or ring. */
export const TOP_CLEAR = 30
/** Room kept between a node's drawing (ring, halo, ports, their leader lines) and the border of its zone box. */
export const ZONE_PAD = 24
/** How far from its centre a node's drawing reaches: ring, halo, job ports with their leader lines, the PAUSED tag and the "more slots" note. */
export const nodeReach = (n: Pick<NetNode, 'cores' | 'label' | 'ports'>): number => nodeRadius(n.cores, n.label) + (n.ports > 8 ? 56 : 38)
/** Every zone box grown to hold each of its nodes with ZONE_PAD to spare, and the map grown to hold the boxes. Nodes are never moved or shrunk. */
function fitZones(nodes: NetNode[], l: Frame): Frame {
  const grow = (z: Layout['home'], list: NetNode[]): Layout['home'] => {
    let x0 = z[0], y0 = z[1], x1 = z[0] + z[2], y1 = z[1] + z[3]
    for (const n of list) { const P = l.pos.get(n.key); if (!P) continue; const R = nodeReach(n) * P.k; x0 = Math.min(x0, P.x - R - ZONE_PAD); y0 = Math.min(y0, P.y - R - ZONE_PAD); x1 = Math.max(x1, P.x + R + ZONE_PAD); y1 = Math.max(y1, P.y + R + ZONE_PAD) }
    return [Math.floor(x0), Math.floor(y0), Math.ceil(x1 - x0), Math.ceil(y1 - y0)]
  }
  const home = grow(l.home, nodes.filter(n => n.zone !== 'remote')), remote = l.remote ? grow(l.remote, nodes.filter(n => n.zone === 'remote')) : null
  const bottom = Math.max(l.vb[1], home[1] + home[3] + 14, remote ? remote[1] + remote[3] + 14 : 0)
  return { ...l, home, remote, vb: [l.vb[0], bottom] }
}
/** Move the whole drawing down so the highest zone box or ring is TOP_CLEAR below the legend. */
function clearTop(nodes: NetNode[], l: Frame): Frame {
  const top = Math.min(l.home[1], l.remote ? l.remote[1] : Infinity, ...nodes.map(n => { const P = l.pos.get(n.key); return P ? P.y - nodeReach(n) * P.k : Infinity }), l.hub.y - 80 * l.hub.k)
  const dy = Math.max(0, Math.ceil(TOP_CLEAR - top))
  if (!dy) return l
  const pos = new Map<string, Pos>(); l.pos.forEach((P, k) => pos.set(k, { ...P, y: P.y + dy }))
  const mv = (z: Layout['home']): Layout['home'] => [z[0], z[1] + dy, z[2], z[3]]
  return { ...l, vb: [l.vb[0], l.vb[1] + dy], hub: { ...l.hub, y: l.hub.y + dy }, pos, home: mv(l.home), remote: l.remote ? mv(l.remote) : null }
}
export function layout(nodes: NetNode[], narrow: boolean): Layout {
  if (narrow) return rowLayout(nodes)
  const l = clearTop(nodes, fitZones(nodes, wideLayout(nodes)))
  return { ...l, rows: null, wires: nodes.map(n => { const P = l.pos.get(n.key)!; return { pts: [[l.hub.x, l.hub.y], [P.x, P.y]], keys: [n.key] } }) }
}
function wideLayout(nodes: NetNode[]): Frame {
  const homeish = nodes.filter(n => n.zone !== 'remote'), rem = nodes.filter(n => n.zone === 'remote')
  const pos = new Map<string, Pos>()
  const rad = (n: NetNode) => nodeRadius(n.cores, n.label)
  const W = rem.length ? 1200 : 880, H = 600, hub = { x: 440, y: 300, k: 1 }
  const n = homeish.length
  // Spread evenly round the whole core, so no quarter of the map is left empty.
  // With a remote, a clear corridor (+-36 degrees) is left on the core's right so its link never crosses a home node.
  homeish.forEach((nd, i) => {
    const deg = rem.length ? 36 + ((i + 0.5) * 288) / n : n === 1 ? -20 : -110 - 180 / n + (i * 360) / n
    const a = (deg * Math.PI) / 180
    pos.set(nd.key, { x: Math.round(hub.x + 250 * Math.cos(a)), y: Math.round(hub.y + 185 * Math.sin(a)), k: 1 })
  })
  // The remote zone is only as tall as its nodes need, centred on the core.
  let remote: Layout['remote'] = null
  if (rem.length) {
    const rr = Math.max(...rem.map(rad)), sp = Math.min(2 * (rr + 42), (H - 100) / rem.length), h = rem.length * sp + 20
    rem.forEach((nd, i) => pos.set(nd.key, { x: 1050, y: Math.round(hub.y + (i - (rem.length - 1) / 2) * sp), k: 1 }))
    remote = [930, Math.round(hub.y - h / 2), 240, Math.round(h)]
  }
  return { vb: [W, H], hub, orbit: 114, pos, home: [30, 40, 835, 520], remote, bound: rem.length ? { vert: true, x: 892 } : null }
}

// The narrow map: the core on top, a spine down the left edge, and one node per row with its jobs listed beside its circle.
/** Text size of a job's name on the narrow map, in map units. */
export const ROW_FONT = 12
const SPINE = 30, RIM = 10 /* the use ring round a circle */, RIGHT = 378, ITEM_GAP = 6, SLOT_STEP = 19, FREE_ROWS = 2
/** A job's whole name, on up to three lines. A shard's "1/4" is never split; only a third line that is still too long is shortened. */
export function wrapJob(name: string, max: number, lines = 3): string[] {
  const n = name.trim()
  if (n.length <= max || lines === 1) return [abbrevJob(n, max)]
  const word = /^.*[-_.:\s]/.exec(n.slice(0, max))?.[0].length ?? 0, cut = word < max / 2 ? max : word
  return [n.slice(0, cut).trim(), ...wrapJob(n.slice(cut), max, lines - 1)]
}
/** A row's jobs and free slots, stacked round y = 0, and half the height they take. */
function rowOf(n: NetNode, x: number): { row: Row; half: number } {
  const left = x + 16, max = Math.floor((RIGHT - left - 10) / (ROW_FONT * 0.61)), perLine = Math.floor((RIGHT - x) / SLOT_STEP)
  const jobs = n.runners.flatMap(r => r.jobs ?? []).sort((a, b) => a.id - b.id).map(job => ({ job, lines: wrapJob(job.name, max) }))
  const free = Math.max(0, n.ports - jobs.length), shown = Math.min(free, FREE_ROWS * perLine)
  const row: Row = { jobs: [], free: [], more: null }
  let y = 0
  const next = (h: number) => { const mid = y + h / 2; y += h + ITEM_GAP; return mid }
  for (const { job, lines } of jobs) {
    const h = lines.length * 15 + 7, mid = next(h)
    row.jobs.push({ job, lines, x, y: mid, box: { x: left, y: mid - h / 2, w: Math.max(...lines.map(l => labelWidth(l, ROW_FONT))), h } })
  }
  for (let i = 0; i < shown; i += perLine) { const mid = next(14); for (let k = i; k < Math.min(shown, i + perLine); k++) row.free.push({ x: x + (k - i) * SLOT_STEP, y: mid }) }
  if (free > shown) row.more = { n: free - shown, x: x - 7, y: next(12) }
  return { row, half: (y - ITEM_GAP) / 2 }
}
const lower = (r: Row, dy: number): Row => ({
  jobs: r.jobs.map(j => ({ ...j, y: j.y + dy, box: { ...j.box, y: j.box.y + dy } })), free: r.free.map(f => ({ ...f, y: f.y + dy })), more: r.more && { ...r.more, y: r.more.y + dy },
})
function rowLayout(nodes: NetNode[]): Layout {
  const pos = new Map<string, Pos>(), rows = new Map<string, Row>(), wires: Wire[] = []
  const rad = (n: NetNode) => nodeRadius(n.cores, n.label) + RIM, widest = Math.max(0, ...nodes.map(rad))
  const cx = SPINE + 14 + widest, jobX = cx + widest + 26
  const hub: Pos = { x: 200, y: TOP_CLEAR + 88, k: 0.8 }
  const homeish = nodes.filter(n => n.zone !== 'remote'), rem = nodes.filter(n => n.zone === 'remote'), order = [...homeish, ...rem]
  let from: Wire['pts'] = [[hub.x, hub.y], [SPINE, hub.y]]
  /** Stack these nodes from y down; the answer is where their zone box ends. */
  const stack = (list: NetNode[], y: number): number => {
    for (const n of list) {
      const { row, half } = rowOf(n, jobX), r = rad(n), cy = Math.round(y + Math.max(half, r + (allPaused(n) ? 26 : 0)))
      pos.set(n.key, { x: cx, y: cy, k: 1 }); rows.set(n.key, lower(row, cy - half))
      wires.push({ pts: [...from, [SPINE, cy]], keys: order.slice(order.indexOf(n)).map(m => m.key) }, { pts: [[SPINE, cy], [cx - r + RIM, cy]], keys: [n.key] })
      from = [[SPINE, cy]]; y = Math.ceil(cy + Math.max(half, r)) + 24
    }
    return y - 4
  }
  const homeEnd = stack(homeish, hub.y + 88), home: Layout['home'] = [14, TOP_CLEAR, 372, homeEnd - TOP_CLEAR]
  const l = { hub, orbit: 80, pos, home, wires, rows }
  if (!rem.length) return { ...l, vb: [400, homeEnd + 14], remote: null, bound: null }
  const top = homeEnd + 38, end = stack(rem, top + 48)
  return { ...l, vb: [400, end + 14], remote: [14, top, 372, end - top], bound: { vert: false, y: homeEnd + 24 } }
}

/** The links from the core to these nodes, as segments the labels must keep clear of. */
export function linkSegs(nodes: Array<Pick<NetNode, 'key'>>, l: Layout, pad = 5): Seg[] {
  return l.wires.filter(w => nodes.some(n => w.keys.includes(n.key))).flatMap(w => w.pts.slice(1).map(([x2, y2], i) => ({ x1: w.pts[i][0], y1: w.pts[i][1], x2, y2, pad })))
}
/** The way from the core to a node along its links, as an SVG path; `back` is the same way home. */
export function route(key: string, l: Layout, back = false): string {
  const pts = l.wires.filter(w => w.keys.includes(key)).flatMap((w, i) => (i ? w.pts.slice(1) : w.pts))
  return `M${(back ? pts.reverse() : pts).map(([x, y]) => `${x} ${y}`).join(' L')}`
}

/** The "INTERNET / TUNNEL" label: centred in the longest stretch of the divider that no link crosses, kept inside the map, short form when only a short stretch is free. */
export interface BoundLabel { text: string; /** Anchor (centre of the text's baseline) in map units. */ x: number; y: number; vert: boolean; box: Box }
export function boundLabel(nodes: NetNode[], l: Layout): BoundLabel | null {
  const b = l.bound; if (!b) return null
  const lo = b.vert ? 34 : 18, hi = b.vert ? l.vb[1] - 34 : l.vb[0] - 18, G = 12
  const cuts = linkSegs(nodes.filter(n => n.zone === 'remote'), l).flatMap(({ x1, y1, x2, y2 }) => {
    const t = b.vert ? (b.x - x1) / (x2 - x1 || 1) : (b.y - y1) / (y2 - y1 || 1)
    return t > 0 && t < 1 ? [b.vert ? y1 + t * (y2 - y1) : x1 + t * (x2 - x1)] : []
  }).sort((p, q) => p - q)
  const spans: Array<[number, number]> = []; let from = lo
  for (const c of cuts) { if (c - G > from) spans.push([from, c - G]); from = Math.max(from, c + G) }
  if (hi > from) spans.push([from, hi])
  const FULL = 'INTERNET / TUNNEL', SHORT = 'TUNNEL', per = 6.7
  const fit = (text: string) => spans.filter(([a, z]) => z - a >= text.length * per + 8)
  const text = fit(FULL).length ? FULL : fit(SHORT).length ? SHORT : null
  if (!text) return null
  const len = text.length * per, pool = fit(text)
  const [a, z] = pool.reduce((m, s) => (s[1] - s[0] > m[1] - m[0] ? s : m)), mid = (a + z) / 2
  return b.vert
    ? { text, x: b.x - 10, y: mid, vert: true, box: { x: b.x - 20, y: mid - len / 2, w: 16, h: len } }
    : { text, x: mid - len / 2, y: b.y - 8, vert: false, box: { x: mid - len / 2, y: b.y - 19, w: len, h: 14 } }
}

/** Where a job port sits on a node's circle: spread evenly round the ring, leaving a gap where the link to the core arrives (angles in radians, node-local). */
export function portSpot(r: number, towardHub: { dx: number; dy: number }, i: number, count: number): { x: number; y: number; ca: number; sa: number } {
  const GAP = 40, arc = 360 - 2 * GAP, base = Math.atan2(towardHub.dy, towardHub.dx) // base points away from the core
  const a = base + ((-arc / 2 + ((i + 0.5) * arc) / Math.max(1, count)) * Math.PI) / 180
  return { x: (r + 25) * Math.cos(a), y: (r + 25) * Math.sin(a), ca: Math.cos(a), sa: Math.sin(a) }
}


// ── Labels: short names, and a place for each that touches nothing ────────────
const JOB_WORDS: Record<string, string> = { typecheck: 'tc', integration: 'int', frontend: 'fe', backend: 'be', deploy: 'dep', package: 'pkg', release: 'rel', coverage: 'cov', screenshots: 'shots', e2e: 'e2e' }
/** A job's name short enough for a map label. The tail that tells shards apart ("1/4", "#2") is never cut; "typecheck-api" is only shortened when it must be. */
export function abbrevJob(name: string, max = 16): string {
  const n = name.trim()
  if (n.length <= max) return n
  const m = /^(.*?)(\s+\d+(?:\/\d+)?|\s*#\d+)$/.exec(n)
  const tail = m ? m[2] : '', parts = (m ? m[1] : n).split(/([-_./ ])/)
  const len = () => parts.join('').length + tail.length
  for (let i = 0; i < parts.length && len() > max; i += 2) { const w = JOB_WORDS[parts[i].toLowerCase()]; if (w) parts[i] = w }
  while (len() > max) {
    let k = -1
    for (let i = 0; i < parts.length; i += 2) if (parts[i].length > 3 && (k < 0 || parts[i].length > parts[k].length)) k = i
    if (k < 0) break
    parts[k] = parts[k].slice(0, -1)
  }
  if (len() <= max) return parts.join('') + tail
  const base = parts.join('')
  return `${base.slice(0, Math.max(2, max - tail.length - 1))}…${tail}`
}

export interface Box { x: number; y: number; w: number; h: number }
export type Seg = { x1: number; y1: number; x2: number; y2: number; pad: number }
export type Shape = (Box & { r?: undefined }) | { x: number; y: number; r: number; w?: undefined; h?: undefined } | Seg
/** True when any point of the segment lies within `pad` of the box. Sampled every 3 units, which is finer than any pad used. */
export function segHitsBox(g: Seg, b: Box, pad = g.pad): boolean {
  const n = Math.max(1, Math.ceil(Math.hypot(g.x2 - g.x1, g.y2 - g.y1) / 3))
  for (let i = 0; i <= n; i++) {
    const x = g.x1 + ((g.x2 - g.x1) * i) / n, y = g.y1 + ((g.y2 - g.y1) * i) / n
    if (x > b.x - pad && x < b.x + b.w + pad && y > b.y - pad && y < b.y + b.h + pad) return true
  }
  return false
}
const boxHit = (a: Box, b: Box, pad = 2) => a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad
const shapeHit = (b: Box, s: Shape): boolean => {
  if ('x2' in s) return segHitsBox(s, b)
  if (s.r === undefined) return boxHit(b, s as Box)
  const cx = Math.max(b.x, Math.min(s.x, b.x + b.w)), cy = Math.max(b.y, Math.min(s.y, b.y + b.h))
  return (cx - s.x) ** 2 + (cy - s.y) ** 2 < s.r * s.r
}
const inside = (b: Box, w: Box) => b.x >= w.x && b.y >= w.y && b.x + b.w <= w.x + w.w && b.y + b.h <= w.y + w.h
export interface LabelReq { id: string; w: number; h: number; ax: number; ay: number; cands: Array<{ dx: number; dy: number }>; bounds?: Box }
/** Greedy: each label in turn takes its first candidate that stays inside its zone and touches no reserved shape or earlier label. null = no room, so hide it (a tooltip still names it). */
export function placeLabels(reqs: LabelReq[], reserved: Shape[]): Map<string, Box | null> {
  const out = new Map<string, Box | null>(), taken: Box[] = []
  for (const q of reqs) {
    let pick: Box | null = null
    for (const c of q.cands) {
      const b: Box = { x: q.ax + c.dx, y: q.ay + c.dy, w: q.w, h: q.h }
      if (q.bounds && !inside(b, q.bounds)) continue
      if (reserved.some(s => shapeHit(b, s)) || taken.some(t => boxHit(b, t))) continue
      pick = b; break
    }
    out.set(q.id, pick); if (pick) taken.push(pick)
  }
  return out
}
/** Where a port's label may go, best first: out along the port's own direction, then the other side (the edge flip), then above or below. */
export function portLabelCands(w: number, h: number, ca: number, sa: number): Array<{ dx: number; dy: number }> {
  const R = { dx: 14, dy: -h / 2 }, Lf = { dx: -14 - w, dy: -h / 2 }, D = { dx: -w / 2, dy: 13 }, U = { dx: -w / 2, dy: -13 - h }
  const side = ca >= 0 ? [R, Lf] : [Lf, R], vert = sa >= 0 ? [D, U] : [U, D]
  const nudged = side.flatMap(c => [{ dx: c.dx, dy: c.dy - h }, { dx: c.dx, dy: c.dy + h }])
  return Math.abs(ca) > 0.5 ? [...side, ...vert, ...nudged] : [...vert, ...side, ...nudged]
}
/** A label's width in map units: the mono face is about 0.61 em per character, plus the pill's padding. */
export const labelWidth = (text: string, size = 10): number => Math.ceil(text.length * size * 0.61 + 10)
