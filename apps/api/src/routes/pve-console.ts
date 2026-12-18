// =============================================================================
//  HyperProx — the Proxmox console of a container or VM in the Deck (noVNC), relayed by the API
//
//    POST /api/console/open         operator: { target } (a Deck id: lxc-101, qemu-340, rc-<cluster>-lxc-101 ...);
//                                   audited; returns a one-time session id the Deck attaches to within 30 s.
//    POST /api/console/:id/mode     operator: { mode: 'control' | 'view' }; audited.
//    POST /api/console/:id/close    ends the session.
//    GET  /ws/console/connect?id=   the console. Text frames are HyperProx's status messages; binary frames are VNC.
//
//  Like the MeshCentral desktop: same sign-in only, one claim per session, view-only until Take control (the server
//  drops keys and mouse until then), control falls back to view after 15 minutes idle, at most 3 per sign-in, and
//  sign-out closes them. No Proxmox ticket or password reaches the browser (lib/pve-console/console.ts).
// =============================================================================

import type { FastifyPluginAsync } from 'fastify'
import { auditCredentialUse } from '../lib/audit'
import { hasRole } from '../lib/roles'
import { auditBy } from '../lib/http/request-actor'
import { DesktopSessions, CONTROL_IDLE_MS } from '../lib/meshcentral/desktop-sessions'
import { trackSocket } from '../lib/session-sockets'
import { parseMachineTarget, inTargetCluster } from '../lib/machine-target'
import { ConsoleError, findGuest, openPveConsole, type ConsoleHandlers, type ConsoleLink, type GuestTarget } from '../lib/pve-console/console'
import { ByteQueue, InputFilter, RfbError, serverHandshake } from '../lib/pve-console/rfb'
import { pveFromEnv } from '../lib/pve-env'

export const consoleSessions = new DesktopSessions()

export interface ConsoleRouteDeps {
  sessions: DesktopSessions
  audit:    (action: string, details: Record<string, unknown>) => Promise<unknown> | void
  now:      () => number
  /** The guest's name, read now from its cluster; throws ConsoleError when it is not there. */
  guest:    (t: GuestTarget) => Promise<{ name: string; running: boolean }>
  open:     (t: GuestTarget, h: ConsoleHandlers) => Promise<ConsoleLink>
}

const realDeps = (): ConsoleRouteDeps => ({
  sessions: consoleSessions,
  audit: (action, details) => auditCredentialUse(action, 'console', details),
  now: () => Date.now(),
  guest: t => inTargetCluster(t, () => findGuest(pveFromEnv(), t)),
  open: (t, h) => openPveConsole(t, h),
})

function operatorOnly(r: any): { success: false; code: string; error: string } | null {
  if (r.apiToken) return { success: false, code: 'token_forbidden', error: 'An API token cannot open a console.' }
  if (!r.session || !hasRole(r.session.role ?? 'viewer', 'operator')) return { success: false, code: 'forbidden', error: 'The console needs the operator role.' }
  return null
}

const guestTarget = (raw: unknown): GuestTarget | null => {
  const t = parseMachineTarget(raw)
  return t && t.kind !== 'host' ? t : null
}

export function buildConsoleRoutes(over: Partial<ConsoleRouteDeps> = {}): FastifyPluginAsync {
  const d: ConsoleRouteDeps = { ...realDeps(), ...over }
  return async fastify => {
    fastify.post<{ Body: { target?: unknown } }>('/open', async (req, reply) => {
      const r = req as any
      const refused = operatorOnly(r)
      if (refused) return reply.status(403).send(refused)
      const t = guestTarget(req.body?.target)
      if (!t) return reply.status(400).send({ success: false, code: 'bad_target', error: 'That is not a Proxmox container or VM.' })
      let g: { name: string; running: boolean }
      try { g = await d.guest(t) }
      catch (e) { return reply.status(e instanceof ConsoleError && e.kind === 'not-found' ? 404 : 502).send({ success: false, code: 'no_guest', error: e instanceof ConsoleError ? e.message : 'HyperProx could not read that cluster.' }) }
      if (!g.running) return reply.status(409).send({ success: false, code: 'stopped', error: `${g.name} is not running, so it has no console. Start it first.` })
      const target = String(req.body?.target)
      const s = d.sessions.create({ sid: r.session.sid, email: r.session.email }, target, g.name)
      if (!s) return reply.status(429).send({ success: false, code: 'too_many', error: 'You have the most desktops open that HyperProx allows. Close one first.' })
      await d.audit('console.open', { ...auditBy(r.session.email), guest: g.name, target, mode: 'view' })
      return { success: true, data: { id: s.id, guest: { id: target, name: g.name }, mode: s.mode } }
    })

    fastify.post<{ Params: { id: string }; Body: { mode?: unknown } }>('/:id/mode', async (req, reply) => {
      const r = req as any
      const refused = operatorOnly(r)
      if (refused) return reply.status(403).send(refused)
      const mode = req.body?.mode === 'control' ? 'control' : req.body?.mode === 'view' ? 'view' : null
      if (!mode) return reply.status(400).send({ success: false, error: 'mode must be control or view.' })
      const s = d.sessions.setMode(req.params.id, r.session.sid, mode)
      if (!s) return reply.status(404).send({ success: false, code: 'no_session', error: 'That console session has ended.' })
      await d.audit(mode === 'control' ? 'console.control' : 'console.view', { ...auditBy(r.session.email), guest: s.device, target: s.deviceId })
      return { success: true, data: { mode: s.mode } }
    })

    fastify.post<{ Params: { id: string } }>('/:id/close', async (req, reply) => {
      const r = req as any
      if (!r.session || r.apiToken) return reply.status(403).send({ success: false, error: 'Not allowed.' })
      const s = d.sessions.get(req.params.id, r.session.sid)
      if (s) d.sessions.end(s.id, 'closed in the Deck')
      return { success: true }
    })
  }
}

