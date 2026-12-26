'use client'

// =============================================================================
//  HyperProx — GitLab runner network map
//
//  GitLab is the core, holding the queue; home nodes sit around it, remotes sit beyond the internet line. Each node
//  has a CPU ring (the runner's own use; the node's total as small text) and a port per job slot. Packets travel only
//  when the state really changed between two polls: a job that appeared flies out, a job that vanished flies back
//  with a tick or a cross. Nothing changes, nothing moves (apart from the slow ambient orbit of the queue pips).
// =============================================================================

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import s from './netmap.module.css'
import { busyWord, duration, fixState, jobProgress, liveElapsed, pct, runnerWord, type Overview, type Runner, type RunnerJob } from './logic'
import { ROW_FONT, STATS_H, abbrevJob, allPaused, assignPorts, boundLabel, chord, diffRuns, fitName, labelWidth, jobAsks, labelWords, layout, linkSegs, nodeRadius, nodeStats, placeLabels, placeNodes, portLabelCands, portSpot, queueView, recentFinished, route, runnerWarnings, snapshotOf, type Box, type LabelReq, type NetNode, type PacketEvent, type Row, type Shape, type Snapshot } from './netmap'

type Doer = (body: Record<string, unknown>) => Promise<void>
interface Packet { id: number; jobId: number; name: string; kind: 'out' | 'back'; ok: boolean; d: string; ms: number; pulse: boolean }
interface Tick { id: string; name: string; ok: boolean; where: string | null; tookSec: number | null }
type Sel = { kind: 'node'; key: string } | { kind: 'queue' } | null

const PACKET_MS = 1700
const LH = 15 // a label pill's height
const MAX_PIPS = 8
/**
 * The text inside a node: its name (one or two lines) and the two figure lines, laid out as ONE block from the heights the browser
 * really gives them (so a bigger ring, a wider face or a larger minimum font size cannot push one line onto another) and centred
 * on the ring. A name line wider than the room at its height is shrunk until it fits. Without a browser's text metrics (tests) the
 * estimates in fitName and STATS_H are used.
 */
