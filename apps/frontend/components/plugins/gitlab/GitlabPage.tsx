'use client'

// =============================================================================
//  HyperProx — the GitLab & Runners plug-in page
//
//  What GitLab CI is doing across the cluster, drawn as it happens: headline numbers, a runner map (each runner on the
//  node it runs on, with that node's live load), and each project's pipelines as stage strips. A chip opens the job
//  (log tail, screenshots); every problem carries its fix. The fixes work only when "Allow actions" is on, and each is
//  confirmed first (the server asks and says in words what it will do) and audited. Operator and above.
//  Polled every few seconds while the page is open and visible.
// =============================================================================

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { apiJson, atLeast } from '@/lib/api'
import { useSession } from '@/lib/session'
import { IN_PAGE } from '@/lib/confirm-bus'
import { BusyNote, Notice } from '@/components/vault/ui'
import { NotSetUp, PluginSwitcher, ReadBar, useSetupState } from '@/components/plugins/visual/plugin-kit'
import { StepProgress } from '@/components/progress/StepProgress'
import s from './gitlab.module.css'
import { LabelChips, NetMap, RunnerWarnings } from './NetMap'
import { jobAsks } from './netmap'
import {
  chipClass, duration, fixState, liveElapsed, needsCi, pct, pipelineFix, runnerLabel,
  type CiProposal, type Job, type Overview, type Pipeline, type Project, type RunnerJob,
} from './logic'

const API = '/api/plugins/gitlab'
const POLL_MS = 5_000

interface JobDetail {
  id: number; project: number; name: string; stage: string; state: Job['state']; ref: string; pipeline: number | null
  durationSec: number | null; runner: string | null; tags: string[]; log: string; artifacts: Array<{ name: string; image: boolean }>; artifactsExpired: boolean
}
type Doer = (body: Record<string, unknown>) => Promise<void>

function Stat({ label, tone, children, note }: { label: string; tone?: 'a' | 'w' | 'c'; children: React.ReactNode; note: string }) {
  return <div className={`${s.panel} ${s.stat} ${tone ? s[tone] : ''}`}><span className={s.lbl}>{label}</span><b>{children}</b><i>{note}</i></div>
}

function Hero({ o }: { o: Overview }) {
  const h = o.hero
  return (
    <div className={s.stats} aria-label="Headline numbers">
      <Stat label="Jobs running" tone="a" note={`across ${h.runners} runner${h.runners === 1 ? '' : 's'}`}>{h.running}<small>{h.slots === null ? 'busy' : `/ ${h.slots} slots`}</small></Stat>
      <Stat label="Queue depth" note={h.waitingForTag ? `${h.waitingForTag} waiting for a tag` : 'nothing waiting for a tag'}>{h.queue}</Stat>
      <Stat label="Median wait" tone={h.medianWaitSec !== null && h.medianWaitSec >= 30 ? 'w' : undefined} note="from GitLab's own timestamps">{h.medianWaitSec === null ? '--' : <>{h.medianWaitSec}<small>s</small></>}</Stat>
      <Stat label="Failures 24 h" tone={h.failures24h ? 'c' : undefined} note={h.stuck ? `${h.stuck} stuck` : 'none stuck'}>{h.failures24h}<small>/ {h.jobs24h}</small></Stat>
      <Stat label="Busiest node" note={h.busiest ? `${pct(h.busiest.cpu)} CPU · ${h.busiest.slots === null ? `${h.busiest.running} busy` : `${h.busiest.running}/${h.busiest.slots} busy`}` : 'no runner placed on a node yet'}>{h.busiest?.node ?? '--'}</Stat>
    </div>
  )
}

/** The page's clock: when the reading arrived here and what time it is now, so every timer ticks from one second-timer, never its own request. */
const Clock = createContext({ recvAt: 0, now: 0 })

function Elapsed({ base }: { base: number | null }) {
  const c = useContext(Clock)
  const v = liveElapsed(base, c.recvAt, c.now)
  return <span className={s.elapsed}>{v === null ? '--' : duration(v)}</span>
}

