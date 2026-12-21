// =============================================================================
//  MeshCentral — one request on the control channel, answered by its response id.
//
//  Server side only, like the fleet reader: log in with the vault login (x-meshauth header), wait for serverinfo,
//  send one command with a fresh responseid, resolve with MeshCentral's reply to exactly that id, close. Used for the
//  few writes HyperProx makes: an install link for a device group, and a device's own consent flags.
//  openMeshControl keeps one channel open for several commands (group and user management): it also keeps the
//  userinfo MeshCentral pushes after serverinfo (siteadmin: what the login may do), and a `quiet` send treats no reply
//  as "check by reading again" rather than as unreachable, since some writes (changeuserpass) never answer.
// =============================================================================

import { randomBytes } from 'node:crypto'
import { openMeshSocket, MeshSocketError, type MeshSocket } from './socket'
import { fleetUrl, pinnedAgent, type FleetConn } from './fleet'

export class MeshCommandError extends Error {
  constructor(readonly kind: 'unreachable' | 'auth' | 'denied' | 'protocol', message: string) { super(message); this.name = 'MeshCommandError' }
}

const authHeader = (c: FleetConn) => `${Buffer.from(c.user).toString('base64')},${Buffer.from(c.pass).toString('base64')}`

/** Send `command` (an object with an `action`) and resolve with the reply carrying the same responseid. */
export function meshRequest(c: FleetConn, command: Record<string, unknown>, opts: { timeoutMs?: number } = {}): Promise<Record<string, any>> {
  const timeoutMs = opts.timeoutMs ?? 20_000
  const responseid = `hp-${randomBytes(6).toString('hex')}`
  return new Promise((resolve, reject) => {
    let sock: MeshSocket | null = null
    let done = false
    const finish = (err: MeshCommandError | null, reply?: Record<string, any>) => {
      if (done) return
      done = true; clearTimeout(timer)
      try { sock?.close() } catch { /* gone */ }
      if (err) reject(err); else resolve(reply!)
    }
    const timer = setTimeout(() => finish(new MeshCommandError('unreachable', 'MeshCentral did not answer in time.')), timeoutMs)
    let u: URL
    try { u = fleetUrl(c.url) } catch { return finish(new MeshCommandError('unreachable', 'The MeshCentral address is not a valid web address.')) }
    openMeshSocket(u, { 'x-meshauth': authHeader(c) }, {
      onText: text => {
        let m: any
        try { m = JSON.parse(text) } catch { return }
        if (m?.action === 'close' || m?.action === 'noauth') return finish(new MeshCommandError('auth', 'MeshCentral refused the login HyperProx holds for it.'))
        if (m?.action === 'serverinfo') { sock?.sendText(JSON.stringify({ ...command, responseid })); return }
        if (m?.responseid === responseid) finish(null, m)
      },
      onClose: why => finish(new MeshCommandError('protocol', `MeshCentral closed the control channel (${why}).`)),
    }, { insecureTLS: c.insecureTLS, agent: pinnedAgent(c), timeoutMs }).then(s => { if (done) s.close(); else sock = s }, e => {
      finish(e instanceof MeshSocketError
        ? new MeshCommandError(e.kind === 'auth' ? 'auth' : e.kind === 'unreachable' ? 'unreachable' : 'protocol', e.kind === 'auth' ? 'MeshCentral refused the login HyperProx holds for it.' : e.message)
        : new MeshCommandError('protocol', 'MeshCentral did not answer as expected.'))
    })
  })
}

/** A reply's `result` as MeshCentral words it: absent or 'ok' is success, anything else is the reason it refused. */
export function refusal(reply: Record<string, any>): string | null {
  const r = reply?.result
  if (r === undefined || r === null || r === 'ok') return null
  return typeof r === 'string' ? r.slice(0, 200) : 'refused'
}

/** One open control channel for several commands in a row (group and user management, lib/meshcentral/manage.ts). */
export interface MeshControl {
  /** The signed-in account as MeshCentral pushed it after serverinfo (`userinfo`: siteadmin, links, 2FA markers); null if it did not. */
  readonly user: Record<string, any> | null
  /**
   * Send one command. Resolves with the reply carrying its responseid, or the first message `match` accepts (MeshCentral
   * answers some reads by action alone, and some writes only with an event). `quiet`: MeshCentral sends nothing back for
   * some writes (changeuserpass on success, editmesh without rights), so a timeout resolves null instead of failing,
   * and the caller checks the outcome by reading again.
   */
  send(command: Record<string, unknown>, opts?: { timeoutMs?: number; match?: (m: Record<string, any>) => boolean; quiet?: boolean }): Promise<Record<string, any> | null>
  close(): void
}

