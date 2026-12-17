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
  vb: [number, number]; hub: Pos; orbit: number; amber: { x: number; y: number }
  pos: Map<string, Pos>; home: [number, number, number, number]; remote: [number, number, number, number] | null
  bound: { vert: true; x: number } | { vert: false; y: number } | null
}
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

/** Names of nodes a core link passes too close to (within the node's ring and a little more). Empty means every link is clear. */
export function crossings(nodes: NetNode[], l: Layout): Array<{ link: string; node: string; gap: number }> {
  const out: Array<{ link: string; node: string; gap: number }> = [], h = l.hub
  for (const a of nodes) {
    const A = l.pos.get(a.key); if (!A) continue
    const vx = A.x - h.x, vy = A.y - h.y, len2 = vx * vx + vy * vy || 1
    for (const b of nodes) {
      if (b === a) continue
      const B = l.pos.get(b.key); if (!B) continue
      const t = Math.max(0, Math.min(1, ((B.x - h.x) * vx + (B.y - h.y) * vy) / len2))
      const d = Math.hypot(h.x + t * vx - B.x, h.y + t * vy - B.y), room = nodeRadius(b.cores, b.label) * B.k + 8
      if (d < room) out.push({ link: a.key, node: b.key, gap: Math.round(d - room) })
    }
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
function fitZones(nodes: NetNode[], l: Layout): Layout {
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
function clearTop(nodes: NetNode[], l: Layout): Layout {
  const top = Math.min(l.home[1], l.remote ? l.remote[1] : Infinity, ...nodes.map(n => { const P = l.pos.get(n.key); return P ? P.y - nodeReach(n) * P.k : Infinity }), l.hub.y - 80 * l.hub.k)
  const dy = Math.max(0, Math.ceil(TOP_CLEAR - top))
  if (!dy) return l
  const pos = new Map<string, Pos>(); l.pos.forEach((P, k) => pos.set(k, { ...P, y: P.y + dy }))
  const mv = (z: Layout['home']): Layout['home'] => [z[0], z[1] + dy, z[2], z[3]]
  return { ...l, vb: [l.vb[0], l.vb[1] + dy], hub: { ...l.hub, y: l.hub.y + dy }, amber: { ...l.amber, y: l.amber.y + dy }, pos, home: mv(l.home), remote: l.remote ? mv(l.remote) : null, bound: l.bound && !l.bound.vert ? { ...l.bound, y: l.bound.y + dy } : l.bound }
}
export function layout(nodes: NetNode[], narrow: boolean): Layout { return clearTop(nodes, fitZones(nodes, rawLayout(nodes, narrow))) }
function rawLayout(nodes: NetNode[], narrow: boolean): Layout {
  const homeish = nodes.filter(n => n.zone !== 'remote'), rem = nodes.filter(n => n.zone === 'remote')
  const pos = new Map<string, Pos>()
  const rad = (n: NetNode) => nodeRadius(n.cores, n.label)
  if (!narrow) {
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
    return { vb: [W, H], hub, orbit: 114, amber: { x: hub.x - 215, y: hub.y + 70 }, pos, home: [30, 40, 835, 520], remote, bound: rem.length ? { vert: true, x: 892 } : null }
  }
  const K = 0.9, ROW = 200
  // A side column sits at 100 / 300, or further in when a big node's drawing would come nearer than ZONE_PAD to the zone's edge (4 / 396: the zone box grows out to there).
  const side = (nd: NetNode, left: boolean) => (left ? Math.max(100, 4 + ZONE_PAD + nodeReach(nd) * K) : Math.min(300, 396 - ZONE_PAD - nodeReach(nd) * K))
  // With a remote, every home node sits above the core, so the link down to the remote row crosses none of them.
  const above = homeish.filter((_, i) => rem.length || i % 2 === 0), below = rem.length ? [] : homeish.filter((_, i) => i % 2 === 1)
  // With a remote the odd one out goes in the row farthest from the core, so no link to a nearer row passes it.
  const row = (list: NetNode[], y0: number) => list.forEach((nd, i) => {
    const off = rem.length && list.length % 2 ? 1 : 0, j = i + off, r = Math.floor(j / 2), inRow = off ? (r === 0 ? 1 : 2) : Math.min(2, list.length - r * 2)
    pos.set(nd.key, { x: inRow === 1 ? 200 : side(nd, j % 2 === 0), y: y0 + r * ROW, k: K })
  })
  const ar = Math.ceil(above.length / 2), br = Math.ceil(below.length / 2)
  const y0 = 160, hubY = ar ? y0 + (ar - 1) * ROW + 160 : 120
  row(above, y0); row(below, hubY + 160)
  const lastY = br ? hubY + 160 + (br - 1) * ROW : hubY
  const homeBottom = lastY + 110
  let bound: Layout['bound'] = null, remote: Layout['remote'] = null, H = homeBottom + 14
  if (rem.length) {
    const by = homeBottom + 22, ry = by + 14
    rem.forEach((nd, i) => { const r = Math.floor(i / 2), inRow = Math.min(2, rem.length - r * 2); pos.set(nd.key, { x: inRow === 1 ? 200 : side(nd, i % 2 === 0), y: ry + 110 + r * ROW, k: K }) })
    const rr = Math.ceil(rem.length / 2), rh = 150 + rr * ROW - 40
    bound = { vert: false, y: by }; remote = [14, ry, 372, rh]; H = ry + rh + 14
  }
  return { vb: [400, H], hub: { x: 200, y: hubY, k: 0.8 }, orbit: 80, amber: { x: 296, y: hubY + 70 }, pos, home: [14, 36, 372, homeBottom - 36], remote, bound }
}

/** Every link from the core to a node, as a segment the labels must keep clear of. */
export function linkSegs(nodes: NetNode[], l: Layout, pad = 5): Seg[] {
  return nodes.flatMap(n => { const P = l.pos.get(n.key); return P ? [{ x1: l.hub.x, y1: l.hub.y, x2: P.x, y2: P.y, pad }] : [] })
}

/** The "GITLAB" label under (or over) the core is 70 x 18 in the core's own units. */
export const CAP_W = 70, CAP_H = 18
export interface Caption { box: Box; /** Centre of the caption's top edge, where its drawing group is anchored. */ cx: number; top: number }
/** Where the core's caption goes: outside the orbit of waiting-job pips, in the widest gap between links, clear of every node, the zone caption and the "+n" pill. Falls back to the ring between core and orbit when nothing outside is clear. */
export function hubCaption(nodes: NetNode[], l: Layout, extra: Box[] = []): Caption {
  const h = l.hub, k = h.k, w = CAP_W * k, ht = CAP_H * k, segs = linkSegs(nodes, l, 0)
  const zone: Box = { x: l.home[0] + 8, y: l.home[1] + 8, w: l.home[2] - 16, h: l.home[3] - 16 }
  const more: Box = { x: h.x + (l.orbit + 24) * k * Math.cos((-48 * Math.PI) / 180) - 19, y: h.y + (l.orbit + 24) * k * Math.sin((-48 * Math.PI) / 180) - 10.5, w: 38, h: 21 }
  const keep: Box[] = [more, { x: l.home[0] + 14, y: l.home[1] + 8, w: 130, h: 26 }, ...extra]
  const discs = nodes.flatMap(n => { const P = l.pos.get(n.key); return P ? [{ x: P.x, y: P.y, r: (nodeRadius(n.cores, n.label) + 42) * P.k }] : [] })
  type Cand = { box: Box; ok: boolean; gap: number; pref: number }
  const cands: Cand[] = []
  // The core IS GitLab, so its name goes straight under it, else straight over it, centred; only when both are crossed does it slide sideways.
  for (const up of [false, true]) for (const dx of [0, -10, 10, -20, 20, -30, 30, -40, 40, -50, 50, -60, 60]) {
    const box: Box = { x: h.x + dx * k - w / 2, y: up ? h.y - 76 * k - ht : h.y + 76 * k, w, h: ht }
    const gap = Math.min(...segs.map(sg => segGap(sg, box)), 60)
    const inZone = box.x >= zone.x && box.y >= zone.y && box.x + box.w <= zone.x + zone.w && box.y + box.h <= zone.y + zone.h
    const free = !discs.some(c => shapeHit(box, c)) && !keep.some(kb => boxHit(box, kb, 4))
    cands.push({ box, ok: inZone && free && gap >= 8, gap, pref: 5 - Math.abs(dx) / 40 - (up ? 0.3 : 0) })
  }
  for (const clear of [(l.orbit + 12) * k, 78 * k]) for (let deg = 0; deg < 360; deg += 6) {
    const a = (deg * Math.PI) / 180, ux = Math.cos(a), uy = Math.sin(a)
    let d = clear
    const at = (dd: number): Box => ({ x: h.x + ux * dd - w / 2, y: h.y + uy * dd - ht / 2, w, h: ht })
    // nearest centre distance at which the box clears the circle of radius `clear`
    for (; d < 400; d += 2) { const b = at(d), cx = Math.max(b.x, Math.min(h.x, b.x + b.w)), cy = Math.max(b.y, Math.min(h.y, b.y + b.h)); if (Math.hypot(cx - h.x, cy - h.y) >= clear) break }
    const box = at(d), gap = Math.min(...segs.map(sg => segGap(sg, box)), 60)
    const inZone = box.x >= zone.x && box.y >= zone.y && box.x + box.w <= zone.x + zone.w && box.y + box.h <= zone.y + zone.h
    const free = !discs.some(c => shapeHit(box, c)) && !keep.some(kb => boxHit(box, kb, 4))
    // prefer straight below, then to either side, over above
    const pref = -Math.abs(((deg - 90 + 540) % 360) - 180) / 180
    cands.push({ box, ok: inZone && free && gap >= 8, gap, pref: pref + (clear === 78 * k ? -2 : 0) })
  }
  const pick = (list: Cand[]) => list.reduce((b, c) => (c.pref + Math.min(c.gap, 24) / 24 > b.pref + Math.min(b.gap, 24) / 24 ? c : b))
  const best = cands.some(c => c.ok) ? pick(cands.filter(c => c.ok)) : pick(cands)
  return { box: best.box, cx: best.box.x + w / 2, top: best.box.y }
}

/** The "INTERNET / TUNNEL" label: centred in the longest stretch of the divider that no link crosses, kept inside the map, short form when only a short stretch is free. */
export interface BoundLabel { text: string; /** Anchor (centre of the text's baseline) in map units. */ x: number; y: number; vert: boolean; box: Box }
export function boundLabel(nodes: NetNode[], l: Layout): BoundLabel | null {
  const b = l.bound; if (!b) return null
  const h = l.hub, rem = nodes.filter(n => n.zone === 'remote').flatMap(n => { const P = l.pos.get(n.key); return P ? [P] : [] })
  const lo = b.vert ? 34 : 18, hi = b.vert ? l.vb[1] - 34 : l.vb[0] - 18, G = 12
  const cuts = rem.flatMap(P => {
    const t = b.vert ? (b.x - h.x) / (P.x - h.x || 1) : (b.y - h.y) / (P.y - h.y || 1)
    return t > 0 && t < 1 ? [b.vert ? h.y + t * (P.y - h.y) : h.x + t * (P.x - h.x)] : []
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
/** The nearest any point of the segment comes to the box (0 when it touches), capped at `cap`. */
const segGap = (g: Seg, b: Box, cap = 60): number => {
  const n = Math.max(1, Math.ceil(Math.hypot(g.x2 - g.x1, g.y2 - g.y1) / 3)); let best = cap
  for (let i = 0; i <= n; i++) {
    const x = g.x1 + ((g.x2 - g.x1) * i) / n, y = g.y1 + ((g.y2 - g.y1) * i) / n
    best = Math.min(best, Math.hypot(Math.max(b.x - x, 0, x - b.x - b.w), Math.max(b.y - y, 0, y - b.y - b.h)))
  }
  return best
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
/** A label's width in map units: the mono face is about 6.1 per character at 10px, plus the pill's padding. */
export const labelWidth = (text: string): number => Math.ceil(text.length * 6.1 + 10)