export const consoleRoutes = buildConsoleRoutes()

export type ConsoleStatus =
  | { t: 'status'; state: 'connecting' | 'ready' | 'closed'; mode?: 'view' | 'control'; detail?: string }
  | { t: 'mode'; mode: 'view' | 'control'; detail?: string }

/**
 * /ws/console/connect?id=: the session's console. After `ready` the Deck creates noVNC and sends {"t":"start"};
 * then the API speaks VNC to it as a server offering no authentication, and relays.
 */
export function buildConsoleWs(over: Partial<ConsoleRouteDeps> = {}): FastifyPluginAsync {
  const d: ConsoleRouteDeps = { ...realDeps(), ...over }
  return async fastify => {
    fastify.get<{ Querystring: { id?: string } }>('/connect', { websocket: true }, async (socket, req) => {
      const r = req as any
      const say = (f: ConsoleStatus) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(f)) }
      const bail = (detail: string) => { say({ t: 'status', state: 'closed', detail }); socket.close() }
      if (operatorOnly(r)) return bail('The console needs the operator role.')
      const s = d.sessions.claim(String(req.query.id ?? ''), r.session.sid)
      if (!s) return bail('This console session has expired or was already used. Open it again.')
      const t = guestTarget(s.deviceId)
      if (!t) return bail('That is not a Proxmox container or VM.')
      trackSocket(r.session, socket as any, 'console')
      const started = d.now()
      let link: ConsoleLink | null = null
      let lastInput = d.now()
      let ended = false
      let piping = false
      const fromBrowser = new ByteQueue()
      const filter = new InputFilter()
      const finish = (why: string) => {
        if (ended) return
        ended = true
        clearInterval(idle)
        fromBrowser.fail(new RfbError(why))
        try { link?.close() } catch { /* gone */ }
        d.sessions.end(s.id, why)
        void d.audit('console.close', { ...auditBy(s.owner.email), guest: s.device, target: s.deviceId, seconds: Math.round((d.now() - started) / 1000), why })
        bail(why === 'closed in the Deck' ? 'Closed.' : `The console session ended: ${why}.`)
      }
      s.close = why => finish(why)
      s.onMode = mode => { lastInput = d.now(); say({ t: 'mode', mode }) }
      const idle = setInterval(() => {
        if (s.mode === 'control' && d.now() - lastInput > CONTROL_IDLE_MS) {
          s.mode = 'view'
          void d.audit('console.view', { ...auditBy(s.owner.email), guest: s.device, target: s.deviceId, why: 'idle' })
          say({ t: 'mode', mode: 'view', detail: 'Control was released after 15 minutes without input.' })
        }
      }, 30_000)
      const toProxmox = (buf: Buffer) => {
        const out = filter.push(buf, s.mode)
        if (out.input) lastInput = d.now()
        if (out.forward) link?.send(out.forward)
        if (out.error) finish(out.error.replace(/\.$/, ''))
      }
      let began = false
      socket.on('close', () => finish('closed in the Deck'))
      socket.on('message', (data: Buffer, isBinary: boolean) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as any)
        if (!isBinary) {
          // The Deck says when noVNC is listening; only then does the VNC conversation start.
          if (!began && link && /"t"\s*:\s*"start"/.test(buf.toString('utf8').slice(0, 100))) { began = true; void handshake() }
          return
        }
        if (piping) toProxmox(buf)
        else fromBrowser.push(buf)
      })
      const handshake = async () => {
        try {
          const rest = await serverHandshake(fromBrowser, b => socket.send(b, { binary: true } as any))
          link?.start()
          piping = true
          if (rest.length) toProxmox(rest)
        } catch (e) {
          finish(e instanceof RfbError ? e.message.replace(/\.$/, '') : 'the browser did not answer as expected')
        }
      }
      say({ t: 'status', state: 'connecting', mode: s.mode, detail: s.device })
      try {
        link = await d.open(t, {
          onData: data => { if (socket.readyState === socket.OPEN) socket.send(data, { binary: true } as any) },
          onClose: why => finish(why),
        })
      } catch (e) {
        return finish(e instanceof ConsoleError ? e.message.replace(/\.$/, '') : 'Proxmox did not answer as expected')
      }
      if (ended) { link.close(); return }
      say({ t: 'status', state: 'ready', mode: s.mode, detail: s.device })
    })
  }
}

export const consoleWs = buildConsoleWs()
