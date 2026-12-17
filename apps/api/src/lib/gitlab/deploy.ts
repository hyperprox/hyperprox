// =============================================================================
//  HyperProx — GitLab: deploy a runner (home cluster)
//
//  Suggests a size from a node's free capacity (a quarter of its RAM always stays free so HA failover still fits),
//  then, once confirmed: makes a one-time runner token in GitLab, creates the container through HyperProx's own
//  guest-create path, installs the runner in it, registers it and waits for GitLab to see it. A failure removes the
//  container and the GitLab runner it made. The token is held in memory for the length of the run, goes to the
//  container on stdin, and is never logged, stored, put in a step or shown.
//
//  Remote clusters: the container is made through Command Center's remote create (deploy-remote.ts), with the same
//  steps plus one first: the remote must be able to reach GitLab, checked before anything is made.
// =============================================================================

import { randomUUID } from 'node:crypto'
import { logTail, type GitlabClient } from './service'

export const RAM_HEADROOM = 0.25
export const MIN_RUNNER_RAM_MB = 2048

export interface DeployNode { node: string; online: boolean; cores: number; cpuLoad?: number; memTotalMb: number; memUsedMb: number; freeDiskGb?: number }
export interface Suggestion { fits: boolean; reason: string | null; cores: number; memoryMb: number; diskGb: number; concurrency: number; freeCores: number; freeMemMb: number; usableMemMb: number }

/** A size from what is free, leaving 25% of the node's RAM free. When nothing fits, `fits` is false and `reason` says why. */
export function suggestSize(n: DeployNode): Suggestion {
  const freeCores = Math.max(0, n.cores * (1 - (n.cpuLoad ?? 0.5)))
  const freeMemMb = Math.max(0, n.memTotalMb - n.memUsedMb)
  const usableMemMb = Math.max(0, Math.floor(n.memTotalMb * (1 - RAM_HEADROOM)) - n.memUsedMb)
  const none = (reason: string): Suggestion => ({ fits: false, reason, cores: 0, memoryMb: 0, diskGb: 0, concurrency: 0, freeCores: Math.round(freeCores * 10) / 10, freeMemMb, usableMemMb })
  if (!n.online) return none('The node is offline.')
  if (usableMemMb < MIN_RUNNER_RAM_MB) return none(`Only ${Math.round(usableMemMb / 1024 * 10) / 10} GB is free after keeping 25% of the node's RAM free for HA failover; a runner needs at least 2 GB.`)
  if (freeCores < 1) return none('Less than one CPU core is free.')
  const cores = Math.min(4, Math.max(1, Math.floor(freeCores)))
  const memoryMb = Math.max(MIN_RUNNER_RAM_MB, Math.min(cores * 2048, Math.floor(usableMemMb / 512) * 512))
  const diskGb = cores >= 4 ? 40 : 30
  if (n.freeDiskGb !== undefined && n.freeDiskGb < diskGb * 1.2) return none(`Only ${Math.round(n.freeDiskGb)} GB of container storage is free; a runner needs ${diskGb} GB.`)
  return { fits: true, reason: null, cores, memoryMb, diskGb, concurrency: cores, freeCores: Math.round(freeCores * 10) / 10, freeMemMb, usableMemMb }
}

/** A runner whose guest has this much RAM or more is labelled `big`. */
export const BIG_RUNNER_MB = 8192

/** The labels (GitLab tags) a deployed runner carries: always `cpu`, `big` from 8 GB, `slots-N` from its concurrency, and the
 *  cluster tag (`home`, or `remote-<id>`). The one place these are decided: the wizard shows them and the deploy sets them. */
export function runnerLabels(size: Pick<Suggestion, 'memoryMb' | 'concurrency'>, clusterTag: string): string[] {
  return ['hyperprox', clusterTag, 'cpu', ...(size.memoryMb >= BIG_RUNNER_MB ? ['big'] : []), `slots-${size.concurrency}`]
}

export const SAFE_URL = /^https?:\/\/[A-Za-z0-9.:\[\]_-]+(\/[A-Za-z0-9._~\/-]*)?$/
/** GitLab 18+ gives routable tokens such as glrt-t1_abc.01.xyz, so the dots count. */
export const TOKEN = /^glrt-[A-Za-z0-9_.-]{8,300}$/

/** The script run inside the new container. The token is in the script text, which goes on stdin and is never echoed.
 *  Lines starting `::stage::` and `::total::` are read by the deploy for its progress; apt's own output gives the package counts. */
