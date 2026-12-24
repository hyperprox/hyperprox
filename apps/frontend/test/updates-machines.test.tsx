// The one-list Updates page: the numbers on top and the rows below come from the same inventory, so after a cancelled
// run (or any read) they cannot disagree; the run shows in the rows; the automatic install says plainly whether it can run.
// Names are invented: this repo is public.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import "./css-stub"
import { renderToStaticMarkup } from 'react-dom/server'
import { MachineList } from '../components/updates/MachineList'
import { RunBar, StatusTop } from '../components/updates/UpdatesTop'
import { StepList } from '../components/updates/JobPanel'
import { afterRun, applyMachine, autoNextText, checkedText, countsLine, failingText, lastAutoText, machinesOf, restartBadge, restartLine, runBar, runRows, summarize, groupMachines, type AutoState } from '../lib/updates-machines'

const pkg = (name: string, security = false): any => ({ name, from: '1', to: '2', security })
const node = (name: string, over: object = {}): any => ({ node: name, online: true, pending: [], cephPending: false, kernelPending: false, rebootRequired: false, rebootPending: false, policy: { upgrade: 'upgrade', reboot: 'manual' }, holdsOk: null, pinOk: null, isSelf: false, ...over })
const guest = (vmid: number, over: object = {}): any => ({ vmid, type: 'lxc', name: `g${vmid}`, node: 'node-a', running: true, managed: true, pending: [], rebootRequired: false, haManaged: false, snapshotCapable: true, docker: 'none', ...over })
const T0 = '2026-12-14T08:00:00Z'
const inv = (over: object = {}): any => ({ cluster: 'home', refreshedAt: T0, nodes: [node('node-a', { pending: [pkg('a', true)], checkedAt: T0 }), node('node-b', { checkedAt: T0 })], guests: [guest(1, { pending: [pkg('x'), pkg('y')], checkedAt: T0 }), guest(2, { pending: [pkg('z', true)], checkedAt: T0 }), guest(3, { managed: false, unmanagedReason: 'excluded' })], ...over })

test('the top line and the lists are worked out from one inventory', () => {
  const ms = machinesOf(inv())
  const s = summarize(ms)
  assert.equal(countsLine(s), '3 of 4 machines need updates · 2 have security fixes')
  const g = groupMachines(ms)
  assert.equal(g.needs.length, s.behind)
  assert.equal(g.current.length + g.needs.length, s.total)
  assert.equal(g.skipped.length, s.skipped)
  assert.ok(g.needs[0].security > 0, 'security first')
})

test('after a cancel the touched machines are replaced, and the card and the lists agree at once', () => {
  const before = inv()
  assert.equal(summarize(machinesOf(before)).behind, 3)
  // The server read guest 1 and node-a again after the run stopped, and pushed each row.
  let now = applyMachine(before, { kind: 'machine', cluster: 'home', guest: guest(1, { pending: [], checkedAt: '2026-12-14T08:10:00Z' }), refreshedAt: '2026-12-14T08:10:00Z' } as any)!
  now = applyMachine(now, { kind: 'machine', cluster: 'home', node: node('node-a', { pending: [], checkedAt: '2026-12-14T08:10:01Z' }), refreshedAt: '2026-12-14T08:10:01Z' } as any)!
  const s = summarize(machinesOf(now))
  assert.equal(s.behind, 1)
  assert.equal(countsLine(s), '1 of 4 machines needs updates · 1 has security fixes'.replace('needs updates', 'needs updates'))
  const g = groupMachines(machinesOf(now))
  assert.deepEqual(g.needs.map(m => m.name), ['g2'])
  assert.equal(machinesOf(now).find(m => m.name === 'g1')?.status, 'Up to date')
  const html = renderToStaticMarkup(<MachineList machines={machinesOf(now)} run={new Map()} choose={false} chosen={new Set()} onToggle={() => {}} onRetry={() => {}} detailsFor={() => null} />)
  assert.ok(!/before the last update/.test(html))
})

test('freshness is only "checked N min ago", from the oldest row on the page', () => {
  const at = Date.parse(T0)
  assert.equal(checkedText(inv(), at + 120_000), 'checked 2 min ago')
  assert.equal(checkedText(inv(), at + 10_000), 'checked just now')
  assert.ok(!/last update/.test(checkedText(inv(), at + 3 * 3600_000)))
})

