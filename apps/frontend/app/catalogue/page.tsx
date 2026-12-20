'use client'

// =============================================================================
//  HyperProx — the service catalogue
//
//  Everything else in HyperProx assumes you already run the thing it talks to.
//  This is the page for when you do not. An app HyperProx finds already
//  running (GET /api/catalogue/detected: a read-only probe of every proxy
//  target and web-serving container) shows where, and Install becomes
//  "Install another", which asks first. Websites are not listed here: they
//  have their own section (/sites).
// =============================================================================

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { alpha } from '@/lib/theme'
import { IN_PAGE } from '@/lib/confirm-bus'
import { apiJson } from '@/lib/api'
import { InstallWizard, type WizardRecipe } from '@/components/catalogue/InstallWizard'
import { matchesSearch } from '@/components/catalogue/search'
import { categoryLabel, withKnownCategory } from '@/components/catalogue/browse'
import { RecipeBrowser } from '@/components/catalogue/RecipeBrowser'
import { Page, HudHeader, Panel, Pill, Tiles, styles } from '@/components/visual/kit'
import { RunningInstalls } from '@/components/catalogue/RunningInstalls'
import { RunSteps, HORIZONTAL_MAX } from '@/components/visual/RunSteps'
import { RollbackSteps } from '@/components/catalogue/RollbackSteps'
import { StepProgress, runningStep, jobToRestore, rememberJob, type StepProgressData } from '@/components/catalogue/StepProgress'
import { installActions, type RollbackView } from '@/lib/install-actions'
import { NodeLoginAction } from '@/components/vault/NodeLoginAction'
import { pointNetworkSteps } from '@/components/plugins/dns-blocker/logic'
import { TemplateSections } from '@/components/catalogue/TemplateSections'
import { RequestButton } from '@/components/catalogue/RequestButton'
import { byDemand, requestFor, usePluginRequests } from '@/lib/plugin-requests'

const ACCENT = 'var(--accent)'
const BORDER = 'var(--border)'
const CARD   = 'var(--surface)'

interface Recipe extends WizardRecipe {
  installedAt: string | null
}
/** Where an app already runs (lib/catalogue-detect.ts). */
interface Running {
  guest: { vmid: number; name: string; node: string; type: 'lxc' | 'qemu' } | null
  target: string; publicUrl: string | null; domains: string[]; version: string | null
  /** A port-scan finding (the scan Plug-ins' Scan shares): which service answered, and its own address. */
  service?: string; url?: string
}
interface NodeLogin { node: string; address: string | null; hasLogin: boolean }
interface Step { id: string; label: string; status: string; detail?: string; startedAt?: number; progress?: StepProgressData }
interface Job {
  jobId: string; recipeId: string; status: string; steps: Step[]
  log: string; serverNow?: number; vmid?: number; node?: string; ip?: string; url?: string; error?: string
  /** This install created its container (so a failed one can be cleaned up), and whether that was done. */
  created?: boolean; removed?: boolean
  /** Cancel was asked for, and how it ended; the roll-back's steps and plain summary. */
  retry?: { step: string } | null; site?: { id: string; name: string } | null; cancelRequested?: boolean; cancelled?: boolean; settling?: boolean; rollback?: RollbackView
  ledger?: unknown; vaultItem?: unknown
  adminCredential?: { user: string; password: string; savedInVault: boolean }
  /** An Arr Stack's apps, each at its own address. */
  arrApps?: Array<{ id: string; name: string; url: string }>
  /** What to offer next on a finished install (Unmanic, Tdarr, K3s): another worker or node, with its options filled in. */
  tcFollowUp?: { recipeId: string; label: string; url: string; options?: Record<string, string> }
}

/** "CT 425 nextcloud · cloud.example.com", or the address when it is not a guest. */
const where = (x: Running) => [x.guest ? `${x.guest.type === 'lxc' ? 'CT' : 'VM'} ${x.guest.vmid} ${x.guest.name}` : x.target, x.domains.find(d => !d.includes('*'))].filter(Boolean).join(' · ')