export function installScript(i: { url: string; token: string; concurrency: number; name: string; checkReach?: boolean }): string {
  if (!TOKEN.test(i.token)) throw new Error('GitLab did not give a usable runner token.')
  if (!SAFE_URL.test(i.url)) throw new Error('The GitLab address is not usable in a script.')
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(i.name)) throw new Error('The runner name is not usable.')
  return String.raw`set -e
export DEBIAN_FRONTEND=noninteractive
echo '::stage:: Updating the package lists'
apt-get update -qq
echo '::stage:: Installing curl and certificates'
apt-get install -y -qq curl ca-certificates gnupg >/dev/null
${i.checkReach ? `curl -sS -o /dev/null --max-time 20 '${i.url}' || { echo 'GitLab at ${i.url} cannot be reached from this container.'; exit 7; }\n` : ''}echo '::stage:: Adding the GitLab runner package source'
curl -fsSL https://packages.gitlab.com/install/repositories/runner/gitlab-runner/script.deb.sh | bash >/dev/null
echo "::total:: $(apt-get -s install docker.io gitlab-runner | grep -c '^Inst ')"
apt-get install -y -o Dpkg::Use-Pty=0 docker.io gitlab-runner
systemctl enable --now docker >/dev/null 2>&1 || true
echo '::stage:: Registering with GitLab'
gitlab-runner register --non-interactive --url '${i.url}' --token '${i.token}' --executor docker --docker-image node:22 --name '${i.name}' >/dev/null
sed -i 's/^concurrent = .*/concurrent = ${i.concurrency}/' /etc/gitlab-runner/config.toml
systemctl enable gitlab-runner >/dev/null 2>&1 || true
systemctl restart gitlab-runner
echo '::stage:: Checking the runner'
gitlab-runner verify 2>&1 | tail -n 3
`
}

export type StepStatus = 'pending' | 'running' | 'done' | 'failed'
export interface DeployStep {
  id: string; label: string; status: StepStatus; note?: string; startedAt?: number; endedAt?: number
  /** Seconds the step has run (running) or took (done, failed). Filled in when the job is read. */
  elapsedSec?: number
  /** What it is doing now, from real events only. */
  stage?: string
  /** A real count inside the step (packages set up, tries made), when there is one. */
  sub?: { done: number; total: number }
}
export interface DeployJob {
  id: string; owner: string; node: string; name: string; status: 'running' | 'done' | 'failed'; steps: DeployStep[]; error?: string; rolledBack?: boolean; startedAt: number
  /** 0 to 100: finished steps by their typical weight, plus real counts inside the running one. Moves only on events. */
  percent: number
  /** The running step's stage, as one line. */
  stage: string | null
  /** The last 20 lines of what the install printed, secrets removed. */
  log: string[]
  elapsedSec?: number
}

/** Typical share of a whole deploy for each step; the percent is these, never a guess at time left. */
export const STEP_WEIGHT: Record<string, number> = { reach: 5, token: 5, create: 20, install: 60, seen: 10 }
export const STEP_TIMEOUT_MS: Record<string, number> = { reach: 60_000, token: 30_000, create: 12 * 60_000, install: 16 * 60_000, seen: 3 * 60_000 }
export const LOG_LINES = 20

/** A line safe to show: the runner token (the real one and anything shaped like one) is replaced. */
export function redact(line: string, secret?: string): string {
  let out = line.replace(/glrt-[A-Za-z0-9_.-]{6,}/g, '[token]').replace(/glpat-[A-Za-z0-9_-]{6,}/g, '[token]')
  if (secret && secret.length >= 6) out = out.split(secret).join('[token]')
  return out.slice(0, 300)
}

export function recomputePercent(job: DeployJob): number {
  const total = job.steps.reduce((n, s) => n + (STEP_WEIGHT[s.id] ?? 10), 0)
  let got = 0
  for (const s of job.steps) {
    const w = STEP_WEIGHT[s.id] ?? 10
    if (s.status === 'done') got += w
    else if (s.status === 'running' && s.sub && s.sub.total > 0) got += w * Math.min(1, s.sub.done / s.sub.total)
  }
  return job.status === 'done' ? 100 : Math.min(99, Math.round(got / total * 100))
}