const GAP = 4
function NodeText({ label, r, stats, col }: { label: string; r: number; stats: [string, string]; col: string }) {
  const f = fitName(label, r), lh = f.size + 3, estBlock = f.lines.length * lh + STATS_H
  const refs = useRef<Array<SVGTextElement | null>>([])
  const [fit, setFit] = useState<{ ys: number[]; ks: number[] } | null>(null)
  useLayoutEffect(() => {
    const els = refs.current.slice(0, f.lines.length + 2)
    const measure = () => {
      if (els.some(e => !e || typeof e.getBBox !== 'function')) return
      els.forEach((e, i) => { e!.style.fontSize = ''; if (i < f.lines.length) e!.style.fontSize = `${f.size}px` })
      const bb = els.map(e => e!.getBBox())
      if (bb.some(b => !(b.height > 0))) return
      const ks = bb.map((b, i) => (i < f.lines.length && b.width > 0 ? Math.min(1, Math.max(0.5, (chord(r, estBlock, lh, i)) / b.width)) : 1))
      const hs = bb.map((b, i) => b.height * ks[i]), total = hs.reduce((t, h) => t + h, 0) + GAP * (bb.length - 1)
      let y = -total / 2
      const ys = bb.map((b, i) => { const base = y - b.y * ks[i]; y += hs[i] + GAP; return base })
      els.forEach((e, i) => { if (i < f.lines.length) e!.style.fontSize = `${f.size * ks[i]}px` })
      setFit({ ys, ks })
    }
    measure(); void document.fonts?.ready.then(measure)
  }, [label, r, f.size, f.lines.length, estBlock, lh])
  const top = -estBlock / 2, est = [...f.lines.map((_, i) => top + (i + 1) * lh - 3), top + f.lines.length * lh + 11, top + f.lines.length * lh + 23]
  const y = (i: number) => fit?.ys[i] ?? est[i], k = (i: number) => fit?.ks[i] ?? 1
  const n = f.lines.length
  return <>
    {f.lines.map((l, i) => <text key={i} ref={e => { refs.current[i] = e }} y={y(i)} className={s.nm} style={{ fontSize: f.size * k(i) }} data-name-line>{l}</text>)}
    <text ref={e => { refs.current[n] = e }} y={y(n)} className={s.nc} style={{ fill: col }} data-stat="runner">{stats[0]}</text>
    <text ref={e => { refs.current[n + 1] = e }} y={y(n + 1)} className={`${s.nc} ${s.sec}`} data-stat="node">{stats[1]}</text>
  </>
}
/** A label on a dark pill with a dark halo, so no link or dash ever shows through the letters. */
function Lbl({ b, lines, tip, size = 10 }: { b: Box; lines: string[]; tip: string; size?: number }) {
  const step = b.h / lines.length
  return (
    <g transform={`translate(${b.x.toFixed(1)} ${b.y.toFixed(1)})`} data-label={lines.join(' ')}>
      <title>{tip}</title>
      <rect width={b.w} height={b.h} rx={4} className={s.lbp} />{lines.map((l, i) => <text key={i} x={5} y={(step * (i + 0.5) + size * 0.33).toFixed(1)} className={s.pl}>{l}</text>)}
    </g>
  )
}
type RunOf = (j: RunnerJob) => ReturnType<typeof jobProgress>
const jobTip = (j: RunnerJob, run: ReturnType<RunOf>) => `${j.name} · ${j.project.name}${run ? ` · ${run.left}` : ''}`
/** A running job: its ring fills with its progress. While its packet is still on the way the dot waits, so the two never lie on each other. */
function JobRing({ col, run, landing }: { col: string; run: ReturnType<RunOf>; landing: boolean }) {
  return <>
    <circle r={9.5} className={s.port} />
    <circle r={4.4} fill={col} filter="url(#nm-bloom)" className={landing ? s.landing : undefined} style={landing ? { animationDuration: `${PACKET_MS}ms` } : undefined} data-dot />
    <circle r={9.5} className={s.parc} style={{ stroke: col }} pathLength={100} strokeDasharray={`${run ? run.pct : 100} 100`} />
  </>
}
/** The narrow map's list beside a node's circle; `from` is the circle's right edge. Every running job shows its name: a phone has no hover. */
export function RowJobs({ row, from, col, runOf, landing }: { row: Row; from: { x: number; y: number }; col: string; runOf: RunOf; landing: Set<number> }) {
  const lead = (x: number, y: number) => { const mid = (from.x + x) / 2; return <path d={`M${from.x} ${from.y} C${mid} ${from.y} ${mid} ${y} ${x} ${y}`} className={s.stub} /> }
  return <>
    {row.jobs.map(({ job: j, x, y, lines, box }) => (
      <g key={j.id} data-port={j.id}>
        {lead(x - 9.5, y)}
        <g transform={`translate(${x} ${y})`}><JobRing col={col} run={runOf(j)} landing={landing.has(j.id)} /></g>
        <Lbl b={box} lines={lines} tip={jobTip(j, runOf(j))} size={ROW_FONT} />
      </g>
    ))}
    {row.free.length > 0 && lead(row.free[0].x - 6, row.free[0].y)}
    {row.free.map((f, i) => <circle key={i} cx={f.x} cy={f.y} r={6} className={s.slot} data-port="" />)}
    {row.more && <text x={row.more.x} y={row.more.y + 4} className={s.slotMore}>+{row.more.n} more slots</text>}
  </>
}

