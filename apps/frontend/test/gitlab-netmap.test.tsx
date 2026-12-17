// The live runner network map: where runners are placed, which queued jobs nobody can take, and which packets a change
// between two polls produces. Invented names only.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/gitlab-netmap.test.tsx
import "./css-stub"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { TOP_CLEAR, ZONE_PAD, nodeReach, boundLabel, hubCaption, linkSegs, segHitsBox, crossings, abbrevJob, labelWidth, placeLabels, portLabelCands, assignPorts, diffRuns, fitName, nodeRadius, nodeStats, portSpot, labelMismatch, labelWords, layout, placeNodes, queueView, recentFinished, snapshotOf } from '../components/plugins/gitlab/netmap'
import type { GuestFacts, Overview, Runner, RunnerJob, NodeTile, Group, Job } from '../components/plugins/gitlab/logic'
import { NetMap, NodePanel, nodeLine } from '../components/plugins/gitlab/NetMap'

const rj = (id: number, o: Partial<RunnerJob> = {}): RunnerJob => ({ id, name: `job-${id}`, project: { id: 3, name: 'demo-app' }, pipeline: 40 + id, ref: 'main', elapsedSec: 30, typicalSec: 90, ...o })
const runner = (id: number, o: Partial<Runner> = {}): Runner => ({ id, name: `runner-${id}`, state: 'online', tags: ['cpu', 'slots-2'], running: 0, slots: 2, jobs: [], machines: 1, offlineMin: null, pausedNote: null, where: null, remote: null, cpu: null, ...o })
const tile = (node: string, runners: Runner[], o: Partial<NodeTile> = {}): NodeTile => ({ cluster: 'home', node, online: true, cpu: 0.3, ram: 0.4, cores: 8, memMb: 16384, runners, remote: false, clusterName: 'Home', nodeKnown: true, ...o })
const jobOf = (id: number, state: Job['state']): Job => ({ id, name: `job-${id}`, stage: 't', state, stuck: false, durationSec: 20, runner: null, runnerId: null, tags: [], elapsedSec: null })
const mk = (clusters: Group[], unplaced: Runner[] = [], extra: Partial<Overview> = {}): Overview => ({
  hero: { running: 0, slots: null, queueByProject: [], runners: 0, queue: 0, waitingForTag: 0, medianWaitSec: null, failures24h: 0, jobs24h: 0, stuck: 0, busiest: null },
  queued: [], clusters, unplaced, projects: [], actionsAllowed: true, readAt: 1000, ...extra })
const home = (nodes: NodeTile[]): Group => ({ id: 'home', name: 'Home', remote: false, readable: true, nodes })
const cabin = (nodes: NodeTile[]): Group => ({ id: 'cabin', name: 'Cabin Lab', remote: true, readable: true, nodes })

test('placement: home tiles, one dot per remote, and runners with no known place under "Elsewhere"', () => {
  const gst = (vmid: number, cores: number | null, o: Partial<GuestFacts> = {}): GuestFacts => ({ vmid, name: `g${vmid}`, kind: 'lxc', cores, memMb: 4096, gpu: false, ...o })
  const a = runner(1, { running: 1, jobs: [rj(11)], cpu: 0.5 }), b = runner(2), c = runner(3, { guest: gst(103, 8) }), d = runner(4, { guest: gst(104, 4) }), loose = runner(5, { state: 'offline' })
  const o = mk([home([tile('node-a', [a]), tile('node-b', [b])]),
    cabin([tile('cabin-1', [c], { cluster: 'cabin', remote: true, clusterName: 'Cabin Lab' }), tile('cabin-2', [d], { cluster: 'cabin', remote: true, clusterName: 'Cabin Lab', cores: 4, memMb: 8192 })])], [loose])
  const n = placeNodes(o)
  assert.deepEqual(n.map(x => [x.key, x.zone]), [['home/node-a', 'home'], ['home/node-b', 'home'], ['remote:cabin', 'remote'], ['elsewhere', 'elsewhere']])
  assert.equal(n[2].runners.length, 2); assert.equal(n[2].cores, 12); assert.equal(n[2].label, 'Cabin Lab')
  assert.equal(n[0].cpu, 0.5); assert.equal(n[0].nodeCpu, 0.3); assert.equal(n[1].cpu, null)
  assert.equal(n[3].label, 'Elsewhere'); assert.equal(n[3].online, false); assert.equal(n[3].cores, null)
  assert.equal(n[0].ports, 2)
  assert.deepEqual(placeNodes(mk([home([])])), [])
})

