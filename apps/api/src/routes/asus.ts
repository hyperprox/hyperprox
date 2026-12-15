// =============================================================================
//  HyperProx — ASUS router routes (/api/plugins/asus)
//
//  An API token with the owner-granted plug-in settings permission (lib/roles.ts tokenPluginScope) may add or
//  change a router and read a certificate to pin, only where the gate set req.tokenPluginSettings. Never reboot, never remove.
//
//  Roles (lib/roles.ts): reads are viewer, like every plug-in page, and a
//  viewer's reading carries no MAC addresses, no client addresses and not the
//  WAN address (operator and above see them). Finding a router on the LAN
//  (POST /detect) is admin. Adding, changing or removing a router is admin and
//  re-confirmed: it stores an admin login. Rebooting (POST .../actions) is
//  admin with an in-page confirmation, which keeps API tokens out; the
//  service refuses a token there again by name and checks the confirm phrase
//  and the typed router name.
//
//  No route returns a password, and no route takes a path, a hook or a
//  command: the one action is a name.
// =============================================================================

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { auditCredentialUse } from '../lib/audit'
import { hasRole } from '../lib/roles'
import { asusService, detailOf, stopAsus, viewerReading } from '../lib/asus'
import { AsusInputError, type AsusMeta, type AsusView } from '../lib/asus/instances'
import { AsusRefusal, confirmPhrase, viewerAction } from '../lib/asus/service'
import { AsusLoginError } from '../lib/asus/client'
import { AsusUnreachableError } from '../lib/asus/transport'
import { findAsusRouters } from '../lib/asus/detect'
import { addressLike } from '../lib/asus/parse'
import { actorOf, auditBy } from '../lib/http/request-actor'
import { sendRefusal } from '../lib/failure'
import { identityKit } from './asus-identity'
import { cleanNaming, InputError } from '../lib/asus/identify/store'
import { pendingSuggestions, withoutRaw } from '../lib/asus/identify/enrich'

declare module 'fastify' {
  interface FastifyRequest { asusHandled?: boolean }
}

const svc = () => asusService()

const isViewer = (req: FastifyRequest) => !hasRole(req.session?.role ?? 'viewer', 'operator')

function fail(reply: FastifyReply, e: any) {
  if (e instanceof AsusRefusal) return sendRefusal(reply, e.status, e.code, e.message)
  if (e instanceof AsusInputError) return sendRefusal(reply, e.status, 'bad_input', e.message)
  throw e
}

/** One router as the page sees it. Below operator: its name and what it is; no address, user or pin. */
/** The last reboot, as a role may see it: who did it is for operators and up. */
function actionFor(id: string, viewer: boolean) {
  const a = svc().lastAction(id)
  return viewer ? viewerAction(a) : a
}

function view(m: AsusMeta & Partial<Pick<AsusView, 'url' | 'username' | 'hasPassword'>>, viewer: boolean) {
  // MACs find a unit again when its address changes; the page only needs to know that its address is kept up to date.
  const { macs, ...meta } = m
  const out = { ...meta, followsMac: macs.length > 0, held: svc().blockedReason(m.id), phrase: confirmPhrase(m.name), lastAction: actionFor(m.id, viewer) }
  if (!viewer) return out
  const { url: _u, username: _n, fingerprint: _f, ...rest } = out
  // A name is fine for a viewer, unless it is really an address.
  const name = addressLike(m.name) ? 'ASUS router' : m.name
  return { ...rest, name, deviceName: m.deviceName && addressLike(m.deviceName) ? null : m.deviceName, phrase: confirmPhrase(name) }
}

type P = { Params: { iid: string } }