const step = (seq: number, target: string, action: string, status: string, detail = ''): any => ({ id: String(seq), seq, target, action, status, detail, reason: status === 'failed' ? 'apt failed' : null })

test('the rows show the run: waiting, running with the live step, done, failed', () => {
  const job: any = { status: 'running', steps: [step(1, 'cluster', 'preflight', 'ok'), step(2, '1', 'apt', 'ok', '12 packages'), step(3, '2', 'apt', 'running', 'upgrading 87 packages'), step(4, '3', 'apt', 'pending'), step(5, 'node-a', 'node-upgrade', 'failed')], report: null }
  const rows = runRows(job)
  assert.equal(rows.get('guest:1')?.state, 'done')
  assert.equal(rows.get('guest:2')?.state, 'running')
  assert.equal(rows.get('guest:3')?.state, 'waiting')
  assert.equal(rows.get('node:node-a')?.state, 'failed')
  const bar = runBar(job, k => k)!
  assert.match(bar.text, /^Updating \d of 4 · /)
})

test('after a cancel: "Updated · left · failed", and Continue counts only what is still behind', () => {
  const job: any = { status: 'cancelled', steps: [step(1, '1', 'apt', 'ok', '2 packages')], report: null }
  const now = applyMachine(inv(), { kind: 'machine', cluster: 'home', guest: guest(1, { pending: [] }), refreshedAt: T0 } as any)
  const a = afterRun(job, machinesOf(now))!
  assert.equal(a.updated, 1)
  assert.equal(a.left, 2)
  assert.equal(a.text, 'Updated 1 · 2 left · 0 failed')
  assert.equal(afterRun({ ...job, status: 'running' }, machinesOf(now)), null)
})

const base = (o: object): AutoState => ({ enabled: true, time: '08:00', nextRun: null, last: null, outlook: { certain: true, why: 'ok', keyholder: true, idleMinutes: 30, idleLocksAt: null, nextWhen: 'Mon 08:00', ...o } as any })

test('automatic install wording: keyholder certain, restart caveat, idle lock, locked now', () => {
  const certain = autoNextText(base({}), false)!
  assert.equal(certain.text, 'next automatic install Mon 08:00')
  assert.equal(certain.caveat, null)
  const noHolder = autoNextText(base({ certain: false, why: 'restart', keyholder: false }), false)!
  assert.equal(noHolder.text, 'next automatic install Mon 08:00')
  assert.match(noHolder.caveat!, /Runs while locked: off.*a restart or deploy locks it; turn on the keyholder to keep it open/)
  assert.equal(noHolder.settingsLink, true)
  const idle = autoNextText(base({ certain: false, why: 'idle', keyholder: true }), false)!
  assert.match(idle.caveat!, /locks itself after 30 minutes/)
  assert.equal(idle.settingsLink, true)
  const locked = autoNextText(base({ certain: false, why: 'locked', keyholder: false }), false)!
  assert.match(locked.caveat!, /Runs while locked: off/)
  const sealed = autoNextText(base({ certain: true, why: 'ok', runsWhileLocked: true } as any), false)!
  assert.equal(sealed.caveat, 'Runs while locked: on')
  assert.equal(autoNextText({ enabled: false, time: '08:00' }, false)!.text, 'automatic installs are off')
  assert.equal(autoNextText(base({}), true), null)
})

test('the last automatic install: skipped while locked, ran and how it ended', () => {
  const l = (o: object): any => ({ at: T0, when: 'Mon 08:00', outcome: 'started', result: null, jobId: 'j', ...o })
  assert.equal(lastAutoText(l({ outcome: 'skipped-locked' }))!.text, 'Last automatic install: skipped Mon 08:00, HyperProx was locked')
  assert.equal(lastAutoText(l({ result: 'done' }))!.text, 'Last automatic install: ran Mon 08:00, finished')
  assert.equal(lastAutoText(l({ result: 'failed' }))!.tone, 'warn')
  assert.equal(lastAutoText(null), null)
})