test('a remote whose node is not known is still one dot, and an unreadable remote is said so', () => {
  const r = runner(7, { remote: { id: 'cabin', name: 'Cabin Lab' } })
  const g = cabin([tile('Cabin Lab', [r], { cluster: 'cabin', remote: true, nodeKnown: false, cpu: null, ram: null, cores: null, memMb: null })])
  const [n] = placeNodes(mk([g]))
  assert.equal(n.sub, 'node not known'); assert.equal(n.nodeCpu, null)
  assert.equal(placeNodes(mk([{ ...g, readable: false, nodes: [] }]))[0].sub, 'cluster not readable now')
})

test('a queued job no online runner can take is flagged with the missing label', () => {
  const rs = [runner(1, { tags: ['cpu'] }), runner(2, { tags: ['gpu', 'big'], state: 'paused' }), runner(3, { tags: ['big', 'cpu'], state: 'offline' })]
  assert.equal(labelMismatch({ tags: ['cpu'] }, rs), null)
  assert.equal(labelMismatch({ tags: [] }, rs), null)
  assert.equal(labelMismatch({ tags: ['gpu'] }, rs), 'no runner has label gpu')
  assert.equal(labelMismatch({ tags: ['cpu', 'big'] }, rs), 'no runner has label big')
  assert.equal(labelMismatch({ tags: ['cpu', 'big'] }, [runner(1, { tags: ['cpu'] }), runner(2, { tags: ['big'] })]), 'no single runner has all of cpu + big')
  const o = mk([home([tile('node-a', [rs[0]])])], [], { queued: [{ id: 1, name: 'deploy-gpu', project: 'demo-app', tags: ['gpu'], ageSec: 90 }, { id: 2, name: 'lint', project: 'demo-app', tags: ['cpu'], ageSec: 10 }] })
  assert.deepEqual(queueView(o).map(j => j.problem), ['no runner has label gpu', null])
})

test('packets come only from a real change between polls: starts out, finishes back with a tick or a cross', () => {
  const a = runner(1, { running: 2, jobs: [rj(11, { elapsedSec: 40 }), rj(12, { elapsedSec: 5 })] })
  const mkO = (r: Runner, t: number, projects: Overview['projects'] = []) => mk([home([tile('node-a', [r])])], [], { readAt: t, projects })
  const s1 = snapshotOf(mkO(a, 1000))
  assert.deepEqual(diffRuns(null, s1), [])                       // first poll: nothing flies
  assert.deepEqual(diffRuns(s1, snapshotOf(mkO(a, 6000))), [])    // nothing changed: calm
  const after = runner(1, { running: 2, jobs: [rj(12, { elapsedSec: 10 }), rj(13)] })
  const proj = [{ id: 3, name: 'demo-app', priv: false, pipelines: [{ id: 50, ref: 'main', state: 'failed' as const, ageSec: 5, durationSec: 20, stuck: false, stages: [{ name: 't', jobs: [jobOf(11, 'failed')] }] }] }]
  const ev = diffRuns(s1, snapshotOf(mkO(after, 6000, proj)))
  assert.deepEqual(ev.map(e => [e.kind, e.jobId]), [['start', 13], ['finish', 11]])
  const fin = ev.find(e => e.kind === 'finish')!
  assert.equal(fin.kind === 'finish' && fin.ok, false); assert.equal(fin.kind === 'finish' && fin.tookSec, 45)
  const ok = diffRuns(snapshotOf(mkO(after, 6000)), snapshotOf(mkO(runner(1), 11000, [{ ...proj[0], pipelines: [{ ...proj[0].pipelines[0], stages: [{ name: 't', jobs: [jobOf(12, 'passed')] }] }] }])))
  assert.deepEqual(ok.map(e => [e.kind, e.kind === 'finish' && e.ok]), [['finish', true], ['finish', true]])
  assert.equal(ok[0].nodeKey, 'home/node-a')
})

