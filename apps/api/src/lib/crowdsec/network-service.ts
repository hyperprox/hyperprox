// =============================================================================
//  HyperProx — CrowdSec "Protect your network": running it
//
//  install()   central CrowdSec (found and reused, or a new "crowdsec" container), HyperProx's login into the vault,
//              websites HyperProx protected earlier joined to it as agents, then the proxy: an agent reading its logs
//              and the firewall bouncer behind the allow-list, a self-test, and a rollback when the self-test fails.
//  router*()   "Block at the router too": the drop rule through the MikroTik change engine with the router's own
//              two-minute undo until "Keep it"; syncRouter() keeps the crowdsec-block list in step with the bans.
//  turnOff()   bouncer, rules, router rule, list entries and the sync, all removed. The central container stays.
//  status()    where it runs, what is protected, what is blocked.
//
//  Every step is audited before it runs; secrets go to the vault (the central login) or are made by cscli, handed to the
//  container in a script and never kept, logged or answered.
// =============================================================================

import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { LapiClient } from './service'
import { cleanupScript, LAPI_PORT, parseCleanup, parseInspect, inspectScript } from './install'
import { PACKAGE_MANAGERS, type PackageManager } from './pkg'
import type { ApplyResult, ChangePlan, ChangeRouter, EngineDeps } from '../mikrotik-change'
import {
  activeBans, bouncerPulledScript, buildAllowList, confirmedAddress, requesterOf, parseDisarm, proxyDisarmScript, DEADMAN_SECONDS, centralBindScript, isTailscale, orderAddresses, parsePulled, BLOCK_LIST, centralEnrolScript, centralForgetScript, centralScript, CONFIRM_SECONDS, lanRangesOf, lookScript,
  parseLook, parseRemoved, parseScript, parseSelfTest, PROXY_BOUNCER, PROXY_MACHINE, proxyInstallScript, proxyRemoveScript, proxySelfTestScript,
  REVERT_SCHEDULER, ROUTER_COMMENT, routerConfirmPlan, routerEnablePlan, routerOffPlan, routerSyncPlan, websiteJoinScript,
  type AllowEntry, type Check, type RouterListEntry,
} from './network'

export interface Guest { node: string; vmid: number }
export interface ProxyGuest extends Guest { ip: string; name: string; hosts: string[] }
export interface CentralPlacement { node?: string; ip: string; gateway: string; bridge?: string }

export interface NetworkState {
  /** ip: the container's configured address; address: the one its Local API is bound to and HyperProx reaches it on. */
  central: (Guest & { ip: string; created: boolean; address?: string }) | null
  websites: Array<Guest & { siteId: string; name: string; machine: string }>
  proxy: (ProxyGuest & { logs: 'npm' | 'nginx'; bouncer: boolean; selfTest: { at: string; ok: boolean; checks: Check[] } | null }) | null
  router: { enabled: boolean; changeId: string | null; confirmBy: string | null; confirmed: boolean; wan: string[]; lastSync: string | null; lastError: string | null; entries: number } | null
  allow: AllowEntry[]
  updatedAt: string | null
}
export const emptyState = (): NetworkState => ({ central: null, websites: [], proxy: null, router: null, allow: [], updatedAt: null })

export interface StateStore { read(): Promise<NetworkState>; write(s: NetworkState): Promise<void> }

export function fileStateStore(file = path.join(process.env.HYPERPROX_DATA_DIR || path.resolve(__dirname, '..', '..', '..', '..', '..', 'data'), 'crowdsec', 'network.json')): StateStore {
  return {
    async read() { try { return { ...emptyState(), ...JSON.parse(await fs.readFile(file, 'utf8')) } } catch { return emptyState() } },
    async write(s) { await fs.mkdir(path.dirname(file), { recursive: true }); const t = `${file}.${process.pid}.tmp`; await fs.writeFile(t, JSON.stringify(s, null, 1), { mode: 0o600 }); await fs.rename(t, file) },
  }
}

export interface RouterLink {
  client: ChangeRouter
  wan: string[]
  engine(by: string, audit: EngineDeps['audit']): Promise<EngineDeps>
}

export interface NetworkDeps {
  store: StateStore
  run(g: Guest, script: string, maxBytes: number, timeoutMs?: number): Promise<{ code: number | null; output: string }>
  /** A container named "crowdsec" already in the cluster, with its address. */
  findCentral(): Promise<(Guest & { ip: string }) | null>
  /** Make the container (template from the cluster's vztmpl storage, static address), started; returns where it is. */
  createCentral(p: CentralPlacement, by: string): Promise<Guest & { ip: string }>
  /** Websites HyperProx knows (Sites). */
  sites(): Promise<Array<Guest & { id: string; name: string }>>
  /** The reverse proxy's container, found by HyperProx (its proxy list), with the site names it serves. */
  proxy(): Promise<ProxyGuest | null>
  clusterAddresses(): Promise<string[]>
  hyperproxAddress(): string | null
  /** HyperProx itself is on Tailscale (one of its own addresses is in 100.64.0.0/10). */
  hasTailscale(): boolean
  /** True when the URL (a Local API's /health) answers HyperProx itself. */
  probe(url: string): Promise<boolean>
  /** Store the central login in the vault (the plug-in's url, machine and password, and the hidden guest). */
  saveLogin(v: { url: string; machine: string; password: string; guest: string }): Promise<void>
  prove(url: string, login: string, password: string): Promise<void>
  lapi(): Promise<LapiClient | null>
  router(): Promise<RouterLink | null>
  applyChange(d: EngineDeps, plan: ChangePlan): Promise<ApplyResult>
  audit(action: string, details: Record<string, unknown>): Promise<void>
  now(): number
  wait(ms: number): Promise<void>
  /** How long the proxy waits for HyperProx's self-test before it takes the bouncer off by itself (default 600 s). */
  deadmanSeconds?: number
}

