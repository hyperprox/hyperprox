// =============================================================================
//  HyperProx — website routes
//
//  The address step of the New website wizard (domains, proxies, and what a name
//  would make), and the Sites view: health, pull now, and the one-time
//  WordPress admin sign-in. The install itself is the catalogue wizard's
//  preview and apply. Every route here is admin; the sign-in also needs the
//  master password re-entered (roles.ts needsPassword), and is audited without its token.
//
//  Deleting a site (lib/site-delete.ts): POST /:id/delete/preview lists exactly
//  what would go, with HyperProx's ownership defaults, and changes nothing;
//  POST /:id/delete removes what was ticked from that preview. The preview is
//  single use, the asker's own, for this site only, and lasts ten minutes. The
//  delete is confirmed on the page; API tokens are refused on both.
// =============================================================================

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { ownHeaders } from '../lib/own-user-agent'
import { currentContext } from '../lib/auth'
import { ownerOf } from './ai'
import { itemName } from '../lib/credentials'
import { auditCredentialUse } from '../lib/audit'
import { execInGuest, nodeCredential } from '../lib/node-exec'
import { ProxmoxClient } from '../lib/proxmox-client'
import {
  listSites, getSite, recordSite, checkSiteName, followHostname, planPublish, makeAdminLogin, isWordPressSite, listAdminsScript, parseAdminList, installLoginPluginScript, siteHealth, realPublishDeps,
  type PublishDeps, type SiteRecord,
} from '../lib/sites'
import { hasRole, type Role } from '../lib/roles'
import { homePve } from '../lib/pve-env'
import {
  buildDeletePreview, checkChoice, runDelete, isAdoptedSite, DeletePreviewStore, SiteDeleteRefusal, type SiteDeleteDeps,
} from '../lib/site-delete'
import { getProviderCredentials } from '../lib/credentials'
import { ghostStats, type GhostStatsDeps } from '../lib/ghost/stats'
import { sendFailure } from '../lib/failure'
import { auditBy } from '../lib/http/request-actor'
import { StaticGit, GitSiteRefusal, gitView } from '../lib/static-git'
import { siteLookup, type HealthCheck } from '../lib/guest-dns'
import { effectivePublicUrl, resolvesPrivate } from '../lib/notify/service'
import { savedPublicUrl } from '../lib/notify/public-url'

export interface SiteRouteDeps {
  whoami(): string
  publish: PublishDeps
  /** Run a script inside a site's container, from its node. */
  run(site: SiteRecord, script: string): Promise<{ code: number | null; output: string }>
  probe(url: string): Promise<{ status: number; body: string } | null>
  /** Whether HyperProx's public address is on the local network (GitLab refuses webhooks to one). */
  localPublicUrl(): Promise<boolean>
  /** The outbound name lookup of the health check, made inside the site's container. */
  looksUp(site: SiteRecord): Promise<HealthCheck>
  audit(action: string, resource: string, details?: Record<string, unknown>): Promise<void>
  now(): number
  /** The home cluster's guest IDs, or null when Proxmox cannot be read (a site's container is then "unknown"). */
  guestIds(): Promise<Set<number> | null>
  /** The home cluster's guest names (their hostnames) by ID, or null when Proxmox cannot be read. */
  guestNames(): Promise<Map<number, string> | null>
  /** Deleting a site: everything it reaches. Made on first use. */
  deletion(): SiteDeleteDeps
  /** The Ghost card's reads: the site's vault item and its own address. */
  ghost: GhostStatsDeps
  /** Serving a static site from GitLab. Made on first use. */
  staticGit(): StaticGit
}

async function realGuestNames(): Promise<Map<number, string> | null> {
  let rows: any[] | null
  try { rows = await homePve().fetchStrict<any[]>('/cluster/resources?type=vm') } catch { rows = null }
  return Array.isArray(rows) ? new Map(rows.filter(r => r?.name).map(r => [Number(r.vmid), String(r.name)])) : null
}