test('a job keeps its port while it runs; a new one takes the lowest free port', () => {
  const first = assignPorts(new Map(), [11, 12], 3)
  assert.deepEqual([...first], [[11, 0], [12, 1]])
  assert.deepEqual([...assignPorts(first, [12, 14], 3)], [[12, 1], [14, 0]])
  assert.equal(assignPorts(new Map(), [1, 2, 3], 2).has(3), false)
})

test('label chips explain themselves in plain words', () => {
  assert.deepEqual(labelWords('cpu'), { chip: 'cpu', says: 'builds on the processor' })
  assert.match(labelWords('big').says, /8 GB\+/); assert.deepEqual(labelWords('slots-4'), { chip: 'slots-4', says: '4 jobs at once' })
  assert.equal(labelWords('slots-1').says, '1 job at once')
  assert.equal(labelWords('remote-cabin', { remote: { id: 'cabin', name: 'Cabin Lab' } }).chip, 'Cabin Lab')
  assert.equal(labelWords('arm64').says, 'a label jobs can ask for')
})

test('layout fits both widths: every node placed, none off the map, and a remote zone only when there is a remote', () => {
  const rs = (n: number) => Array.from({ length: n }, (_, i) => tile(`node-${i}`, [runner(i + 1)]))
  for (const cnt of [1, 2, 3, 5, 6]) {
    const o = mk([home(rs(cnt)), cabin([tile('c1', [runner(90)], { remote: true, cluster: 'cabin' })])], [runner(99)])
    for (const narrow of [false, true]) {
      const nodes = placeNodes(o), L = layout(nodes, narrow)
      assert.equal(L.pos.size, nodes.length)
      for (const p of L.pos.values()) { assert.ok(p.x > 40 && p.x < L.vb[0] - 40, `x ${p.x}`); assert.ok(p.y > 20 && p.y < L.vb[1] - 20, `y ${p.y}`) }
      assert.ok(L.remote)
    }
  }
  assert.equal(layout(placeNodes(mk([home(rs(2))])), false).remote, null)
  assert.equal(layout(placeNodes(mk([home(rs(2))])), true).vb[0], 400)
})

test('the ticker starts from the latest finished jobs GitLab lists, newest first', () => {
  const r = runner(1)
  const o = mk([home([tile('node-a', [r])])], [], { projects: [{ id: 3, name: 'demo-app', priv: false, pipelines: [{ id: 1, ref: 'main', state: 'passed', ageSec: 1, durationSec: 5, stuck: false, stages: [{ name: 't', jobs: [{ ...jobOf(5, 'passed'), runnerId: 1 }, jobOf(9, 'failed'), jobOf(7, 'running')] }] }] }] })
  assert.deepEqual(recentFinished(o).map(t => [t.id, t.ok, t.where]), [[9, false, null], [5, true, 'node-a']])
})

test('the map renders without a browser: core count, nodes, a flagged job, no secret', () => {
  const a = runner(1, { running: 1, jobs: [rj(11)], cpu: 0.42 })
  const o = mk([home([tile('node-a', [a])]), cabin([tile('cabin-1', [runner(2)], { cluster: 'cabin', remote: true })])], [runner(3)],
    { hero: { ...mk([]).hero, queue: 2 }, queued: [{ id: 1, name: 'deploy-gpu', project: 'demo-app', tags: ['gpu'], ageSec: 5 }, { id: 2, name: 'lint', project: 'demo-app', tags: [], ageSec: 1 }] })
  const html = renderToStaticMarkup(<NetMap o={o} clock={{ recvAt: 1000, now: 1000 }} canFix act={async () => {}} onDeploy={() => {}} onOpen={() => {}} />)
  assert.match(html, /data-node="home\/node-a"/); assert.match(html, /data-node="remote:cabin"/); assert.match(html, /data-node="elsewhere"/)
  assert.match(html, /no runner has label gpu/); assert.match(html, /HOME CLUSTER/); assert.match(html, /\+ Add runner<\/button>/); assert.match(html, /nothing has finished yet/)
  assert.doesNotMatch(html, /glpat|PRIVATE-TOKEN/)
})

