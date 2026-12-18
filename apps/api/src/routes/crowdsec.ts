// =============================================================================
//  HyperProx — CrowdSec plug-in routes (/api/plugins/crowdsec)
//
//  Roles (lib/roles.ts): reading the page (attackers' addresses, what they tried) is operator. Every change is an
//  admin's act: confirmed on the page (the gate enforces it), audited before it runs, and refused to API tokens. The
//  machine login is read inside lib/crowdsec/client.ts from the vault and is in no answer.
//
//    GET  /overview          the live attack feed, active blocks with their countdown, the community blocklist size,
//                            top countries and attack types
//    POST /sites             name a site (a machine that reports here) and say what blocks for it; admin, confirmed, audited
//    POST /actions           block an address for a set time, lift a block, allow-list an address
//    GET  /install/options   the websites HyperProx knows (Sites) that CrowdSec could protect
//    POST /install/proxy     the proxy in front of one website, found by HyperProx (its proxy list, then the website's
//                            nginx access log), so the page can fill the field in; read-only, null when not found
//    POST /install/preview   read-only look inside one website container, and the plan (it also says when only HyperProx's
//                            login needs making again: a "Reconnect"). Takes the address the container sees HyperProx at,
//                            and the proxy's address; without one, the proxy is found as /install/proxy does.
//    POST /install/apply     do that plan (needs a preview; optional, never done by itself)
//
//  "Protect your network" (lib/crowdsec/network*.ts):
//    GET  /network/status       operator: where CrowdSec runs, what is protected (websites, proxy, router), what is blocked,
//                               and the id of an install still running (the page picks it up again after a reload)
//    GET  /network/options      admin: the plan and the allow-list for the caller's own address, read-only
//    POST /network/preview      admin: the same with ticked extra hosts and a placement for a new central container
//    POST /network/install      admin, confirmed: start it (a job); safe to run again
//    GET  /network/jobs/:id     admin: the job's steps
//    POST /network/router       admin, confirmed: "Block at the router too" (self-reverts in 2 minutes)
//    POST /network/router/keep  admin, confirmed: keep the router change
//    POST /network/off          admin, confirmed: "Turn off network protection"
// =============================================================================

import type { FastifyPluginAsync } from 'fastify'
import { randomBytes } from 'node:crypto'
import { auditOrThrow } from '../lib/audit'
import { hasRole } from '../lib/roles'
import { sendFailure, sendRefusal } from '../lib/failure'
import { findPlugin } from '../plugins'
import { getSettings, saveSettings } from '../lib/plugin-host'
import { listSites, type SiteRecord } from '../lib/sites'
import { realCollectorDeps, type CollectorDeps } from '../lib/site-metrics/collector'
import { localAddresses } from '../lib/site-metrics/own-addresses'
import { realConnection, makeClient, type Connection } from '../lib/crowdsec/client'
import { CrowdsecRefusal, LOCAL_ID, MACHINE_ID, parseSiteLabels, parseHosts, readOverview, runAction, isLocalAddress, serializeSiteLabels } from '../lib/crowdsec/service'
import { allowlistScript, cleanupScript, isTailscaleAddress, parseCleanup, inspectScript, installScript, LAPI_PORT, parseAllowlist, parseInspect, parseInstall, planInstall, proxyFromPeers, reconnectScript, type InstallPlan, type ProxyHint } from '../lib/crowdsec/install'
import { proxyAddressOf, proxyFromList, type ProxyListEntry } from '../lib/crowdsec/proxy-detect'
import { proxyService } from '../lib/proxy'
import { setCredential } from '../lib/credentials'
import { PLUGIN_CATEGORY } from '../lib/plugin-host'
import { NetworkRefusal, NetworkService, type CentralPlacement } from '../lib/crowdsec/network-service'
import { orderAddresses } from '../lib/crowdsec/network'
import { TRUSTED_PROXIES } from '../lib/server-options'