function RunnerMap({ o, canFix, act, onDeploy, onOpen }: { o: Overview; canFix: boolean; act: Doer; onDeploy: () => void; onOpen: (j: RunnerJob) => void }) {
  const clock = useContext(Clock)
  return (
    <div className={s.sec}>
      <div className={s.hd}><h2 className={s.h2}>Runner map</h2><span className={s.lbl}>live · refreshed every {POLL_MS / 1000} s</span></div>
      <div className={s.panel} style={{ padding: 0 }}>
        <NetMap o={o} clock={clock} canFix={canFix} act={act} onDeploy={onDeploy} onOpen={onOpen} />
      </div>
    </div>
  )
}

function Chip({ j, runnerOf, onOpen, onPlay }: { j: Job; runnerOf: string | null; onOpen: (j: Job) => void; onPlay: (j: Job) => void }) {
  const label = j.stuck ? 'stuck' : j.state === 'pending' ? 'waiting' : j.state === 'manual' ? 'manual' : j.state
  return (
    <button type="button" className={`${s.chip} ${s[chipClass(j.state, j.stuck)]}`} data-job={j.id} data-state={j.state}
      title={j.state === 'manual' ? 'manual: click to run' : undefined}
      onClick={() => (j.state === 'manual' ? onPlay(j) : onOpen(j))} aria-label={`${j.name}, ${label}${runnerOf ? ` on ${runnerOf}` : ''}`}>
      <span className={s.cname}>{j.name}</span>
      {j.state === 'running' && <span className={s.cmeta}>{runnerOf ? `${runnerOf} · ` : ''}<Elapsed base={j.elapsedSec} /></span>}
      {j.state === 'pending' && <span className={s.cmeta}>{label}</span>}
      {j.state === 'manual' && <span className={s.cmeta}>manual</span>}
    </button>
  )
}

function Legend() {
  const items: Array<[string, string]> = [['run', 'running'], ['ok', 'passed'], ['fail', 'failed'], ['pen', 'waiting'], ['man', 'manual: click to run'], ['skip', 'skipped']]
  return <div className={s.legend} aria-label="Legend">{items.map(([c, w]) => <span key={c} className={`${s.lg} ${s[c]}`}>{w}</span>)}</div>
}

function PipelineRow({ p, project, canFix, actionsAllowed, act, onOpen, onRun, runnerOf }: { p: Pipeline; project: Project; canFix: boolean; actionsAllowed: boolean; act: Doer; onOpen: (j: Job) => void; onRun: (p: Project) => void; runnerOf: (j: Job) => string | null }) {
  const fx = pipelineFix(p)
  const f = fixState(actionsAllowed, canFix)
  const btn = (cls: string, label: string, on: () => void) => <button type="button" className={`${s.btn} ${s.sm} ${cls}`} disabled={!f.enabled} title={f.why ?? undefined} onClick={on}>{label}</button>
  return (
    <div className={s.pl}>
      <div className={s.meta}><b>#{p.id}</b> {p.ref}<br />{p.stuck ? 'stuck' : p.state} · {duration(p.durationSec ?? p.ageSec)}</div>
      <div className={s.strip}>{p.stages.map(st => <div className={s.stage} key={st.name}><em>{st.name}</em>{st.jobs.map(j => <Chip key={j.id} j={j} runnerOf={runnerOf(j)} onOpen={onOpen} onPlay={j2 => (f.enabled ? void act({ action: 'play-job', project: project.id, job: j2.id }) : onOpen(j2))} />)}</div>)}</div>
      <div className={s.acts}>
        {fx.kind === 'clear-stuck' && btn(s.warn, 'Clear stuck', () => void act({ action: 'clear-stuck', project: project.id, job: fx.job!.id }))}
        {fx.kind === 'cancel-pipeline' && btn(s.warn, 'Cancel', () => void act({ action: 'cancel-pipeline', project: project.id, pipeline: p.id }))}
        {fx.kind === 'retry-job' && btn(s.crit, 'Retry job', () => void act({ action: 'retry-job', project: project.id, job: fx.job!.id }))}
        {fx.kind === 'run' && btn('', 'Run on branch', () => onRun(project))}
      </div>
    </div>
  )
}