const guest = (o: Partial<GuestFacts> = {}): GuestFacts => ({ vmid: 301, name: 'ci-runner', kind: 'lxc', cores: 16, memMb: 24576, gpu: false, ...o })
const panel = (n: ReturnType<typeof placeNodes>[number]) => renderToStaticMarkup(<NodePanel n={n} clock={{ recvAt: 1, now: 1 }} canFix actionsAllowed act={async () => {}} onDeploy={() => {}} onOpen={() => {}} />)

test('the node panel headlines the runner guest, not the Proxmox node; the node is one small line', () => {
  const r = runner(1, { tags: ['cpu', 'slots-2', 'atlas'], guest: guest(), cpu: 0.2 })
  const [n] = placeNodes(mk([home([tile('atlas', [r], { cores: 24, memMb: 96256 })])]))
  assert.equal(n.cores, 16); assert.equal(n.memMb, 24576); assert.equal(n.nodeCores, 24)
  const html = panel(n)
  assert.match(html, /<b>16<\/b><span>cores/); assert.match(html, /<b>24 GB<\/b><span>memory/)
  assert.doesNotMatch(html, /<b>24<\/b><span>cores/); assert.doesNotMatch(html, /<b>94 GB<\/b>/)
  assert.equal(nodeLine(n), 'on node atlas · 24 cores · 94 GB')
  assert.match(html, /jobs that must run on atlas/)
  assert.equal(nodeRadius(n.cores) > nodeRadius(n.nodeCores! / 6), true)
})

test('an unmatched runner says so and never falls back to the node figures', () => {
  const [n] = placeNodes(mk([home([tile('atlas', [runner(1)], { cores: 24, memMb: 96256 })])]))
  assert.equal(n.cores, null)
  const html = panel(n)
  assert.match(html, /runner container not found/); assert.doesNotMatch(html, /<b>24<\/b>/)
})

test('the gpu label is explained, and flagged when the container has no GPU', () => {
  const ok = labelWords('gpu', { remote: null, guest: guest({ gpu: true }) }), bad = labelWords('gpu', { remote: null, guest: guest() })
  assert.equal(ok.says, 'has a graphics card for GPU jobs'); assert.equal(ok.warn, undefined)
  assert.equal(bad.says, 'labelled gpu, but no GPU found in this container'); assert.equal(bad.warn, true)
})

test('names fit their node: a short name is never cut, a long one wraps or grows the node, and every node carries both figure lines', () => {
  for (const [name, cores] of [['Old Server', 8], ['node-seven', 16], ['n1', 2], ['Workshop Annex Server', 8]] as const) {
    const r = nodeRadius(cores, name), f = fitName(name, r)
    assert.ok(f.fits, name); assert.equal(f.lines.join('').replace(/ /g, '').includes('…'), false)
    assert.equal(f.lines.join(' ').replace(/\s+/g, ' ').replace(/ /g, '') , name.toUpperCase().replace(/ /g, ''))
  }
  assert.deepEqual(nodeStats({ cpu: 0.03, nodeCpu: 0.15 }), ['runner 3%', 'node 15%'])
  assert.deepEqual(nodeStats({ cpu: null, nodeCpu: null }), ['runner --', 'node --'])
  const [n] = placeNodes(mk([home([tile('atlas', [runner(1)])])]))
  const html = renderToStaticMarkup(<NetMap o={mk([home([tile('atlas', [runner(1)]), tile('b', [runner(2)], { cpu: null })])])} clock={{ recvAt: 1, now: 1 }} canFix act={async () => {}} onDeploy={() => {}} onOpen={() => {}} />)
  assert.equal((html.match(/data-stat="runner"/g) ?? []).length, 2); assert.equal((html.match(/data-stat="node"/g) ?? []).length, 2); void n
  assert.match(html, /data-caption[^>]*>.{0,80}GITLAB/); assert.doesNotMatch(html, /nothing waiting|\d+ waiting/); assert.match(html, /processor cores/)
})