async function realGuestIds(): Promise<Set<number> | null> {
  // The home cluster: that is where the catalogue installs sites.
  let rows: any[] | null
  try { rows = await homePve().fetchStrict<any[]>('/cluster/resources?type=vm') } catch { rows = null }
  return Array.isArray(rows) ? new Set(rows.map(r => Number(r?.vmid))) : null
}

let deletionDeps: SiteDeleteDeps | null = null
async function loadDeletion(): Promise<SiteDeleteDeps> {
  // Loaded when first used: the real connections pull in the install wizard and the proxy layer.
  return (deletionDeps ??= (await import('../lib/site-delete-deps')).realSiteDeleteDeps())
}

/**
 * The node a site's container is on right now. The record keeps the node it was built on, and HA can move the container
 * since. Throws a plain message when the container is gone or stopped.
 */
export function liveSiteGuest(resources: any[] | null | undefined, site: Pick<SiteRecord, 'vmid' | 'node'>): { node: string; moved: boolean } {
  if (!Array.isArray(resources)) return { node: site.node, moved: false }
  const r = resources.find((x: any) => x?.type === 'lxc' && Number(x.vmid) === Number(site.vmid) && typeof x.node === 'string' && x.node)
  if (!r) throw new Error(`Container ${site.vmid} was not found on the cluster.`)
  if (r.status && r.status !== 'running') throw new Error(`Container ${site.vmid} is stopped. Start it and try again.`)
  return { node: r.node, moved: r.node !== site.node }
}

export async function realRun(site: SiteRecord, script: string, timeoutMs = 5 * 60_000) {
  const pve = new ProxmoxClient(process.env.PROXMOX_HOST!, Number(process.env.PROXMOX_PORT ?? 8006),
    `${process.env.PROXMOX_USER}!${process.env.PROXMOX_TOKEN_ID}`, process.env.PROXMOX_TOKEN_SECRET!)
  const live = liveSiteGuest(await pve.fetchStrict<any[]>('/cluster/resources?type=vm').catch(() => null), site)
  if (live.moved) {
    const fresh = await getSite(site.id).catch(() => undefined)
    if (fresh) await recordSite({ ...fresh, node: live.node }).catch(() => {})
    site = { ...site, node: live.node }
  }
  const cred = await nodeCredential(site.node).catch(() => null)
  if (!cred) throw new Error(`No node login is stored for ${site.node}.`)
  const row = ((await pve.fetchNode<any[]>('/cluster/status').catch(() => [])) ?? []).find((r: any) => r.type === 'node' && r.name === site.node)
  if (!row?.ip) throw new Error(`Could not find an address for node ${site.node}.`)
  const r = await execInGuest({ host: row.ip, cred, vmid: site.vmid, script, timeoutMs })
  return { code: r.code, output: r.output }
}

/**
 * A health read of one of the site's addresses. A redirect is reported as its status, never followed: a site (or
 * whatever answers on its name) must not be able to point HyperProx's request at another address.
 */
export function siteProbe(url: string): Promise<{ status: number; body: string } | null> {
  return fetch(url, { headers: ownHeaders('site-probe'), signal: AbortSignal.timeout(6000), redirect: 'manual' })
    .then(async r => ({ status: r.status, body: r.status >= 300 && r.status < 400 ? '' : (await r.text().catch(() => '')).slice(0, 200_000) }))
    .catch(() => null)
}

/** A GET with headers for the Ghost card: redirects reported, never followed. */
export function ghostGet(url: string, headers: Record<string, string>): Promise<{ status: number; body: string } | null> {
  return fetch(url, { headers: { ...ownHeaders('site-probe'), ...headers }, signal: AbortSignal.timeout(8000), redirect: 'manual' })
    .then(async r => ({ status: r.status, body: r.status >= 300 && r.status < 400 ? '' : (await r.text().catch(() => '')).slice(0, 200_000) }))
    .catch(() => null)
}

