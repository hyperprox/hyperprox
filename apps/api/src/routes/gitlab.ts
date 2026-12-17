// =============================================================================
//  HyperProx — GitLab & Runners plug-in routes (/api/plugins/gitlab)
//
//  Roles (lib/roles.ts): reading the page (overview, a job, an artifact) is operator: logs and branch names are not a
//  viewer's to see. Every fix is an operator's act, confirmed on the page and audited by the service before it runs;
//  deploying a runner is an admin's. An API token is refused by name everywhere here. The GitLab token is read inside
//  lib/gitlab/client.ts and is in no answer.
//
//    GET  /overview              hero numbers, runners placed on nodes with live load, pipelines per project
//    GET  /jobs/:project/:job    one job: log tail (secrets masked) and the screenshots among its artifacts
//    GET  /branches/:project     the branches a pipeline can be run on
//    GET  /ci-proposal/:project  the pipeline "Set up CI" would add (stack found, plain words, YAML); nothing is written
//    GET  /artifact              one screenshot, proxied (the token stays here)
//    POST /actions               retry, cancel, clear stuck, pause or resume a runner, set a runner's labels, run a pipeline; only when "actions" is on
//    GET  /deploy/options        nodes with free capacity and a suggested runner size, home and each remote cluster (with why not)
//    POST /deploy                start a runner deploy (admin; { node, name, cluster? }); GET /deploy/jobs/:id reads its steps
// =============================================================================

import type { FastifyPluginAsync } from 'fastify'
import { auditOrThrow } from '../lib/audit'
import { hasRole } from '../lib/roles'
import { sendFailure, sendRefusal } from '../lib/failure'
import { imageType } from '../lib/plugin-host'
import { readProposal } from '../lib/gitlab/ci-setup'
import { realConnection, type Connection } from '../lib/gitlab/client'
import { readClusters } from '../lib/gitlab/cluster'
import { GitlabRefusal, MAX_ARCHIVE, readJobDetail, readOverview, runAction, safeArtifactPath, type ClusterReading } from '../lib/gitlab/service'
import { getDeployJob, runnerLabels, startDeploy, suggestSize, viewJob, type DeployDeps, type DeployNode } from '../lib/gitlab/deploy'
import { homeDeployNodes, realDeployDeps } from '../lib/gitlab/deploy-real'
import { realRemoteDeployDeps, remoteOption, type RemoteOption } from '../lib/gitlab/deploy-remote'
import { actorOf, type RequestActor } from '../lib/http/request-actor'
import { realDeps as templatesDeps } from './templates'
import { listClusters } from '../lib/clusters/registry'

export interface GitlabRouteDeps {
  connection?: () => Promise<Connection | null>
  clusters?: () => Promise<ClusterReading[]>
  audit?: (action: string, details: Record<string, unknown>) => Promise<void>
  deployNodes?: () => Promise<Array<DeployNode & { hasLogin: boolean; template: string | null }>>
  deployDeps?: (c: Connection, owner: string) => DeployDeps
  remotes?: () => Array<{ id: string; name: string }>
  remoteOptions?: (actor: RequestActor) => Promise<RemoteOption[]>
  remoteDeployDeps?: (cluster: string, c: Connection, actor: RequestActor) => DeployDeps
}

const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/
const CLUSTER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/
const NODE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/
const remoteTag = (cluster: string) => `remote-${cluster}`.toLowerCase().slice(0, 40)