test('ports sit evenly round the node and keep clear of the link to the core', () => {
  const r = 50, spots = Array.from({ length: 4 }, (_, i) => portSpot(r, { dx: 100, dy: 0 }, i, 4))
  for (const s of spots) assert.ok(Math.abs(Math.atan2(s.sa, s.ca)) < (140 * Math.PI) / 180 + 1e-6 && s.ca > -0.78)
  assert.equal(new Set(spots.map(s => s.y.toFixed(1))).size === 4, true)
})

test('job names: short ones stay whole, long ones shrink but shards stay distinguishable', () => {
  assert.equal(abbrevJob('typecheck-api'), 'typecheck-api'); assert.equal(abbrevJob('test-api 1/4'), 'test-api 1/4'); assert.equal(abbrevJob('screens'), 'screens')
  const a = abbrevJob('test-api-integration 1/4'), b = abbrevJob('test-api-integration 2/4')
  assert.ok(a.length <= 16 && b.length <= 16); assert.notEqual(a, b); assert.ok(a.endsWith(' 1/4') && b.endsWith(' 2/4'))
  assert.equal(abbrevJob('typecheck-frontend-strict'), 'tc-fe-strict'); assert.ok(abbrevJob('a-really-long-single-word-job-name-here #3').endsWith('#3'))
})

test('missing jobs or tags never crash the map', () => {
  const bare = { id: 9, name: 'bare', state: 'online', running: 0, slots: 1, machines: 1, offlineMin: null, pausedNote: null, where: null, remote: null } as unknown as Runner
  const o = mk([home([tile('node-a', [bare])])], [bare], { queued: [{ id: 1, name: 'x', project: 'p', ageSec: 1 } as never] })
  assert.equal(placeNodes(o).length, 2); assert.equal(placeNodes(o)[0].ports, 1); assert.equal(labelMismatch({ tags: ['cpu'] }, [bare]), 'no runner has label cpu')
  assert.deepEqual(queueView(o).map(j => j.problem), [null]); assert.equal(snapshotOf(o).held.size, 0)
  const html = renderToStaticMarkup(<NetMap o={o} clock={{ recvAt: 0, now: 0 }} canFix act={async () => {}} onDeploy={() => {}} onOpen={() => {}} />)
  assert.match(html, /data-netmap/)
  const w = renderToStaticMarkup(<NodePanel n={placeNodes(o)[0]} clock={{ recvAt: 0, now: 0 }} canFix actionsAllowed act={async () => {}} onDeploy={() => {}} onOpen={() => {}} />)
  assert.match(w, /Nothing running|No runner here/)
})