const STATUS_COLOR: Record<string, string> = {
  pending: 'var(--text-dimmer)', running: 'var(--warn)', done: 'var(--good)', failed: 'var(--crit)', skipped: 'var(--text-dim)',
}

export default function CataloguePage() {
  const [recipes, setRecipes] = useState<Recipe[]>([])
  const [nodes,   setNodes]   = useState<NodeLogin[]>([])
  const [canInstall, setCanInstall] = useState(false)
  const [loading, setLoading] = useState(true)
  const [job,     setJobState] = useState<Job | null>(null)
  // The server's clock minus this page's, so a step's time spent is right even when the two disagree.
  const [clockOffset, setClockOffset] = useState(0)
  // Every job shown in full is named in the address, so a reload comes back to it (see the restore below).
  const setJob = useCallback((j: Job | null) => {
    setJobState(j)
    if (typeof j?.serverNow === 'number') setClockOffset(j.serverNow - Date.now())
    rememberJob(j ? j.jobId : null)
  }, [])
  const [notice,  setNotice]  = useState<string | null>(null)
  const [wizard,  setWizard]  = useState<Recipe | null>(null)
  // Settings the wizard starts from: an extra Unmanic worker or Tdarr node starts from the main one's address.
  const [wizardOpts, setWizardOpts] = useState<Record<string, string> | undefined>(undefined)
  const [category, setCategory] = useState<string>('all')
  const [query, setQuery] = useState('')
  const [cleaning, setCleaning] = useState(false)
  const requests = usePluginRequests()
  // Arr Stacks whose Seerr waits for a Plex server, and the one being finished.
  const [seerrJobs, setSeerrJobs] = useState<Array<{ jobId: string; vmid?: number; node?: string; ip?: string }>>([])
  const [finishing, setFinishing] = useState<string | null>(null)
  // Installs that failed or were cut off by a restart and left a container behind, from earlier sessions too.
  const [leftovers, setLeftovers] = useState<Array<{ jobId: string; recipeId: string; status: string; vmid?: number; node?: string; error?: string; retry?: { step: string } | null; site?: { id: string; name: string } | null }>>([])

  // Node login form
  const [running,  setRunning]  = useState<Record<string, Running[]> | null>(null)
  const [detectState, setDetectState] = useState<'loading' | 'ready' | 'unavailable'>('loading')

  const detect = useCallback(async (refresh = false) => {
    setDetectState('loading')
    const r = await apiJson<{ data: { apps: Record<string, Running[]> } }>(`/api/catalogue/detected${refresh ? '?refresh=1' : ''}`)
    if (r.ok && r.body) { setRunning(r.body.data.apps); setDetectState('ready') } else setDetectState('unavailable')
  }, [])
  useEffect(() => { void detect() }, [detect])

  const load = useCallback(async () => {
    void apiJson<{ data: { jobs: typeof leftovers } }>('/api/catalogue/wizard/jobs').then(r => { if (r.ok) setLeftovers(r.body?.data.jobs ?? []) })
    void apiJson<{ data: { jobs: typeof seerrJobs } }>('/api/catalogue/wizard/arr/seerr').then(r => { if (r.ok) setSeerrJobs(r.body?.data.jobs ?? []) })
    const res = await fetch('/api/catalogue').then(r => r.json()).catch(() => null)
    if (res?.success) {
      setRecipes(res.data.recipes.map(withKnownCategory))
      setNodes(res.data.nodes)
      setCanInstall(res.data.canInstall)
    }
    setLoading(false)
  }, [])

  useEffect(() => { load() }, [load])

  // ?recipe=<id> (a plug-in page's "Install" or "Add a node" link): open that recipe's wizard once the list is in.
  const [asked, setAsked] = useState(false)
  useEffect(() => {
    if (asked || !recipes.length || !canInstall || typeof window === 'undefined') return
    const id = new URLSearchParams(window.location.search).get('recipe')
    const r = id ? recipes.find(x => x.id === id) : undefined
    setAsked(true)
    if (r) { setWizardOpts(undefined); setWizard(r) }
  }, [asked, recipes, canInstall])

  // A reload during an install comes back to it: the job the address names, else the newest one running.
  const [restored, setRestored] = useState(false)
  useEffect(() => {
    if (restored || job || typeof window === 'undefined') return
    setRestored(true)
    void (async () => {
      const r = await apiJson<{ data: { jobs: Array<{ jobId: string; startedAt?: number }> } }>('/api/catalogue/wizard/running')
      const id = jobToRestore(new URLSearchParams(window.location.search).get('job'), r.ok ? r.body?.data.jobs ?? [] : [])
      if (!id) return
      const res = await fetch(`/api/catalogue/jobs/${id}`).then(x => x.json()).catch(() => null)
      if (res?.success) setJob(res.data); else rememberJob(null)
    })()
  }, [restored, job, setJob])

  // An install runs for minutes. Poll rather than guess when it is done.
  useEffect(() => {
    if (!job || !installActions(job).watching) return
    const id = setInterval(async () => {
      const res = await fetch(`/api/catalogue/jobs/${job.jobId}`).then(r => r.json()).catch(() => null)
      if (res?.success) {
        setJob(res.data)
        if (!installActions(res.data).watching) load()
      }
    }, 2500)
    return () => clearInterval(id)
  }, [job, load, setJob])

  // Every install goes through the wizard: nothing is placed or numbered without being shown first.
  const install = (r: Recipe) => {
    const here = running?.[r.id] ?? []
    if (here.length && !window.confirm(`${r.name} is already running on ${here.map(where).join(', ')}. Install another copy anyway?`)) return
    setWizardOpts(undefined)
    setWizard(r)
  }

  // Roll back what a failed or cancelled install made. The server proves the container is this install's own before it
  // removes anything, undoes only what the install's journal lists, and the page shows each step as it happens.
  const rollBack = async (target: { jobId: string } | null = job) => {
    if (!target) return
    setCleaning(true); setNotice(null)
    const r = await apiJson<{ data: { rollback: RollbackView } }>(`/api/catalogue/wizard/jobs/${target.jobId}/rollback`, 'POST')
    setCleaning(false)
    if (!r.ok) return setNotice(r.error ?? 'The roll-back could not start.')
    const res = await fetch(`/api/catalogue/jobs/${target.jobId}`).then(x => x.json()).catch(() => null)
    if (res?.success) setJob(res.data); else if (job?.jobId === target.jobId) setJob({ ...job, rollback: r.body!.data.rollback })
    setLeftovers(l => l.filter(x => x.jobId !== target.jobId))
  }

  // A run whose container became a website is cleared from the list: the run's record only, no container, DNS or proxy.
  const dismissRun = async (target: { jobId: string; site?: { name: string } | null }) => {
    if (!window.confirm(`Clear this run from the list? "${target.site?.name ?? 'The website'}" is live and is not touched: no container, DNS record, proxy host or certificate is changed.`)) return
    setCleaning(true); setNotice(null)
    const r = await apiJson<{ data: { detail: string } }>(`/api/catalogue/wizard/jobs/${target.jobId}/dismiss`, 'POST')
    setCleaning(false)
    if (!r.ok) return setNotice(r.error ?? 'The run could not be dismissed.')
    setNotice(r.body!.data.detail)
    setLeftovers(l => l.filter(x => x.jobId !== target.jobId))
  }

  // Carry a failed install on from the step that failed, keeping everything it made. Behind a confirm.
  const retryRun = async (target: { jobId: string; retry?: { step: string } | null }) => {
    if (!window.confirm(`Carry on from "${target.retry?.step ?? 'the failed step'}"? Everything this run already made is kept, and nothing before that step is done again.`)) return
    setCleaning(true); setNotice(null)
    const r = await apiJson<{ data: { detail: string } }>(`/api/catalogue/wizard/jobs/${target.jobId}/retry`, 'POST')
    setCleaning(false)
    if (!r.ok) return setNotice(r.error ?? 'It could not be retried.')
    setNotice(r.body!.data.detail)
    setLeftovers(l => l.filter(x => x.jobId !== target.jobId))
    const res = await fetch(`/api/catalogue/jobs/${target.jobId}`).then(x => x.json()).catch(() => null)
    if (res?.success) setJob(res.data)
  }

  // Cancel a running install: it stops after the step it is on, then rolls back what it made.
  const cancel = async () => {
    if (!job) return
    setCleaning(true); setNotice(null)
    const r = await apiJson<{ data: { detail: string } }>(`/api/catalogue/wizard/jobs/${job.jobId}/cancel`, 'POST')
    setCleaning(false)
    if (!r.ok) return setNotice(r.error ?? 'It could not be cancelled.')
    setNotice(r.body!.data.detail)
    setJob({ ...job, cancelRequested: true })
  }

  // Seerr was left unstarted until it can be claimed: with Plex connected, start it and connect it now.
  const finishSeerr = async (jobId: string) => {
    setFinishing(jobId); setNotice(null)
    const r = await apiJson<{ data: { detail: string } }>(`/api/catalogue/wizard/jobs/${jobId}/finish-seerr`, 'POST')
    setFinishing(null)
    if (!r.ok) return setNotice(r.error ?? 'Seerr could not be finished.')
    setNotice(`Seerr is connected. ${r.body!.data.detail}`)
    setSeerrJobs(l => l.filter(x => x.jobId !== jobId))
    if (job?.jobId === jobId) setJob({ ...job, steps: job.steps.map(st => st.id === 'arr-seerr' ? { ...st, status: 'done', detail: r.body!.data.detail } : st) })
  }

  const forget = async (node: string) => {
    if (!window.confirm(`Remove the stored login for ${node}?`)) return
    await fetch(`/api/catalogue/nodes/${encodeURIComponent(node)}`, { method: 'DELETE' })
    load()
  }

  if (loading) return (
    <Page><p className={styles.empty}>loading the catalogue…</p></Page>
  )

  const loginCount = nodes.filter(n => n.hasLogin).length
  const configured = recipes.filter(r => r.installedAt || (running?.[r.id]?.length ?? 0) > 0).length
  const unfinished = leftovers.filter(l => l.jobId !== job?.jobId)
  // Most requested first inside each category (see Request a plug-in).
  const shown = byDemand(recipes.filter(r => matchesSearch(r, query)), r => (r.info?.plugin ? 0 : requestFor(requests?.requests ?? [], r.id, r.name)?.votes ?? 0))

  return (
    <Page>
      <HudHeader level={2} eyebrow="Catalogue" icon="plugin" label="Catalogue overview"
        title="Install what you do not run yet"
        chips={[
          { label: 'Services', value: recipes.length },
          // No count while the scan is still looking: "0 already here" would be a claim, not a reading.
          { label: 'Already here', value: detectState === 'loading' ? '…' : configured, tone: detectState !== 'loading' && configured ? 'good' : undefined },
          { label: 'Node logins', value: `${loginCount}/${nodes.length}`, tone: canInstall ? 'good' : 'warn' },
          ...(unfinished.length ? [{ label: 'Unfinished', value: unfinished.length, tone: 'warn' as const }] : []),
        ]}
        actions={<div className={styles.row} style={{ gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className={styles.btn} onClick={() => void detect(true)} disabled={detectState === 'loading'}>{detectState === 'loading' ? 'Looking for running apps…' : 'Look again'}</button>
          <Link href="/settings/naming" className={styles.btn} style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }}>Naming &amp; addresses →</Link>
        </div>}>
        <p style={{ margin: 0, maxWidth: 680, fontSize: 15, lineHeight: 1.6, color: 'var(--text-soft)' }}>
          HyperProx talks to things you already run. This is for the ones you do not. Each install walks you through
          its size, the node it goes on, its ID and its network, and shows the exact plan before anything is created.
        </p>
      </HudHeader>

      {notice && (
        <div className={styles.callout} role="status" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ flex: 1 }}>{notice}</span>
          <button onClick={() => setNotice(null)} className={`${styles.btn} ${styles.btnGhost}`}>dismiss</button>
        </div>
      )}

      <RunningInstalls recipeName={id => recipes.find(r => r.id === id)?.name ?? id} skipId={job?.jobId} onChange={() => void load()} />

      {/* ── Node logins. Nothing installs without one, so it leads. ────────── */}
      <Panel title="Node logins" sub={canInstall ? 'ready to install' : 'needed before any install'}
        actions={<Pill tone={canInstall ? 'good' : 'warn'}>{canInstall ? 'logged in' : 'needs a node login'}</Pill>}>
        <p style={{ margin: '0 0 14px', fontSize: 14, lineHeight: 1.6, color: 'var(--text-muted)', maxWidth: 680 }}>
          Installs run with <span className="font-mono" style={{ fontSize: 13, color: ACCENT }}>pct exec</span> from the node, not by SSH into the
          container — a container a minute old has no login, may have no sshd, and may not have an address yet.
          So HyperProx needs a login for the nodes: add it once on the Setup checklist, where it is tested on every
          node before it is stored. It is not shared with the Terminal&rsquo;s guest login.
        </p>

        <ul className={styles.dots} style={{ marginBottom: 16 }} aria-label="Node logins">
          {nodes.map(n => (
            <li key={n.node} className={styles.dot} data-state={n.hasLogin ? 'ok' : 'off'} style={{ textDecoration: 'none' }}>
              <i aria-hidden />
              <span>{n.node}</span>
              <span style={{ color: 'var(--text-dimmer)' }}>{n.address ?? '—'}</span>
              <span className={styles.srOnly}>{n.hasLogin ? 'login stored' : 'no login'}</span>
              {n.hasLogin && (
                <button onClick={() => forget(n.node)} className="hover:underline"
                  style={{ color: 'var(--text-muted)', fontSize: 12, background: 'none', border: 0, cursor: 'pointer' }}>forget</button>
              )}
            </li>
          ))}
        </ul>

        {/* One login for every node, saved and tested on Settings → Setup checklist (the same store installs use). */}
        {nodes.some(n => !n.hasLogin) && <NodeLoginAction why />}
      </Panel>

      {/* ── Live install ────────────────────────────────────────────────────── */}
      {job && (
        <Panel title={`Installing ${recipes.find(r => r.id === job.recipeId)?.name ?? job.recipeId}`}
          sub={installActions(job).cancelling ? 'cancelling' : job.rollback?.status === 'running' ? 'rolling back' : job.status}
          actions={installActions(job).canCancel
            ? <button onClick={() => void cancel()} disabled={cleaning} className={`${styles.btn} ${styles.btnDanger}`}>Cancel install</button>
            : !installActions(job).watching ? <button onClick={() => setJob(null)} className={`${styles.btn} ${styles.btnGhost}`}>close</button> : undefined}>
          <div style={{ marginBottom: 14 }}>
            <RunSteps label="Install steps" steps={job.steps} />
          </div>
          {installActions(job).watching && (() => { const cur = runningStep(job.steps); return cur ? <StepProgress step={cur} clockOffsetMs={clockOffset} /> : null })()}
          {job.steps.length <= HORIZONTAL_MAX && <ul className={styles.feed} style={{ marginBottom: 12 }} aria-label="Install step detail">
            {job.steps.map(s => (
              <li key={s.id} data-tone={s.status === 'done' ? 'ok' : s.status === 'failed' ? 'bad' : s.status === 'running' ? 'warn' : 'off'}>
                <span style={{ color: s.status === 'pending' ? 'var(--text-dim)' : 'var(--text)' }}>
                  {s.label} <small style={{ display: 'inline', color: STATUS_COLOR[s.status] ?? 'var(--text-dimmer)' }}>{s.status}</small>
                  {s.detail && <small>{s.detail}</small>}
                </span>
              </li>
            ))}
          </ul>}
          {job.error && (
            <div className={styles.callout} role="alert"
              style={{ marginBottom: 12, borderStyle: 'solid', borderColor: alpha('var(--crit)', 45), background: alpha('var(--crit)', 8), color: 'var(--crit-soft)' }}>
              {job.error}
            </div>
          )}
          {job.arrApps && job.arrApps.length > 0 && job.status === 'completed' && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
              {job.arrApps.map(a => (
                <a key={a.id} href={a.url} target="_blank" rel="noreferrer" className={`${styles.btn} ${styles.btnGhost}`}
                  style={{ display: 'inline-flex', alignItems: 'center', textDecoration: 'none' }}>
                  {a.name} →
                </a>
              ))}
            </div>
          )}
          {job.tcFollowUp && job.status === 'completed' && (() => {
            const next = recipes.find(r => r.id === job.tcFollowUp!.recipeId)
            if (!next) return null
            return (
              <div style={{ marginBottom: 12 }}>
                <button className={styles.btn} type="button"
                  onClick={() => { setWizardOpts(job.tcFollowUp!.options ?? { TC_MAIN_URL: job.tcFollowUp!.url.replace(/^https?:\/\//, '').replace(/\/$/, '') }); setWizard(next) }}>
                  {job.tcFollowUp.label}
                </button>
                <small style={{ display: 'block', marginTop: 4, color: 'var(--text-dim)' }}>{job.tcFollowUp.options?.K3S_SERVER
                  ? 'Step 3 recommends a node that does not run this cluster yet; the agent joins with the token from the vault.'
                  : 'Pick another node in step 3; HyperProx looks at its hardware and joins the new one to this one.'}</small>
              </div>
            )
          })()}
          {job.url && job.status === 'completed' && !job.arrApps?.length && (
            <a href={job.url} target="_blank" rel="noreferrer"
              className={`${styles.btn} ${styles.btnPri}`}
              style={{ display: 'inline-flex', alignItems: 'center', textDecoration: 'none', marginBottom: 12 }}>
              Open {job.url} →
            </a>
          )}
          {job.adminCredential && job.status === 'completed' && (
            <div className={styles.callout} style={{ marginBottom: 12 }}>
              <div style={{ marginBottom: 8, color: 'var(--text)' }}>
                Admin sign-in for this install. Shown once; <strong>Saved in the vault</strong>.
              </div>
              <div className={styles.row} style={{ gap: 12 }}>
                <span className="font-mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>{job.adminCredential.user}</span>
                <code className="font-mono select-all" style={{ fontSize: 12, color: 'var(--text-bright)', overflowWrap: 'anywhere' }}>{job.adminCredential.password}</code>
                <button
                  onClick={() => { void navigator.clipboard?.writeText(job.adminCredential!.password).catch(() => {}) }}
                  className={styles.btn}>
                  Copy password
                </button>
              </div>
            </div>
          )}
          {job.status === 'completed' && job.ip && recipes.find(r => r.id === job.recipeId)?.pointNetwork && (() => {
            const r = recipes.find(x => x.id === job.recipeId)!
            const plugin = r.id === 'pihole' ? 'pihole' : 'adguard'
            return (
              <div className={styles.callout} style={{ marginBottom: 12 }}>
                <div style={{ marginBottom: 8, color: 'var(--text-bright)', fontWeight: 600 }}>Point your network at it</div>
                <ol style={{ margin: 0, paddingLeft: '1.2rem', display: 'flex', flexDirection: 'column', gap: 6, color: 'var(--text)', fontSize: 13 }}>
                  {pointNetworkSteps(job.ip.replace(/\/\d+$/, ''), r.name).map((s, i) => <li key={i}>{s}</li>)}
                </ol>
                <small style={{ display: 'block', marginTop: 8, color: 'var(--text-dim)' }}>HyperProx connects the {r.name} plug-in by itself, with the password from the vault: <a href={`/plugins/${plugin}`}>open it</a>.</small>
              </div>
            )
          })()}
          {job.status === 'completed' && recipes.find(r => r.id === job.recipeId)?.ssoApp && (() => {
            const r = recipes.find(x => x.id === job.recipeId)!
            return (
              <div className={styles.callout} style={{ marginBottom: 12 }}>
                <a href={`/plugins/${r.ssoApp}`} className={`${styles.btn} ${styles.btnGhost}`} style={{ display: 'inline-flex', textDecoration: 'none' }}>
                  Use as HyperProx&apos;s sign-in →
                </a>
                <small style={{ display: 'block', marginTop: 8, color: 'var(--text-dim)' }}>
                  This opens the {r.name} plug-in, where the owner turns it on with the master password. Turning this on never unlocks the vault: the owner account still works as the break-glass sign-in.
                </small>
              </div>
            )
          })()}
          {installActions(job).cancelling && (
            <div className={styles.callout} role="status" style={{ marginBottom: 12 }}>Cancelling: it finishes the step it is on, then everything this install made is rolled back.</div>
          )}
          {job.rollback && <RollbackSteps rollback={job.rollback} />}
          {installActions(job).canRollBack && !job.site && (
            <div className={styles.row} style={{ gap: 12, marginBottom: 12 }}>
              {job.retry && <button onClick={() => void retryRun(job)} disabled={cleaning} className={styles.btn}>Retry from this step</button>}
              <button onClick={() => void rollBack(job)} disabled={cleaning} className={`${styles.btn} ${styles.btnDanger}`}>
                {cleaning ? 'starting…' : installActions(job).retry ? 'Retry the roll-back' : 'Roll back this install'}
              </button>
              <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>Removes only what this install made: its container, public name, proxy host, certificate and generated login. Anything it reused is left alone.</span>
            </div>
          )}
          {job.log && !installActions(job).watching && (
            <pre className="font-mono overflow-auto"
              style={{ margin: 0, borderRadius: 8, padding: 12, fontSize: 10, lineHeight: 1.6, background: 'var(--ground-deep)', border: `1px solid ${BORDER}`, color: 'var(--text-muted)', maxHeight: 260 }}>
              {job.log.slice(-6000)}
            </pre>
          )}
        </Panel>
      )}

      {wizard && (
        <InstallWizard recipe={wizard} initialOptions={wizardOpts} onClose={() => setWizard(null)}
          onStarted={j => { setJob({ jobId: j.jobId, recipeId: wizard.id, status: 'running', steps: j.steps, log: '' }); setWizard(null) }} />
      )}


      {/* ── Arr Stacks whose Seerr waits for Plex ───────────────────────────── */}
      {seerrJobs.length > 0 && (
        <Panel title="Seerr is waiting" sub={`${seerrJobs.length} Arr Stack${seerrJobs.length > 1 ? 's' : ''}`}>
          <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--text-muted)' }}>
            Seerr was installed but not started, because a Seerr nobody has signed in to belongs to whoever opens it first.
            Connect Plex in HyperProx (the Plex plug-in&rsquo;s server and token), then press Finish Seerr: it starts Seerr,
            signs it in with that Plex account and connects it to Sonarr and Radarr.
          </p>
          <ul className={styles.guests} aria-label="Seerr waiting">
            {seerrJobs.map(l => (
              <li key={l.jobId} className={styles.guest} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
                <div style={{ flex: '1 1 260px', minWidth: 0 }}><b>CT {l.vmid} · {l.node}</b><small>Arr Stack{l.ip ? ` at ${l.ip}` : ''}</small></div>
                <button onClick={() => void finishSeerr(l.jobId)} disabled={finishing !== null} className={`${styles.btn} ${styles.btnPri}`}>
                  {finishing === l.jobId ? 'finishing…' : 'Finish Seerr'}
                </button>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {/* ── Unfinished installs, kept across restarts ─────────────────────── */}
      {unfinished.length > 0 && (
        <Panel title="Half-installed: remove, then install again" sub={`${unfinished.length} left behind`}>
          <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--text-muted)' }}>
            These failed, or were cut off when HyperProx restarted, and may have left a container. Rolling one back removes only what
            that install made (its container, public name, proxy host, certificate and generated login); HyperProx checks the container's mark first.
          </p>
          <ul className={styles.guests} aria-label="Unfinished installs">
            {unfinished.map(l => (
              <li key={l.jobId} className={styles.guest} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
                <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                  <b>CT {l.vmid} · {l.node}</b>
                  <small>{recipes.find(r => r.id === l.recipeId)?.name ?? l.recipeId} · {l.status === 'interrupted' ? 'interrupted by a restart' : 'failed'}{l.error ? ` - ${l.error}` : ''}</small>
                </div>
                {l.site ? (
                  <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                    <Pill tone="good">now a website</Pill>
                    <button onClick={() => void dismissRun(l)} disabled={cleaning} className={styles.btn}>Dismiss</button>
                  </span>
                ) : (
                <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 8 }}>
                  {l.retry && <button onClick={() => void retryRun(l)} disabled={cleaning} className={styles.btn}>Retry from this step</button>}
                  <button onClick={() => void rollBack(l)} disabled={cleaning} className={`${styles.btn} ${styles.btnDanger}`}>
                    Roll back CT {l.vmid}
                  </button>
                </span>
                )}
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {/* ── Recipes ─────────────────────────────────────────────────────────── */}
      <Link href="/sites" className={styles.callout} style={{ display: 'flex', alignItems: 'center', gap: 12, textDecoration: 'none', marginBottom: 12 }}>
        <span style={{ flex: 1 }}><b>Websites</b> have their own section: a new static site, WordPress or Ghost, adding one you already run, and their metrics.</span>
        <span aria-hidden style={{ color: ACCENT }}>→</span>
      </Link>
      <Link href="/plugins/crowdsec" className={styles.callout} style={{ display: 'flex', alignItems: 'center', gap: 12, textDecoration: 'none', marginBottom: 12 }}>
        <span style={{ flex: 1 }}><b>Install CrowdSec</b> on one of your websites: blocks bad visitors for that site only, with a live attack view. Optional; it is never installed by itself.</span>
        <span aria-hidden style={{ color: ACCENT }}>→</span>
      </Link>
      <div style={{ marginBottom: 12 }}>
        <input type="search" value={query} onChange={e => setQuery(e.target.value)} aria-label="Search the catalogue"
          placeholder="Search: photos, chatgpt, smart home…" autoCapitalize="none" spellCheck={false}
          style={{ width: '100%', maxWidth: 420, minHeight: 40, padding: '8px 12px', borderRadius: 8, border: '1px solid var(--border-strong)', background: 'var(--ground-inset)', color: 'var(--text)' }} />
        {query.trim() && shown.length === 0 && <p style={{ margin: '8px 0 0', fontSize: 13, color: 'var(--text-dim)' }}>Nothing matches &ldquo;{query.trim()}&rdquo;. Try a plainer word, or clear the search.</p>}
      </div>
      <RecipeBrowser recipes={recipes} running={running} detectState={detectState} filter={category} onFilter={setCategory}
        shown={shown} categoryLabel={categoryLabel} where={where} canInstall={canInstall} installing={job?.status === 'running'} onInstall={install}
        extra={r => r.info?.plugin ? null : <RequestButton view={requests} id={r.id} app={r.name} />} />
      <TemplateSections />
    </Page>
  )
}