export function NetMap({ o, clock, canFix, act, onDeploy, onOpen }: { o: Overview; clock: { recvAt: number; now: number }; canFix: boolean; act: Doer; onDeploy: () => void; onOpen: (j: RunnerJob) => void }) {
  const wrap = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState(false)
  const [reduce, setReduce] = useState(false)
  const [sel, setSel] = useState<Sel>(null)
  const [packets, setPackets] = useState<Packet[]>([])
  const [ticks, setTicks] = useState<Tick[]>(() => recentFinished(o).map(t => ({ ...t, id: `h${t.id}` })))
  const [flash, setFlash] = useState(0)

  useEffect(() => {
    const el = wrap.current
    if (!el) return
    const ro = new ResizeObserver(() => setNarrow(el.clientWidth < 700))
    ro.observe(el)
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const upd = () => setReduce(mq.matches)
    upd(); mq.addEventListener('change', upd)
    return () => { ro.disconnect(); mq.removeEventListener('change', upd) }
  }, [])

  const nodes = useMemo(() => placeNodes(o), [o])
  const L = useMemo(() => layout(nodes, narrow), [nodes, narrow])
  const queue = useMemo(() => queueView(o), [o])
  const problems = queue.filter(j => j.problem)

  // Which port each running job holds, kept while it runs.
  const portMemo = useRef(new Map<number, { key: string; port: number }>())
  const perNode = useRef(new Map<string, Map<number, number>>())
  const assigned = useMemo(() => {
    const out = new Map<string, Map<number, number>>()
    for (const n of nodes) {
      const ids = n.runners.flatMap(r => (r.jobs ?? []).map(j => j.id)).sort((a, b) => a - b)
      const a = assignPorts(perNode.current.get(n.key) ?? new Map(), ids, n.ports)
      out.set(n.key, a); perNode.current.set(n.key, a)
      for (const [id, p] of a) portMemo.current.set(id, { key: n.key, port: p })
    }
    return out
  }, [nodes])

  const geom = (n: NetNode) => {
    const P = L.pos.get(n.key)!, r = nodeRadius(n.cores, n.label), dx = P.x - L.hub.x, dy = P.y - L.hub.y
    return { P, r, dx, dy, spot: (i: number) => portSpot(r, { dx, dy }, i, Math.min(n.ports, 8)) }
  }

  // The divider's label takes the clearest spot; everything else keeps away from it and from every link.
  const bl = useMemo(() => boundLabel(nodes, L), [nodes, L])

  // Where each running job's name goes: greedy among a few spots, with the core, the nodes, the ports and the captions reserved.
  const labels = useMemo(() => {
    if (L.rows) return new Map<string, Box | null>() // the narrow map keeps a place for every name (RowJobs)
    const { hub: h } = L, reserved: Shape[] = [
      { x: h.x, y: h.y, r: (L.orbit + 16) * h.k }, ...linkSegs(nodes, L),
      { x: L.home[0] + 14, y: L.home[1] + 8, w: 130, h: 26 },
    ]
    if (L.remote) reserved.push({ x: L.remote[0] + 14, y: L.remote[1] + 8, w: 90, h: 26 })
    if (bl) reserved.push(bl.box)
    const reqs: LabelReq[] = []
    for (const n of nodes) {
      const g = geom(n), a = assigned.get(n.key) ?? new Map<number, number>(), k = g.P.k, cnt = Math.min(n.ports, MAX_PIPS)
      reserved.push({ x: g.P.x, y: g.P.y, r: (g.r + 14) * k })
      if (n.ports > MAX_PIPS) reserved.push({ x: g.P.x - 50 * k, y: g.P.y + (g.r + 38) * k, w: 100 * k, h: 16 })
      reserved.push({ x: g.P.x - 30 * k, y: g.P.y - (g.r + 44) * k, w: 60 * k, h: 16 })
      const zone = n.zone === 'remote' ? L.remote : L.home, bounds = zone ? { x: zone[0] + 6, y: zone[1] + 6, w: zone[2] - 12, h: zone[3] - 12 } : undefined
      for (let i = 0; i < cnt; i++) { const sp = g.spot(i); reserved.push({ x: g.P.x + k * sp.x, y: g.P.y + k * sp.y, r: 11 * k }) }
      const byPort = new Map<number, RunnerJob>(); for (const j of n.runners.flatMap(r2 => r2.jobs ?? [])) { const p = a.get(j.id); if (p !== undefined && p < cnt) byPort.set(p, j) }
      for (const [i, j] of [...byPort].sort((x, y) => x[0] - y[0])) {
        const sp = g.spot(i), text = abbrevJob(j.name), w = labelWidth(text)
        reqs.push({ id: String(j.id), w, h: LH, ax: g.P.x + k * sp.x, ay: g.P.y + k * sp.y, cands: portLabelCands(w, LH, sp.ca, sp.sa), bounds })
      }
    }
    return placeLabels(reqs, reserved)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, L, assigned, bl])

  // Packets and the ticker come only from a real change between two polls.
  const prev = useRef<Snapshot | null>(null)
  const seq = useRef(0)
  const geomRef = useRef(geom); geomRef.current = geom
  const nodesRef = useRef(nodes); nodesRef.current = nodes
  const reduceRef = useRef(reduce); reduceRef.current = reduce
  useLayoutEffect(() => { // before the browser paints: a new job's dot must not flash up ahead of its packet
    const snap = snapshotOf(o)
    const ev: PacketEvent[] = diffRuns(prev.current, snap)
    prev.current = snap
    if (!ev.length) return
    const made: Packet[] = []
    const newTicks: Tick[] = []
    for (const e of ev) {
      const n = nodesRef.current.find(x => x.key === e.nodeKey)
      if (!n) continue
      if (e.kind === 'finish') newTicks.push({ id: `f${e.jobId}-${snap.readAt}`, name: e.name, ok: e.ok, where: n.label, tookSec: e.tookSec })
      if (reduceRef.current) continue
      const g = geomRef.current(n), at = portMemo.current.get(e.jobId)
      const sp = g.spot(Math.min(at?.port ?? 0, Math.min(n.ports, 8) - 1))
      const hub = L.hub, px = g.P.x + g.P.k * sp.x, py = g.P.y + g.P.k * sp.y
      const d = L.rows ? route(n.key, L, e.kind === 'finish') : e.kind === 'start' ? `M${hub.x} ${hub.y} L${px.toFixed(1)} ${py.toFixed(1)}` : `M${px.toFixed(1)} ${py.toFixed(1)} L${hub.x} ${hub.y}`
      made.push({ id: ++seq.current, jobId: e.jobId, name: e.name, kind: e.kind === 'start' ? 'out' : 'back', ok: e.kind === 'finish' ? e.ok : true, d, ms: PACKET_MS, pulse: e.kind === 'finish' })
    }
    if (newTicks.length) { const live = new Set(ev.filter(e => e.kind === 'finish').map(e => `h${e.jobId}`)); setTicks(t => [...newTicks, ...t.filter(x => !live.has(x.id))].slice(0, 8)) }
    if (made.length) {
      setPackets(p => [...p, ...made])
      if (made.some(m => m.pulse)) { setFlash(f => f + 1) }
      const ids = new Set(made.map(m => m.id))
      window.setTimeout(() => setPackets(p => p.filter(x => !ids.has(x.id))), PACKET_MS + 300)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [o.readAt])

  const selNode = sel?.kind === 'node' ? nodes.find(n => n.key === sel.key) ?? null : null
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setSel(null) }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [])

  const hasRemote = nodes.some(n => n.zone === 'remote')
  const [W, H] = L.vb
  const orbitN = Math.min(MAX_PIPS, o.hero.queue), more = o.hero.queue - orbitN
  const hub = L.hub
  const hex = (R: number) => [0, 1, 2, 3, 4, 5].map(i => { const a = ((-90 + 60 * i) * Math.PI) / 180; return `${(R * Math.cos(a)).toFixed(1)},${(R * Math.sin(a)).toFixed(1)}` }).join(' ')
  const el = (n: NetNode) => (n.zone === 'remote' ? '#7fb8ff' : n.zone === 'elsewhere' ? '#7d93a6' : '#2fd6e8')
  const empty = nodes.length === 0
  const zoneText = L.rows ? 28 : 22 // beside the narrow map's spine
  const landing = new Set(packets.filter(p => p.kind === 'out').map(p => p.jobId))
  const runOf: RunOf = j => jobProgress(liveElapsed(j.elapsedSec, clock.recvAt, clock.now), j.typicalSec)

  return (
    <div className={`${s.wrap} ${narrow ? s.narrow : ''}`} ref={wrap} data-netmap>
      <div className={s.legend} aria-hidden="true">
        <span><i style={{ background: '#2fd6e8' }} />job going out</span><span><i style={{ background: '#4be39a' }} />passed, coming back</span>
        <span><i style={{ background: '#ff5d6c' }} />failed, coming back</span><span><i style={{ background: '#ffb23e' }} />cannot be placed</span><span className={s.hint}><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 2l9 5.2-4.1 1.2L6.6 13z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" /></svg>tap a node or the queue</span>
        <span className={s.chip}><svg viewBox="0 0 26 16" width="26" height="16" aria-hidden="true"><circle cx="6" cy="8" r="4" fill="none" stroke="currentColor" strokeWidth="1.3" /><circle cx="18" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>ring size = processor cores</span>
        {hasRemote && <button type="button" className={s.add} onClick={onDeploy}>+ Add runner</button>}
      </div>
      {empty ? <p className={s.none}>No runners are registered in GitLab yet. Deploy one to get started.</p> : (
        <svg className={s.map} viewBox={`0 0 ${W} ${H}`} role="group" aria-label="Live network map of CI runners. GitLab in the centre holds the queue and sends jobs along links to the runner nodes." data-map-w={W}>
          <defs>
            <filter id="nm-bloom" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="3.2" result="b" /><feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge></filter>
            <filter id="nm-soft" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="9" /></filter>
            <radialGradient id="nm-ng" cx="50%" cy="38%" r="70%"><stop offset="0" stopColor="#16293f" /><stop offset="1" stopColor="#0a1523" /></radialGradient>
            <radialGradient id="nm-hg" cx="50%" cy="50%" r="60%"><stop offset="0" stopColor="#1b4a5c" /><stop offset="1" stopColor="#0b1a29" /></radialGradient>
          </defs>
          {/* zones */}
          <rect x={L.home[0]} y={L.home[1]} width={L.home[2]} height={L.home[3]} rx={22} className={s.zone} />
          <text x={L.home[0] + zoneText} y={L.home[1] + 28} className={s.zl}>HOME CLUSTER</text>
          {L.remote && <><rect x={L.remote[0]} y={L.remote[1]} width={L.remote[2]} height={L.remote[3]} rx={22} className={s.zone} /><text x={L.remote[0] + zoneText} y={L.remote[1] + 28} className={s.zl}>REMOTE</text></>}
          {L.bound && (L.bound.vert
            ? <><line x1={L.bound.x} y1={30} x2={L.bound.x} y2={H - 30} className={s.bound} />{bl && <text transform={`translate(${bl.x.toFixed(1)} ${bl.y.toFixed(1)}) rotate(-90)`} textAnchor="middle" className={s.zs} data-bound-label>{bl.text}</text>}</>
            : <><line x1={10} y1={L.bound.y} x2={390} y2={L.bound.y} className={s.bound} />{bl && <text x={bl.x.toFixed(1)} y={bl.y.toFixed(1)} className={s.zs} data-bound-label>{bl.text}</text>}</>)}
          {/* links */}
          {L.wires.map((w, i) => {
            const to = nodes.filter(n => w.keys.includes(n.key)), busy = to.some(n => n.runners.some(r => r.running > 0)), pts = w.pts.map(p => p.join(',')).join(' ')
            return <g key={`l${i}`} data-link={w.keys.join(' ')}><polyline points={pts} className={`${s.link} ${busy ? s.busyLink : ''}`} /><polyline points={pts} className={`${s.flow} ${to.every(n => n.zone === 'remote') ? s.tun : ''} ${busy ? s.busyFlow : ''}`} /></g>
          })}
          {/* the core */}
          <g transform={`translate(${hub.x} ${hub.y}) scale(${hub.k})`} className={`${s.hub} ${sel?.kind === 'queue' ? s.sel : ''}`} role="button" tabIndex={0} data-hub
            aria-label={`GitLab queue: ${o.hero.queue} job${o.hero.queue === 1 ? '' : 's'} waiting. Open the list`} onClick={() => setSel({ kind: 'queue' })} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSel({ kind: 'queue' }) } }}>
            <polygon points={hex(70)} className={s.hubGlow} />
            <polygon points={hex(66)} className={`${s.hubSpin} ${reduce ? '' : s.spin}`} />
            <polygon key={flash} points={hex(50)} className={`${s.hubBody} ${flash ? s.hubHit : ''}`} />
            <text y={10} className={s.hc}>{o.hero.queue}</text>
            <text y={27} className={s.hq}>QUEUED</text>
          </g>
          {/* waiting jobs orbit the core */}
          {Array.from({ length: orbitN }, (_, i) => {
            const a0 = (i * 360) / orbitN, job = queue[i], R = L.orbit
            const dot = <circle r={4.2} className={`${s.pip} ${job?.problem ? s.pipAmber : ''}`} filter="url(#nm-bloom)">{job && <title>{job.name}</title>}</circle>
            const vars = { animationDelay: `${-(i * 60) / orbitN}s`, ['--a0' as string]: `${a0}deg`, ['--a1' as string]: `${-a0}deg` }
            return reduce
              ? <g key={`p${i}`} transform={`translate(${hub.x} ${hub.y}) scale(${hub.k}) rotate(${a0}) translate(${R} 0) rotate(${-a0})`}>{dot}</g>
              : <g key={`p${i}`} transform={`translate(${hub.x} ${hub.y}) scale(${hub.k})`}><g className={s.orbit} style={vars}><g transform={`translate(${R} 0)`}>{dot}</g></g></g>
          })}
          {more > 0 && (() => { const a = (-48 * Math.PI) / 180, R = (L.orbit + 24) * hub.k; return (
            <g transform={`translate(${(hub.x + R * Math.cos(a)).toFixed(1)} ${(hub.y + R * Math.sin(a)).toFixed(1)})`} data-more={more}><title>{more} more waiting</title><rect x={-17} y={-8.5} width={34} height={17} rx={8.5} className={s.lbp} /><text y={3.8} className={s.more}>+{more}</text></g>) })()}
          {/* nodes */}
          {nodes.map(n => {
            const g = geom(n), r = g.r, own = n.cpu, col = el(n), on = n.runners.some(r2 => r2.state === 'online')
            const paused = allPaused(n), row = L.rows?.get(n.key)
            const jobs = n.runners.flatMap(r2 => r2.jobs ?? []), a = assigned.get(n.key) ?? new Map<number, number>(), shownPorts = Math.min(n.ports, 8)
            const byPort = new Map<number, RunnerJob>(); for (const j of jobs) { const p = a.get(j.id); if (p !== undefined) byPort.set(p, j) }
            return (
              <g key={n.key} transform={`translate(${g.P.x} ${g.P.y}) scale(${g.P.k})`} className={`${s.nd} ${sel?.kind === 'node' && sel.key === n.key ? s.sel : ''} ${!on || paused ? s.dim : ''}`} data-node={n.key} data-zone={n.zone}
                role="button" tabIndex={0} aria-label={`${n.label}${n.cores ? `, ${n.cores} cores` : ''}, ${n.zone === 'remote' ? 'remote, ' : n.zone === 'elsewhere' ? 'location not known, ' : ''}${jobs.length} job${jobs.length === 1 ? '' : 's'} running. Open details`}
                onClick={() => setSel({ kind: 'node', key: n.key })} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSel({ kind: 'node', key: n.key }) } }}>
                <circle r={r + 16} fill={col} className={s.halo} />
                <circle r={r + 7} className={s.track} />
                <circle r={r + 7} className={s.ring} style={{ stroke: col }} pathLength={100} strokeDasharray={`${Math.max(0, Math.min(100, (own ?? 0) * 100)) * 0.995} 100`} data-ring={own === null ? '' : Math.round(own * 100)} />
                <circle r={r} className={s.body} style={{ stroke: n.zone === 'elsewhere' ? '#56697c' : col, strokeDasharray: n.zone === 'elsewhere' ? '5 5' : undefined }} />
                <NodeText label={n.label} r={r} stats={nodeStats(n)} col={col} />
                {paused && <text y={-r - 30} className={s.paused}>PAUSED</text>}
                {row && <g transform={`translate(${-g.P.x} ${-g.P.y})`}><RowJobs row={row} from={{ x: g.P.x + r + 10, y: g.P.y }} col={col} runOf={runOf} landing={landing} /></g>}
                {!row && Array.from({ length: shownPorts }, (_, i) => {
                  const sp = g.spot(i), j = byPort.get(i)
                  return (
                    <g key={i} transform={`translate(${sp.x.toFixed(1)} ${sp.y.toFixed(1)})`} data-port={j ? j.id : ''}>
                      {j && <title>{jobTip(j, runOf(j))}</title>}
                      <line x1={(-24 * sp.ca).toFixed(1)} y1={(-24 * sp.sa).toFixed(1)} x2={(-9 * sp.ca).toFixed(1)} y2={(-9 * sp.sa).toFixed(1)} className={s.stub} />
                      {j ? <JobRing col={col} run={runOf(j)} landing={landing.has(j.id)} /> : <><circle r={9.5} className={s.slot} /><text y={3.4} className={s.slotN}>{i + 1}</text></>}
                    </g>
                  )
                })}
                {!row && n.ports > 8 && <text y={r + 48} className={s.nc} style={{ fill: '#7d93a6', fontSize: 10 }}>+{n.ports - 8} more slots</text>}
              </g>
            )
          })}
          {/* job names, placed clear of everything else */}
          {nodes.flatMap(n => n.runners.flatMap(r2 => r2.jobs ?? [])).map(j => { const b = labels.get(String(j.id)); return b ? <Lbl key={j.id} b={b} lines={[abbrevJob(j.name)]} tip={`${j.name} · ${j.project.name}`} /> : null })}
          {/* packets: only on a real change */}
          {packets.map(p => (
            <g key={p.id} className={s.packet} style={{ offsetPath: `path('${p.d}')`, animationDuration: `${p.ms}ms` }} data-packet={p.kind} data-ok={p.kind === 'back' ? (p.ok ? '1' : '0') : ''}>
              <circle r={p.kind === 'back' ? 7 : 5.2} fill={p.kind === 'out' ? '#2fd6e8' : p.ok ? '#4be39a' : '#ff5d6c'} filter="url(#nm-bloom)" />
              {p.kind === 'back' && (p.ok ? <path d="M-3 .3L-1 2.6 3.2-2.4" className={s.glyph} /> : <path d="M-2.6-2.6L2.6 2.6M2.6-2.6L-2.6 2.6" className={s.glyph} />)}
            </g>
          ))}
        </svg>
      )}

      {sel && (
        <aside className={s.pan} aria-label={sel.kind === 'queue' ? 'Waiting jobs' : 'Runner details'} data-panel={sel.kind}>
          <button type="button" className={s.x} aria-label="Close details" onClick={() => setSel(null)}>&times;</button>
          {sel.kind === 'queue' ? <QueuePanel queue={queue} total={o.hero.queue} /> : selNode ? <NodePanel n={selNode} asks={jobAsks(o)} clock={clock} canFix={canFix} actionsAllowed={o.actionsAllowed} act={act} onDeploy={onDeploy} onOpen={onOpen} /> : <p className={s.sub}>This node is no longer on the map.</p>}
        </aside>
      )}

      {problems.length > 0 && (
        <ul className={s.warn} aria-label="Waiting jobs no runner can take">
          <li className={s.warnH}>Cannot be placed</li>
          {problems.slice(0, 4).map(j => <li key={j.id} data-amber={j.id}><i /><b title={j.name}>{abbrevJob(j.name, 24)}</b><span>{j.problem}</span></li>)}
          {problems.length > 4 && <li className={s.warnM}>+{problems.length - 4} more</li>}
        </ul>
      )}

      <div className={s.tick} aria-label="Last finished jobs">
        <h3>Last finished</h3>
        <ul>{ticks.length ? ticks.map(t => (
          <li key={t.id} className={t.ok ? '' : s.bad} data-tick={t.ok ? 'ok' : 'fail'}>
            <svg viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="6.5" fill={t.ok ? '#4be39a' : '#ff5d6c'} />{t.ok ? <path d="M3.8 7.3l2.2 2.2 4.2-4.6" className={s.glyph} /> : <path d="M4.6 4.6l4.8 4.8M9.4 4.6l-4.8 4.8" className={s.glyph} />}</svg>
            <span>{t.name}</span><em>{[t.where, t.tookSec === null ? null : duration(t.tookSec).replace(/ /g, '')].filter(Boolean).join(' · ')}</em>
            <b className={s.sr}>{t.ok ? 'passed' : 'failed'}</b>
          </li>)) : <li className={s.quiet}>nothing has finished yet</li>}</ul>
      </div>
    </div>
  )
}