test('labels flip to the left near the right edge, and are hidden when there is no room', () => {
  const zone = { x: 0, y: 0, w: 240, h: 200 }, w = labelWidth('test-api 1/4')
  const near = placeLabels([{ id: 'a', w, h: 15, ax: 200, ay: 100, cands: portLabelCands(w, 15, 0.9, 0), bounds: zone }], [])
  assert.ok(near.get('a')!.x + w <= 240, 'stays inside the zone'); assert.ok(near.get('a')!.x < 200, 'flipped to the left of its port')
  const far = placeLabels([{ id: 'a', w, h: 15, ax: 40, ay: 100, cands: portLabelCands(w, 15, 0.9, 0), bounds: zone }], [])
  assert.ok(far.get('a')!.x > 40, 'room on the right: stays on the right')
  // a reserved shape (the core's caption) is never overlapped, and two labels never overlap each other
  const two = placeLabels([{ id: 'a', w, h: 15, ax: 100, ay: 100, cands: portLabelCands(w, 15, 0, 1), bounds: zone }, { id: 'b', w, h: 15, ax: 100, ay: 100, cands: portLabelCands(w, 15, 0, 1), bounds: zone }], [{ x: 90, y: 60, w: 40, h: 30 }])
  const A = two.get('a')!, B = two.get('b')!
  assert.ok(A && B && (A.x + A.w <= B.x || B.x + B.w <= A.x || A.y + A.h <= B.y || B.y + B.h <= A.y)); assert.ok(A.y >= 90 || A.y + A.h <= 60)
  assert.equal(placeLabels([{ id: 'z', w, h: 15, ax: 100, ay: 100, cands: portLabelCands(w, 15, 1, 0), bounds: zone }], [{ x: 0, y: 0, w: 240, h: 200 }]).get('z'), null)
})

test('no link to the core passes over a node it does not belong to, wide or narrow, with one or two remotes', () => {
  const names = ['node-a', 'node-b', 'node-c', 'node-d', 'node-e', 'node-f', 'node-g']
  for (const homes of [1, 2, 3, 4, 5, 6, 7]) for (const remotes of [0, 1, 2]) for (const narrow of [false, true]) {
    if (!remotes || (narrow && homes > 5)) continue // (a narrow map holds up to 5 home nodes clear of the remote link) // without a remote the links fan out evenly from the core; the corridor is only needed for the remote link
    const hs = names.slice(0, homes).map((n, i) => tile(n, [runner(i + 1)]))
    const rs = ['Cabin Lab', 'Annex Server'].slice(0, remotes).map((n, i) => ({ ...cabin([tile(`r${i}`, [runner(50 + i)], { cluster: `c${i}`, remote: true })]), id: `c${i}`, name: n }))
    const nodes = placeNodes(mk([home(hs), ...rs])), l = layout(nodes, narrow)
    assert.deepEqual(crossings(nodes, l), [], `${homes} home + ${remotes} remote, ${narrow ? 'narrow' : 'wide'}`)
  }
})

test('the core caption and the divider label never sit on a link, whatever the mix of nodes, wide or narrow', () => {
  for (const narrow of [false, true]) for (const homes of [1, 2, 3, 4, 5]) for (const withRemote of [false, true]) {
    const hs = Array.from({ length: homes }, (_, i) => tile(`node-${i}`, [runner(10 + i)]))
    const nodes = placeNodes(mk([home(hs), ...(withRemote ? [cabin([tile('lab', [runner(40)], { cluster: 'cabin', remote: true, clusterName: 'Lab' })])] : [])]))
    const L = layout(nodes, narrow), bl = boundLabel(nodes, L), cap = hubCaption(nodes, L, bl ? [bl.box] : [])
    const where = `${narrow ? 'narrow' : 'wide'} ${homes} home ${withRemote ? 'with' : 'no'} remote`
    for (const sg of linkSegs(nodes, L, 0)) {
      assert.equal(segHitsBox(sg, cap.box, 4), false, `caption on a link: ${where}`)
      if (bl) assert.equal(segHitsBox(sg, bl.box, 2), false, `divider label on a link: ${where}`)
    }
    assert.equal(!!bl, withRemote, where)
    if (bl) { assert.ok(bl.box.x >= 0 && bl.box.y >= 0 && bl.box.x + bl.box.w <= L.vb[0] && bl.box.y + bl.box.h <= L.vb[1], `divider label inside the map: ${where}`) }
  }
})