export class NetworkRefusal extends Error { constructor(public code: string, message: string, public status = 409) { super(message); this.name = 'NetworkRefusal' } }

export type StepState = 'waiting' | 'running' | 'done' | 'failed' | 'skipped'
export interface JobStep { key: string; label: string; state: StepState; detail: string | null }
export interface Job { id: string; status: 'running' | 'done' | 'failed'; steps: JobStep[]; message: string | null; rolledBack: boolean; startedAt: string; endedAt: string | null }

/** "Keep it" is refused this long before the router's own undo is due, so a keep never lands after the undo ran. */
export const KEEP_MARGIN_SECONDS = 15

const STEPS: Array<[string, string]> = [
  ['central', 'Central CrowdSec container'], ['login', 'HyperProx\'s login, into the vault'], ['websites', 'Websites report to it'],
  ['proxy', 'Agent on the reverse proxy'], ['firewall', 'Firewall bouncer on the proxy (ports 80 and 443)'], ['selftest', 'Self-test'],
]

const clean = (s: string) => s.replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 240)
const failed = (what: string, r: ReturnType<typeof parseScript>) => `${what} stopped at "${r.failed ?? r.step ?? 'unknown'}".${r.detail.length ? ` It said: ${r.detail.join(' / ')}` : ''}`

export class NetworkService {
  private jobs = new Map<string, Job>()
  /** One lock for everything that changes the network setup: install, turn off, router on/keep, and the timer's tick. */
  private chain: Promise<unknown> = Promise.resolve()
  private held = false
  private installing = false
  constructor(private d: NetworkDeps) {}