/** The job as the API shows it: elapsed seconds filled in for every started step. */
export function viewJob(j: DeployJob, now = Date.now()): Omit<DeployJob, 'owner'> {
  const { owner: _o, ...rest } = j
  return { ...rest, elapsedSec: Math.round(((j.status === 'running' ? now : (j.steps.reduce((m, s) => Math.max(m, s.endedAt ?? 0), 0) || now)) - j.startedAt) / 1000), steps: j.steps.map(s => ({ ...s, ...(s.startedAt ? { elapsedSec: Math.round(((s.endedAt ?? now) - s.startedAt) / 1000) } : {}) })) }
}

/** Fold the install's output into the job: log tail, stage lines, and the package counts apt prints. */
export function makeOutputReader(job: DeployJob, stepId: string, secret: () => string) {
  let buf = ''
  let total = 0
  let setUp = 0
  // Output from apt can reach us after the script has moved on (dpkg writes to a pipe in blocks), so a late
  // "Setting up" line must not pull the stage back. Once a later stage is shown, apt lines only feed the count and log.
  let passedApt = false
  const line = (raw: string) => {
    const l = redact(raw.replace(/\r/g, '').trimEnd(), secret())
    if (!l.trim()) return
    const s = job.steps.find(x => x.id === stepId)!
    const st = /^::stage::\s*(.+)$/.exec(l)
    if (st) { if (total > 0) passedApt = true; s.stage = st[1]; job.stage = st[1]; return }
    const t = /^::total::\s*(\d+)$/.exec(l)
    if (t) { total = Number(t[1]); if (total > 0) { s.sub = { done: 0, total }; s.stage = `apt: installing ${total} packages`; job.stage = s.stage }; return }
    const m = /^Setting up (\S+)/.exec(l)
    if (m && total > 0) { setUp = Math.min(total, setUp + 1); s.sub = { done: setUp, total }; if (!passedApt) { s.stage = `apt: installing ${m[1].replace(/:.*$/, '')} (${setUp} of ${total} packages)`; job.stage = s.stage } }
    job.log.push(l)
    if (job.log.length > LOG_LINES) job.log.splice(0, job.log.length - LOG_LINES)
    job.percent = recomputePercent(job)
  }
  return (chunk: string) => { buf += chunk; const parts = buf.split('\n'); buf = parts.pop() ?? ''; parts.forEach(line) }
}

/** Reject after `ms` with a plain message, so no step can wait forever. */
export function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let t: ReturnType<typeof setTimeout>
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(message)), ms) })]).finally(() => clearTimeout(t)) as Promise<T>
}

export const REACH_STEP = { id: 'reach', label: 'Check the remote can reach GitLab' }
export const DEPLOY_STEPS = [
  { id: 'token', label: 'Ask GitLab for a one-time runner token' },
  { id: 'create', label: 'Create the container' },
  { id: 'install', label: 'Install the toolchain and register the runner' },
  { id: 'seen', label: 'Wait for GitLab to see the runner' },
]

export interface DeployDeps {
  gitlab: GitlabClient
  gitlabUrl: string
  /** Create the container through the guest-create path and wait for it: its ID and the way to remove it again. */
  /** Remote clusters only: null when GitLab answers from there, else the plain reason it does not. Run before anything is made. */
  reach?(node: string): Promise<string | null>
  createGuest(node: string, name: string, size: Suggestion, onStage?: (text: string) => void): Promise<{ vmid: number; remove(): Promise<void>; steps?: string[] }>
  runInGuest(node: string, vmid: number, script: string, timeoutMs: number, onData?: (chunk: string) => void): Promise<{ code: number; output: string }>
  audit(action: string, details: Record<string, unknown>): Promise<void>
  sleep(ms: number): Promise<void>
  /** Tests: shorter per-step limits. */
  timeouts?: Record<string, number>
}

const JOBS = new Map<string, DeployJob>()
export const getDeployJob = (id: string) => JOBS.get(id)
export const clearDeployJobs = () => JOBS.clear()

/** Starts a deploy and returns at once; the run goes on in the background and is read through getDeployJob. */
export function startDeploy(a: { node: string; name: string; size: Suggestion; clusterTag: string; actor: string }, d: DeployDeps): { job: DeployJob; done: Promise<void> } {
  const job: DeployJob = { id: randomUUID(), owner: a.actor, node: a.node, name: a.name, status: 'running', steps: [...(d.reach ? [REACH_STEP] : []), ...DEPLOY_STEPS].map(s => ({ ...s, status: 'pending' as StepStatus })), startedAt: Date.now(), percent: 0, stage: null, log: [] }
  JOBS.set(job.id, job)
  return { job, done: run(job, a, d).catch(() => undefined) }
}

