// =============================================================================
//  HyperProx — Settings → Setup checklist (admin)
//
//  GET  /                  every installer question, whether it is done now, per node where it applies
//  PUT  /node-login        one login for every node: tested on each, then kept in the vault per node
//  POST /:item/run         do it now (one item at a time; node work one node at a time)
//  GET  /jobs/:id          progress and the checks afterwards
//  GET  /igpu-access/:node            { node, state: 'open'|'closed'|'none', ruleInstalled }
//  POST /igpu-access/:node/apply      let containers use the node's built-in graphics → { status, reason, state }
//  POST /igpu-access/:node/undo       take that back → { status, reason, state }
//  Every POST and PUT is confirmed on the page (lib/roles.ts), except trusting host keys, which asks for the master password. The Infrastructure page's
//  Portable GPU links here; lib/igpu-access.ts is the same thing as a function.
// =============================================================================

import type { FastifyPluginAsync } from 'fastify'
import { confirmHostKey, saveHostKeyAnchor, checklistState, startItem, getJob, activeJob, saveNodeLoginForAll, ChecklistRefusal, productionChecklistDeps, type ChecklistDeps, type ItemId } from '../lib/setup-checklist'
import { currentContext, reconfirmedWithin, dropReconfirm } from '../lib/auth'
import { igpuAccess, IgpuRefusal } from '../lib/igpu-access'
import { codeForStatus, sendFailure, sendRefusal } from '../lib/failure'
import { contextActor } from '../lib/http/request-actor'
import { scrapeIssues, promTargets, useAnsweringAddress, exporterAnswers, ScrapeRefusal } from '../lib/node-scrape'
import { livePve } from '../lib/pve-env'
import { prometheusBase } from '../lib/service-health'
import { auditOrThrow } from '../lib/audit'

