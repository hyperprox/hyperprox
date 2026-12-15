// =============================================================================
//  HyperProx — CrowdSec plug-in routes (/api/plugins/crowdsec)
//
//  Roles (lib/roles.ts): reading the page (attackers' addresses, what they tried) is operator. Every change is an
//  admin's act: confirmed on the page (the gate enforces it), audited before it runs, and refused to API tokens. The
//  machine login is read inside lib/crowdsec/client.ts from the vault and is in no answer.
//
//    GET  /overview          the live attack feed, active blocks with their countdown, the community blocklist size,
//                            top countries and attack types
//    POST /actions           block an address for a set time, lift a block, allow-list an address
//    GET  /install/options   the websites HyperProx knows (Sites) that CrowdSec could protect
//    POST /install/preview   read-only look inside one website container, and the plan
//    POST /install/apply     do that plan (needs a preview; optional, never done by itself)
// =============================================================================

import type { FastifyPluginAsync } from 'fastify'
import { randomBytes } from 'node:crypto'
import { auditOrThrow } from '../lib/audit'
import { hasRole } from '../lib/roles'
import { sendFailure, sendRefusal } from '../lib/failure'
import { findPlugin } from '../plugins'
import { saveSettings } from '../lib/plugin-host'
import { listSites, type SiteRecord } from '../lib/sites'
import { realCollectorDeps, type CollectorDeps } from '../lib/site-metrics/collector'
import { localAddresses } from '../lib/site-metrics/own-addresses'
import { realConnection, makeClient, type Connection } from '../lib/crowdsec/client'
import { CrowdsecRefusal, readOverview, runAction, isLocalAddress } from '../lib/crowdsec/service'
import { allowlistScript, inspectScript, installScript, LAPI_PORT, parseAllowlist, parseInspect, parseInstall, planInstall, type InstallPlan } from '../lib/crowdsec/install'

export interface CrowdsecRouteDeps {
  connection?: () => Promise<Connection | null>
  audit?: (action: string, details: Record<string, unknown>) => Promise<void>
  sites?: () => Promise<SiteRecord[]>
  run?: CollectorDeps['run']
  /** The address HyperProx's own requests come from on the home network. */
  ownAddress?: () => string | null
  saveSettings?: (values: Record<string, string>) => Promise<void>
  now?: () => number
}

const PLAN_TTL_MS = 10 * 60_000
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/

export function buildCrowdsecRoutes(deps: CrowdsecRouteDeps = {}): FastifyPluginAsync {
  const connection = deps.connection ?? realConnection
  const audit = deps.audit ?? ((a: string, d: Record<string, unknown>) => auditOrThrow(a, 'plugin:crowdsec', d))
  const sites = deps.sites ?? listSites
  const run = deps.run ?? realCollectorDeps().run
  const now = deps.now ?? Date.now
  const ownAddress = deps.ownAddress ?? (() => localAddresses().find(a => IPV4.test(a) && isLocalAddress(a) && !a.startsWith('127.') && !a.startsWith('100.')) ?? null)
  const save = deps.saveSettings ?? (async (v: Record<string, string>) => {
    const p = findPlugin('crowdsec')
    if (!p) throw new Error('The CrowdSec plug-in is not present.')
    await saveSettings(p.manifest, v)
  })
  const plans = new Map<string, { siteId: string; plan: InstallPlan; expires: number }>()
  const fail = (reply: any, e: unknown) => {
    if (e instanceof CrowdsecRefusal) return sendRefusal(reply, e.status, e.code, e.message)
    if ((e as any)?.name === 'VaultLockedError') throw e
    return sendFailure(reply.request, reply, e, 'CrowdSec did not answer. The details are in the log.', { status: 502 })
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
      try { return { success: true, data: await readOverview(c.client, { allowlist: !!c.guest, now }) } } catch (e) { return fail(reply, e) }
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
        return { success: true, data: { sites: all.filter(s => Number.isSafeInteger(Number(s.vmid))).map(s => ({ id: s.id, name: s.name, vmid: s.vmid, node: s.node, url: s.url ?? null })), connected: !!(await connection()) } }
      } catch (e) { return fail(reply, e) }
    })

    fastify.post<{ Body: { site?: unknown; proxyAddress?: unknown } }>('/install/preview', async (req, reply) => {
      if (!who(req, reply, 'admin')) return
      const b = req.body ?? {}
      const site = (await sites()).find(s => s.id === b.site)
      if (!site) return sendRefusal(reply, 404, 'no_such_site', 'Pick one of your websites.')
      const proxy = typeof b.proxyAddress === 'string' && b.proxyAddress.trim() ? b.proxyAddress.trim() : null
      if (proxy && !IPV4.test(proxy)) return sendRefusal(reply, 400, 'bad_request', 'The proxy address must be an IPv4 address such as 192.168.1.10.')
      try {
        const r = await run(site, inspectScript(), 64 * 1024)
        const plan = planInstall(parseInspect(r.output), { proxyAddress: proxy, hyperproxAddress: ownAddress() })
        const id = randomBytes(12).toString('hex')
        if (!plan.refusal) plans.set(id, { siteId: site.id, plan, expires: now() + PLAN_TTL_MS })
        return { success: true, data: { planId: plan.refusal ? null : id, refusal: plan.refusal ?? null, steps: plan.steps, site: { id: site.id, name: site.name, vmid: site.vmid, node: site.node } } }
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
      try {
        await audit('crowdsec.install', { by: s.email, site: site.id, vmid: site.vmid, node: site.node })
        const r = await run(site, installScript({ addRealIp: p.plan.addRealIp, hyperproxAddress: p.plan.hyperproxAddress }), 256 * 1024, 15 * 60_000)
        const res = parseInstall(r.output, r.code)
        if (!res.ok) return reply.status(502).send({ success: false, error: res.message, data: { ...res, login: null, password: null } })
        const url = `http://${p.plan.guestIp}:${LAPI_PORT}`
        // Proof first, with the login that is about to be kept: a login that does not work is never saved.
        await makeClient(url, res.login!, res.password!).get('/v1/alerts?limit=1', 20_000)
        await save({ url, machine: res.login!, password: res.password!, guest: `${site.node}:${site.vmid}` })
        await audit('crowdsec.install.done', { by: s.email, site: site.id, backup: res.backup })
        return { success: true, data: { ok: true, step: res.step, backup: res.backup, message: `${res.message} The plug-in is connected, with its login in the vault.` } }
      } catch (e) { return fail(reply, e) }
    })
  }
}

export const crowdsecRoutes: FastifyPluginAsync = buildCrowdsecRoutes()
