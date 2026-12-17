// =============================================================================
//  HyperProx — MeshCentral plug-in routes (/api/plugins/meshcentral)
//
//    GET  /devices   viewer:   the device groups and devices, read now (shared for 5 s). A problem is an answer,
//                              not an error: { ok: false, problem } with the fix buttons that apply.
//    POST /test      operator: the same read, to prove the saved address and login work; audited. Never returns
//                              the login.
//
//  The login lives in the vault (settings login_user / login_pass of this plug-in) and is read here, in core: the
//  plug-in and the browser never hold it. Desktop, terminal and files come later, behind their own routes.
// =============================================================================

import type { FastifyPluginAsync } from 'fastify'
import { auditCredentialUse } from '../lib/audit'
import { hasRole } from '../lib/roles'
import { getSettings } from '../lib/plugin-host'
import { FleetError, readFleet, type Fleet, type FleetConn, type FleetProblemId } from '../lib/meshcentral/fleet'
import { auditBy } from '../lib/http/request-actor'

export interface MeshProblem {
  id:      FleetProblemId
  message: string
  /** Buttons the page may show; each names an action it can press or a page it can open. */
  fixes:   Array<{ id: 'retest' | 'settings'; label: string }>
}

export interface MeshRouteDeps {
  settings: () => Promise<Record<string, string>>
  read:     (c: FleetConn) => Promise<Fleet>
  audit:    (action: string, details: Record<string, unknown>) => Promise<unknown> | void
  now:      () => number
}

const realDeps = (): MeshRouteDeps => ({
  settings: () => getSettings('meshcentral'),
  read: readFleet,
  audit: (action, details) => auditCredentialUse(action, 'plugin:meshcentral', details),
  now: () => Date.now(),
})

const FIXES: Record<MeshProblem['id'], MeshProblem['fixes']> = {
  'not-connected': [{ id: 'settings', label: 'Connect MeshCentral' }],
  unreachable:     [{ id: 'retest', label: 'Test again' }, { id: 'settings', label: 'Check the address' }],
  auth:            [{ id: 'settings', label: 'Replace the login token' }, { id: 'retest', label: 'Test again' }],
  origin:          [{ id: 'retest', label: 'Test again' }],
  protocol:        [{ id: 'retest', label: 'Test again' }, { id: 'settings', label: 'Check the address' }],
}

export const problemFor = (id: MeshProblem['id'], message: string): MeshProblem => ({ id, message, fixes: FIXES[id] })

/** The saved connection, or the problem that stops it. The first listed public URL is the one signed in to. */
export function connection(s: Record<string, string>): FleetConn | MeshProblem {
  const url = (s.public_url ?? '').split(/[\s,]+/).filter(Boolean)[0]
  if (!url || !(s.login_user ?? '').trim() || !(s.login_pass ?? '').trim()) {
    return problemFor('not-connected', 'Save the MeshCentral address and a login token to see your machines here.')
  }
  return { url, user: s.login_user.trim(), pass: s.login_pass, insecureTLS: /^(1|yes|true)$/i.test(s.insecure_tls ?? '') }
}

export function buildMeshcentralRoutes(over: Partial<MeshRouteDeps> = {}): FastifyPluginAsync {
  const d: MeshRouteDeps = { ...realDeps(), ...over }
  type Attempt = { ok: true; fleet: Fleet } | { ok: false; problem: MeshProblem }
  let memo: { at: number; p: Promise<Attempt> } | null = null
  const attempt = async (): Promise<Attempt> => {
    let s: Record<string, string>
    try { s = await d.settings() } catch { return { ok: false, problem: problemFor('not-connected', 'HyperProx is locked: sign in to unlock the vault, then MeshCentral can be read.') } }
    const c = connection(s)
    if ('fixes' in c) return { ok: false, problem: c }
    try { return { ok: true, fleet: await d.read(c) } }
    catch (e) {
      if (e instanceof FleetError) return { ok: false, problem: problemFor(e.id, e.message) }
      return { ok: false, problem: problemFor('protocol', 'MeshCentral did not answer as expected.') }
    }
  }
  return async fastify => {
    fastify.get('/devices', async () => {
      const now = d.now()
      if (!memo || now - memo.at > 5000) {
        const p = attempt()
        memo = { at: now, p }
        void p.then(r => { if (!r.ok && memo?.p === p) memo = null })
      }
      const r = await memo.p
      return { success: true, data: r.ok ? { ok: true, at: r.fleet.at, groups: r.fleet.groups, devices: r.fleet.devices } : { ok: false, at: now, problem: r.problem } }
    })

    fastify.post('/test', async (req, reply) => {
      const r = req as any
      if (r.apiToken) return reply.status(403).send({ success: false, code: 'token_forbidden', error: 'An API token cannot do this.' })
      if (!hasRole(r.session?.role ?? 'viewer', 'operator')) return reply.status(403).send({ success: false, code: 'forbidden', error: 'This needs the operator role.' })
      memo = null
      const res = await attempt()
      await d.audit('meshcentral.test', { ...auditBy(r.session.email), result: res.ok ? 'ok' : res.problem.id })
      return { success: true, data: res.ok ? { ok: true, at: res.fleet.at, devices: res.fleet.devices.length, online: res.fleet.devices.filter(x => x.online).length, groups: res.fleet.groups.length } : { ok: false, at: d.now(), problem: res.problem } }
    })
  }
}

export const meshcentralRoutes = buildMeshcentralRoutes()
