// =============================================================================
//  MeshCentral — one request on the control channel, answered by its response id.
//
//  Server side only, like the fleet reader: log in with the vault login (x-meshauth header), wait for serverinfo,
//  send one command with a fresh responseid, resolve with MeshCentral's reply to exactly that id, close. Used for the
//  few writes HyperProx makes: an install link for a device group, and a device's own consent flags.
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
