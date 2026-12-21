// =============================================================================
//  MeshCentral — "Add a machine" jobs: run the group's installer on a machine, then wait for it to come online.
//
//  One job per request, kept in memory for an hour and shown only to the sign-in that started it. A job:
//    1. reads the fleet (so a device that was already there is not mistaken for the new one),
//    2. runs lib/meshcentral/install.ts's script on the machine through Remote access's executor,
//    3. reads the fleet every few seconds until the machine shows up online in the group (3 minutes at most).
//  Output is kept as the last lines only, with the group key masked. Nothing here holds the MeshCentral login.
// =============================================================================

import { randomBytes } from 'node:crypto'
import type { Fleet, FleetDevice } from './fleet'
import { findInstalled, installLog, installTransportProblem, linuxInstallScript } from './install'
import type { ExecResult } from '../node-exec'

export type InstallState = 'running' | 'waiting' | 'done' | 'failed'

export interface InstallJob {
  id:       string
  owner:    string
  target:   string
  machine:  string
  group:    string
  state:    InstallState
  /** One line on what is happening now, or why it failed. */
  detail:   string
  log:      string[]
  device:   Pick<FleetDevice, 'id' | 'name' | 'os' | 'osFamily' | 'online' | 'group'> | null
  started:  number
  finished: number | null
}

/** A machine an install can run on, already bound to its cluster. */
export interface ResolvedMachine {
  name:    string
  macs:    string[]
  running: boolean
  /** A Windows VM: no Linux installer; the page offers the install link. */
  windows: boolean
  run(script: string, o: { timeoutMs: number; onData?: (chunk: string) => void }): Promise<ExecResult>
}

export interface InstallDeps {
  readFleet: (server: string) => Promise<Fleet>
  resolve:   (target: string) => Promise<ResolvedMachine>
  conn:      (server: string) => Promise<{ url: string; insecureTLS?: boolean; pinned?: boolean }>
  audit:     (action: string, details: Record<string, unknown>) => Promise<unknown> | void
  now:       () => number
  sleep:     (ms: number) => Promise<void>
}

export const INSTALL_TIMEOUT_MS = 10 * 60_000
export const APPEAR_TIMEOUT_MS = 3 * 60_000
export const POLL_MS = 5_000
const KEEP_MS = 60 * 60_000
const PER_USER_RUNNING = 3

export class InstallRefusal extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) { super(message); this.name = 'InstallRefusal' }
}

export class InstallJobs {
  private readonly jobs = new Map<string, InstallJob>()
  constructor(private readonly d: InstallDeps) {}

  private sweep(): void {
    const t = this.d.now()
    for (const j of this.jobs.values()) if (j.finished !== null && t - j.finished > KEEP_MS) this.jobs.delete(j.id)
  }

  get(id: string, owner: string): InstallJob | null {
    this.sweep()
    const j = /^[a-f0-9]{24}$/.test(id) ? this.jobs.get(id) : undefined
    return j && j.owner === owner ? j : null
  }