export const asusRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('onClose', async () => { await stopAsus() })

  // Refusals the gate makes (role, re-confirmation, token) never reach a handler: record those too.
  fastify.addHook('onResponse', async (req, reply) => {
    if (req.method !== 'POST' || req.asusHandled || reply.statusCode < 400) return
    const m = /\/instances\/([^/]+)\/actions$/.exec(req.url.split('?')[0])
    if (!m || !req.session || reply.statusCode === 401 || reply.statusCode === 423) return
    await svc().auditRefusal(m[1], actorOf(req), (req.body ?? {}) as Record<string, unknown>, `gate_${reply.statusCode}`).catch(() => {})
  })

  fastify.get('/instances', async (req, reply) => {
    try { return { success: true, data: (await svc().instances.views()).map(v => view(v, isViewer(req))) } }
    catch (e) { return fail(reply, e) }
  })

  // The default gateway's login page, if it is an ASUS router: prefills the Add form.
  fastify.post('/detect', async (req, reply) => {
    try { svc().limit(actorOf(req), 'setupsPerMinute', 'Too many searches; wait a moment.') } catch (e) { return fail(reply, e) }
    return { success: true, data: await findAsusRouters().catch(() => []) }
  })

  // The certificate an https router presents now, for a person to compare and pin (admin; address rules first).
  fastify.post<{ Body: { url?: unknown } }>('/instances/probe-certificate', async (req, reply) => {
    if (req.apiToken && req.tokenPluginSettings?.kind !== 'probe') return reply.status(403).send({ success: false, code: 'token_forbidden', error: 'API tokens cannot read router certificates.' })
    try { return { success: true, data: await svc().probeCertificate(req.body?.url, actorOf(req)) } }
    catch (e) { return fail(reply, e) }
  })

  fastify.post<{ Body: Record<string, unknown> }>('/instances', async (req, reply) => {
    try {
      const { meta, pinnedNow } = await svc().add(req.body ?? {}, actorOf(req))
      await auditCredentialUse('asus.instance.create', `asus:${meta.id}`, { ...auditBy(actorOf(req)), name: meta.name, model: meta.model, pinned: pinnedNow })
      return reply.status(201).send({ success: true, data: { ...view(meta, false), pinnedNow } })
    } catch (e) { return fail(reply, e) }
  })

  fastify.put<P & { Body: Record<string, unknown> }>('/instances/:iid', async (req, reply) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>
      const { meta, pinnedNow } = await svc().edit(req.params.iid, b, actorOf(req))
      await auditCredentialUse('asus.instance.update', `asus:${meta.id}`, {
        ...auditBy(actorOf(req)), name: meta.name, pinned: pinnedNow,
        changed: Object.keys(b).filter(k => b[k] !== undefined && !(k === 'password' && b[k] === '')).map(k => k === 'password' ? 'credential' : k),
      })
      return { success: true, data: { ...view(meta, false), pinnedNow } }
    } catch (e) { return fail(reply, e) }
  })

  fastify.delete<P>('/instances/:iid', async (req, reply) => {
    try {
      await svc().instances.remove(req.params.iid)
      svc().forget(req.params.iid)
      await auditCredentialUse('asus.instance.remove', `asus:${req.params.iid}`, { ...auditBy(actorOf(req)) })
      return { success: true }
    } catch (e) { return fail(reply, e) }
  })

  // The whole reading. A router that cannot be read is a normal state: 200 with ok:false.
  fastify.get<P & { Querystring: { fresh?: string } }>('/instances/:iid/reading', async (req, reply) => {
    try {
      const r = await svc().reading(req.params.iid, { actor: actorOf(req), fresh: req.query.fresh === '1' })
      // The name may have just changed to the unit's own (it is read on the 5-minute cycle): send it with the reading.
      const m = await svc().instances.get(req.params.iid)
      const named = m ? { name: view(m, isViewer(req)).name, phrase: view(m, isViewer(req)).phrase } : {}
      const managed = await svc().meshManaged(r).catch(() => ({}))
      // The best identity for every device (never fails the reading), then what the role may see.
      const full = await identityKit().enrich(r, req.params.iid).catch(() => withoutRaw(r))
      return { success: true, data: { ok: true, ...named, managed, reading: isViewer(req) ? viewerReading(full) : full, lastAction: actionFor(req.params.iid, isViewer(req)) } }
    } catch (e: any) {
      if (e instanceof AsusRefusal && (e.status === 404 || e.status === 429)) return fail(reply, e)
      const known = e instanceof AsusRefusal || e instanceof AsusUnreachableError || e instanceof AsusLoginError
      return { success: true, data: { ok: false, held: e?.code === 'login_held' || e instanceof AsusLoginError, error: known ? e.message : 'The router could not be read.', lastAction: actionFor(req.params.iid, isViewer(req)) } }
    }
  })

  // Manage one of this router's AiMesh nodes as a device of its own, with the main unit's saved login (admin,
  // in-page confirmation; see service.adoptMeshNode). The body names the node by the `key` its reading carries.
  fastify.post<P & { Params: { iid: string; key: string } }>('/instances/:iid/mesh/:key/adopt', async (req, reply) => {
    try {
      const { meta, pinnedNow } = await svc().adoptMeshNode(req.params.iid, req.params.key, actorOf(req))
      await auditCredentialUse('asus.instance.adopt', `asus:${meta.id}`, { ...auditBy(actorOf(req)), name: meta.name, model: meta.model, from: req.params.iid, pinned: pinnedNow })
      return reply.status(201).send({ success: true, data: { ...view(meta, false), pinnedNow } })
    } catch (e) { return fail(reply, e) }
  })

  // Name a device (operator, confirmed in the page). The page names it by the opaque `key` its reading carries; the MAC
  // is found here, so it never has to leave the server. Saved in HyperProx's own store, never on the router.
  fastify.post<P & { Body: { key?: unknown; name?: unknown; kind?: unknown; owner?: unknown; room?: unknown } }>('/instances/:iid/devices/name', async (req, reply) => {
    try {
      const b = req.body ?? {}
      const dev = (await svc().reading(req.params.iid, { actor: actorOf(req) })).devices.find(d => d.key === b.key)
      if (!dev?.mac) return sendRefusal(reply, 404, 'no_device', 'That device is not on this router now.')
      const v = cleanNaming(b)
      const rec = identityKit().store.set(dev.mac, v, actorOf(req).email || 'someone')
      await auditCredentialUse('asus.device.name', `asus:${req.params.iid}`, { ...auditBy(actorOf(req)), name: rec.name, kind: rec.kind, room: rec.room, owner: rec.owner })
      return { success: true, data: { name: rec.name } }
    } catch (e) { if (e instanceof InputError) return sendRefusal(reply, 400, e.code, e.message); return fail(reply, e) }
  })

  // Go back to the best automatic name for a device.
  fastify.post<P & { Body: { key?: unknown } }>('/instances/:iid/devices/forget', async (req, reply) => {
    try {
      const dev = (await svc().reading(req.params.iid, { actor: actorOf(req) })).devices.find(d => d.key === (req.body ?? {}).key)
      if (!dev?.mac) return sendRefusal(reply, 404, 'no_device', 'That device is not on this router now.')
      identityKit().store.forget(dev.mac)
      await auditCredentialUse('asus.device.forget', `asus:${req.params.iid}`, { ...auditBy(actorOf(req)) })
      return { success: true }
    } catch (e) { return fail(reply, e) }
  })

  // Save every suggested name at once (or just the devices whose keys are given). Only devices nobody has named.
  fastify.post<P & { Body: { keys?: unknown } }>('/instances/:iid/devices/accept', async (req, reply) => {
    try {
      const keys = Array.isArray(req.body?.keys) ? new Set((req.body!.keys as unknown[]).filter((k): k is string => typeof k === 'string').slice(0, 500)) : undefined
      const r = await svc().reading(req.params.iid, { actor: actorOf(req) })
      const kit = identityKit()
      const list = pendingSuggestions(r, await kit.sources.read().catch(() => null), kit.store, keys)
      const n = kit.store.setMany(list, actorOf(req).email || 'someone')
      await auditCredentialUse('asus.device.accept', `asus:${req.params.iid}`, { ...auditBy(actorOf(req)), saved: n })
      return { success: true, data: { saved: n } }
    } catch (e) { return fail(reply, e) }
  })

  // Probing is a per-network switch, off until an admin turns it on (admin, confirmed).
  fastify.post<P & { Body: { probing?: unknown } }>('/instances/:iid/identify-settings', async (req, reply) => {
    try {
      if (typeof req.body?.probing !== 'boolean') return sendRefusal(reply, 400, 'bad_input', 'Say whether probing is on or off.')
      if (!(await svc().instances.get(req.params.iid))) return sendRefusal(reply, 404, 'no_instance', 'No such router.')
      identityKit().store.setProbing(req.params.iid, req.body.probing, actorOf(req).email || 'someone')
      await auditCredentialUse('asus.identify.probing', `asus:${req.params.iid}`, { ...auditBy(actorOf(req)), probing: req.body.probing })
      return { success: true, data: { probing: req.body.probing } }
    } catch (e) { return fail(reply, e) }
  })

  fastify.get<P>('/instances/:iid/detail', async (req, reply) => {
    try {
      const m = await svc().instances.get(req.params.iid)
      if (!m) return fail(reply, new AsusRefusal('no_instance', 'No such router.', 404))
      const r = await svc().reading(m.id, { actor: actorOf(req) })
      return { success: true, data: { ok: true, ...detailOf(m.name, isViewer(req) ? viewerReading(r) : r) } }
    } catch (e: any) {
      if (e instanceof AsusRefusal && (e.status === 404 || e.status === 429)) return fail(reply, e)
      const known = e instanceof AsusRefusal || e instanceof AsusUnreachableError || e instanceof AsusLoginError
      return { success: true, data: { ok: false, error: known ? e.message : 'The router could not be read.' } }
    }
  })

  // Admin (lib/roles.ts), API tokens allowed, reads only: every hook's raw answer with secrets and MACs removed.
  fastify.get<P>('/instances/:iid/diagnostics', async (req, reply) => {
    try { return { success: true, data: await svc().diagnostics(req.params.iid, actorOf(req)) } }
    catch (e: any) {
      if (e instanceof AsusRefusal || e instanceof AsusInputError) return fail(reply, e)
      const known = e instanceof AsusUnreachableError || e instanceof AsusLoginError
      return reply.status(502).send({ success: false, code: 'unreachable', error: known ? e.message : 'The router could not be read.' })
    }
  })

  fastify.post<P & { Body: Record<string, unknown> }>('/instances/:iid/actions', async (req, reply) => {
    req.asusHandled = true
    try { return { success: true, data: await svc().act(req.params.iid, req.body ?? {}, actorOf(req)) } }
    catch (e) { return fail(reply, e) }
  })
}