/** Where a site's admin is: WordPress's wp-admin, Ghost's /ghost/. */
export function adminUrlOf(s: Pick<SiteRecord, 'recipeId' | 'url' | 'localUrl'>): string | null {
  const base = (s.url ?? s.localUrl)?.replace(/\/+$/, '')
  if (!base) return null
  if (isWordPressSite(s)) return `${base}/wp-admin/`
  if (s.recipeId === 'ghost' || s.recipeId === 'adopted-ghost') return `${base}/ghost/`
  return null
}

/** What the page shows for a site. Never a secret: the vault item is named, and revealed through the vault. */
async function siteView(s: SiteRecord, localUrl: () => Promise<boolean>, ids: Set<number> | null = null) {
  return {
    adopted: isAdoptedSite(s),
    /** Whether its container is still on the cluster: 'gone' marks the card "Container gone". */
    container: ids === null ? 'unknown' : ids.has(s.vmid) ? 'present' : 'gone',
    id: s.id, recipeId: s.recipeId, name: s.name, vmid: s.vmid, node: s.node, ip: s.ip ?? null,
    domain: s.domain ?? null, url: s.url ?? null, localUrl: s.localUrl ?? null, adminUser: s.adminUser ?? null,
    vaultItem: s.vault ? itemName(s.vault.category, s.vault.provider) : null,
    adminUrl: adminUrlOf(s),
    jobId: s.jobId,
    git: s.git ? await gitView(s.git, localUrl) : null,
    createdAt: s.createdAt,
  }
}