function Pipelines({ o, canFix, act, onOpen, onRun, onSetupCi }: { o: Overview; canFix: boolean; act: Doer; onOpen: (p: Project, j: Job) => void; onRun: (p: Project) => void; onSetupCi: (p: Project) => void }) {
  return (
    <div className={s.sec}>
      <div className={s.hd}><h2 className={s.h2}>Pipelines</h2><span className={s.lbl}>click a job for logs</span></div>
      <Legend />
      {o.projects.length === 0 && <p className={s.sub}>No projects with pipelines were found for this token.</p>}
      {o.projects.map(p => (
        <div className={`${s.panel} ${s.proj}`} key={p.id}>
          <div className={s.ph}><h2 className={s.h2} style={{ fontSize: 19 }}>{p.name}</h2><span className={s.tag}>{p.priv ? 'private' : 'public'}</span>
            {needsCi(p) && <button type="button" className={`${s.btn} ${s.sm}`} disabled={!fixState(o.actionsAllowed, canFix).enabled} title={fixState(o.actionsAllowed, canFix).why ?? undefined} onClick={() => onSetupCi(p)}>Set up CI for this project</button>}</div>
          {needsCi(p) && p.pipelines.length === 0 && <p className={s.sub} style={{ fontSize: 13 }}>This project has no .gitlab-ci.yml, so nothing can run yet.</p>}
          {!needsCi(p) && p.pipelines.length === 0 && <p className={s.sub} style={{ fontSize: 13 }}>No pipelines yet.</p>}
          {p.pipelines.map(pl => <PipelineRow key={pl.id} p={pl} project={p} canFix={canFix} actionsAllowed={o.actionsAllowed} act={act} onOpen={j => onOpen(p, j)} onRun={onRun} runnerOf={j => runnerLabel(o, j.runnerId, j.runner)} />)}
        </div>
      ))}
    </div>
  )
}

function JobDrawer({ project, job, onClose, canFix, actionsAllowed, act }: { project: Project; job: Job; onClose: () => void; canFix: boolean; actionsAllowed: boolean; act: Doer }) {
  const [d, setD] = useState<JobDetail | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let off = false
    void apiJson<{ data: JobDetail }>(`${API}/jobs/${project.id}/${job.id}`).then(r => { if (off) return; if (r.ok) setD(r.body!.data); else setErr(r.error ?? 'Could not read the job.') })
    return () => { off = true }
  }, [project.id, job.id])
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k) }, [onClose])
  const f = fixState(actionsAllowed, canFix)
  const state = d?.state ?? job.state
  return (
    <>
      <div className={s.scrim} onClick={onClose} />
      <aside className={s.drawer} role="dialog" aria-label="Job details">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}><h2 className={s.h2}>{job.name}</h2><button type="button" className={`${s.btn} ${s.sm}`} onClick={onClose}>Close</button></div>
        <span className={`${s.badge} ${state === 'passed' || state === 'running' ? s.on : state === 'failed' ? s.offc : s.pa}`} style={{ marginTop: 8 }}>{job.stuck ? 'stuck' : state}</span>
        <dl><dt>Project</dt><dd>{project.name}</dd><dt>Duration</dt><dd>{duration(d?.durationSec ?? job.durationSec)}</dd><dt>Runner</dt><dd>{d?.runner ?? job.runner ?? 'not yet'}</dd><dt>Tags</dt><dd>{(d?.tags ?? job.tags).join(', ') || 'none'}</dd></dl>
        {err && <Notice kind="error">{err}</Notice>}
        {!d && !err && <BusyNote>Reading the job…</BusyNote>}
        {d && <>
          <div className={s.lbl} style={{ marginBottom: 6 }}>Log tail</div>
          <pre className={s.log}>{d.log.trim() || 'No output yet.'}</pre>
          <div className={s.lbl} style={{ margin: '14px 0 4px' }}>Artifacts</div>
          {d.artifacts.length ? <div className={s.thumbs}>{d.artifacts.map(a => (
            <a key={a.name} className={s.thumb} href={`${API}/artifact?project=${project.id}&job=${job.id}&path=${encodeURIComponent(a.name)}`} target="_blank" rel="noreferrer">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img alt={a.name} loading="lazy" src={`${API}/artifact?project=${project.id}&job=${job.id}&path=${encodeURIComponent(a.name)}`} /><span>{a.name.split('/').pop()}</span>
            </a>))}</div>
            : <p className={s.sub} style={{ fontSize: 13 }}>{d.artifactsExpired ? 'The artifacts have expired.' : 'No screenshots on this job.'}</p>}
        </>}
        <div className={s.row} style={{ justifyContent: 'flex-start' }}>
          {state === 'manual' && <button type="button" className={`${s.btn} ${s.fill}`} disabled={!f.enabled} title={f.why ?? undefined} onClick={() => { void act({ action: 'play-job', project: project.id, job: job.id }); onClose() }}>Run job</button>}
          {state === 'failed' && <button type="button" className={`${s.btn} ${s.crit}`} disabled={!f.enabled} title={f.why ?? undefined} onClick={() => { void act({ action: 'retry-job', project: project.id, job: job.id }); onClose() }}>Retry job</button>}
          {(state === 'running' || state === 'pending') && <button type="button" className={`${s.btn} ${s.warn}`} disabled={!f.enabled} title={f.why ?? undefined} onClick={() => { void act({ action: job.stuck ? 'clear-stuck' : 'cancel-job', project: project.id, job: job.id }); onClose() }}>{job.stuck ? 'Clear stuck' : 'Cancel job'}</button>}
        </div>
        {!f.enabled && <p className={s.sub} style={{ fontSize: 12 }}>{f.why}</p>}
      </aside>
    </>
  )
}