function QueuePanel({ queue, total }: { queue: ReturnType<typeof queueView>; total: number }) {
  const stuck = queue.filter(j => j.problem).length
  return (
    <>
      <h3 className={s.ph}>GitLab queue</h3>
      <div className={s.psub}>{total} job{total === 1 ? '' : 's'} waiting{stuck ? ` · ${stuck} cannot be placed` : ''}</div>
      <h4>Waiting, longest first</h4>
      {queue.length === 0 && <p className={s.sub}>Nothing is waiting.</p>}
      <ul className={s.qjobs}>
        {queue.map(j => (
          <li key={j.id} className={j.problem ? s.qwarn : ''}>
            <span className={s.qn}>{j.name}</span><span className={s.qa}>{j.project} · {duration(j.ageSec)}</span>
            <span className={s.qt}>{(j.tags ?? []).length ? (j.tags ?? []).map(t => <b key={t}>{t}</b>) : <em>any runner</em>}</span>
            {j.problem && <span className={s.qp}>{j.problem}</span>}
          </li>
        ))}
      </ul>
      {total > queue.length && <p className={s.sub}>Showing {queue.length} of {total}.</p>}
    </>
  )
}

/** Labels as chips, each with its plain explanation. The wizard and the node panel both draw them here, from `labelWords`. */
export function LabelChips({ tags, runner, nodeNames = [] }: { tags: string[]; runner?: Pick<Runner, 'remote' | 'guest'>; nodeNames?: string[] }) {
  const items = Array.from(new Map(tags.map(t => [t.toLowerCase(), labelWords(t, runner, nodeNames)] as const)).entries())
  return <ul className={s.chips} data-labels>{items.map(([k, w]) => <li key={k} className={w.warn ? s.warnLi : undefined}><b>{w.chip}</b><span>{w.says}</span></li>)}</ul>
}