export interface CrowdsecRouteDeps {
  connection?: () => Promise<Connection | null>
  audit?: (action: string, details: Record<string, unknown>) => Promise<void>
  sites?: () => Promise<SiteRecord[]>
  run?: CollectorDeps['run']
  /** The address HyperProx's own requests come from on the home network. */
  ownAddress?: () => string | null
  /** HyperProx's own Tailscale address, when it has one (the website's Local API rule lets it in too). */
  ownTailscale?: () => string | null
  saveSettings?: (values: Record<string, string>) => Promise<void>
  /** Signs in with a new login to prove it works (tests stand in). */
  prove?: (url: string, login: string, password: string) => Promise<void>
  /** The plug-in's saved settings (tests stand in). */
  settings?: () => Promise<Record<string, string>>
  /** HyperProx's proxy list: every Nginx Proxy Manager host, with that NPM's LAN address (tests stand in). */
  proxyList?: () => Promise<ProxyListEntry[]>
  now?: () => number
  /** Whether a Local API's /health answers HyperProx itself (tests stand in). */
  probe?: (url: string) => Promise<boolean>
  /** "Protect your network" (tests stand in). */
  network?: NetworkService
}

/** Settings HyperProx fills in itself and the setup dialog never shows (no raw JSON, no node:id). */
const HIDDEN = ['sites', 'guest'] as const

const PLAN_TTL_MS = 10 * 60_000
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/