  /** Runs fn once nothing else holds the lock (install, turnOff, routerEnable, routerConfirm, tick never overlap). */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => { this.held = true; try { return await fn() } finally { this.held = false } })
    this.chain = run.catch(() => {})
    return run
  }

  /** A person's change while an install runs is refused rather than queued: an install can take many minutes. */
  private refuseWhileInstalling(): void {
    if (this.installing) throw new NetworkRefusal('busy', 'Network protection is being set up right now. Wait for it to finish.')
  }

  job(id: string): Job | null { return this.jobs.get(id) ?? null }

  /** The install that is running now, if any: the page picks it up again after a reload. */
  runningJob(): string | null {
    for (const j of this.jobs.values()) if (j.status === 'running') return j.id
    return null
  }

  /**
   * The allow-list and what install() would do, without doing it. `asker` is the request as HyperProx received it:
   * when it came through a proxy (the reverse proxy itself, or a forwarding header from before HyperProx's own nginx),
   * the address seen is not the admin's, and `you` (the admin's own address, confirmed and ticked) is required.
   */
  async preview(i: { requester?: string | null; asker?: Omit<Parameters<typeof requesterOf>[0], 'proxyIp'>; you?: unknown; ticked?: unknown; placement?: Partial<CentralPlacement> }) {
    const [state, central, proxy, cluster] = await Promise.all([this.d.store.read(), this.d.findCentral().catch(() => null), this.d.proxy().catch(() => null), this.d.clusterAddresses().catch(() => [] as string[])])
    const base = { clusterAddresses: cluster, hyperprox: this.d.hyperproxAddress(), ticked: i.ticked, tailscale: this.d.hasTailscale() }
    let requester = i.requester ?? null
    let confirm: { seen: string | null; suggested: string | null; address: string | null; problem: string | null } | null = null
    if (i.asker) {
      const r = requesterOf({ ...i.asker, proxyIp: proxy?.ip ?? null })
      requester = r.address
      if (r.viaProxy) {
        const c = confirmedAddress(i.you, buildAllowList({ ...base, requester: null }).entries, proxy?.ip ?? null)
        requester = c.address
        confirm = { seen: r.seen, suggested: r.suggested, ...c }
      }
    }
    const allow = buildAllowList({ ...base, requester })
    // behind a proxy, the confirm problem says it better than "could not read your own address"
    const problems = confirm ? [...(confirm.problem ? [confirm.problem] : []), ...allow.problems.filter(p => !/could not read your own address/.test(p))] : allow.problems
    const where = state.central ?? central
    const needsPlacement = !where && !(i.placement?.ip && i.placement?.gateway)
    const steps = [
      where ? `Use the CrowdSec container already there (${where.ip}).` : `Make a small Debian container named "crowdsec" (${'1 core, 1 GB memory, 8 GB disk'}) on a fixed address, and install CrowdSec in it.`,
      `Open its Local API (port ${LAPI_PORT}) to your own network only, and keep HyperProx's login in the vault.`,
      'Join the websites HyperProx protected before, so they report to it.',
      proxy ? `Install a CrowdSec agent on your reverse proxy (${proxy.name}) that reads its access logs.` : 'No reverse proxy was found, so only the websites report.',
      ...(proxy ? ['Drop banned addresses on ports 80 and 443 only on the proxy, after letting the allow-list through.', 'Check the proxy still answers every site and that you are not blocked; if not, take the firewall part off again.'] : []),
    ]
    return { central: where ? { ...where, reuse: true } : null, proxy, allow: allow.entries, problems, steps, needsPlacement, requester, confirm }
  }

  /** Starts the install in the background and answers with its job; status by job(). Re-running is safe. */
  start(i: { by: string; requester: string | null; ticked?: unknown; placement?: CentralPlacement }): Job {
    if (this.installing) throw new NetworkRefusal('busy', 'Network protection is already being set up. Wait for it to finish.')
    const job: Job = { id: randomBytes(8).toString('hex'), status: 'running', steps: STEPS.map(([key, label]) => ({ key, label, state: 'waiting', detail: null })), message: null, rolledBack: false, startedAt: new Date(this.d.now()).toISOString(), endedAt: null }
    this.jobs.set(job.id, job)
    for (const [k, j] of this.jobs) if (j.endedAt && Date.parse(j.endedAt) < this.d.now() - 3_600_000) this.jobs.delete(k)
    this.installing = true
    void this.exclusive(() => this.install(job, i)).finally(() => { this.installing = false })
    return job
  }

  /** The install itself (exported through start(); awaited directly by tests). */
  async install(job: Job, i: { by: string; requester: string | null; ticked?: unknown; placement?: CentralPlacement }): Promise<Job> {
    const d = this.d
    const set = (key: string, state: StepState, detail: string | null = null) => { const s = job.steps.find(x => x.key === key); if (s) { s.state = state; s.detail = detail } }
    const end = (status: Job['status'], message: string) => { job.status = status; job.message = message; job.endedAt = new Date(d.now()).toISOString(); return job }
    let state = await d.store.read()
    const save = async () => { state.updatedAt = new Date(d.now()).toISOString(); await d.store.write(state) }
    /** Set while the proxy may hold an armed firewall part that HyperProx has not yet confirmed or taken off. */
    let armed: { proxy: ProxyGuest; pm: PackageManager } | null = null
    try {
      await d.audit('crowdsec.network.install', { by: i.by, placement: i.placement ? { node: i.placement.node ?? null, ip: i.placement.ip } : null })
      const cluster = await d.clusterAddresses().catch(() => [] as string[])
      const lan = lanRangesOf(cluster)

      // 1. central
      set('central', 'running')
      let central = state.central ?? await d.findCentral()
      let created = state.central?.created ?? false
      if (!central) {
        if (!i.placement) throw new NetworkRefusal('needs_placement', 'Give the CrowdSec container a fixed address and its gateway first.', 400)
        await d.audit('crowdsec.network.central.create', { by: i.by, node: i.placement.node ?? null, ip: i.placement.ip })
        central = await d.createCentral(i.placement, i.by); created = true
      }
      state.central = { node: central.node, vmid: central.vmid, ip: central.ip, created }
      await save()
      const look = parseLook((await d.run(central, lookScript(), 64 * 1024)).output)
      const pm = this.pm(look.pm, look.os)
      const tailscale = d.hasTailscale() || [...cluster, ...look.addresses].some(isTailscale)
      state.allow = buildAllowList({ requester: i.requester, clusterAddresses: cluster, hyperprox: d.hyperproxAddress(), ticked: i.ticked, tailscale }).entries
      const r1 = parseScript((await d.run(central, centralScript({ lanRanges: lan, allow: state.allow, pm, tailscale }), 256 * 1024, 15 * 60_000)).output)
      if (!r1.ok || !r1.login || !r1.password) { set('central', 'failed', failed('The central install', r1)); return end('failed', failed('The central install', r1)) }
      // Which of the container's addresses HyperProx reaches: LAN first, then Tailscale, then any other.
      const candidates = orderAddresses([...look.addresses, central.ip])
      let address: string | null = null
      for (const a of candidates) if (await d.probe(`http://${a}:${LAPI_PORT}/health`).catch(() => false)) { address = a; break }
      if (!address) {
        const why = `HyperProx could not reach CrowdSec's Local API on any of the container's addresses (${candidates.join(', ') || 'none found'}), port ${LAPI_PORT}. Check that HyperProx can reach that network, then run this again.`
        set('central', 'failed', why); await save(); return end('failed', why)
      }
      const bound = parseScript((await d.run(central, centralBindScript(address), 16 * 1024, 2 * 60_000)).output)
      if (!bound.ok || !await d.probe(`http://${address}:${LAPI_PORT}/health`).catch(() => false)) {
        const why = `CrowdSec's Local API could not be bound to ${address}:${LAPI_PORT}${bound.failed ? ` (${bound.failed})` : ''}.`
        set('central', 'failed', why); await save(); return end('failed', why)
      }
      state.central = { ...state.central!, address }
      set('central', 'done', `${r1.reused ? 'Reused the CrowdSec already there' : 'CrowdSec is running'}; its Local API listens on ${address}:${LAPI_PORT}${address !== candidates[0] ? ` (HyperProx could not reach ${candidates.slice(0, candidates.indexOf(address)).join(', ')})` : ''}.`)

      // 2. login → vault
      set('login', 'running')
      const url = `http://${address}:${LAPI_PORT}`
      await d.prove(url, r1.login, r1.password)
      await d.saveLogin({ url, machine: r1.login, password: r1.password, guest: `${central.node}:${central.vmid}` })
      const cleaned = await d.run(central, cleanupScript(), 16 * 1024).then(c => parseCleanup(c.output)).catch(() => false)
      await d.audit('crowdsec.network.login', { by: i.by, central: `${central.node}:${central.vmid}`, loginFileLeft: !cleaned })
      set('login', 'done', cleaned ? 'Stored in the vault; the plug-in is connected.' : 'Stored in the vault, but /root/.hyperprox-lapi.yaml in the central container could not be removed: delete it by hand.')

      // 3. websites protected earlier
      set('websites', 'running')
      const joined: string[] = [], notJoined: string[] = []
      for (const s of await d.sites().catch(() => [])) {
        if (s.node === central.node && s.vmid === central.vmid) continue
        const already = state.websites.find(w => w.siteId === s.id)
        try {
          const seen = parseInspect((await d.run(s, inspectScript(), 64 * 1024)).output)
          if (!seen.crowdsec || !seen.ours) continue
          const machine = already?.machine ?? `hyperprox-site-${s.vmid}`
          await d.audit('crowdsec.network.website.join', { by: i.by, site: s.id, node: s.node, vmid: s.vmid, machine })
          // the login and key are made by cscli on the central CrowdSec and handed on in the script, never kept
          const e = parseScript((await d.run(central, centralEnrolScript({ machine, bouncer: `${machine}-nginx` }), 16 * 1024)).output)
          if (!e.ok || !e.password || !e.key) { notJoined.push(s.name); continue }
          const j = parseScript((await d.run(s, websiteJoinScript({ central: address, machine, password: e.password, bouncerKey: e.key }), 64 * 1024, 5 * 60_000)).output)
          if (!j.ok) { notJoined.push(`${s.name} (${j.failed ?? 'failed'}; put back as it was)`); continue }
          state.websites = [...state.websites.filter(w => w.siteId !== s.id), { node: s.node, vmid: s.vmid, siteId: s.id, name: s.name, machine }]
          joined.push(s.name)
        } catch { notJoined.push(s.name) }
      }
      await save()
      set('websites', notJoined.length ? 'failed' : joined.length || state.websites.length ? 'done' : 'skipped',
        [joined.length ? `Joined: ${joined.join(', ')}.` : '', notJoined.length ? `Not joined: ${notJoined.join(', ')}.` : '', !joined.length && !notJoined.length ? (state.websites.length ? 'Already joined.' : 'No website protected by HyperProx yet.') : ''].filter(Boolean).join(' '))

      // 4-6. proxy
      const proxy = await d.proxy().catch(() => null)
      if (!proxy) {
        for (const k of ['proxy', 'firewall', 'selftest']) set(k, 'skipped', 'No reverse proxy was found in HyperProx\'s proxy list.')
        await save()
        await d.audit('crowdsec.network.install.done', { by: i.by, proxy: null })
        return end('done', 'Network protection is on for the websites. No reverse proxy was found to protect.')
      }
      set('proxy', 'running')
      const pl = parseLook((await d.run(proxy, lookScript(), 64 * 1024)).output)
      const ppm = this.pm(pl.pm, pl.os)
      const logs = pl.npmLogs ? { kind: 'npm' as const, dir: pl.npmLogs } : pl.nginxLogs ? { kind: 'nginx' as const } : null
      if (!logs) { set('proxy', 'failed', 'No Nginx Proxy Manager or nginx access logs were found on the proxy.'); for (const k of ['firewall', 'selftest']) set(k, 'skipped'); return end('failed', 'The proxy\'s access logs were not found, so nothing was installed on it.') }
      await d.audit('crowdsec.network.proxy', { by: i.by, node: proxy.node, vmid: proxy.vmid, logs: logs.kind, allow: state.allow.map(a => a.address) })
      const enrol = parseScript((await d.run(central, centralEnrolScript({ machine: PROXY_MACHINE, bouncer: PROXY_BOUNCER }), 16 * 1024)).output)
      if (!enrol.ok || !enrol.password || !enrol.key) { set('proxy', 'failed', failed('The proxy\'s login', enrol)); return end('failed', failed('The proxy\'s login', enrol)) }
      // Not protected until the self-test passed: a restart in between shows it unprotected, which is what the
      // proxy's own dead-man makes true a few minutes later.
      state.proxy = { ...proxy, logs: logs.kind, bouncer: false, selfTest: null }
      await save()
      const deadman = d.deadmanSeconds ?? DEADMAN_SECONDS
      // From here the proxy may block: whatever goes wrong below (an exception included) takes the firewall part off.
      armed = { proxy, pm: ppm }
      const pr = parseScript((await d.run(proxy, proxyInstallScript({ central: address, machine: PROXY_MACHINE, password: enrol.password, bouncerKey: enrol.key, logs, allow: state.allow, pm: ppm, deadmanSeconds: deadman }), 256 * 1024, 15 * 60_000)).output)
      if (!pr.ok) {
        armed = null
        // The install script already put the firewall back; say where it stopped.
        set(pr.step === 'firewall' || pr.step === 'bouncer' ? 'firewall' : 'proxy', 'failed', failed('The proxy install', pr))
        await save()
        return end('failed', `${failed('The proxy install', pr)} The firewall on the proxy was left as it was.`)
      }
      set('proxy', 'done', `Reading ${logs.kind === 'npm' ? 'Nginx Proxy Manager' : 'nginx'} access logs on ${proxy.name}.`)
      // The bouncer must be seen pulling from the central Local API with the key HyperProx registered, or nothing is enforced.
      let pulled = false
      for (let n = 0; n < 6 && !pulled; n++) {
        if (n) await d.wait(10_000)
        pulled = parsePulled((await d.run(central, bouncerPulledScript(PROXY_BOUNCER), 16 * 1024).catch(() => ({ output: '' }))).output)
      }
      if (!pulled) {
        await d.audit('crowdsec.network.rollback', { by: i.by, node: proxy.node, vmid: proxy.vmid, failed: ['bouncer-pull'] })
        const gone = await this.rollback(proxy, ppm, central); armed = null
        job.rolledBack = true; await save()
        const why = `The firewall bouncer never pulled from the central CrowdSec with its key (cscli bouncers list shows no last pull), so it would block nothing. ${gone ? 'It and its rules were taken off again.' : 'HyperProx could not confirm its rules are gone: check the proxy.'}`
        set('firewall', 'failed', why); set('selftest', 'skipped')
        return end('failed', why)
      }
      set('firewall', 'done', `Dropping banned addresses on ports 80 and 443; ${state.allow.length} allow-list entries let through first.`)

      set('selftest', 'running')
      const admin = state.allow.find(a => a.why === 'you')?.address ?? null
      const st = parseSelfTest((await d.run(proxy, proxySelfTestScript({ hosts: proxy.hosts, admin }), 64 * 1024, 3 * 60_000)).output, admin)
      state.proxy.selfTest = { at: new Date(d.now()).toISOString(), ok: st.ok, checks: st.checks }
      if (!st.ok) {
        await d.audit('crowdsec.network.rollback', { by: i.by, node: proxy.node, vmid: proxy.vmid, failed: st.checks.filter(c => !c.ok).map(c => c.name) })
        const gone = await this.rollback(proxy, ppm, central); armed = null
        job.rolledBack = true; await save()
        const why = st.checks.filter(c => !c.ok).map(c => c.detail).join(' ')
        set('selftest', 'failed', `${why} ${gone ? 'The firewall bouncer and its rules were taken off again.' : 'HyperProx could not confirm the rules are gone: check the proxy.'}`)
        return end('failed', `The self-test failed, so the firewall part was rolled back. ${why}`)
      }
      // Only now is the dead-man cancelled. Already fired (the self-test took longer than its timer) or not
      // cancelled: the firewall part comes off, rather than staying on with a timer that may yet remove it.
      const dm = parseDisarm((await d.run(proxy, proxyDisarmScript(), 16 * 1024, 60_000)).output)
      if (dm !== 'disarmed') {
        await d.audit('crowdsec.network.rollback', { by: i.by, node: proxy.node, vmid: proxy.vmid, failed: [`safety-timer-${dm}`] })
        const gone = await this.rollback(proxy, ppm, central); armed = null
        job.rolledBack = true; await save()
        const why = dm === 'fired'
          ? `The self-test took longer than the proxy's ${deadman}-second safety timer, which already took the firewall bouncer off.`
          : 'HyperProx could not cancel the proxy\'s safety timer, so the firewall part was taken off rather than left to vanish later.'
        set('selftest', 'failed', `${why} ${gone ? 'The bouncer and its rules are gone.' : 'HyperProx could not confirm the rules are gone: check the proxy.'}`)
        return end('failed', `${why} Run it again.`)
      }
      state.proxy.bouncer = true
      set('selftest', 'done', st.checks.map(c => c.detail).join(' '))
      await save()
      armed = null
      await d.audit('crowdsec.network.install.done', { by: i.by, proxy: `${proxy.node}:${proxy.vmid}` })
      return end('done', 'Network protection is on: the proxy drops banned addresses on ports 80 and 443, and your websites report to one CrowdSec.')
    } catch (e) {
      let msg = e instanceof Error ? clean(e.message) : 'Unknown error.'
      const running = job.steps.find(s => s.state === 'running'); if (running) { running.state = 'failed'; running.detail = msg }
      if (armed) {
        // The firewall part may be on: take it off now. If the proxy cannot be reached, its own timer does it.
        const a = armed; armed = null
        await d.audit('crowdsec.network.rollback', { by: i.by, node: a.proxy.node, vmid: a.proxy.vmid, failed: ['error'] }).catch(() => {})
        const gone = await this.rollback(a.proxy, a.pm, state.central).catch(() => false)
        job.rolledBack = gone
        if (state.proxy) state.proxy.bouncer = false
        msg = `${msg} ${gone ? 'The firewall part on the proxy was taken off again.' : `HyperProx could not reach the proxy to take the firewall part off; its safety timer does that by itself within ${Math.round((d.deadmanSeconds ?? DEADMAN_SECONDS) / 60)} minutes.`}`
      }
      await save().catch(() => {})
      await d.audit('crowdsec.network.install.failed', { by: i.by, error: msg }).catch(() => {})
      return end('failed', msg)
    }
  }

  /** The bouncer, its rules and the dead-man off the proxy, and its key off the central CrowdSec. True when the table is gone. */
  private async rollback(proxy: Guest, pm: PackageManager, central: Guest | null): Promise<boolean> {
    const gone = parseRemoved((await this.d.run(proxy, proxyRemoveScript({ pm, stopAgent: false }), 64 * 1024, 5 * 60_000)).output)
    if (central) await this.d.run(central, centralForgetScript({ machines: [], bouncers: [PROXY_BOUNCER] }), 16 * 1024).catch(() => null)
    return gone
  }

  private pm(id: 'apt' | 'dnf' | null, os: string): PackageManager {
    const pm = id ? PACKAGE_MANAGERS[id] : null
    if (!pm || !pm.supported) throw new NetworkRefusal('unsupported_os', `This container runs ${os}${id ? ` with ${id}` : ''}. HyperProx installs CrowdSec on Debian and Ubuntu (apt) for now.`, 400)
    return pm
  }

  // ── router ────────────────────────────────────────────────────────────────

  async routerEnable(by: string): Promise<{ changeId: string; confirmBy: string; message: string }> {
    this.refuseWhileInstalling()
    return this.exclusive(() => this.routerEnableNow(by))
  }

  private async routerEnableNow(by: string): Promise<{ changeId: string; confirmBy: string; message: string }> {
    const d = this.d
    const state = await d.store.read()
    if (!state.central) throw new NetworkRefusal('not_installed', 'Protect your network first; the router list comes from the central CrowdSec.')
    // Once only: a second rule and a second undo timer would follow, and that undo would take the kept rule with it.
    if (state.router?.enabled) {
      throw new NetworkRefusal('already_on', state.router.confirmed ? 'Router blocking is already on.' : 'Router blocking is already waiting for "Keep it".')
    }
    const link = await d.router()
    if (!link) throw new NetworkRefusal('no_router', 'The MikroTik plug-in is not connected.')
    // The router is asked as well: a rule or undo timer left there (HyperProx's record lost, or put back by hand).
    if (await this.routerHas(link, { rule: true }) || await this.routerHas(link, { undo: true })) {
      throw new NetworkRefusal('already_on', 'The router already has HyperProx\'s CrowdSec rule or its undo timer. Turn network protection\'s router part off first, or remove them on the router.')
    }
    const audit = (a: string, x: Record<string, unknown>) => d.audit(a, { by, ...x })
    await audit('crowdsec.network.router.enable', { wan: link.wan })
    // the list first, so the rule never drops a moment's worth of nothing, and so an allowed address is never in it
    await this.syncRouter(link, state)
    // The router's two minutes start when its undo timer is put on, inside the change, not when the change returns
    // (found live: "Keep it" was taken ~20 s after the router had already undone it). So the page's deadline is
    // counted from before the change, less a margin for the time a keep takes to reach the router.
    const armed = d.now()
    const res = await d.applyChange(await link.engine(by, audit), routerEnablePlan(link.wan))
    const confirmBy = new Date(armed + (CONFIRM_SECONDS - KEEP_MARGIN_SECONDS) * 1000).toISOString()
    state.router = { ...(state.router ?? { lastSync: null, lastError: null, entries: 0 }), enabled: true, changeId: res.id, confirmBy, confirmed: false, wan: link.wan }
    state.updatedAt = new Date(d.now()).toISOString(); await d.store.write(state)
    return { changeId: res.id, confirmBy, message: `The router now drops CrowdSec's attackers. Press "Keep it" within ${CONFIRM_SECONDS / 60} minutes, or the router takes the rule out again by itself.` }
  }

  async routerConfirm(by: string): Promise<{ message: string }> {
    this.refuseWhileInstalling()
    return this.exclusive(() => this.routerConfirmNow(by))
  }

  private async routerConfirmNow(by: string): Promise<{ message: string }> {
    const d = this.d
    const state = await d.store.read()
    if (!state.router?.enabled || state.router.confirmed) throw new NetworkRefusal('nothing_to_keep', 'There is no router change waiting to be kept.')
    if (state.router.confirmBy && Date.parse(state.router.confirmBy) < d.now()) {
      state.router = { ...state.router, enabled: false, changeId: null, confirmBy: null }; await d.store.write(state)
      throw new NetworkRefusal('too_late', 'The two minutes are up: the router has already taken the rule out. Turn it on again.')
    }
    const link = await d.router()
    if (!link) throw new NetworkRefusal('no_router', 'The MikroTik plug-in is not connected.')
    const tooLate = async () => {
      state.router = { ...state.router!, enabled: false, changeId: null, confirmBy: null, entries: 0 }; await d.store.write(state)
      await d.audit('crowdsec.network.router.reverted', { by: 'system' }).catch(() => {})
      return new NetworkRefusal('too_late', 'The router had already taken the rule out by itself. Turn it on again.')
    }
    // Only a rule the router still has can be kept: its own undo may have run already.
    if (!await this.routerHas(link, { rule: true, undo: true })) throw await tooLate()
    const audit = (a: string, x: Record<string, unknown>) => d.audit(a, { by, ...x })
    await audit('crowdsec.network.router.keep', {})
    await d.applyChange(await link.engine(by, audit), routerConfirmPlan())
    // The undo could have run between the look and the keep: the rule must still be there now.
    if (!await this.routerHas(link, { rule: true })) throw await tooLate()
    state.router = { ...state.router, confirmed: true, confirmBy: null }; await d.store.write(state)
    return { message: 'Kept. The router keeps dropping CrowdSec\'s attackers, and HyperProx keeps its list up to date.' }
  }

  /** Whether the router still has HyperProx's drop rule (and, when asked, its two-minute undo timer). */
  private async routerHas(link: RouterLink, what: { rule?: boolean; undo?: boolean }): Promise<boolean> {
    const rows = async (p: string) => { const v = await link.client.get(p, 15_000); return Array.isArray(v) ? v : [] }
    if (what.rule && !(await rows('/rest/ip/firewall/raw')).some((r: any) => r?.comment === ROUTER_COMMENT)) return false
    if (what.undo && !(await rows('/rest/system/scheduler')).some((r: any) => r?.name === REVERT_SCHEDULER)) return false
    return true
  }

  /**
   * One sync of the router's crowdsec-block list. Runs on a timer while router blocking is on (and kept, or still
   * inside its two minutes). Adds new bans with their time left, removes HyperProx's entries whose ban is gone.
   */
  async syncRouter(link?: RouterLink | null, given?: NetworkState): Promise<{ added: number; removed: number } | null> {
    const d = this.d
    const state = given ?? await d.store.read()
    const r = link ?? await d.router()
    if (!r) return null
    try {
      const c = await d.lapi(); if (!c) throw new Error('CrowdSec is not connected.')
      const bans = await activeBans(c)
      const rows = await r.client.get(`/rest/ip/firewall/address-list?list=${BLOCK_LIST}`, 30_000)
      const existing: RouterListEntry[] = (Array.isArray(rows) ? rows : []).map((x: any) => ({ id: String(x['.id'] ?? ''), address: String(x.address ?? ''), list: String(x.list ?? ''), comment: x.comment, dynamic: x.dynamic === 'true' || x.dynamic === true }))
      const plan = routerSyncPlan(bans, existing, state.allow)
      for (const e of plan.remove) if (/^\*[0-9A-F]{1,8}$/i.test(e.id)) await r.client.delete(`/rest/ip/firewall/address-list/${e.id}`, 15_000).catch(() => null)
      for (const a of plan.add) await r.client.put('/rest/ip/firewall/address-list', { list: BLOCK_LIST, address: a.address, timeout: a.timeout, comment: ROUTER_COMMENT }, 15_000)
      if (plan.add.length || plan.remove.length) await d.audit('crowdsec.network.router.sync', { by: 'system', added: plan.add.length, removed: plan.remove.length, capped: plan.capped })
      state.router = { ...(state.router ?? { enabled: false, changeId: null, confirmBy: null, confirmed: false, wan: r.wan }), lastSync: new Date(d.now()).toISOString(), lastError: null, entries: existing.length - plan.remove.length + plan.add.length }
      if (!given) await d.store.write(state)
      return { added: plan.add.length, removed: plan.remove.length }
    } catch (e) {
      state.router = { ...(state.router ?? { enabled: false, changeId: null, confirmBy: null, confirmed: false, wan: r.wan, entries: 0 }), lastSync: new Date(d.now()).toISOString(), lastError: e instanceof Error ? clean(e.message) : 'failed' }
      if (!given) await d.store.write(state)
      if (given) throw e
      return null
    }
  }

  /** Called by the timer: an unkept change past its two minutes is marked off (the router has undone it). Skipped while anything else holds the lock. */
  async tick(): Promise<void> {
    if (this.installing || this.held) return
    return this.exclusive(() => this.tickNow())
  }

  private async tickNow(): Promise<void> {
    const state = await this.d.store.read()
    if (!state.router?.enabled) return
    if (!state.router.confirmed && state.router.confirmBy && Date.parse(state.router.confirmBy) < this.d.now()) {
      // the router's own scheduler took the rule and HyperProx's entries out; follow it
      state.router = { ...state.router, enabled: false, changeId: null, confirmBy: null, entries: 0 }
      await this.d.store.write(state)
      await this.d.audit('crowdsec.network.router.reverted', { by: 'system' }).catch(() => {})
      return
    }
    // A kept rule someone took off the router by hand: say so, and stop filling a list nothing reads.
    const link = await this.d.router().catch(() => null)
    if (link && state.router.confirmed && !await this.routerHas(link, { rule: true }).catch(() => true)) {
      state.router = { ...state.router, enabled: false, changeId: null, lastError: 'The drop rule is no longer on the router, so router blocking is off. Turn it on again to put it back.' }
      await this.d.store.write(state)
      await this.d.audit('crowdsec.network.router.gone', { by: 'system' }).catch(() => {})
      return
    }
    await this.syncRouter(link)
  }

  // ── off ───────────────────────────────────────────────────────────────────

  async turnOff(by: string): Promise<{ message: string; removed: string[]; problems: string[] }> {
    this.refuseWhileInstalling()
    return this.exclusive(() => this.turnOffNow(by))
  }

  private async turnOffNow(by: string): Promise<{ message: string; removed: string[]; problems: string[] }> {
    const d = this.d
    const state = await d.store.read()
    if (!state.central && !state.proxy && !state.router) throw new NetworkRefusal('not_installed', 'Network protection is not on.')
    await d.audit('crowdsec.network.off', { by, proxy: state.proxy ? `${state.proxy.node}:${state.proxy.vmid}` : null, router: !!state.router?.enabled })
    const removed: string[] = [], problems: string[] = []
    if (state.router) {
      const link = await d.router().catch(() => null)
      if (!link) problems.push('The MikroTik plug-in is not connected, so the router rule and list could not be removed.')
      else {
        try {
          const rows = await link.client.get(`/rest/ip/firewall/address-list?list=${BLOCK_LIST}`, 30_000)
          for (const x of Array.isArray(rows) ? rows : []) if (x?.comment === ROUTER_COMMENT && /^\*[0-9A-F]{1,8}$/i.test(String(x['.id']))) await link.client.delete(`/rest/ip/firewall/address-list/${x['.id']}`, 15_000).catch(() => null)
          removed.push('the router\'s crowdsec-block list entries')
          if (state.router.enabled) {
            const audit = (a: string, x: Record<string, unknown>) => d.audit(a, { by, ...x })
            await d.applyChange(await link.engine(by, audit), routerOffPlan(state.router.wan))
            removed.push('the router\'s drop rule')
          }
          state.router = null
        } catch (e) { problems.push(`The router: ${e instanceof Error ? clean(e.message) : 'failed'}`) }
      }
    }
    if (state.proxy) {
      try {
        const pl = parseLook((await d.run(state.proxy, lookScript(), 64 * 1024)).output)
        const gone = parseRemoved((await d.run(state.proxy, proxyRemoveScript({ pm: this.pm(pl.pm, pl.os), stopAgent: true }), 64 * 1024, 5 * 60_000)).output)
        if (!gone) problems.push('The proxy\'s firewall table is still there.')
        else { removed.push('the proxy\'s firewall bouncer and its 80/443 rules', 'the proxy\'s CrowdSec agent (stopped)'); state.proxy = null }
      } catch (e) { problems.push(`The proxy: ${e instanceof Error ? clean(e.message) : 'failed'}`) }
    }
    if (state.central && !state.proxy) await d.run(state.central, centralForgetScript({ machines: [PROXY_MACHINE], bouncers: [PROXY_BOUNCER] }), 16 * 1024).catch(() => null)
    state.updatedAt = new Date(d.now()).toISOString()
    await d.store.write(state)
    await d.audit('crowdsec.network.off.done', { by, removed, problems })
    return { removed, problems, message: problems.length ? 'Network protection is partly off. See what is left below.' : 'Network protection is off. The central CrowdSec container and the websites\' own protection stay; remove the container in Proxmox if you no longer want it.' }
  }

  // ── status ────────────────────────────────────────────────────────────────

  async status(): Promise<NetworkStatus> {
    const d = this.d
    const state = await d.store.read()
    const link = await d.router().catch(() => null)
    let blocked: NetworkStatus['blocked'] = null
    if (state.central) {
      try { const c = await d.lapi(); if (c) { const b = await activeBans(c); blocked = { total: b.length, top: b.sort((x, y) => y.remainingSec - x.remainingSec).slice(0, 20).map(x => ({ ip: x.ip, remainingSec: x.remainingSec })) } } } catch { blocked = null }
    }
    return {
      installed: !!state.central,
      central: state.central ? { node: state.central.node, vmid: state.central.vmid, ip: state.central.ip, address: state.central.address ?? state.central.ip, created: state.central.created } : null,
      websites: state.websites.map(w => ({ name: w.name, node: w.node, vmid: w.vmid, machine: w.machine })),
      proxy: state.proxy ? { name: state.proxy.name, node: state.proxy.node, vmid: state.proxy.vmid, ip: state.proxy.ip, logs: state.proxy.logs, protected: state.proxy.bouncer, selfTest: state.proxy.selfTest } : null,
      router: { available: !!link, enabled: !!state.router?.enabled, confirmed: !!state.router?.confirmed, confirmBy: state.router?.confirmBy ?? null, entries: state.router?.entries ?? 0, lastSync: state.router?.lastSync ?? null, lastError: state.router?.lastError ?? null },
      allow: state.allow,
      blocked,
      job: this.runningJob(),
      updatedAt: state.updatedAt,
    }
  }
}

export interface NetworkStatus {
  installed: boolean
  central: { node: string; vmid: number; ip: string; address: string; created: boolean } | null
  websites: Array<{ name: string; node: string; vmid: number; machine: string }>
  proxy: { name: string; node: string; vmid: number; ip: string; logs: 'npm' | 'nginx'; protected: boolean; selfTest: { at: string; ok: boolean; checks: Check[] } | null } | null
  router: { available: boolean; enabled: boolean; confirmed: boolean; confirmBy: string | null; entries: number; lastSync: string | null; lastError: string | null }
  allow: AllowEntry[]
  blocked: { total: number; top: Array<{ ip: string; remainingSec: number }> } | null
  /** The id of the install running now (GET /network/jobs/:id), or null. */
  job: string | null
  updatedAt: string | null
}