/** The label warnings for runners, each with its fix button (set the labels, confirmed and audited like every other fix). */
export function RunnerWarnings({ r, asks, f, act }: { r: Runner; asks: string[][]; f: ReturnType<typeof fixState>; act: Doer }) {
  const ws = runnerWarnings(r, asks)
  if (!ws.length) return null
  const fix = ws.find(w => w.fix)?.fix ?? null
  return (
    <div className={s.warnBox} data-runner-warnings={r.id}>
      {ws.map(w => <p key={w.kind} className={s.warnTxt}>{w.text}</p>)}
      {fix && <button type="button" className={s.pz2} disabled={!f.enabled} title={f.why ?? undefined} onClick={() => void act({ action: 'set-labels', runner: r.id, tags: fix })}>Set labels to {fix.join(', ')}</button>}
    </div>
  )
}

export function NodePanel({ n, asks = [], clock, canFix, actionsAllowed, act, onDeploy, onOpen }: { n: NetNode; asks?: string[][]; clock: { recvAt: number; now: number }; canFix: boolean; actionsAllowed: boolean; act: Doer; onDeploy: () => void; onOpen: (j: RunnerJob) => void }) {
  const f = fixState(actionsAllowed, canFix)
  const nodeNames = n.zone === 'home' ? [n.label] : n.zone === 'remote' ? n.runners.map(r => r.where?.node).filter((x): x is string => !!x) : []
  const tags = Array.from(new Map(n.runners.flatMap(r => (r.tags ?? []).map(t => [t.toLowerCase(), labelWords(t, r, nodeNames)] as const))).entries())
  const missing = n.runners.length > 0 && n.guests.length === 0
  const jobs = n.runners.flatMap(r => (r.jobs ?? []).map(j => ({ j, r })))
  const slotWord = n.runners.every(r => r.slots !== null) ? String(n.runners.reduce((t, r) => t + (r.slots ?? 0), 0)) : '?'
  return (
    <>
      <h3 className={s.ph}>{n.label}</h3>
      <div className={s.psub}>{n.runners.map(r => r.name).join(', ') || 'no runner yet'} · {n.zone === 'remote' ? 'remote, over the internet' : n.zone === 'elsewhere' ? 'location not known' : 'home cluster'}{n.sub ? ` · ${n.sub}` : ''}</div>
      {missing && <p className={s.warnTxt} data-guest-missing>runner container not found</p>}
      <div className={s.kv}>{!missing && <><div><b>{n.cores ?? '--'}</b><span>cores</span></div><div><b>{n.memMb === null ? '--' : `${Math.round((n.memMb / 1024) * 10) / 10} GB`}</b><span>memory</span></div></>}<div><b>{slotWord}</b><span>slots</span></div><div><b>{pct(n.cpu)}</b><span>runner cpu</span></div></div>
      {nodeLine(n) && <div className={s.psub} data-node-line>{nodeLine(n)}</div>}
      {tags.length > 0 && <><h4>Labels</h4><ul className={s.chips}>{tags.map(([k, w]) => <li key={k} className={w.warn ? s.warnLi : undefined}><b>{w.chip}</b><span>{w.says}</span></li>)}</ul></>}
      <h4>Running now</h4>
      {jobs.length === 0 && <p className={s.sub}>{n.runners.some(r => r.state === 'online') ? 'Nothing running.' : 'No runner here is online.'}</p>}
      {jobs.map(({ j }) => {
        const el = liveElapsed(j.elapsedSec, clock.recvAt, clock.now), p = jobProgress(el, j.typicalSec)
        return (
          <button type="button" key={j.id} className={s.jr} onClick={() => onOpen(j)} title="Open this job" data-job={j.id}>
            <span>{j.name}</span><span>{p ? p.left : el === null ? 'running' : `running ${duration(el)}`}</span>
            <i><s style={{ width: `${p ? p.pct : 100}%`, opacity: p ? 1 : 0.35 }} /></i>
            <small>{j.project.name} · {j.pipeline !== null ? `#${j.pipeline}` : 'no pipeline'} · {j.ref || 'no branch'}</small>
          </button>
        )
      })}
      <h4>Runners</h4>
      {n.runners.map(r => <RunnerLine key={r.id} r={r} asks={asks} f={f} act={act} />)}
      {n.zone === 'remote' && <button type="button" className={s.pz2} onClick={onDeploy}>+ Add runner</button>}
    </>
  )
}