export function buildGitlabRoutes(deps: GitlabRouteDeps = {}): FastifyPluginAsync {
  const connection = deps.connection ?? realConnection
  const clusters = deps.clusters ?? readClusters
  const audit = deps.audit ?? ((a: string, d: Record<string, unknown>) => auditOrThrow(a, 'plugin:gitlab', d))
  const nodes = deps.deployNodes ?? homeDeployNodes
  const remotes = deps.remotes ?? (() => listClusters().filter(c => c.kind === 'remote').map(c => ({ id: c.id, name: c.name })))
  const remoteOptions = deps.remoteOptions ?? ((actor: RequestActor) => Promise.all(remotes().map(r => remoteOption(r.id, r.name, actor))))
  const fail = (reply: any, e: unknown) => {
    if (e instanceof GitlabRefusal) return sendRefusal(reply, e.status, e.code, e.message)
    if ((e as any)?.name === 'VaultLockedError') throw e
    return sendFailure(reply.request, reply, e, 'GitLab did not answer. The details are in the log.', { status: 502 })
  }
  return async (fastify) => {
    // The gate already refuses a token and anyone below the route's role; each handler checks again so it is safe on its own.
    const who = (req: any, reply: any, role: 'operator' | 'admin') => {
      if (req.apiToken) { sendRefusal(reply, 403, 'token_forbidden', 'API tokens cannot use this route.'); return null }
      const s = req.session
      if (!s || !hasRole(s.role, role)) { sendRefusal(reply, 403, 'forbidden', `This needs the ${role} role.`); return null }
      return s as { role: string; email: string }
    }
    const connect = async (reply: any) => {
      const c = await connection()
      if (!c) sendRefusal(reply, 409, 'not_connected', 'GitLab is not connected yet. Add its address and a token in the plug-in\'s settings.')
      return c
    }
    const num = (v: unknown) => (/^\d{1,10}$/.test(String(v)) ? Number(v) : null)

    fastify.get('/overview', async (req, reply) => {
      if (!who(req, reply, 'operator')) return
      const c = await connect(reply); if (!c) return
      try { return { success: true, data: await readOverview(c.client, await clusters(), { actionsAllowed: c.actionsAllowed }) } } catch (e) { return fail(reply, e) }
    })

    fastify.get<{ Params: { project: string; job: string } }>('/jobs/:project/:job', async (req, reply) => {
      if (!who(req, reply, 'operator')) return
      const project = num(req.params.project), job = num(req.params.job)
      if (!project || !job) return sendRefusal(reply, 400, 'bad_request', 'Name a project and a job.')
      const c = await connect(reply); if (!c) return
      try { return { success: true, data: await readJobDetail(c.client, project, job) } } catch (e) { return fail(reply, e) }
    })

    fastify.get<{ Params: { project: string } }>('/branches/:project', async (req, reply) => {
      if (!who(req, reply, 'operator')) return
      const project = num(req.params.project)
      if (!project) return sendRefusal(reply, 400, 'bad_request', 'Name a project.')
      const c = await connect(reply); if (!c) return
      try {
        const raw = await c.client.get(`/api/v4/projects/${project}/repository/branches?per_page=40`, 15_000)
        const names = (Array.isArray(raw) ? raw : []).map((b: any) => String(b?.name ?? '')).filter(n => /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}$/.test(n))
        return { success: true, data: { branches: names, default: (Array.isArray(raw) ? raw : []).find((b: any) => b?.default)?.name ?? names[0] ?? null } }
      } catch (e) { return fail(reply, e) }
    })

    fastify.get<{ Params: { project: string } }>('/ci-proposal/:project', async (req, reply) => {
      if (!who(req, reply, 'operator')) return
      const project = num(req.params.project)
      if (!project) return sendRefusal(reply, 400, 'bad_request', 'Name a project.')
      const c = await connect(reply); if (!c) return
      try { return { success: true, data: await readProposal(c.client, project) } } catch (e) { return fail(reply, e) }
    })

    fastify.get<{ Querystring: { project?: string; job?: string; path?: string } }>('/artifact', async (req, reply) => {
      if (!who(req, reply, 'operator')) return
      const project = num(req.query.project), job = num(req.query.job), path = req.query.path
      if (!project || !job || !safeArtifactPath(path) || !/\.(png|jpe?g|webp|gif)$/i.test(path)) return sendRefusal(reply, 400, 'bad_request', 'Name a project, a job and an image file.')
      const c = await connect(reply); if (!c) return
      try {
        const r = await c.client.bytes(`/api/v4/projects/${project}/jobs/${job}/artifacts/${path.split('/').map(encodeURIComponent).join('/')}`, 20_000, Math.min(MAX_ARCHIVE, 6 * 1024 * 1024))
        const type = imageType(r.contentType)
        if (!type) return sendRefusal(reply, 415, 'not_an_image', 'That artifact is not an image.')
        return reply.header('Content-Type', type).header('Cache-Control', 'private, max-age=60').header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'; sandbox").send(r.body)
      } catch (e) { return fail(reply, e) }
    })

    fastify.post('/actions', async (req, reply) => {
      const s = who(req, reply, 'operator'); if (!s) return
      const c = await connect(reply); if (!c) return
      try { return { success: true, data: await runAction(req.body, s.email, { client: c.client, audit, actionsAllowed: c.actionsAllowed }) } } catch (e) { return fail(reply, e) }
    })

    fastify.get('/deploy/options', async (req, reply) => {
      if (!who(req, reply, 'admin')) return
      const c = await connect(reply); if (!c) return
      try {
        const home = (await nodes()).map(n => {
          const sg = suggestSize(n)
          const blocked = !sg.fits ? sg.reason : !n.hasLogin ? 'No node login is stored, so nothing can be installed here.' : !n.template ? 'No Debian 13 container template is downloaded on this node yet.' : null
          return { node: n.node, online: n.online, suggestion: { ...sg, labels: runnerLabels(sg, 'home') }, deployable: !blocked, reason: blocked }
        })
        return { success: true, data: {
          actionsAllowed: c.actionsAllowed, home,
          remote: (await remoteOptions(actorOf(req))).map(r => ({ ...r, nodes: r.nodes.map(n => ({ ...n, suggestion: { ...n.suggestion, labels: runnerLabels(n.suggestion, remoteTag(r.id)) } })) })),
        } }
      } catch (e) { return fail(reply, e) }
    })

    fastify.post<{ Body: { node?: unknown; name?: unknown; cluster?: unknown } }>('/deploy', async (req, reply) => {
      const s = who(req, reply, 'admin'); if (!s) return
      const c = await connect(reply); if (!c) return
      if (!c.actionsAllowed) return sendRefusal(reply, 403, 'actions_off', 'Actions are switched off for this plug-in. Turn on "Allow actions" in its settings first.')
      const b = req.body ?? {}
      if (typeof b.node !== 'string' || !NODE.test(b.node) || typeof b.name !== 'string' || !NAME.test(b.name) || Object.keys(b).some(k => k !== 'node' && k !== 'name' && k !== 'cluster') || (b.cluster !== undefined && (typeof b.cluster !== 'string' || !CLUSTER.test(b.cluster)))) return sendRefusal(reply, 400, 'bad_request', 'Name a node and a runner name (lower-case letters, digits and dashes).')
      try {
        if (typeof b.cluster === 'string' && b.cluster !== 'home') {
          const cluster = b.cluster
          if (!remotes().some(r => r.id === cluster)) return sendRefusal(reply, 404, 'no_such_cluster', 'No such remote cluster.')
          const actor = actorOf(req)
          const opt = (await remoteOptions(actor)).find(r => r.id === cluster)
          const n = opt?.nodes.find(x => x.node === b.node)
          if (!opt || !n) return sendRefusal(reply, 409, 'cluster_not_available', opt?.reason ?? `${b.node} is not a node of that cluster.`)
          if (!n.deployable) return sendRefusal(reply, 409, 'cluster_not_available', n.reason ?? opt.reason ?? 'A runner cannot be placed on that node.')
          const d = deps.remoteDeployDeps ? deps.remoteDeployDeps(cluster, c, actor) : realRemoteDeployDeps(cluster, c.client, c.url, actor)
          const { job } = startDeploy({ node: b.node, name: b.name, size: n.suggestion, clusterTag: remoteTag(cluster), actor: s.email }, d)
          return { success: true, data: { jobId: job.id, steps: job.steps } }
        }
        const n = (await nodes()).find(x => x.node === b.node)
        if (!n) return sendRefusal(reply, 404, 'no_such_node', 'No such node on the home cluster.')
        const size = suggestSize(n)
        if (!size.fits) return sendRefusal(reply, 409, 'does_not_fit', size.reason ?? 'The runner does not fit on that node.')
        const d = deps.deployDeps ? deps.deployDeps(c, s.email) : realDeployDeps(c.client, c.url, s.email, templatesDeps())
        const { job } = startDeploy({ node: b.node, name: b.name, size, clusterTag: 'home', actor: s.email }, d)
        return { success: true, data: { jobId: job.id, steps: job.steps } }
      } catch (e) { return fail(reply, e) }
    })

    fastify.get<{ Params: { id: string } }>('/deploy/jobs/:id', async (req, reply) => {
      const s = who(req, reply, 'admin'); if (!s) return
      const j = getDeployJob(req.params.id)
      if (!j || j.owner !== s.email) return sendRefusal(reply, 404, 'not_found', 'No such deploy.')
      return { success: true, data: viewJob(j) }
    })
  }
}

export const gitlabRoutes: FastifyPluginAsync = buildGitlabRoutes()