function RunDialog({ project, onClose, act }: { project: Project; onClose: () => void; act: Doer }) {
  const [branches, setBranches] = useState<string[] | null>(null)
  const [pick, setPick] = useState('')
  useEffect(() => {
    let off = false
    void apiJson<{ data: { branches: string[]; default: string | null } }>(`${API}/branches/${project.id}`).then(r => { if (off) return; const b = r.ok ? r.body!.data : { branches: [], default: null }; setBranches(b.branches); setPick(b.default ?? b.branches[0] ?? '') })
    return () => { off = true }
  }, [project.id])
  return (
    <div className={s.modal} role="dialog" aria-label="Run pipeline"><div className={s.panel}>
      <div className={s.lbl}>Run pipeline · {project.name}</div><h2 className={s.h2} style={{ marginTop: 6 }}>Pick a branch</h2>
      {!branches && <BusyNote>Reading branches…</BusyNote>}
      {branches && !branches.length && <p className={s.sub}>No branches could be read for this project.</p>}
      {branches && <div className={s.opt}>{branches.map(b => <button type="button" key={b} className={`${s.o} ${pick === b ? s.sel : ''}`} onClick={() => setPick(b)}><b>{b}</b></button>)}</div>}
      <div className={s.row}><button type="button" className={s.btn} onClick={onClose}>Cancel</button><button type="button" className={`${s.btn} ${s.fill}`} disabled={!pick} onClick={() => { void act({ action: 'run-pipeline', project: project.id, ref: pick }); onClose() }}>Run it</button></div>
    </div></div>
  )
}

function SetupCiDialog({ project, onClose, act }: { project: Project; onClose: () => void; act: Doer }) {
  const [prop, setProp] = useState<CiProposal | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let off = false
    void apiJson<{ data: CiProposal }>(`${API}/ci-proposal/${project.id}`).then(r => { if (off) return; if (r.ok) setProp(r.body!.data); else setErr(r.error ?? 'The repository could not be read.') })
    return () => { off = true }
  }, [project.id])
  return (
    <div className={s.modal} role="dialog" aria-label="Set up CI"><div className={s.panel}>
      <div className={s.lbl}>Set up CI · {project.name}</div><h2 className={s.h2} style={{ marginTop: 6 }}>Review the pipeline</h2>
      {!prop && !err && <BusyNote>Reading the repository…</BusyNote>}
      {err && <Notice kind="error">{err}</Notice>}
      {prop && <>
        <ul className={s.sub} style={{ paddingLeft: 18, margin: '8px 0' }} data-ci-plain>{prop.plain.map(l => <li key={l}>{l}</li>)}</ul>
        <div className={s.lbl}>.gitlab-ci.yml</div>
        <pre className={s.mono} data-ci-yaml style={{ fontSize: 12, overflow: 'auto', maxHeight: 260, margin: '6px 0 10px', padding: 10, border: '1px solid var(--border)', borderRadius: 8 }}>{prop.yaml}</pre>
      </>}
      <div className={s.row}><button type="button" className={s.btn} onClick={onClose}>Cancel</button>
        <button type="button" className={`${s.btn} ${s.fill}`} disabled={!prop} onClick={() => { void act({ action: 'setup-ci', project: project.id }); onClose() }}>Open merge request</button></div>
    </div></div>
  )
}