test('the top shows the caveat, a settings link, and no Unlock button', () => {
  const a = autoNextText(base({ certain: false, why: 'restart', keyholder: false }), false)
  const html = renderToStaticMarkup(<StatusTop eyebrow="Updates" tag="x" headline="3 of 4 machines need updates" sub="checked 2 min ago" auto={a} last={lastAutoText({ at: T0, when: 'Mon 08:00', outcome: 'skipped-locked', result: null, jobId: null })}
    held={null} buttonLabel="Update now" canUpdate onUpdateNow={() => {}} choosing={false} chosenCount={0} onChoose={() => {}} onRunChosen={() => {}} onStopChoosing={() => {}} canCheck checking={false} onCheck={() => {}} />)
  assert.match(html, /Update now/)
  assert.match(html, /Choose machines/)
  assert.match(html, /turn on the keyholder/)
  assert.match(html, /href="\/settings/)
  assert.match(html, /skipped Mon 08:00, HyperProx was locked/)
  assert.ok(!/Unlock/.test(html))
})

import { RestartCard, RestartPlanView } from '../components/updates/UpdatesTop'

test('the restart card has one large button, and the plan lists nodes in order with the guests that restart with each', () => {
  const ms = machinesOf(inv({ nodes: [node('node-a', { rebootRequired: true, checkedAt: T0 })], guests: [guest(1, { rebootRequired: true, checkedAt: T0 })] }))
  const card = renderToStaticMarkup(<RestartCard machines={ms.filter(m => m.restart)} reboots={null} canAct onRestartNode={() => {}} onRestartGuest={() => {}} onRestartEverything={() => {}} onRestartAllNodes={() => {}} onTurnOn={() => {}} windowText={null} />)
  assert.match(card, /Restart everything that needs it/)
  const html = renderToStaticMarkup(<RestartPlanView plan={{
    nodes: [{ node: 'node-a', self: false, why: 'a new kernel', withGuests: [{ vmid: 1, name: 'g1', ha: false }] }, { node: 'node-z', self: true, why: 'a new kernel', withGuests: [] }],
    guests: [{ vmid: 5, name: 'g5', node: 'node-b', ha: true, type: 'lxc' }], skipped: [], minutes: 21, selfNote: 'HyperProx runs on the last node. It is offline for a few minutes and starts again on its own.',
  }} />)
  // As the run does it: the other nodes, the guests, and the node HyperProx runs on at the very end.
  assert.ok(html.indexOf('node-a') < html.indexOf('g5') && html.indexOf('g5') < html.indexOf('node-z'))
  assert.match(html, /3\. Reboot node node-z<\/span> \(runs HyperProx, last\)/)
  assert.match(html, /installs no updates/)
  assert.match(html, /restarted with node-a: g1/)
  assert.match(html, /g5 on node-b \(through HA\)/)
  assert.match(html, /HyperProx runs on the last node/)
  assert.match(html, /about 21 minutes/)
})

// --- A machine that needs a restart is never "Up to date" ---------------------------------------------

const reb = (over: object = {}): any => ({ available: true, settings: { timezone: 'UTC', window: { start: '09:00', hours: 3, days: [1] } }, waiting: { nodes: [{ node: 'node-b', why: 'kernel' }], guests: [], at: '2026-12-14T09:00:00Z', guestsAt: null }, ...over })
const restartInv = (): any => inv({ nodes: [node('node-a'), node('node-b', { rebootRequired: true, checkedAt: T0 })], guests: [guest(1, { rebootRequired: true })] })

test('a node that waits for its restart says so in the badge, and is not counted up to date', () => {
  const ms = machinesOf(restartInv(), reb())
  const b = ms.find(m => m.name === 'node-b')!
  assert.equal(b.group, 'needs')
  assert.equal(restartBadge(b), 'Restart waiting · Mon 09:00')
  assert.equal(restartLine(b), 'Restart needed, scheduled Mon 09:00')
  assert.equal(restartBadge(ms.find(m => m.name === 'g1')!), 'Restart needed')
  const s = summarize(ms)
  assert.equal(countsLine(s), '2 of 3 machines need a restart')
})

test('with no restart scheduled the badge and the line read "Restart needed"', () => {
  const b = machinesOf(restartInv(), reb({ waiting: { nodes: [], guests: [], at: null, guestsAt: null } })).find(m => m.name === 'node-b')!
  assert.equal(restartBadge(b), 'Restart needed')
  assert.equal(restartLine(b), 'Restart needed')
})

test('a row that finished its run but still needs a restart is amber, never a green "Up to date"', () => {
  const ms = machinesOf(restartInv(), reb())
  const job: any = { status: 'done', steps: [step(1, 'node-b', 'node-upgrade', 'ok', '4 packages'), step(2, '1', 'apt', 'ok', '3 packages')] }
  const html = renderToStaticMarkup(<MachineList machines={ms} run={runRows(job)} choose={false} chosen={new Set()} onToggle={() => {}} detailsFor={() => null} />)
  assert.match(html, /Restart waiting · Mon 09:00/)
  assert.match(html, /Restart needed/)
  for (const key of ['node:node-b', 'guest:1']) { const row = html.split('data-machine="').find(x => x.startsWith(key))!.split('</details>')[0]; assert.ok(row && !/Up to date/.test(row), key + ' is not up to date') }
})

test('restarts plus updates are both counted in the top line', () => {
  const ms = machinesOf(inv({ guests: [guest(1, { rebootRequired: true })] }), null)
  assert.match(countsLine(summarize(ms)), /1 of 3 machines needs updates · 1 has security fixes · 1 needs a restart/)
})

test('a restart still queued behind other work shows Waiting, never "restarting"', () => {
  const job: any = { status: 'running', steps: [step(1, '301', 'apt', 'ok', '2 packages'), step(2, '301', 'guest-reboot', 'pending'), step(3, '302', 'guest-reboot', 'running')] }
  const rows = runRows(job)
  assert.equal(rows.get('guest:301')?.state, 'waiting')
  assert.equal((rows.get('guest:302') as any)?.step, 'restarting')
})

test('a running step that is waiting for viewers shows that, not "restarting", in the row and the bar', () => {
  const step = (over: object) => ({ id: 's', seq: 1, target: '1', action: 'guest-reboot', status: 'running', reason: null, output: null, startedAt: T0, endedAt: null, ...over })
  const job = (output: string | null) => ({ status: 'running', pauseReason: null, report: null, steps: [step({ output })] }) as any
  assert.deepEqual(runRows(job(null)).get('guest:1'), { state: 'running', step: 'restarting' })
  const w = 'Waiting: 1 Plex stream active, next check 01:00'
  assert.deepEqual(runRows(job(w)).get('guest:1'), { state: 'running', step: w })
  assert.match(runBar(job(w), k => `CT ${k.split(':')[1]}`)!.text, /CT 1: Waiting: 1 Plex stream active, next check 01:00$/)
  // Only the waiting line replaces the words; other output (apt logs) never does.
  assert.deepEqual(runRows(job('Reading package lists...')).get('guest:1'), { state: 'running', step: 'restarting' })
  // A finished step keeps its words even if its output once said waiting.
  assert.notEqual((runRows({ ...job(w), steps: [step({ output: w, status: 'ok' })] } as any).get('guest:1') as any).step, w)
})

test('Cancel on a running run: a Cancel run button, then "Cancelling… finishing <item> first" live, never a stale bar', () => {
  const job: any = { status: 'running', steps: [step(1, 'cluster', 'preflight', 'ok'), step(2, '1', 'apt', 'running', 'upgrading 3 packages'), step(3, '2', 'apt', 'pending')], report: null }
  assert.match(runBar(job, k => `CT ${k.split(':')[1]}`)!.text, /^Updating 1 of 2 · CT 1/)
  const bar = runBar({ ...job, cancelling: true }, k => `CT ${k.split(':')[1]}`)!
  assert.equal(bar.text, 'Cancelling… finishing CT 1 first')
  const before = renderToStaticMarkup(<RunBar bar={runBar(job, k => k)!} canStop stopping={false} onCancel={() => {}} output={null} />)
  assert.match(before, />Cancel run</)
  const during = renderToStaticMarkup(<RunBar bar={bar} canStop stopping onCancel={() => {}} output={null} />)
  assert.match(during, /Cancelling… finishing CT 1 first/)
  assert.match(during, /disabled/)
  assert.ok(!/Cancel run/.test(during))
})

test('a step skipped by a cancel reads "skipped (cancelled)"', () => {
  const html = renderToStaticMarkup(<StepList steps={[{ ...step(3, '2', 'apt', 'skipped'), reason: 'cancelled' }]} />)
  assert.match(html, /skipped \(cancelled\)/)
})

// --- 0.12.1: a restart is never taken for an update, waits are said, and every machine is accounted for ---

import { RUN_NAME, runKindOf } from '../lib/updates-machines'
import { AfterRunCard } from '../components/updates/UpdatesTop'
import { JobPanel } from '../components/updates/JobPanel'
import { RunView } from '../components/updates/RunView'
import { runStatusLabel } from '../lib/updates-simple'

const S = (seq: number, target: string, action: string, status: string, o: object = {}): any => ({ id: `s${seq}`, seq, target, action, status, reason: null, output: null, ...o })
const J = (o: object): any => ({ id: 'j1', trigger: 'manual', status: 'running', pauseReason: null, plan: { steps: [], warnings: [] }, report: null, startedAt: T0, finishedAt: null, steps: [], ...o })
const rebootPlan = { steps: [{ seq: 1, target: 'node-a', action: 'node-reboot' }], warnings: [], reboots: { kind: 'now', windowEnd: T0, quiet: true, nodes: ['node-a'], guests: [], skipped: [], results: {} } }

test('a restart run and an update run are named differently, in the bar and after they finish', () => {
  const up = J({ plan: { steps: [{ seq: 1, target: '1', action: 'apt' }], warnings: [] }, steps: [S(1, '1', 'apt', 'running', { detail: 'apt-get upgrade (2 packages)' })] })
  const re = J({ plan: rebootPlan, steps: [S(1, 'node-a', 'node-reboot', 'running')] })
  assert.equal(runKindOf(up), 'update'); assert.equal(runKindOf(re), 'restart')
  assert.match(runBar(up, k => k)!.text, /^Updating 1 of 1/)
  assert.match(runBar(re, k => k)!.text, /^Restarting 1 of 1/)
  const html = renderToStaticMarkup(<RunBar bar={runBar(re, k => k)!} canStop stopping={false} onCancel={() => {}} output={null} />)
  assert.ok(html.includes(RUN_NAME.restart) && !html.includes(RUN_NAME.update))
  const a = afterRun(J({ kind: 'restart', plan: rebootPlan, status: 'done', report: { summary: '', changed: [], skipped: [], rebootsPending: [], targets: [{ target: 'node-a', name: 'node-a', outcome: 'skipped', reason: '2 Plex streams active until the reboot window closed' }] }, steps: [S(1, 'node-a', 'node-reboot', 'skipped', { reason: 'x' })] }), [])!
  assert.equal(a.text, 'Nothing was restarted · 1 not restarted · 0 failed')
  const left = afterRun(J({ kind: 'restart', plan: rebootPlan, status: 'done', steps: [] }), machinesOf(inv({ nodes: [node('node-a', { rebootRequired: true, checkedAt: T0 })], guests: [guest(1, { pending: [pkg('x')], checkedAt: T0 })] })))!
  assert.equal(left.left, 1, 'a machine that only needs a restart is not one that needs updates')
  const card = renderToStaticMarkup(<AfterRunCard after={a} remaining={2} canContinue onContinue={() => {}} />)
  assert.match(card, /That run installed nothing\. 2 machines still need updates/)
  assert.match(card, /Update the 2 left/)
  assert.match(card, /2 Plex streams active until the reboot window closed/)
})

test('a waiting run says what for; a held one says it carries on by itself and does not ask for Resume', () => {
  const w = runBar(J({ plan: rebootPlan, steps: [S(1, 'node-a', 'node-reboot', 'running')], waiting: '2 Plex streams active, so node-a is not restarted yet. Next check 18:57; it gives up at 21:47' }), k => k)!
  assert.match(w.text, /^Waiting for 2 Plex streams active.*gives up at 21:47$/)
  // People watching: how many, why it matters, and the button only in a run a person started.
  const J2 = (canSkip: boolean, viewers: number | null = 2) => runBar(J({ plan: rebootPlan, steps: [S(1, 'node-a', 'node-reboot', 'running')], waiting: '2 Plex streams active, so node-a is not restarted yet (Plex runs on it). Next check 18:57; it gives up at 21:47', viewerWait: { target: 'node-a', viewers, why: 'Plex runs on it', canSkip } }), k => k)!
  assert.equal(J2(true).text, 'Waiting for 2 viewers before restarting node-a. Next check 18:57; it gives up at 21:47')
  assert.match(J2(true, 1).text, /for 1 viewer before/); assert.match(J2(true, null).text, /Plex did not say how many/)
  const bar = (canSkip: boolean) => renderToStaticMarkup(<RunBar bar={J2(canSkip)} canStop stopping={false} onCancel={() => {}} onAnyway={() => {}} output={null} />)
  assert.match(bar(true), /Why: Plex runs on it\./); assert.match(bar(true), /Restart now anyway/)
  assert.ok(!/Restart now anyway/.test(bar(false))); assert.match(bar(false), /started on its own, so it keeps waiting/)
  const held = J({ status: 'paused', pauseReason: 'HyperProx is locked, so this run is waiting. It carries on by itself when somebody signs in within a day', plan: { steps: [], warnings: [], hold: { kind: 'locked', since: T0, until: T0 } } })
  const html = renderToStaticMarkup(<JobPanel job={held} logs={[]} busy={false} onConfirm={() => {}} onCancel={() => {}} onResume={() => {}} />)
  assert.match(html, /You do not have to press anything/); assert.ok(!/Nothing further runs until you resume/.test(html)); assert.match(html, />Cancel</)
  const plain = renderToStaticMarkup(<JobPanel job={{ ...held, plan: { steps: [], warnings: [] } }} logs={[]} busy={false} onConfirm={() => {}} onCancel={() => {}} onResume={() => {}} />)
  assert.match(plain, /Nothing further runs until you resume/)
})

test('a machine that was passed over is shown as skipped with the reason, never as up to date', () => {
  const rows = runRows(J({ steps: [S(1, '1', 'snapshot', 'skipped', { reason: 'not run: a backup is running' }), S(2, '1', 'apt', 'skipped', { reason: 'not run: a backup is running' }), S(3, 'node-a', 'node-reboot', 'skipped', { reason: 'no reboot needed' })] }))
  assert.deepEqual(rows.get('guest:1'), { state: 'skipped', reason: 'not run: a backup is running' })
  assert.equal(rows.get('node:node-a')!.state, 'done', 'nothing was left to do there')
  const view = renderToStaticMarkup(<RunView job={J({ steps: [S(1, '1', 'apt', 'skipped', { reason: 'x' }), S(2, '2', 'apt', 'ok')] })} />)
  assert.match(view, /1 done ✓ · 1 skipped/)
  const t = (...o: string[]) => runStatusLabel(J({ status: 'done', report: { summary: '', changed: [], skipped: [], rebootsPending: [], targets: o.map((x, i) => ({ target: String(i), name: 'x', outcome: x })) } })).label
  assert.equal(t('updated', 'updated'), 'done'); assert.equal(t('updated', 'skipped'), 'done, some skipped'); assert.equal(t('skipped'), 'nothing done'); assert.equal(t('updated', 'failed'), 'done with issues')
})

test('installs that keep failing are said on the page, from the second on; so is a scheduled access that would not work', () => {
  const a = (count: number): AutoState => ({ enabled: true, time: '08:00', failing: { count, since: 'Mon 08:00', reason: 'node-a did not answer.' } })
  assert.equal(failingText(null), null); assert.equal(failingText({ enabled: true, time: '08:00' }), null); assert.equal(failingText(a(1)), null)
  assert.equal(failingText(a(8)), 'Automatic installs have failed 8 times in a row, since Mon 08:00. Last reason: node-a did not answer.')
  const text = 'Runs while locked: on, but it did not work when it was last tried: node-a'
  const o = { certain: true, why: 'ok' as const, keyholder: true, idleMinutes: 30, idleLocksAt: null, nextWhen: 'Tue 08:00', runsWhileLocked: true }
  assert.equal(autoNextText({ enabled: true, time: '08:00', outlook: o, runsWhileLocked: { runsWhileLocked: true, ready: true, text } }, false)!.caveat, text)
})