  /**
   * Start an install. Checks that the group is one the login can see and the machine can take the Linux installer
   * before anything runs; the job itself runs in the background. `by` is the person, for the audit entries.
   */
  async start(o: { owner: string; by: Record<string, unknown>; groupId: string; target: string; server?: string }): Promise<InstallJob> {
    this.sweep()
    const mine = [...this.jobs.values()].filter(j => j.owner === o.owner && (j.state === 'running' || j.state === 'waiting'))
    if (mine.length >= PER_USER_RUNNING) throw new InstallRefusal('too_many', 'Three installs are already running for you. Wait for one to finish.', 429)
    if (mine.some(j => j.target === o.target)) throw new InstallRefusal('busy', 'An install is already running on that machine.')
    const server = o.server ?? 'default'
    const before = await this.d.readFleet(server)
    const group = before.groups.find(g => g.id === o.groupId)
    if (!group) throw new InstallRefusal('no_group', 'MeshCentral does not show that device group to HyperProx\'s login.', 404)
    const m = await this.d.resolve(o.target)
    if (m.windows) throw new InstallRefusal('windows', `${m.name} runs Windows. Use the install link for this group instead.`)
    if (!m.running) throw new InstallRefusal('stopped', `${m.name} is not running. Start it first.`)
    const c = await this.d.conn(server)
    const insecure = installTransportProblem(c)
    if (insecure) throw new InstallRefusal('insecure_transport', insecure, 409)
    const script = linuxInstallScript({ url: c.url, groupId: o.groupId, insecureTLS: c.insecureTLS })

    const job: InstallJob = {
      id: randomBytes(12).toString('hex'), owner: o.owner, target: o.target, machine: m.name, group: group.name,
      state: 'running', detail: `Installing the Mesh Agent on ${m.name}...`, log: [], device: null, started: this.d.now(), finished: null,
    }
    this.jobs.set(job.id, job)
    await this.d.audit('meshcentral.install', { ...o.by, machine: m.name, target: o.target, group: group.name })
    void this.run(job, m, script, before, o.groupId, o.by, server)
    return job
  }

  private finish(job: InstallJob, state: 'done' | 'failed', detail: string): void {
    job.state = state; job.detail = detail; job.finished = this.d.now()
  }

  private async run(job: InstallJob, m: ResolvedMachine, script: string, before: Fleet, groupId: string, by: Record<string, unknown>, server: string): Promise<void> {
    let out = ''
    try {
      const r = await m.run(script, {
        timeoutMs: INSTALL_TIMEOUT_MS,
        onData: chunk => { out = (out + chunk).slice(-20_000); job.log = installLog(out, groupId) },
      })
      if (!out) out = r.output
      job.log = installLog(out || r.output, groupId)
      if (r.timedOut) return this.fail(job, by, 'The installer did not finish within 10 minutes.')
      if (r.code !== 0 || !/HPX-MESH-INSTALLED/.test(out || r.output)) {
        return this.fail(job, by, `The installer failed on ${m.name}${r.code > 0 ? ` (exit code ${r.code})` : ''}. Its last lines are below.`)
      }
      job.log = job.log.filter(l => l !== 'HPX-MESH-INSTALLED')
    } catch (e: any) {
      return this.fail(job, by, plain(e))
    }

    job.state = 'waiting'
    job.detail = `The agent is installed. Waiting for ${m.name} to appear in MeshCentral...`
    const until = this.d.now() + APPEAR_TIMEOUT_MS
    while (this.d.now() < until) {
      await this.d.sleep(POLL_MS)
      let after: Fleet
      try { after = await this.d.readFleet(server) } catch { continue }
      const dev = findInstalled(before, after, groupId, { name: m.name, macs: m.macs })
      if (dev) {
        job.device = { id: dev.id, name: dev.name, os: dev.os, osFamily: dev.osFamily, online: dev.online, group: dev.group }
        this.finish(job, 'done', `${dev.name} is online in ${dev.group}.`)
        void this.d.audit('meshcentral.install.done', { ...by, machine: m.name, device: dev.name, deviceId: dev.id })
        return
      }
    }
    this.fail(job, by, `The agent was installed, but ${m.name} did not come online in MeshCentral within 3 minutes. Check that the machine can reach MeshCentral's agent address.`)
  }

  private fail(job: InstallJob, by: Record<string, unknown>, why: string): void {
    this.finish(job, 'failed', why)
    void this.d.audit('meshcentral.install.failed', { ...by, machine: job.machine, why: why.slice(0, 200) })
  }
}

/** An error in words, never a stack or a credential: our own refusals pass through, anything else is generic. */
function plain(e: any): string {
  const m = typeof e?.message === 'string' ? e.message : ''
  if (e?.name && /Refusal|TransportError|HostKey|NodeExec/.test(String(e.name)) && m) return m.slice(0, 300)
  if (/No login saved|No address known|not on the cluster|host key|never look inside|hyperprox-ignore/i.test(m)) return m.slice(0, 300)
  return 'HyperProx could not reach the machine to run the installer.'
}