interface Suggest { fits: boolean; reason: string | null; cores: number; memoryMb: number; diskGb: number; concurrency: number; freeCores: number; freeMemMb: number; usableMemMb: number; labels?: string[] }
interface NodeOpt { node: string; online: boolean; suggestion: Suggest; deployable: boolean; reason: string | null }
interface RemoteOpt { id: string; name: string; deployable: boolean; reason: string | null; help: { commands: string[]; note: string } | null; nodes: NodeOpt[] }
interface DeployOptions { actionsAllowed: boolean; home: NodeOpt[]; remote: RemoteOpt[] }
interface DeployJob { id: string; status: 'running' | 'done' | 'failed'; steps: Array<{ id: string; label: string; status: string; note?: string; elapsedSec?: number; stage?: string; sub?: { done: number; total: number } }>; error?: string; rolledBack?: boolean; percent: number; stage?: string | null; log?: string[]; elapsedSec?: number }

export function DeployWizard({ onClose, onDone, overview = null, act }: { onClose: () => void; onDone: () => void; overview?: Overview | null; act?: Doer }) {
  const [opts, setOpts] = useState<DeployOptions | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [step, setStep] = useState(1)
  const [cluster, setCluster] = useState('home')
  const [node, setNode] = useState('')
  const [name, setName] = useState('')
  const [job, setJob] = useState<DeployJob | null>(null)
  useEffect(() => {
    let off = false
    void apiJson<{ data: DeployOptions }>(`${API}/deploy/options`).then(r => { if (off) return; if (r.ok) { setOpts(r.body!.data); const first = r.body!.data.home.find(h => h.deployable); if (first) { setNode(first.node); setName(`runner-${first.node.toLowerCase().replace(/[^a-z0-9-]/g, '')}`.slice(0, 40)) } } else setErr(r.error ?? 'Could not read the nodes.') })
    return () => { off = true }
  }, [])
  const jobId = useRef<string | null>(null)
  const running = job?.status === 'running'
  const [pollErr, setPollErr] = useState<string | null>(null)
  useEffect(() => {
    if (!running) return
    let off = false
    const poll = async () => {
      const r = await apiJson<{ data: DeployJob }>(`${API}/deploy/jobs/${jobId.current}`)
      if (off) return
      if (!r.ok) { setPollErr(r.error ?? 'The deploy status could not be read. HyperProx may have restarted, which ends a running deploy.'); return }
      const next = r.body!.data
      setPollErr(null)
      // A slow reply that lands after a newer one must not draw an older picture.
      setJob(prev => (prev && prev.id === next.id && prev.status === 'running' && next.status === 'running' && (next.elapsedSec ?? 0) < (prev.elapsedSec ?? 0) ? prev : next))
      if (next.status === 'done') onDone()
    }
    void poll()
    const t = setInterval(() => void poll(), 2000)
    const vis = () => { if (document.visibilityState === 'visible') void poll() }
    document.addEventListener('visibilitychange', vis)
    return () => { off = true; clearInterval(t); document.removeEventListener('visibilitychange', vis) }
  }, [running, onDone])
  const remoteSel = opts?.remote.find(r => r.id === cluster)
  const nodeList = remoteSel ? remoteSel.nodes : opts?.home ?? []
  const chosen = nodeList.find(h => h.node === node)
  const pickCluster = (id: string) => {
    setCluster(id); setNode(''); setName('')
    const list = id === 'home' ? opts?.home : opts?.remote.find(r => r.id === id)?.nodes
    const f = list?.find(h => h.deployable)
    if (f) { setNode(f.node); setName(`runner-${f.node.toLowerCase().replace(/[^a-z0-9-]/g, '')}`.slice(0, 40)) }
  }
  const start = async () => {
    setErr(null)
    const r = await apiJson<{ data: { jobId: string; steps: DeployJob['steps'] } }>(`${API}/deploy`, 'POST', { node, name, ...(remoteSel ? { cluster: remoteSel.id } : {}) }, IN_PAGE)
    if (!r.ok) { setErr(r.error ?? 'Nothing was started.'); return }
    jobId.current = r.body!.data.jobId
    setJob({ id: r.body!.data.jobId, status: 'running', steps: r.body!.data.steps, percent: 0, stage: null, log: [] })
    setStep(4)
  }
  const titles = ['', '1. Pick a cluster', '2. Pick a node', '3. Review and confirm', '4. Deploying']
  return (
    <div className={s.modal} role="dialog" aria-label="Deploy a new runner"><div className={`${s.panel} ${step === 4 ? s.fixedH : ""}`}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}><div><div className={s.lbl}>Deploy a new runner</div><h2 className={s.h2} style={{ marginTop: 6 }}>{titles[step]}</h2></div><button type="button" className={`${s.btn} ${s.sm}`} onClick={onClose}>Close</button></div>
      <div className={s.steps} aria-hidden="true">{[1, 2, 3, 4].map(i => <span key={i} className={i <= step ? s.d : ''} />)}</div>
      {err && <Notice kind="error">{err}</Notice>}
      {!opts && !err && <BusyNote>Reading the nodes…</BusyNote>}
      {opts && step === 1 && <>
        <div className={s.opt}>
          <button type="button" className={`${s.o} ${cluster === 'home' ? s.sel : ''}`} onClick={() => pickCluster('home')}><b>Home</b>{opts.home.length} nodes · local</button>
          {opts.remote.map(r => <button type="button" key={r.id} className={`${s.o} ${cluster === r.id ? s.sel : ''}`} disabled={!r.deployable} title={r.reason ?? undefined} onClick={() => pickCluster(r.id)}><b>{r.name}</b>{r.deployable ? `remote · ${r.nodes.filter(n => n.deployable).length} of ${r.nodes.length} nodes can take a runner` : 'remote · not available'}</button>)}
        </div>
        {opts.remote.filter(r => !r.deployable).map(r => <div className={s.note} key={r.id}><b>{r.name}:</b> {r.reason ?? 'No node can take a runner.'}
          {r.help && <><br />{r.help.note}{r.help.commands.map(c => <span key={c} className={s.mono} style={{ display: 'block', fontSize: 11 }}>{c}</span>)}</>}</div>)}
        {opts.remote.some(r => r.deployable) && <div className={s.note}>A remote runner is made on that cluster through Command Center, then installed over its saved node login. Before anything is made, HyperProx checks that the remote can reach GitLab; a GitLab that only answers on your home network cannot be used there.</div>}
        <div className={s.row}><button type="button" className={`${s.btn} ${s.fill}`} disabled={!nodeList.some(h => h.deployable)} onClick={() => setStep(2)}>Next</button></div>
      </>}
      {opts && step === 2 && <>
        <div className={s.opt}>{nodeList.map(h => (
          <button type="button" key={h.node} disabled={!h.deployable} className={`${s.o} ${node === h.node ? s.sel : ''}`} onClick={() => { setNode(h.node); setName(`runner-${h.node.toLowerCase().replace(/[^a-z0-9-]/g, '')}`.slice(0, 40)) }}>
            <b>{h.node}</b>{h.deployable ? `${remoteSel ? `${h.suggestion.cores} cores suggested` : `${h.suggestion.freeCores} cores`} · ${(h.suggestion.freeMemMb / 1024).toFixed(1)} GB free` : h.reason}
          </button>))}</div>
        <div className={s.row}><button type="button" className={s.btn} onClick={() => setStep(1)}>Back</button><button type="button" className={`${s.btn} ${s.fill}`} disabled={!chosen?.deployable} onClick={() => setStep(3)}>Next</button></div>
      </>}
      {opts && step === 3 && chosen && <>
        <div className={`${s.note} ${s.t}`}><b>Suggested size:</b> <span className={s.mono}>{chosen.suggestion.cores} cores · {Math.round(chosen.suggestion.memoryMb / 1024 * 10) / 10} GB RAM · {chosen.suggestion.diskGb} GB disk</span><br />
          <span className={s.mono} style={{ fontSize: 11, color: 'var(--text-dim)' }}>Free on {chosen.node}: {remoteSel ? '' : `${chosen.suggestion.freeCores} cores, `}{(chosen.suggestion.freeMemMb / 1024).toFixed(1)} GB. 25% of its RAM stays free for HA failover.</span></div>
        {chosen.suggestion.labels && chosen.suggestion.labels.length > 0 && <div data-wizard-labels>
          <div className={s.lbl}>Labels it will carry</div>
          <LabelChips tags={chosen.suggestion.labels} runner={{ remote: remoteSel ? { id: remoteSel.id, name: remoteSel.name } : null }} />
          <div className={s.note}>Jobs pick a runner by its labels, so these are set for you from the size above. You can change them later on the map.</div>
        </div>}
        <label className={s.lbl} htmlFor="gl-runner-name">Runner name</label>
        <input id="gl-runner-name" className={s.input} value={name} maxLength={41} onChange={e => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
        <ol className={s.pv}>
          {remoteSel && <li data-n="•">Check that <b>{remoteSel.name}</b> can reach GitLab (nothing is made if it cannot)</li>}
          <li data-n="1">Create a container on <b>{chosen.node}</b>{remoteSel ? <> of <b>{remoteSel.name}</b>, each step read back</> : null}</li>
          <li data-n="2">Install the toolchain (Docker and the GitLab runner)</li>
          <li data-n="3">Register it with GitLab using a one-time token made just now. The token is never shown or saved.</li>
        </ol>
        <div className={s.note}>If any step fails, the new container and the new runner are removed.</div>
        {!opts.actionsAllowed && <Notice kind="info">Actions are off. Turn on &quot;Allow actions&quot; in the plug-in settings to deploy.</Notice>}
        <div className={s.row}><button type="button" className={s.btn} onClick={() => setStep(2)}>Back</button><button type="button" className={`${s.btn} ${s.fill}`} disabled={!name || !opts.actionsAllowed} onClick={() => void start()}>Confirm</button></div>
      </>}
      {step === 4 && job && <div className={s.deploy}>
        <StepProgress data={job} />
        {pollErr && <Notice kind="error">{pollErr}</Notice>}
        {job.status === 'done' && <Notice kind="info">The runner is online. It appears on the map within a few seconds.</Notice>}
        {job.status === 'done' && (() => {
          const r = overview ? [...overview.clusters.flatMap(g => g.nodes.flatMap(n => n.runners)), ...overview.unplaced].find(x => x.name === name) : undefined
          return r && overview && act ? <RunnerWarnings r={r} asks={jobAsks(overview)} f={fixState(overview.actionsAllowed, true)} act={act} /> : null
        })()}
        {job.status === 'failed' && <Notice kind="error">{job.error ?? 'The deploy failed.'} {job.rolledBack ? 'What it made was removed.' : 'Nothing was made.'}</Notice>}
        {job.status === 'running' && <BusyNote>Deploying… this takes a few minutes.</BusyNote>}
        <div className={s.row}><button type="button" className={s.btn} onClick={onClose}>{job.status === 'running' ? 'Hide' : 'Close'}</button></div>
      </div>}
    </div></div>
  )
}