/** The small secondary line under the headline figures: the whole Proxmox node the runner's guest sits on. */
export function nodeLine(n: Pick<NetNode, 'zone' | 'label' | 'sub' | 'nodeCores' | 'nodeMemMb'>): string | null {
  if (n.zone === 'elsewhere' || (n.nodeCores === null && n.nodeMemMb === null)) return null
  const bits = [`on ${n.zone === 'remote' ? (n.sub ?? n.label) : `node ${n.label}`}`]
  if (n.nodeCores !== null) bits.push(`${n.nodeCores} cores`)
  if (n.nodeMemMb !== null) bits.push(`${Math.round(n.nodeMemMb / 1024)} GB`)
  return bits.join(' · ')
}

function RunnerLine({ r, asks, f, act }: { r: Runner; asks: string[][]; f: ReturnType<typeof fixState>; act: Doer }) {
  return (
    <div className={s.rl} data-runner={r.id}>
      <div><b>{r.name}</b><span>{runnerWord(r)} · {busyWord(r)}</span></div>
      {r.state === 'paused' && <button type="button" className={`${s.pz} ${s.on}`} disabled={!f.enabled} title={f.why ?? undefined} aria-pressed="true" onClick={() => void act({ action: 'resume-runner', runner: r.id })}>Resume runner</button>}
      {r.state === 'online' && <button type="button" className={s.pz} disabled={!f.enabled} title={f.why ?? undefined} aria-pressed="false" onClick={() => void act({ action: 'pause-runner', runner: r.id })}>Pause runner</button>}
      {r.state === 'offline' && <span className={s.off}>Restart the runner service on its host</span>}
      <RunnerWarnings r={r} asks={asks} f={f} act={act} />
    </div>
  )
}