/** Log in, wait for serverinfo and the pushed userinfo, and hand back a channel for several commands. */
export function openMeshControl(c: FleetConn, opts: { timeoutMs?: number } = {}): Promise<MeshControl> {
  const timeoutMs = opts.timeoutMs ?? 20_000
  type Waiter = { id: string; match?: (m: Record<string, any>) => boolean; quiet: boolean; timer: NodeJS.Timeout; resolve: (m: Record<string, any> | null) => void; reject: (e: MeshCommandError) => void }
  const waiters = new Set<Waiter>()
  let sock: MeshSocket | null = null
  let user: Record<string, any> | null = null
  let closed = false
  const failAll = (e: MeshCommandError) => { for (const w of waiters) { clearTimeout(w.timer); w.reject(e) } waiters.clear() }
  return new Promise((resolve, reject) => {
    let ready = false, serverinfo = false
    let grace: NodeJS.Timeout | null = null
    const ctl: MeshControl = {
      get user() { return user },
      send(command, o = {}) {
        if (closed || !sock) return Promise.reject(new MeshCommandError('protocol', 'The MeshCentral control channel is closed.'))
        const id = `hp-${randomBytes(6).toString('hex')}`
        return new Promise((res, rej) => {
          const w: Waiter = {
            id, match: o.match, quiet: !!o.quiet, resolve: res, reject: rej,
            timer: setTimeout(() => { waiters.delete(w); if (w.quiet) res(null); else rej(new MeshCommandError('unreachable', 'MeshCentral did not answer in time.')) }, o.timeoutMs ?? timeoutMs),
          }
          waiters.add(w)
          sock!.sendText(JSON.stringify({ ...command, responseid: id }))
        })
      },
      close() { if (closed) return; closed = true; failAll(new MeshCommandError('protocol', 'The MeshCentral control channel is closed.')); try { sock?.close() } catch { /* gone */ } },
    }
    const timer = setTimeout(() => start(new MeshCommandError('unreachable', 'MeshCentral did not answer in time.')), timeoutMs)
    const start = (err: MeshCommandError | null) => {
      if (ready) return
      ready = true; clearTimeout(timer); if (grace) clearTimeout(grace)
      if (err) { ctl.close(); reject(err) } else resolve(ctl)
    }
    let u: URL
    try { u = fleetUrl(c.url) } catch { return start(new MeshCommandError('unreachable', 'The MeshCentral address is not a valid web address.')) }
    openMeshSocket(u, { 'x-meshauth': authHeader(c) }, {
      onText: text => {
        let m: any
        try { m = JSON.parse(text) } catch { return }
        if (m?.action === 'close' || m?.action === 'noauth') {
          const e = new MeshCommandError('auth', 'MeshCentral refused the login HyperProx holds for it.')
          if (!ready) return start(e)
          return failAll(e)
        }
        if (!ready) {
          if (m?.action === 'serverinfo') { serverinfo = true; grace = setTimeout(() => start(null), 1500) }
          if (m?.action === 'userinfo' && m.userinfo && typeof m.userinfo === 'object') { user = m.userinfo; if (serverinfo) start(null) }
          return
        }
        if (m?.action === 'userinfo' && m.userinfo && typeof m.userinfo === 'object') user = m.userinfo
        for (const w of waiters) {
          if (m?.responseid === w.id || (w.match && w.match(m))) { waiters.delete(w); clearTimeout(w.timer); w.resolve(m); break }
        }
      },
      onClose: why => {
        closed = true
        const e = new MeshCommandError('protocol', `MeshCentral closed the control channel (${why}).`)
        if (!ready) start(e); else failAll(e)
      },
    }, { insecureTLS: c.insecureTLS, agent: pinnedAgent(c), timeoutMs }).then(s => { if (ready && closed) s.close(); else sock = s }, e => {
      start(e instanceof MeshSocketError
        ? new MeshCommandError(e.kind === 'auth' ? 'auth' : e.kind === 'unreachable' ? 'unreachable' : 'protocol', e.kind === 'auth' ? 'MeshCentral refused the login HyperProx holds for it.' : e.message)
        : new MeshCommandError('protocol', 'MeshCentral did not answer as expected.'))
    })
  })
}