// ── The owner's layout: one 12-core node on top with 4 ports and a job, two 4-core nodes left and bottom, one remote on the right.
const ownerMap = (): Overview => {
  const g = (vmid: number, cores: number): GuestFacts => ({ vmid, name: `ci-${vmid}`, kind: 'lxc', cores, memMb: 8192, gpu: false })
  const big = runner(1, { slots: 4, running: 1, jobs: [rj(11, { name: 'test-api 4/4' })], guest: g(101, 12), cpu: 0 })
  return mk([
    home([tile('node-b', [runner(2, { guest: g(102, 4) })]), tile('node-c', [runner(3, { guest: g(103, 4) })]), tile('node-a', [big])]),
    cabin([tile('lab-1', [runner(9, { guest: g(201, 4), remote: { id: 'cabin', name: 'Remote Lab' } })], { cluster: 'cabin', remote: true, clusterName: 'Remote Lab' })])], [], { hero: { running: 1, slots: 10, queueByProject: [], runners: 4, queue: 4, waitingForTag: 0, medianWaitSec: null, failures24h: 0, jobs24h: 0, stuck: 0, busiest: null } })
}

test('every node, with its halo, ports and leader lines, sits inside its zone box with ZONE_PAD to spare; the highest box keeps TOP_CLEAR below the legend', () => {
  const g = (c: number): GuestFacts => ({ vmid: 1, name: 'g', kind: 'lxc', cores: c, memMb: 1, gpu: false })
  const many = runner(7, { guest: g(12), slots: 12, running: 0 }) // more than 8 ports: the "more slots" note counts too
  const cases: Array<[string, Overview]> = [
    ['owner', ownerMap()],
    ['home only', mk([home([tile('node-a', [runner(1, { guest: g(12) })]), tile('node-b', [runner(2)]), tile('node-c', [runner(3)])])])],
    ['one big', mk([home([tile('node-a', [runner(1, { guest: g(32) })])])])],
    ['two remotes + elsewhere + many ports', mk([home([tile('node-a', [many]), tile('node-b', [runner(2, { guest: g(16) })])]), cabin([tile('lab-1', [runner(9, { guest: g(12) })], { cluster: 'cabin', remote: true, clusterName: 'Remote Lab' }), tile('lab-2', [runner(10)], { cluster: 'cabin', remote: true, clusterName: 'Remote Lab' })])], [runner(5)])],
  ]
  for (const [name, o] of cases) for (const narrow of [false, true]) {
    const nodes = placeNodes(o), L = layout(nodes, narrow), tag = `${name} ${narrow ? 'narrow' : 'wide'}`
    for (const n of nodes) {
      const P = L.pos.get(n.key)!, z = n.zone === 'remote' ? L.remote! : L.home, R = nodeReach(n) * P.k, e = 0.5
      assert.ok(P.x - R - z[0] >= ZONE_PAD - e && P.y - R - z[1] >= ZONE_PAD - e && z[0] + z[2] - (P.x + R) >= ZONE_PAD - e && z[1] + z[3] - (P.y + R) >= ZONE_PAD - e, `${tag}: ${n.key} is not ${ZONE_PAD} clear of its box`)
      assert.ok(P.y - R >= TOP_CLEAR - e, `${tag}: ${n.key} reaches ${Math.round(P.y - R)}, under the legend`)
    }
    for (const z of [L.home, L.remote]) if (z) assert.ok(z[1] >= TOP_CLEAR - 0.5 && z[0] >= 0 && z[0] + z[2] <= L.vb[0] && z[1] + z[3] <= L.vb[1], `${tag}: a box leaves the map`)
    assert.deepEqual(crossings(nodes, L), [], `${tag}: a link crosses a node`)
    // ports and their leader lines: each port disc (r 9.5, centre r+25 out) stays inside the box and clear of every other port of any node
    const discs: Array<{ x: number; y: number; n: string }> = []
    for (const n of nodes) { const P = L.pos.get(n.key)!, z = n.zone === 'remote' ? L.remote! : L.home, r = nodeRadius(n.cores, n.label); for (let i = 0; i < Math.min(n.ports, 8); i++) { const sp = portSpot(r, { dx: P.x - L.hub.x, dy: P.y - L.hub.y }, i, Math.min(n.ports, 8)); const x = P.x + P.k * sp.x, y = P.y + P.k * sp.y; assert.ok(x - 9.5 * P.k >= z[0] + 8 && x + 9.5 * P.k <= z[0] + z[2] - 8 && y - 9.5 * P.k >= z[1] + 8 && y + 9.5 * P.k <= z[1] + z[3] - 8, `${tag}: port ${i} of ${n.key} touches the box border`); discs.push({ x, y, n: `${n.key}#${i}` }) } }
    for (let i = 0; i < discs.length; i++) for (let j = i + 1; j < discs.length; j++) assert.ok(Math.hypot(discs[i].x - discs[j].x, discs[i].y - discs[j].y) >= 22, `${tag}: ports ${discs[i].n} and ${discs[j].n} touch`)
  }
})