export function GitlabPage() {
  const { role } = useSession()
  const operator = atLeast(role, 'operator')
  const admin = atLeast(role, 'admin')
  const [o, setO] = useState<Overview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [readAt, setReadAt] = useState<number | null>(null)
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null)
  const [open, setOpen] = useState<{ project: Project; job: Job } | null>(null)
  const [runFor, setRunFor] = useState<Project | null>(null)
  const [ciFor, setCiFor] = useState<Project | null>(null)
  const [wizard, setWizard] = useState(false)
  const setup = useSetupState('gitlab')
  const load = useCallback(async () => {
    setLoading(true)
    const r = await apiJson<{ data: Overview }>(`${API}/overview`)
    setLoading(false)
    if (r.ok) { setO(r.body!.data); setError(null); setReadAt(Date.now()) } else setError(r.error ?? 'Could not read GitLab.')
  }, [])
  useEffect(() => {
    if (!operator) return
    void load()
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load() }, POLL_MS)
    return () => clearInterval(t)
  }, [operator, load])

  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t) }, [])
  const clock = useMemo(() => ({ recvAt: readAt ?? now, now }), [readAt, now])
  /** A busy slot opens the same drawer a pipeline chip does (log tail, link), built from what the runner list already holds. */
  const openRunnerJob = (j: RunnerJob) => setOpen({ project: { id: j.project.id, name: j.project.name, priv: true, pipelines: [] }, job: { id: j.id, name: j.name, stage: '', state: 'running', stuck: false, durationSec: null, runner: null, runnerId: null, tags: [], elapsedSec: j.elapsedSec } })

  const act: Doer = async body => {
    setNote(null)
    const r = await apiJson<{ data: { message: string } }>(`${API}/actions`, 'POST', body)
    setNote(r.ok ? { text: r.body!.data.message, ok: true } : { text: r.error ?? 'Nothing was changed.', ok: false })
    await load()
  }

  if (!operator) return (
    <div className={s.page}><PluginSwitcher current="gitlab" />
      <Notice kind="info">The GitLab &amp; Runners page needs the operator role: it shows job logs and branch names. The card on the Plug-ins page shows the runner counts.</Notice></div>
  )
  const actionsOn = !!o?.actionsAllowed
  return (
    <Clock.Provider value={clock}>
    <div className={s.page}>
      <PluginSwitcher current="gitlab" />
      <div className={s.top}>
        <p className={s.sub} style={{ margin: 0 }}>Live view of CI work across the cluster. Installed from the <Link href="/catalogue">Catalogue → GitLab</Link></p>
        <div className={s.actions}>
          {o && <span className={`${s.badge} ${actionsOn ? s.on : s.pa}`}>{actionsOn ? 'Read-only: actions on' : 'Read-only: actions off'}</span>}
          <ReadBar readAt={readAt} loading={loading} onRefresh={() => void load()} />
          {o && o.projects.length > 0 && <button type="button" className={s.btn} disabled={!actionsOn} title={actionsOn ? undefined : 'Actions are off. Turn on "Allow actions" in the plug-in settings.'} onClick={() => setRunFor(o.projects[0])}>Run pipeline</button>}
          {admin && <button type="button" className={`${s.btn} ${s.fill}`} disabled={!actionsOn} title={actionsOn ? undefined : 'Actions are off. Turn on "Allow actions" in the plug-in settings.'} onClick={() => setWizard(true)}>+ Deploy runner</button>}
        </div>
      </div>
      {setup.configured === false && !o
        ? <NotSetUp id="gitlab" name="GitLab" needs={setup.needs} hasSettings={setup.hasSettings} installHref="/catalogue" installLabel="Open the Catalogue" />
        : error && <Notice kind="error">{error}{' '}<button type="button" onClick={() => void load()} disabled={loading} style={{ color: 'var(--accent)', textDecoration: 'underline' }}>Check again</button></Notice>}
      {!o && !error && setup.configured !== false && <BusyNote>Reading GitLab…</BusyNote>}
      {note && <p role="status" style={{ margin: 0, fontSize: 14, color: note.ok ? 'var(--good)' : 'var(--warn-2)' }}>{note.text}</p>}
      {o && <>
        <Hero o={o} />
        <RunnerMap o={o} canFix={operator} act={act} onDeploy={() => setWizard(true)} onOpen={openRunnerJob} />
        <Pipelines o={o} canFix={operator} act={act} onOpen={(project, job) => setOpen({ project, job })} onRun={setRunFor} onSetupCi={setCiFor} />
      </>}
      {open && o && <JobDrawer project={open.project} job={open.job} onClose={() => setOpen(null)} canFix={operator} actionsAllowed={o.actionsAllowed} act={act} />}
      {ciFor && <SetupCiDialog project={ciFor} onClose={() => setCiFor(null)} act={act} />}
      {runFor && <RunDialog project={runFor} onClose={() => setRunFor(null)} act={act} />}
      {wizard && <DeployWizard onClose={() => setWizard(false)} onDone={() => void load()} overview={o} act={act} />}
    </div>
    </Clock.Provider>
  )
}