export function buildCrowdsecRoutes(deps: CrowdsecRouteDeps = {}): FastifyPluginAsync {
  const connection = deps.connection ?? realConnection
  const audit = deps.audit ?? ((a: string, d: Record<string, unknown>) => auditOrThrow(a, 'plugin:crowdsec', d))
  const sites = deps.sites ?? listSites
  const run = deps.run ?? realCollectorDeps().run
  const now = deps.now ?? Date.now
  const settings = deps.settings ?? (() => getSettings('crowdsec'))
  const ownAddress = deps.ownAddress ?? (() => localAddresses().find(a => IPV4.test(a) && isLocalAddress(a) && !a.startsWith('127.') && !a.startsWith('100.')) ?? null)
  const ownTailscale = deps.ownTailscale ?? (() => localAddresses().find(a => isTailscaleAddress(a)) ?? null)
  const save = deps.saveSettings ?? (async (v: Record<string, string>) => {
    const p = findPlugin('crowdsec')
    if (!p) throw new Error('The CrowdSec plug-in is not present.')
    const shown = Object.fromEntries(Object.entries(v).filter(([k]) => !(HIDDEN as readonly string[]).includes(k)))
    if (Object.keys(shown).length) await saveSettings(p.manifest, shown)
    for (const k of HIDDEN) if (v[k] !== undefined) await setCredential(PLUGIN_CATEGORY, 'crowdsec', k, v[k])
  })
  const prove = deps.prove ?? (async (url: string, login: string, password: string) => { await makeClient(url, login, password).get('/v1/alerts?limit=1', 20_000) })
  const proxyList = deps.proxyList ?? productionProxyList
  const probe = deps.probe ?? ((url: string) => fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(4000) }).then(r => r.ok).catch(() => false))
  // The proxy list is a hint: a proxy that is down, locked or slow means "not found there", never a failed page.
  const fromList = async (site: SiteRecord, guestIp: string | null): Promise<ProxyHint | null> => {
    try { return proxyFromList({ ...site, ip: guestIp ?? site.ip ?? null }, await proxyList()) } catch { return null }
  }
  const plans = new Map<string, { siteId: string; plan: InstallPlan; expires: number }>()
  let network = deps.network ?? null
  const net = (): NetworkService => {
    if (!network) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      network = new NetworkService((require('../lib/crowdsec/network-deps') as typeof import('../lib/crowdsec/network-deps')).realNetworkDeps())
    }
    return network
  }
  const fail = (reply: any, e: unknown) => {
    if (e instanceof CrowdsecRefusal) return sendRefusal(reply, e.status, e.code, e.message)
    if ((e as any)?.name === 'VaultLockedError') throw e
    const why = e instanceof Error ? e.message.replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 240) : ''
    return sendFailure(reply.request, reply, e, why ? `CrowdSec did not answer: ${why} The details are in the log.` : 'CrowdSec did not answer, and gave no reason. The details are in the log.', { status: 502 })
  }
  return async (fastify) => {
    const who = (req: any, reply: any, role: 'operator' | 'admin') => {
      if (req.apiToken) { sendRefusal(reply, 403, 'token_forbidden', 'API tokens cannot use this route.'); return null }
      const s = req.session
      if (!s || !hasRole(s.role, role)) { sendRefusal(reply, 403, 'forbidden', `This needs the ${role} role.`); return null }
      return s as { role: string; email: string }
    }
    const connect = async (reply: any) => {
      const c = await connection()
      if (!c) sendRefusal(reply, 409, 'not_connected', 'CrowdSec is not connected yet. Protect a website from this page, or add its address and the HyperProx login in the plug-in\'s settings.')
      return c
    }

    fastify.get('/overview', async (req, reply) => {
      if (!who(req, reply, 'operator')) return
      const c = await connect(reply); if (!c) return
      try { return { success: true, data: await readOverview(c.client, { allowlist: !!c.guest, now, localGuest: c.guest ? `${c.guest.node}:${c.guest.vmid}` : null, sites: c.sites }) } } catch (e) { return fail(reply, e) }
    })

    fastify.post<{ Body: { machine?: unknown; name?: unknown; guest?: unknown; method?: unknown; hosts?: unknown } }>('/sites', async (req, reply) => {
      const s = who(req, reply, 'admin'); if (!s) return
      const b = req.body ?? {}
      const text = (v: unknown, max: number) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : ''
      const machine = typeof b.machine === 'string' ? b.machine.trim() : ''
      const name = text(b.name, 200), guest = text(b.guest, 200), method = text(b.method, 200)
      if (!MACHINE_ID.test(machine) || machine === LOCAL_ID) return sendRefusal(reply, 400, 'bad_request', 'That is not a CrowdSec machine this page can name.')
      if (!name || name.length > 60) return sendRefusal(reply, 400, 'bad_request', 'Give the site a name of up to 60 characters.')
      if (guest.length > 60 || method.length > 80) return sendRefusal(reply, 400, 'bad_request', 'The container is up to 60 characters and "protected by" up to 80.')
      if (guest && !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(guest)) return sendRefusal(reply, 400, 'bad_request', 'Write the container as node:id, such as node1:101.')
      try {
        const labels = parseSiteLabels((await settings()).sites)
        if (!labels.has(machine) && labels.size >= 100) return sendRefusal(reply, 409, 'too_many', 'That is more site names than this page keeps.')
        // hosts left out keeps what was saved; given (even empty) replaces it
        const hosts = b.hosts === undefined ? labels.get(machine)?.hosts ?? [] : parseHosts(b.hosts)
        labels.set(machine, { name, guest, method, hosts })
        await audit('crowdsec.site.name', { by: s.email, machine, name, guest, method, hosts })
        const value = serializeSiteLabels(labels)
        await save({ sites: value })
        if (parseSiteLabels((await settings()).sites).get(machine)?.name !== name) throw new CrowdsecRefusal('not_applied', 'The name was not kept.', 502)
        return { success: true, data: { message: `${name} is saved.` } }
      } catch (e) { return fail(reply, e) }
    })

    fastify.post('/actions', async (req, reply) => {
      const s = who(req, reply, 'admin'); if (!s) return
      const c = await connect(reply); if (!c) return
      const g = c.guest
      const allowlist = g ? async (ip: string) => parseAllowlist((await run({ node: g.node, vmid: g.vmid } as SiteRecord, allowlistScript(ip), 64 * 1024)).output) : null
      try { return { success: true, data: await runAction(req.body, s.email, { client: c.client, audit, allowlist }) } } catch (e) { return fail(reply, e) }
    })

    fastify.get('/install/options', async (req, reply) => {
      if (!who(req, reply, 'admin')) return
      try {
        const all = await sites()
        return { success: true, data: { sites: all.filter(s => Number.isSafeInteger(Number(s.vmid))).map(s => ({ id: s.id, name: s.name, vmid: s.vmid, node: s.node, url: s.url ?? null })), connected: !!(await connection()), hyperproxAddress: ownAddress() } }
      } catch (e) { return fail(reply, e) }
    })

    // Fills the page's proxy field in. Never an error for "not found": the page then asks, quietly.
    fastify.post<{ Body: { site?: unknown } }>('/install/proxy', async (req, reply) => {
      if (!who(req, reply, 'admin')) return
      const site = (await sites()).find(s => s.id === req.body?.site)
      if (!site) return sendRefusal(reply, 404, 'no_such_site', 'Pick one of your websites.')
      const none = (needed: boolean) => ({ success: true, data: { address: null, source: null, detail: null, needed } })
      const listed = await fromList(site, null)
      if (listed) return { success: true, data: { ...listed, needed: true } }
      try {
        const r = await run(site, inspectScript(), 64 * 1024)
        const seen = parseInspect(r.output, r.code ?? 0)
        if (seen.realIpHeader && seen.realIpFrom.length > 0) return none(false)
        const fromIp = await fromList(site, seen.ip)
        const hint = fromIp ?? proxyFromPeers(seen)
        return hint ? { success: true, data: { ...hint, needed: true } } : none(true)
      } catch (e) {
        req.log.info({ err: e, site: site.id }, '[crowdsec] proxy detection could not look inside the container')
        return none(true)
      }
    })

    fastify.post<{ Body: { site?: unknown; proxyAddress?: unknown; hyperproxAddress?: unknown } }>('/install/preview', async (req, reply) => {
      if (!who(req, reply, 'admin')) return
      const b = req.body ?? {}
      const site = (await sites()).find(s => s.id === b.site)
      if (!site) return sendRefusal(reply, 404, 'no_such_site', 'Pick one of your websites.')
      const proxy = typeof b.proxyAddress === 'string' && b.proxyAddress.trim() ? b.proxyAddress.trim() : null
      if (proxy && !IPV4.test(proxy)) return sendRefusal(reply, 400, 'bad_request', 'The proxy address must be an IPv4 address such as 192.168.1.10.')
      const mine = typeof b.hyperproxAddress === 'string' && b.hyperproxAddress.trim() ? b.hyperproxAddress.trim() : null
      if (mine && !IPV4.test(mine)) return sendRefusal(reply, 400, 'bad_request', 'HyperProx\'s address must be an IPv4 address such as 192.168.1.20.')
      try {
        const r = await run(site, inspectScript(), 64 * 1024)
        if (r.code === -2) return sendRefusal(reply, 502, 'inspect_too_long', 'The container printed far more than expected while HyperProx looked inside it, so the look was stopped.')
        let seen: ReturnType<typeof parseInspect>
        try { seen = parseInspect(r.output, r.code ?? 0) } catch (e) {
          return sendRefusal(reply, 502, 'inspect_failed', `${(e as Error).message}${r.code ? ` (the shell exited with code ${r.code})` : ''}`)
        }
        const trusted = seen.realIpHeader && seen.realIpFrom.length > 0
        const detected = proxy || trusted ? null : await fromList(site, seen.ip)
        const plan = planInstall(seen, { proxyAddress: proxy, hyperproxAddress: mine ?? ownAddress(), tailscaleAddress: ownTailscale(), detectedProxy: detected })
        const id = randomBytes(12).toString('hex')
        if (!plan.refusal) plans.set(id, { siteId: site.id, plan, expires: now() + PLAN_TTL_MS })
        return { success: true, data: { planId: plan.refusal ? null : id, refusal: plan.refusal ?? null, needsProxy: !!plan.needsProxy, reconnect: plan.reconnect, hyperproxAddress: plan.hyperproxAddress || null, tailscaleAddress: plan.tailscaleAddress ?? null, proxyAddress: plan.addRealIp, proxySource: plan.proxySource ?? null, steps: plan.steps, site: { id: site.id, name: site.name, vmid: site.vmid, node: site.node } } }
      } catch (e) { return fail(reply, e) }
    })

    fastify.post<{ Body: { planId?: unknown } }>('/install/apply', async (req, reply) => {
      const s = who(req, reply, 'admin'); if (!s) return
      const key = String(req.body?.planId ?? '')
      const p = plans.get(key)
      if (!p || p.expires < now()) return sendRefusal(reply, 409, 'plan_expired', 'That preview has expired. Preview again.')
      plans.delete(key)
      const site = (await sites()).find(x => x.id === p.siteId)
      if (!site || !p.plan.guestIp) return sendRefusal(reply, 404, 'no_such_site', 'That website is no longer there.')
      const mine = !p.plan.reconnect
      try {
        await audit(mine ? 'crowdsec.install' : 'crowdsec.reconnect', { by: s.email, site: site.id, vmid: site.vmid, node: site.node })
        const r = await run(site, mine ? installScript({ addRealIp: p.plan.addRealIp, hyperproxAddress: p.plan.hyperproxAddress, tailscaleAddress: p.plan.tailscaleAddress }) : reconnectScript({ hyperproxAddress: p.plan.hyperproxAddress, tailscaleAddress: p.plan.tailscaleAddress }), 256 * 1024, 15 * 60_000)
        const res = parseInstall(r.output, r.code)
        if (!res.ok) return reply.status(502).send({ success: false, error: res.message, data: { ...res, login: null, password: null } })
        // The container's addresses in turn (LAN, then Tailscale, then others): the first whose Local API answers HyperProx is saved.
        const candidates = orderAddresses([...(p.plan.addresses ?? []), p.plan.guestIp])
        let reach: string | null = null
        for (const a of candidates) if (await probe(`http://${a}:${LAPI_PORT}/health`).catch(() => false)) { reach = a; break }
        if (!reach) return reply.status(502).send({ success: false, code: 'unreachable', error: `CrowdSec is installed, but HyperProx could not reach its Local API on any of the container's addresses (${candidates.join(', ')}), port ${LAPI_PORT}. Nothing was stored. Check that HyperProx can reach that network, then press "Reconnect".` })
        const url = `http://${reach}:${LAPI_PORT}`
        // The login file stays in the container until the login is proved AND kept: a failure here loses nothing, and
        // "Reconnect" (preview, then apply again) makes a fresh login.
        try { await prove(url, res.login!, res.password!) }
        catch (e) {
          req.log.error({ err: e }, '[crowdsec] proof call failed')
          return reply.status(502).send({ success: false, error: `CrowdSec is installed, but HyperProx could not sign in to it at ${reach}:${LAPI_PORT}${mine ? ` (its firewall rule lets in only ${p.plan.hyperproxAddress}${p.plan.tailscaleAddress ? ` and ${p.plan.tailscaleAddress}` : ''}; if the container sees HyperProx at another address, preview again with that address)` : ''}. Nothing was stored. Press "Reconnect" (preview this website again) to make a fresh login.`, code: 'proof_failed' })
        }
        await save({ url, machine: res.login!, password: res.password!, guest: `${site.node}:${site.vmid}` })
        // A leftover password file must be seen, not hidden: log it, audit it and tell the admin.
        const cleaned = await run(site, cleanupScript(), 16 * 1024).then(c => parseCleanup(c.output)).catch(() => false)
        const warning = cleaned ? null : 'The login is stored, but the temporary file it was printed from (/root/.hyperprox-lapi.yaml in the container) could not be removed. Delete it by hand.'
        if (warning) req.log.warn({ site: site.id }, '[crowdsec] the login file could not be removed from the container')
        await audit(mine ? 'crowdsec.install.done' : 'crowdsec.reconnect.done', { by: s.email, site: site.id, backup: res.backup, loginFileLeft: !cleaned })
        return { success: true, data: { ok: true, step: res.step, backup: res.backup, warning, message: `${mine ? res.message : 'HyperProx\'s login was made again.'} The plug-in is connected, with its login in the vault.` } }
      } catch (e) { return fail(reply, e) }
    })

    // ── Protect your network ───────────────────────────────────────────────
    if (!deps.network) {
      // The router list follows CrowdSec's bans while router blocking is on; an unkept change is followed once the router undoes it.
      let timer: NodeJS.Timeout | null = null
      fastify.addHook('onReady', async () => { timer = setInterval(() => { void net().tick().catch(() => {}) }, 60_000); timer.unref() })
      fastify.addHook('onClose', async () => { if (timer) clearInterval(timer) })
    }
    const netFail = (reply: any, e: any) => e instanceof NetworkRefusal || e?.name === 'ChangeRefusal' || e?.name === 'GuardRefusal'
      ? sendRefusal(reply, Number(e.status) || 409, String(e.code ?? 'refused'), e.message) : fail(reply, e)
    // The request as received: the service decides whether the address seen is the admin's or a proxy's (requesterOf).
    const asker = (req: any) => ({ ip: req.ip ?? null, socket: req.socket?.remoteAddress ?? null, forwardedFor: req.headers?.['x-forwarded-for'] ?? null, trusted: TRUSTED_PROXIES })
    const you = (b: any) => typeof b?.you === 'string' ? b.you.slice(0, 64) : undefined
    const placementOf = (b: any): { placement?: CentralPlacement; problem?: string } => {
      const ip = typeof b?.ip === 'string' ? b.ip.trim() : '', gateway = typeof b?.gateway === 'string' ? b.gateway.trim() : ''
      if (!ip && !gateway) return {}
      if (!/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(ip)) return { problem: 'Give the address with its network size, such as 10.20.0.40/24.' }
      if (!IPV4.test(gateway)) return { problem: 'Give the gateway as an IPv4 address, such as 10.20.0.1.' }
      const node = typeof b?.node === 'string' && /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(b.node) ? b.node : undefined
      const bridge = typeof b?.bridge === 'string' && /^[A-Za-z0-9_.-]{1,15}$/.test(b.bridge) ? b.bridge : undefined
      return { placement: { ip, gateway, ...(node ? { node } : {}), ...(bridge ? { bridge } : {}) } }
    }
    const ticked = (b: any) => Array.isArray(b?.allow) ? b.allow.filter((x: unknown) => typeof x === 'string').slice(0, 50) : []

    fastify.get('/network/status', async (req, reply) => {
      if (!who(req, reply, 'operator')) return
      try { return { success: true, data: await net().status() } } catch (e) { return netFail(reply, e) }
    })

    fastify.get('/network/options', async (req, reply) => {
      if (!who(req, reply, 'admin')) return
      try {
        const [p, st] = await Promise.all([net().preview({ asker: asker(req) }), net().status()])
        return { success: true, data: { ...p, installed: st.installed, job: st.job, router: { available: st.router.available, enabled: st.router.enabled } } }
      } catch (e) { return netFail(reply, e) }
    })

    fastify.post('/network/preview', async (req, reply) => {
      if (!who(req, reply, 'admin')) return
      const pl = placementOf(req.body)
      if (pl.problem) return sendRefusal(reply, 400, 'bad_request', pl.problem)
      try { return { success: true, data: await net().preview({ asker: asker(req), you: you(req.body), ticked: ticked(req.body), placement: pl.placement }) } } catch (e) { return netFail(reply, e) }
    })

    fastify.post('/network/install', async (req, reply) => {
      const s = who(req, reply, 'admin'); if (!s) return
      const pl = placementOf(req.body)
      if (pl.problem) return sendRefusal(reply, 400, 'bad_request', pl.problem)
      try {
        const p = await net().preview({ asker: asker(req), you: you(req.body), ticked: ticked(req.body), placement: pl.placement })
        if (p.needsPlacement) return sendRefusal(reply, 400, 'needs_placement', 'Give the new CrowdSec container a fixed address and its gateway.')
        // Behind a proxy, the admin's own address must be confirmed and ticked first, or they could block themselves.
        if (p.confirm?.problem) return sendRefusal(reply, 400, 'confirm_address', p.confirm.problem)
        const job = net().start({ by: s.email, requester: p.requester, ticked: ticked(req.body), placement: pl.placement })
        return { success: true, data: { jobId: job.id, job } }
      } catch (e) { return netFail(reply, e) }
    })

    fastify.get<{ Params: { id: string } }>('/network/jobs/:id', async (req, reply) => {
      if (!who(req, reply, 'admin')) return
      const job = /^[a-f0-9]{16}$/.test(req.params.id) ? net().job(req.params.id) : null
      if (!job) return sendRefusal(reply, 404, 'no_such_job', 'That job is not known (jobs are kept for an hour after they end).')
      return { success: true, data: job }
    })

    fastify.post('/network/router', async (req, reply) => {
      const s = who(req, reply, 'admin'); if (!s) return
      try { return { success: true, data: await net().routerEnable(s.email) } } catch (e) { return netFail(reply, e) }
    })

    fastify.post('/network/router/keep', async (req, reply) => {
      const s = who(req, reply, 'admin'); if (!s) return
      try { return { success: true, data: await net().routerConfirm(s.email) } } catch (e) { return netFail(reply, e) }
    })

    fastify.post('/network/off', async (req, reply) => {
      const s = who(req, reply, 'admin'); if (!s) return
      try { return { success: true, data: await net().turnOff(s.email) } } catch (e) { return netFail(reply, e) }
    })
  }
}

/** Every Nginx Proxy Manager host HyperProx knows, with that NPM's LAN address (from the URL HyperProx reaches it at). */
async function productionProxyList(): Promise<ProxyListEntry[]> {
  const svc = proxyService()
  const npm = (await svc.listInstances()).filter(i => i.kind === 'npm' && i.url)
  if (!npm.length) return []
  const address = new Map(await Promise.all(npm.map(async i => [i.id, await proxyAddressOf(i.url)] as const)))
  const { hosts } = await svc.allHosts()
  return hosts.filter(h => address.has(h.instanceId)).map(h => ({ domains: h.domains, forwardHost: h.forwardHost, proxyAddress: address.get(h.instanceId) ?? null, proxyName: h.instanceName }))
}

export const crowdsecRoutes: FastifyPluginAsync = buildCrowdsecRoutes()