export function buildSiteRoutes(over: Partial<SiteRouteDeps> = {}): FastifyPluginAsync {
  const d: SiteRouteDeps = {
    whoami: () => ownerOf(currentContext()),
    publish: realPublishDeps(),
    run: realRun,
    probe: siteProbe,
    audit: auditCredentialUse,
    now: Date.now,
    guestIds: realGuestIds,
    guestNames: realGuestNames,
    localPublicUrl: async () => { const u = effectivePublicUrl(process.env, savedPublicUrl()); return !!u && resolvesPrivate(u) },
    looksUp: site => siteLookup(site, realRun),
    deletion: () => { throw new Error('not loaded') },
    staticGit: () => { throw new Error('not loaded') },
    ghost: { readSecrets: getProviderCredentials, get: ghostGet, now: Date.now },
    ...over,
  }
  const deletion = async () => (over.deletion ? over.deletion() : loadDeletion())
  let sg: StaticGit | null = null
  const view = (s: SiteRecord, ids: Set<number> | null = null) => siteView(s, () => d.localPublicUrl(), ids)
  const staticGit = async (): Promise<StaticGit> => over.staticGit ? over.staticGit() : (sg ??= new StaticGit((await import('../lib/static-git-deps')).realStaticGitDeps()))
  const previews = new DeletePreviewStore(() => d.now())
  const roleOf = (q: FastifyRequest): Role => (q.session?.role ?? 'viewer') as Role
  /** Deleting is a person's decision: an API token is refused by name, and the role is checked here too. */
  const deleteGuard = (q: FastifyRequest, reply: FastifyReply): boolean => {
    if (q.apiToken) { void reply.status(403).send({ success: false, code: 'token_forbidden', error: 'An API token cannot delete a website.' }); return false }
    if (!q.session || !hasRole(roleOf(q), 'admin')) { void reply.status(403).send({ success: false, code: 'forbidden', error: 'This needs the admin role' }); return false }
    return true
  }
  const refused = (reply: FastifyReply, e: any) => e instanceof SiteDeleteRefusal
    ? reply.status(e.status).send({ success: false, code: e.code, error: e.message })
    : sendFailure(reply.request, reply, e, 'The website could not be changed. The details are in the log.', { status: 502 })

  const gitFail = (reply: FastifyReply, e: any) => e instanceof GitSiteRefusal
    ? reply.status(e.status).send({ success: false, code: e.code, error: e.message })
    : (e?.name === 'VaultLockedError' ? reply.status(503).send({ success: false, code: 'vault_locked', error: 'The vault is locked.' })
      : sendFailure(reply.request, reply, e, 'The site could not be updated from GitLab. The details are in the log.', { status: 502 }))
  const who = (q: FastifyRequest) => auditBy(d.whoami()).by ?? 'unknown'
  /** The git actions are a signed-in admin's; each refusal names the action, not "delete" (the guard above is for deleting). */
  const gitGuard = (q: FastifyRequest, reply: FastifyReply, what: string): boolean => {
    if (q.apiToken) { void reply.status(403).send({ success: false, code: 'token_forbidden', error: `An API token cannot ${what}. An admin has to do it, signed in.` }); return false }
    if (!q.session) { void reply.status(403).send({ success: false, code: 'not_signed_in', error: `Sign in as an admin to ${what}.` }); return false }
    if (!hasRole(roleOf(q), 'admin')) { void reply.status(403).send({ success: false, code: 'forbidden', error: `Only an admin can ${what}. You are signed in as ${roleOf(q) === 'operator' ? 'an operator' : `a ${roleOf(q)}`}.` }); return false }
    return true
  }

  return async (fastify) => {
    // POST /:id/git/hook — GitLab's push webhook. No session: it carries the site's secret, checked in constant time.
    fastify.post<{ Params: { id: string }; Body: any }>('/:id/git/hook', async (q, reply) => {
      try {
        const h = q.headers
        const r = await (await staticGit()).hook(q.params.id, h['x-gitlab-token'], h['x-gitlab-event'], q.body)
        return reply.status(r.status).send(r.body)
      } catch { return reply.status(401).send({ success: false, error: 'Not accepted.' }) }
    })

    // GET /git/projects?q= — GitLab projects the saved token can see, for the wizard's list
    fastify.get<{ Querystring: { q?: string } }>('/git/projects', async (q, reply) => {
      if (!gitGuard(q, reply, 'list GitLab projects')) return
      try { return reply.send({ success: true, data: { projects: await (await staticGit()).projects(String(q.query.q ?? '')) } }) } catch (e) { return gitFail(reply, e) }
    })

    // POST /:id/git/connect | deploy | rollback | recheck | adopt — admin, a person's decision (tokens refused)
    fastify.post<{ Params: { id: string }; Body: any }>('/:id/git/connect', async (q, reply) => {
      if (!gitGuard(q, reply, 'connect a site to GitLab')) return
      try { return reply.send({ success: true, data: await view(await (await staticGit()).connect(q.params.id, q.body ?? {}, who(q))) }) } catch (e) { return gitFail(reply, e) }
    })
    fastify.post<{ Params: { id: string } }>('/:id/git/deploy', async (q, reply) => {
      if (!gitGuard(q, reply, 'deploy a site from GitLab')) return
      try {
        const g = await staticGit(), r = await g.deploy(q.params.id, 'manual', who(q))
        return reply.status(r.ok ? 200 : 502).send({ success: r.ok, data: { commit: r.commit ?? null, unchanged: r.unchanged ?? false }, ...(r.ok ? {} : { error: r.error }) })
      } catch (e) { return gitFail(reply, e) }
    })
    fastify.post<{ Params: { id: string } }>('/:id/git/rollback', async (q, reply) => {
      if (!gitGuard(q, reply, 'roll a site back')) return
      try {
        const r = await (await staticGit()).rollback(q.params.id, who(q))
        return reply.status(r.ok ? 200 : 409).send({ success: r.ok, data: { commit: r.commit ?? null }, ...(r.ok ? {} : { error: r.error }) })
      } catch (e) { return gitFail(reply, e) }
    })
    fastify.get<{ Params: { id: string } }>('/:id/git', async (q, reply) => {
      if (!gitGuard(q, reply, "read a site's GitLab link")) return
      try { reply.header('Cache-Control', 'no-store'); return reply.send({ success: true, data: await view(await (await staticGit()).refresh(q.params.id)) }) } catch (e) { return gitFail(reply, e) }
    })
    fastify.post<{ Params: { id: string } }>('/:id/git/recheck', async (q, reply) => {
      if (!gitGuard(q, reply, "re-check a site's GitLab link")) return
      try { return reply.send({ success: true, data: await view(await (await staticGit()).checkMode(q.params.id, true)) }) } catch (e) { return gitFail(reply, e) }
    })
    // POST /:id/git/unlink — revoke the deploy token and webhook in GitLab, then stop serving from it (refused, still linked, if revoking fails)
    fastify.post<{ Params: { id: string } }>('/:id/git/unlink', async (q, reply) => {
      if (!gitGuard(q, reply, 'disconnect a site from GitLab')) return
      try { return reply.send({ success: true, data: await view(await (await staticGit()).disconnect(q.params.id, who(q))) }) } catch (e) { return gitFail(reply, e) }
    })
    // POST /:id/git/https — pull over https instead of plain http, when GitLab answers there
    fastify.post<{ Params: { id: string } }>('/:id/git/https', async (q, reply) => {
      if (!gitGuard(q, reply, 'switch a site to https')) return
      try { return reply.send({ success: true, data: await view(await (await staticGit()).useHttps(q.params.id, who(q))) }) } catch (e) { return gitFail(reply, e) }
    })
    fastify.post<{ Params: { id: string }; Body: any }>('/:id/git/adopt', async (q, reply) => {
      if (!gitGuard(q, reply, 'move a site into GitLab')) return
      try {
        const r = await (await staticGit()).adopt(q.params.id, q.body ?? {}, who(q))
        return reply.send({ success: true, data: { site: await view(r.site), hash: r.hash, project: r.projectPath } })
      } catch (e) { return gitFail(reply, e) }
    })

    // GET / — the websites HyperProx made or adopted, each with whether its container is still there
    fastify.get('/', async (_q, reply) => {
      const [listed, ids, names] = await Promise.all([listSites(), d.guestIds().catch(() => null), d.guestNames().catch(() => null)])
      // A card named from its container's hostname shows the hostname as it is now. A read never writes.
      const sites = listed.map(s => followHostname(s, names?.get(s.vmid)) ?? s)
      return reply.send({ success: true, data: { sites: await Promise.all(sites.map(s => view(s, ids))) } })
    })

    // POST /:id/rename — name the website by hand (the page confirms first); the card then keeps the name
    fastify.post<{ Params: { id: string }; Body: { name?: unknown } }>('/:id/rename', async (q, reply) => {
      if (q.apiToken) return reply.status(403).send({ success: false, code: 'token_forbidden', error: 'An API token cannot rename a website.' })
      if (!q.session || !hasRole(roleOf(q), 'admin')) return reply.status(403).send({ success: false, code: 'forbidden', error: 'This needs the admin role' })
      const site = await getSite(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      let name: string
      try { name = checkSiteName(q.body?.name) } catch (e: any) { return reply.status(400).send({ success: false, error: e.message }) }
      const from = site.name
      await recordSite({ ...site, name, renamed: true })
      await d.audit('site.rename', `site:${site.id}`, { ...auditBy(d.whoami() || q.session!.email), from, to: name })
      return reply.send({ success: true, data: { id: site.id, name } })
    })

    // GET /:id/wp-admins — the site's WordPress administrators and whether the one-time sign-in plug-in is there. Reads only.
    fastify.get<{ Params: { id: string } }>('/:id/wp-admins', async (q, reply) => {
      const site = await getSite(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      if (!isWordPressSite(site)) return reply.status(400).send({ success: false, error: 'Only a WordPress site has administrators to pick from.' })
      try {
        const r = await d.run(site, listAdminsScript())
        if (r.code !== 0) return reply.status(502).send({ success: false, error: r.code === 3 ? 'No WordPress install was found in that container.' : `Reading the administrators exited ${r.code}.` })
        return reply.send({ success: true, data: { ...parseAdminList(r.output), adminUser: site.adminUser ?? null } })
      } catch (e: any) { return sendFailure(reply.request, reply, e) }
    })

    // POST /:id/wp-admin-user — choose which administrator the card signs in as (one the site really has)
    fastify.post<{ Params: { id: string }; Body: { user?: unknown } }>('/:id/wp-admin-user', async (q, reply) => {
      if (q.apiToken) return reply.status(403).send({ success: false, code: 'token_forbidden', error: 'An API token cannot choose the admin user.' })
      const site = await getSite(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      if (!isWordPressSite(site)) return reply.status(400).send({ success: false, error: 'Only a WordPress site has an admin user.' })
      const user = typeof q.body?.user === 'string' ? q.body.user : ''
      try {
        const r = await d.run(site, listAdminsScript())
        if (r.code !== 0) throw new Error(`Reading the administrators exited ${r.code}.`)
        if (!parseAdminList(r.output).admins.some(a => a.login === user)) return reply.status(400).send({ success: false, error: 'That is not an administrator of this WordPress site.' })
      } catch (e: any) { return sendFailure(reply.request, reply, e) }
      await recordSite({ ...site, adminUser: user })
      await d.audit('site.admin-user', `site:${site.id}`, { ...auditBy(d.whoami() || q.session!.email), from: site.adminUser ?? null, to: user })
      return reply.send({ success: true, data: { id: site.id, adminUser: user } })
    })

    // POST /:id/wp-login-plugin — put the one-time sign-in plug-in on the site (the page confirms first); never replaces one already there
    fastify.post<{ Params: { id: string } }>('/:id/wp-login-plugin', async (q, reply) => {
      if (q.apiToken) return reply.status(403).send({ success: false, code: 'token_forbidden', error: 'An API token cannot install a plug-in.' })
      const site = await getSite(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      if (!isWordPressSite(site)) return reply.status(400).send({ success: false, error: 'Only a WordPress site can have it.' })
      try {
        const r = await d.run(site, installLoginPluginScript())
        if (r.code !== 0) throw new Error(`installing the plug-in exited ${r.code}`)
        await d.audit('site.login-plugin', `site:${site.id}`, { ...auditBy(d.whoami() || q.session!.email), ok: true, result: /present/.test(r.output) ? 'already there' : 'installed' })
        return reply.send({ success: true, data: { installed: !/present/.test(r.output) } })
      } catch (e: any) {
        await d.audit('site.login-plugin', `site:${site.id}`, { ...auditBy(d.whoami() || q.session!.email), ok: false, error: e.message })
        return sendFailure(reply.request, reply, e)
      }
    })

    // POST /:id/delete/preview — exactly what deleting the site would remove. Changes nothing.
    fastify.post<{ Params: { id: string } }>('/:id/delete/preview', async (q, reply) => {
      if (!deleteGuard(q, reply)) return
      const site = await getSite(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      try {
        const built = await buildDeletePreview(site, await deletion())
        reply.header('Cache-Control', 'no-store')
        return reply.send({ success: true, data: previews.put(q.session!.sid, site, built) })
      } catch (e) { return refused(reply, e) }
    })

    // POST /:id/delete — remove what was ticked from that preview (in-page confirmation, roles.ts)
    fastify.post<{ Params: { id: string }; Body: { previewId?: unknown; items?: unknown; confirm?: unknown } }>('/:id/delete', async (q, reply) => {
      if (!deleteGuard(q, reply)) return
      const site = await getSite(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      const by = d.whoami() || q.session!.email
      try {
        const held = previews.take(q.body?.previewId, q.session!.sid, site.id)
        const keys = checkChoice(held.preview, q.body ?? {})
        const out = await runDelete(site, held, keys, by, await deletion())
        const ok = out.results.every(r => r.outcome !== 'failed')
        await d.audit('site.delete', `site:${site.id}`, { ...auditBy(by), ok, items: out.results.map(r => `${r.key}: ${r.outcome}`), recordRemoved: out.recordRemoved })
        return reply.status(ok ? 200 : 207).send({ success: ok, data: out, ...(ok ? {} : { error: 'Not everything was removed. Each item says what happened; preview again to retry what is left.' }) })
      } catch (e) { return refused(reply, e) }
    })

    // GET /address/options — the domains the DNS provider lists, and the proxies that can serve a site
    fastify.get('/address/options', async (_q, reply) => {
      const dns = await d.publish.dns().catch(() => null)
      const domains = dns ? ((await dns.getDomains().catch(() => [])) ?? []).filter(x => !x.status || /active/i.test(x.status)).map(x => x.domain) : []
      const proxies = (await d.publish.proxy.instances().catch(() => [])).map(p => ({ id: p.id, name: p.name, kind: p.kind, status: p.status ?? null, certificates: p.certificates }))
      return reply.send({ success: true, data: { dnsConfigured: Boolean(dns), domains, proxies } })
    })

    // POST /address — what this name would make, or why it cannot be used. Writes nothing.
    fastify.post<{ Body: { zone?: string; name?: string; instanceId?: string } }>('/address', async (q, reply) => {
      const r = await planPublish(q.body ?? {}, d.publish)
      return reply.send({ success: true, data: r })
    })

    // GET /:id/health — the container's own address, the public one when published, and name lookups from inside it
    fastify.get<{ Params: { id: string } }>('/:id/health', async (q, reply) => {
      const site = await getSite(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      return reply.send({ success: true, data: { checks: await siteHealth(site, d.probe, d.looksUp) } })
    })

    // GET /:id/ghost — the Ghost card: version, published posts and members, read with HyperProx's Admin API key
    fastify.get<{ Params: { id: string }; Querystring: { refresh?: string } }>('/:id/ghost', async (q, reply) => {
      const site = await getSite(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      if (site.recipeId !== 'ghost') return reply.status(400).send({ success: false, error: 'Only a Ghost site HyperProx made has an Admin API key for this card.' })
      try {
        reply.header('Cache-Control', 'no-store')
        return reply.send({ success: true, data: await ghostStats(site, d.ghost, q.query.refresh === '1') })
      } catch (e: any) { return sendFailure(reply.request, reply, e) }
    })

    // POST /:id/pull — pull a static site from its git repository now
    fastify.post<{ Params: { id: string } }>('/:id/pull', async (q, reply) => {
      const site = await getSite(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      if (site.recipeId !== 'static-site') return reply.status(400).send({ success: false, error: 'Only a static site is pulled from git.' })
      try {
        const r = await d.run(site, 'set -e\n/usr/local/bin/site-pull')
        const tail = r.output.trim().split('\n').slice(-6).join('\n')
        return reply.status(r.code === 0 ? 200 : 502).send({ success: r.code === 0, data: { output: tail }, ...(r.code === 0 ? {} : { error: `site-pull exited ${r.code}` }) })
      } catch (e: any) { return sendFailure(reply.request, reply, e) }
    })

    // POST /:id/admin-login — a one-time WordPress sign-in: 60 seconds, once, POSTed by the browser
    fastify.post<{ Params: { id: string } }>('/:id/admin-login', async (q, reply) => {
      const site = await getSite(q.params.id)
      if (!site) return reply.status(404).send({ success: false, error: 'No such site' })
      let made: ReturnType<typeof makeAdminLogin>
      try { made = makeAdminLogin(site, d.now()) } catch (e: any) { return reply.status(400).send({ success: false, error: e.message }) }
      try {
        const r = await d.run(site, made.script)
        if (r.code === 4) return reply.status(409).send({ success: false, code: 'plugin_missing', error: 'This site does not have the HyperProx one-time sign-in plug-in yet. Install it from the card first.' })
        if (r.code !== 0) throw new Error(`storing the sign-in in WordPress exited ${r.code}`)
      } catch (e: any) {
        await d.audit('site.admin-login', `site:${site.id}`, { ...auditBy(d.whoami()), ok: false, error: e.message })
        return sendFailure(reply.request, reply, e)
      }
      // The token is in this answer only: not in the audit, the log or any store.
      await d.audit('site.admin-login', `site:${site.id}`, { ...auditBy(d.whoami()), ok: true, user: site.adminUser, expires: made.expiresAt })
      reply.header('Cache-Control', 'no-store')
      return reply.send({ success: true, data: { postUrl: made.postUrl, token: made.token, expiresAt: made.expiresAt } })
    })
  }
}

export const siteRoutes: FastifyPluginAsync = buildSiteRoutes()