export function buildSetupChecklistRoutes(deps?: () => ChecklistDeps): FastifyPluginAsync {
  const d = deps ?? productionChecklistDeps
  const fail = (reply: any, e: any) => e instanceof ChecklistRefusal
    ? sendRefusal(reply, e.status, codeForStatus(e.status), e.message)
    : sendFailure(reply.request, reply, e)

  return async (fastify) => {
    fastify.get('/', async (_req, reply) => {
      try { return reply.send({ success: true, data: { ...(await checklistState(d())), running: activeJob() } }) }
      catch (e) { return fail(reply, e) }
    })

    fastify.put<{ Body: Record<string, unknown> }>('/node-login', async (req, reply) => {
      try {
        const rows = await saveNodeLoginForAll(req.body, contextActor().email, d())
        return reply.send({ success: rows.some(r => r.ok), data: { nodes: rows } })
      } catch (e) { return fail(reply, e) }
    })

    fastify.post<{ Params: { item: string }; Body: Record<string, unknown> }>('/:item/run', async (req, reply) => {
      try {
        const job = await startItem(req.params.item as ItemId, req.body ?? {}, contextActor().email, d())
        return reply.send({ success: true, data: job })
      } catch (e) { return fail(reply, e) }
    })

    // POST /host-keys/anchor { output }: what the one-line command printed on one of the admin's nodes.
    // Trusting host keys needs the master password (lib/roles.ts needsPassword), not an in-page confirmation. Replacing
    // keys the installer read on a node itself needs `replaceInstaller: true` AND a fresh master password (entered in
    // the last minute): a second re-confirmation on top of the one the gate already asked for.
    fastify.post<{ Body: Record<string, unknown> }>('/host-keys/anchor', async (req, reply) => {
      const sid = currentContext()?.sid ?? ''
      const replaceInstaller = req.body?.replaceInstaller === true
      if (replaceInstaller && !reconfirmedWithin(sid, 60_000)) {
        dropReconfirm(sid)
        return reply.status(403).send({ ok: false, code: 'reconfirm_required', error: 'Replacing the keys the installer read needs your master password once more.' })
      }
      try { return reply.send({ success: true, data: await saveHostKeyAnchor(req.body, contextActor().email, { replaceInstaller }) }) }
      catch (e: any) {
        if (e?.code === 'anchor_installer') return reply.status(409).send({ success: false, code: 'anchor_installer', error: e.message })
        return fail(reply, e)
      }
    })

    // POST /host-keys/confirm { host, port, fingerprint }: the admin compared it on the machine.
    fastify.post<{ Body: Record<string, unknown> }>('/host-keys/confirm', async (req, reply) => {
      try { return reply.send({ success: true, data: await confirmHostKey(req.body, contextActor().email, d()) }) }
      catch (e) { return fail(reply, e) }
    })

    const igpu = (reply: any, e: any) => e instanceof IgpuRefusal ? sendRefusal(reply, e.status, codeForStatus(e.status), e.message) : fail(reply, e)
    fastify.get<{ Params: { node: string } }>('/igpu-access/:node', async (req, reply) => {
      try { const a = await igpuAccess(req.params.node, d().hardware, contextActor().email); return reply.send({ success: true, data: { node: a.node, state: a.state, ruleInstalled: a.ruleInstalled } }) }
      catch (e) { return igpu(reply, e) }
    })
    for (const verb of ['apply', 'undo'] as const) {
      fastify.post<{ Params: { node: string } }>(`/igpu-access/:node/${verb}`, async (req, reply) => {
        try { const a = await igpuAccess(req.params.node, d().hardware, contextActor().email); return reply.send({ success: true, data: await a[verb]() }) }
        catch (e) { return igpu(reply, e) }
      })
    }

    // Nodes Proxmox reports online whose live stats (node_exporter) cannot be read, with the reason and the fixes.
    fastify.get('/node-scrapes', async (_req, reply) => {
      try {
        const pve = livePve()
        const [targets, nodes] = await Promise.all([promTargets(), pve.getNodes()])
        return reply.send({ success: true, data: scrapeIssues(targets, nodes as any) })
      } catch (e) { return fail(reply, e) }
    })

    // Point the metrics list at the first of the node's addresses whose exporter answers: LAN, then tailnet, then others.
    fastify.post<{ Params: { node: string } }>('/node-scrapes/:node/use-address', async (req, reply) => {
      const node = String(req.params.node ?? '')
      if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(node)) return sendRefusal(reply, 400, codeForStatus(400), 'That is not a node name.')
      try {
        const pve = livePve()
        const known = ((await pve.getNodes()) as any[]).some(n => n?.node === node)
        if (!known) return sendRefusal(reply, 404, codeForStatus(404), `Proxmox has no node called ${node}.`)
        const r = await useAnsweringAddress(node, {
          async addresses(n) {
            const out: string[] = []
            const status = await pve.fetchNode<any[]>('/cluster/status').catch(() => [] as any[])
            for (const row of status ?? []) if (row?.type === 'node' && row.name === n && row.ip) out.push(String(row.ip))
            const nets = await pve.fetchNode<any[]>(`/nodes/${encodeURIComponent(n)}/network`).catch(() => [] as any[])
            for (const i of nets ?? []) for (const a of [i?.address, i?.address6, i?.cidr]) if (a) out.push(String(a))
            return out
          },
          answers: a => exporterAnswers(a),
          async reload() { try { await fetch(`${prometheusBase()}/-/reload`, { method: 'POST', signal: AbortSignal.timeout(10_000) }) } catch { /* not running */ } },
        })
        await auditOrThrow('monitoring.node_address', `node:${node}`, { by: contextActor().email, address: r.address })
        return reply.send({ success: true, data: r })
      } catch (e: any) {
        if (e instanceof ScrapeRefusal) return sendRefusal(reply, e.status, codeForStatus(e.status), e.message)
        return fail(reply, e)
      }
    })

    fastify.get<{ Params: { id: string } }>('/jobs/:id', async (req, reply) => {
      const job = getJob(req.params.id)
      if (!job) return reply.status(404).send({ success: false, error: 'No such job' })
      return reply.send({ success: true, data: job })
    })
  }
}

export const setupChecklistRoutes = buildSetupChecklistRoutes()