test('node text: the name and both figure lines are stacked with a gap, centred as one block, at every ring size', () => {
  const html = (cores: number, label: string) => {
    const g = (c: number): GuestFacts => ({ vmid: 1, name: 'g', kind: 'lxc', cores: c, memMb: 1, gpu: false })
    return renderToStaticMarkup(<NetMap o={mk([home([tile(label, [runner(1, { guest: g(cores) })])])])} clock={{ recvAt: 0, now: 0 }} canFix act={async () => {}} onDeploy={() => {}} onOpen={() => {}} />)
  }
  for (const cores of [2, 4, 8, 12, 16, 32]) for (const label of ['node-a', 'titan', 'a-rather-long-node-name']) {
    const h = html(cores, label), ys = [...h.matchAll(/<text[^>]*?\sy="(-?[\d.]+)"[^>]*?data-(?:name-line|stat)/g)].map(m => Number(m[1])), size = [...h.matchAll(/data-name-line/g)].length
    const fs = [...h.matchAll(/<text[^>]*?font-size:([\d.]+)px[^>]*?data-name-line/g)].map(m => Number(m[1]))
    assert.ok(ys.length >= 3 && size >= 1, `${cores}/${label}: lines found`)
    const boxes = ys.map((y, i) => (i < size ? { top: y - fs[i] * 0.8, bottom: y + fs[i] * 0.2 } : { top: y - 8, bottom: y + 2 }))
    for (let i = 1; i < boxes.length; i++) assert.ok(boxes[i].top >= boxes[i - 1].bottom + 1, `${cores}/${label}: line ${i} sits on line ${i - 1}`)
    assert.ok(Math.abs((boxes[0].top + boxes[boxes.length - 1].bottom) / 2) <= 6, `${cores}/${label}: block centred`)
  }
})

test('the queue count appears once, inside the core; the name GITLAB sits under or over it, centred, with no second count', () => {
  const o = ownerMap()
  const html = renderToStaticMarkup(<NetMap o={o} clock={{ recvAt: 0, now: 0 }} canFix act={async () => {}} onDeploy={() => {}} onOpen={() => {}} />)
  const svg = html.slice(html.indexOf('<svg class'), html.lastIndexOf('</svg>'))
  assert.equal([...svg.matchAll(/<text[^>]*class="hc"[^>]*>4<\/text>/g)].length, 1, 'the count of 4 is drawn once, in the core')
  assert.doesNotMatch(svg, /4 waiting|waiting<\/text>/)
  assert.equal([...svg.matchAll(/>GITLAB<\/text>/g)].length, 1)
  for (const narrow of [false, true]) {
    const nodes = placeNodes(o), L = layout(nodes, narrow), cap = hubCaption(nodes, L)
    assert.ok(Math.abs(cap.cx - L.hub.x) <= 62 * L.hub.k + 0.5, `${narrow ? 'narrow' : 'wide'}: the name is centred on the core`)
    assert.ok(Math.abs(cap.box.y + cap.box.h / 2 - L.hub.y) <= 100 * L.hub.k, 'and is right beside it, not off to the side')
    for (const sg of linkSegs(nodes, L, 0)) assert.ok(!segHitsBox(sg, cap.box, 3), 'no link runs through it')
  }
})
