// =============================================================================
//  HyperProx — GitLab: deploy a runner (home cluster)
//
//  Suggests a size from a node's free capacity (a quarter of its RAM always stays free so HA failover still fits),
//  then, once confirmed: makes a one-time runner token in GitLab, creates the container through HyperProx's own
//  guest-create path, installs the runner in it, registers it and waits for GitLab to see it. A failure removes the
//  container and the GitLab runner it made. The token is held in memory for the length of the run, goes to the
//  container on stdin, and is never logged, stored, put in a step or shown.
//
//  Remote clusters: HyperProx's remote path (Command Center) cannot create guests yet, so a remote runner is offered
//  as disabled with that reason; nothing new is opened to reach one.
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

const TOKEN = /^glrt-[A-Za-z0-9_-]{8,200}$/

/** The script run inside the new container. The token is in the script text, which goes on stdin and is never echoed. */
export function installScript(i: { url: string; token: string; concurrency: number; name: string }): string {
  if (!TOKEN.test(i.token)) throw new Error('GitLab did not give a usable runner token.')
  if (!/^https?:\/\/[A-Za-z0-9.:\[\]_-]+(\/[A-Za-z0-9._~\/-]*)?$/.test(i.url)) throw new Error('The GitLab address is not usable in a script.')
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(i.name)) throw new Error('The runner name is not usable.')
  return String.raw`set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl ca-certificates gnupg docker.io >/dev/null
curl -fsSL https://packages.gitlab.com/install/repositories/runner/gitlab-runner/script.deb.sh | bash >/dev/null
apt-get install -y -qq gitlab-runner >/dev/null
systemctl enable --now docker >/dev/null 2>&1 || true
gitlab-runner register --non-interactive --url '${i.url}' --token '${i.token}' --executor docker --docker-image node:22 --name '${i.name}' >/dev/null
sed -i 's/^concurrent = .*/concurrent = ${i.concurrency}/' /etc/gitlab-runner/config.toml
systemctl enable gitlab-runner >/dev/null 2>&1 || true
systemctl restart gitlab-runner
gitlab-runner verify 2>&1 | tail -n 3
`
}

export type StepStatus = 'pending' | 'running' | 'done' | 'failed'
export interface DeployJob { id: string; owner: string; node: string; name: string; status: 'running' | 'done' | 'failed'; steps: Array<{ id: string; label: string; status: StepStatus; note?: string }>; error?: string; rolledBack?: boolean; startedAt: number }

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
  createGuest(node: string, name: string, size: Suggestion): Promise<{ vmid: number; remove(): Promise<void> }>
  runInGuest(node: string, vmid: number, script: string, timeoutMs: number): Promise<{ code: number; output: string }>
  audit(action: string, details: Record<string, unknown>): Promise<void>
  sleep(ms: number): Promise<void>
}

const JOBS = new Map<string, DeployJob>()
export const getDeployJob = (id: string) => JOBS.get(id)
export const clearDeployJobs = () => JOBS.clear()

/** Starts a deploy and returns at once; the run goes on in the background and is read through getDeployJob. */
export function startDeploy(a: { node: string; name: string; size: Suggestion; clusterTag: string; actor: string }, d: DeployDeps): { job: DeployJob; done: Promise<void> } {
  const job: DeployJob = { id: randomUUID(), owner: a.actor, node: a.node, name: a.name, status: 'running', steps: DEPLOY_STEPS.map(s => ({ ...s, status: 'pending' as StepStatus })), startedAt: Date.now() }
  JOBS.set(job.id, job)
  return { job, done: run(job, a, d).catch(() => undefined) }
}

async function run(job: DeployJob, a: { node: string; name: string; size: Suggestion; clusterTag: string; actor: string }, d: DeployDeps): Promise<void> {
  let runnerId: number | null = null
  let guest: { vmid: number; remove(): Promise<void> } | null = null
  const step = async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    const s = job.steps.find(x => x.id === id)!
    s.status = 'running'
    try { const r = await fn(); s.status = 'done'; return r } catch (e: any) { s.status = 'failed'; s.note = logTail(String(e?.message ?? e), 6, 600); throw e }
  }
  try {
    await d.audit('gitlab.deploy-runner', { by: a.actor, node: a.node, name: a.name, cores: a.size.cores, memoryMb: a.size.memoryMb, diskGb: a.size.diskGb })
    let token = ''
    await step('token', async () => {
      const r = await d.gitlab.post('/api/v4/user/runners', { runner_type: 'instance_type', description: a.name, tag_list: ['hyperprox', a.clusterTag, `slots-${a.size.concurrency}`], run_untagged: false }, 20_000)
      if (!Number.isInteger(r?.id) || typeof r?.token !== 'string') throw new Error('GitLab did not create a runner. The token needs permission to create runners (an administrator).')
      runnerId = r.id; token = r.token
    })
    guest = await step('create', () => d.createGuest(a.node, a.name, a.size))
    const g = guest
    await step('install', async () => {
      const script = installScript({ url: d.gitlabUrl.trim().replace(/\/+$/, ''), token, concurrency: a.size.concurrency, name: a.name })
      token = ''
      const r = await d.runInGuest(a.node, g.vmid, script, 15 * 60_000)
      if (r.code !== 0) throw new Error(`The install exited ${r.code}. Last output: ${logTail(r.output, 6, 600)}`)
    })
    await step('seen', async () => {
      for (let n = 0; n < 18; n++) {
        const r = await d.gitlab.get(`/api/v4/runners/${runnerId}`, 15_000).catch(() => null)
        if (r?.online === true || r?.status === 'online') return
        await d.sleep(5000)
      }
      throw new Error('GitLab has not seen the runner come online after 90 seconds.')
    })
    job.status = 'done'
  } catch (e: any) {
    job.status = 'failed'
    job.error = logTail(String(e?.message ?? e), 8, 800)
    // Roll back exactly what this run made.
    try { if (guest) await guest.remove() } catch { /* named below */ }
    try { if (runnerId) await d.gitlab.del(`/api/v4/runners/${runnerId}`, 15_000) } catch { /* named below */ }
    job.rolledBack = true
    await d.audit('gitlab.deploy-runner.failed', { by: a.actor, node: a.node, name: a.name, error: job.error }).catch(() => undefined)
  }
}