async function run(job: DeployJob, a: { node: string; name: string; size: Suggestion; clusterTag: string; actor: string }, d: DeployDeps): Promise<void> {
  let runnerId: number | null = null
  let guest: { vmid: number; remove(): Promise<void>; steps?: string[] } | null = null
  let token = ''
  const timeoutMs = d.timeouts ?? STEP_TIMEOUT_MS
  const step = async <T>(id: string, fn: (s: DeployStep) => Promise<T>): Promise<T> => {
    const s = job.steps.find(x => x.id === id)!
    s.status = 'running'; s.startedAt = Date.now(); job.stage = s.label
    try {
      const r = await withTimeout(fn(s), timeoutMs[id] ?? 600_000, `It did not finish within ${Math.round((timeoutMs[id] ?? 600_000) / 1000)} seconds, so it was stopped.`)
      s.status = 'done'; s.endedAt = Date.now(); s.stage = undefined; s.sub = undefined; job.percent = recomputePercent(job); return r
    } catch (e: any) {
      s.status = 'failed'; s.endedAt = Date.now(); s.note = redact(logTail(String(e?.message ?? e), 6, 600), token)
      throw Object.assign(new Error(`Step "${s.label}" failed: ${s.note}`), { stepId: id })
    }
  }
  try {
    await withTimeout(d.audit('gitlab.deploy-runner', { by: a.actor, node: a.node, name: a.name, cores: a.size.cores, memoryMb: a.size.memoryMb, diskGb: a.size.diskGb }), 20_000, 'The audit record could not be written, so nothing was started.')
    if (d.reach) await step('reach', async () => { const why = await d.reach!(a.node); if (why) throw new Error(why) })
    await step('token', async () => {
      const r = await d.gitlab.post('/api/v4/user/runners', { runner_type: 'instance_type', description: a.name, tag_list: runnerLabels(a.size, a.clusterTag), run_untagged: false }, 20_000)
      if (!Number.isInteger(r?.id)) throw new Error('GitLab did not create a runner. The token needs permission to create runners (an administrator).')
      runnerId = r.id
      if (typeof r?.token !== 'string' || !TOKEN.test(r.token)) throw new Error('GitLab made a runner but did not give a usable runner token, so it was removed.')
      token = r.token
    })
    guest = await step('create', s => d.createGuest(a.node, a.name, a.size, text => { s.stage = text; job.stage = text }))
    if (guest.steps?.length) job.steps.find(x => x.id === 'create')!.note = logTail(guest.steps.join(' '), 6, 600)
    const g = guest
    await step('install', async s => {
      const script = installScript({ url: d.gitlabUrl.trim().replace(/\/+$/, ''), token, concurrency: a.size.concurrency, name: a.name, checkReach: Boolean(d.reach) })
      s.stage = 'Starting the install'; job.stage = s.stage
      const r = await d.runInGuest(a.node, g.vmid, script, 15 * 60_000, makeOutputReader(job, 'install', () => token))
      if (r.code !== 0) throw new Error(`The install exited ${r.code}. Last output: ${logTail(r.output, 6, 600)}`)
    })
    token = ''
    await step('seen', async s => {
      const tries = 18
      for (let n = 1; n <= tries; n++) {
        s.sub = { done: n - 1, total: tries }; s.stage = `Waiting for GitLab to see the runner (try ${n} of ${tries})`; job.stage = s.stage; job.percent = recomputePercent(job)
        const r = await d.gitlab.get(`/api/v4/runners/${runnerId}`, 15_000).catch(() => null)
        if (r?.online === true || r?.status === 'online') return
        await d.sleep(5000)
      }
      throw new Error('GitLab has not seen the runner come online after 90 seconds.')
    })
    job.status = 'done'; job.stage = null; job.percent = 100
  } catch (e: any) {
    job.status = 'failed'; job.stage = null
    job.error = redact(logTail(String(e?.message ?? e), 8, 800), token)
    // Roll back exactly what this run made.
    try { if (guest) await guest.remove() } catch { /* named below */ }
    try { if (runnerId) await d.gitlab.del(`/api/v4/runners/${runnerId}`, 15_000) } catch { /* named below */ }
    job.rolledBack = Boolean(guest || runnerId)
    await d.audit('gitlab.deploy-runner.failed', { by: a.actor, node: a.node, name: a.name, error: job.error }).catch(() => undefined)
  }
}
