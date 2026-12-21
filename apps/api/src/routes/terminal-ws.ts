// =============================================================================
//  HyperProx — Deck Terminal WebSocket
//
//  Registered under /ws so nginx's upgrade block carries it (see
//  config/nginx/conf.d/hyperprox.conf — /api does not proxy upgrades).
//  Auth is the ordinary session cookie: the upgrade request passes through the
//  same onRequest guard as every other route.
// =============================================================================

import { FastifyPluginAsync } from 'fastify'
import { connect, isAuthRefusal, HostKeyChangedError, JumpError } from '../lib/ssh-broker'
import { resolveTerminalTarget, terminalIdProblem, terminalTargetDeps } from '../lib/terminal-targets'
import { trackSocket } from '../lib/session-sockets'
import { isRemoteTerminalId, resolveRemoteConnect } from '../lib/clusters/deck'
import { auditCredentialUse } from '../lib/audit'
import { codecFor } from '../lib/terminal-charset'
import { loadHostSettings, loginsFor, resolveJump, type HostSettings } from '../lib/terminal-host-settings'
import { ClusterRefusal } from '../lib/clusters/registry'

interface TermQuery {
  /** Ignored: the address is worked out on the server from the id (lib/terminal-targets.ts). */
  host?:  string
  port?:  string
  /** '0' for a device with no shell to run tmux in — an appliance CLI. */
  tmux?:  string
  id?:    string
  cols?:  string
  rows?:  string
  session?: string
  /** '1' on the first open of a pane (not an automatic reconnect): the host's startup command runs then. */
  startup?: string
}

/** Server -> client frames. Kept small and explicit; no binary muxing. */
type OutFrame =
  | { t: 'status'; state: 'connecting' | 'ready' | 'closed'; detail?: string; persistent?: boolean; session?: string; hostKeyLearned?: boolean; fingerprint?: string }
  | { t: 'data';   d: string }
  /** keyRefused: every saved key was refused. The pane then asks what it can offer (GET /api/terminal/hosts/:id/key-fix). */
  | { t: 'error';  m: string; keyRefused?: boolean }
  /** The pinned key differs from the one offered: the pane asks the API to check it with Proxmox. */
  | { t: 'hostkey'; host: string; port: number; pinned: string; offered: string; offeredType: string }


/**
 * A failed SSH connection in words for the pane. HyperProx's own refusals (a host key that needs confirming, say)
 * carry their message; anything from the SSH library is described, never quoted. The error itself is in the log.
 */
export function terminalConnectText(e: any, host: string, port: number): string {
  const name = String(e?.name ?? '')
  if (/(Refusal|Refused|NotPinned|NotConfirmed|Mismatch)/.test(name) || /HostKey/.test(name)) return String(e?.message ?? 'Refused.')
  const m = `${e?.message ?? ''} ${e?.code ?? ''} ${e?.level ?? ''}`
  if (/authentication|client-authentication|permission denied/i.test(m)) return 'The login was refused. Check the saved username and password or key.'
  if (/ECONNREFUSED/.test(m)) return `Nothing is accepting SSH at ${host}:${port}.`
  if (/ETIMEDOUT|timed? ?out|EHOSTUNREACH|ENETUNREACH/i.test(m)) return `${host}:${port} did not answer.`
  if (/ENOTFOUND|EAI_AGAIN/.test(m)) return `${host} could not be found.`
  return 'Could not connect. The details are in the log.'
}

/** Every saved login was refused: say what was tried and what to do about it. */
export function terminalRefusedText(tried: string[], hadKey: boolean, host: string, port: number, user: string): string {
  const list = [...new Set(tried)].join(' and ')
  return hadKey
    ? `${host}:${port} refused ${list} for ${user}. Check the saved username, or add HyperProx's key to that machine's authorized keys for ${user}.`
    : `${host}:${port} refused ${list} for ${user}. Password login may be turned off for ${user} on that machine, and HyperProx has no key saved for it. Add HyperProx's key to its authorized keys, or save a key for this host.`
}

export const terminalWsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get<{ Querystring: TermQuery }>('/term', { websocket: true }, async (socket, req) => {
    const q     = req.query
    const id    = (q.id   ?? '').trim()
    const cols  = Math.min(Math.max(Number(q.cols) || 80, 20), 500)
    const rows  = Math.min(Math.max(Number(q.rows) || 24, 5),  200)

    const send = (frame: OutFrame) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame))
    }

    const bail = (message: string) => {
      send({ t: 'error', m: message })
      send({ t: 'status', state: 'closed' })
      socket.close()
    }

    async function openRemote() {
      let t
      try { t = await resolveRemoteConnect(id) }
      catch (e: any) {
        if (e?.name === 'VaultLockedError') return bail('HyperProx is locked. Sign in again, then reconnect.')
        if (e instanceof ClusterRefusal) return bail(e.message)
        fastify.log.error({ err: e, id }, '[terminal] could not prepare a remote pane')
        return bail('Could not open that host. The details are in the log.')
      }
      const who = { by: req.session!.email, role: req.session!.role, ...(req.apiToken?.name ? { token: req.apiToken.name } : {}) }
      send({ t: 'status', state: 'connecting', detail: `${t.clusterName} / ${t.label}` })
      const started = Date.now()
      let result
      try {
        result = await connect({ host: t.host, port: t.port, cred: t.cred, cols, rows, session: q.session, useTmux: !t.command && q.tmux !== '0', strictPin: t.strictPin, ...(t.command ? { command: t.command } : {}) })
      } catch (e: any) {
        fastify.log.warn({ cluster: t.clusterId, node: t.node, err: e }, '[terminal] remote connect failed')
        await auditCredentialUse('deck.remote.session.failed', `cluster:${t.clusterId}`, { ...who, server: t.clusterName, host: t.label, node: t.node })
        return bail(terminalConnectText(e, t.node, t.port))
      }
      const { channel, client, persistent, session } = result
      // The tab was closed while the connection was being made: nobody is left to teardown, so close it here.
      if (socket.readyState !== socket.OPEN) { try { channel.end() } catch { /* gone */ } try { client.end() } catch { /* gone */ } return }
      // Audit: who, which server, which host, and when. Deliberately not the key.
      const audited = { ...who, server: t.clusterName, host: t.label, node: t.node, kind: t.command ? 'guest' : 'node' }
      // Not awaited, so the handlers below are attached at once (see the local pane).
      void auditCredentialUse('deck.remote.session.start', `cluster:${t.clusterId}`, { ...audited, startedAt: new Date(started).toISOString() })
      send({ t: 'status', state: 'ready', persistent, session: persistent ? session : undefined })
      // Streaming UTF-8 decoders (one per stream), so a character split across packets arrives whole.
      const out = codecFor('UTF-8'), err = codecFor('UTF-8')
      channel.on('data', (d: Buffer) => send({ t: 'data', d: out.decode(d) }))
      channel.stderr?.on('data', (d: Buffer) => send({ t: 'data', d: err.decode(d) }))
      let ended = false
      const teardown = (why: string) => {
        if (!ended) {
          ended = true
          void auditCredentialUse('deck.remote.session.end', `cluster:${t.clusterId}`, { ...audited, startedAt: new Date(started).toISOString(), endedAt: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 1000), why })
        }
        try { channel.end() } catch { /* already gone */ }
        try { client.end() } catch { /* already gone */ }
        if (socket.readyState === socket.OPEN) { send({ t: 'status', state: 'closed', detail: why }); socket.close() }
      }
      channel.on('close', () => teardown('remote closed'))
      client.on('error', (e: any) => { fastify.log.warn({ node: t.node, err: e }, '[terminal] remote ssh error'); send({ t: 'error', m: 'Connection lost.' }); teardown('ssh error') })
      socket.on('message', (raw: any) => {
        let msg: any
        try { msg = JSON.parse(raw.toString()) } catch { return }
        if (msg.t === 'data' && typeof msg.d === 'string') channel.write(msg.d)
        else if (msg.t === 'resize') channel.setWindow(Math.min(Math.max(Number(msg.rows) || rows, 5), 200), Math.min(Math.max(Number(msg.cols) || cols, 20), 500), 0, 0)
      })
      socket.on('close', () => teardown('browser disconnected'))
    }

    // A shell outlives nothing: signing out, a lock or the session ending closes it (and the SSH session with it).
    if (!req.session) return bail('Sign in again.')
    trackSocket(req.session, socket as any, 'terminal')
    if (!id)   return bail('No host id was given for this pane.')
    // A host on a remote server: its own per-node key, its own pin rule, audited start and end.
    if (isRemoteTerminalId(id)) return openRemote()

    // A node's root login shares the credential store with the Terminal's logins; no pane may open one.
    const refused = terminalIdProblem(id)
    if (refused) return bail(refused)

    let creds
    let settings: HostSettings = {}
    try {
      settings = await loadHostSettings(id)
      creds = await loginsFor(id, settings)
    } catch (e: any) {
      fastify.log.error({ err: e, id }, '[terminal] could not read the saved login')
      return bail(e?.name === 'VaultLockedError' ? 'HyperProx is locked. Sign in again, then reconnect.' : 'The saved login could not be read. The details are in the log.')
    }
    if (!creds.length) return bail(`No saved login for ${id}. Add one and reconnect.`)
    const cred = creds[0]

    // Where the login goes is HyperProx's to decide, never the browser's: the address the client sent is ignored.
    let target
    try { target = await resolveTerminalTarget(id, settings.port ?? cred.port, terminalTargetDeps()) }
    catch (e: any) { return bail(e.message) }
    const { host, port } = target
    let jump
    if (settings.jump) {
      try { jump = await resolveJump(settings.jump) } catch (e: any) { return bail(e?.message ?? 'The jump host could not be prepared.') }
    }
    send({ t: 'status', state: 'connecting', detail: `${host}:${port}` })

    const started = Date.now()
    // Keys first, then a saved password; a login the server refuses is followed by the next, and only a refusal
    // of every one ends the attempt.
    let result
    const tried: string[] = []
    for (const c of creds) {
      try {
        result = await connect({ host, port, cred: c, cols, rows, session: q.session, useTmux: target.tmux && q.tmux !== '0', ...(jump ? { jump } : {}) })
        break
      } catch (e: any) {
        fastify.log.warn({ host, port, user: c.username, err: e }, '[terminal] connect failed')
        // A failure on the jump host is reported as the jump host's, and never retried with the target's other logins.
        const inner = e instanceof JumpError ? e.inner : e
        if (inner instanceof HostKeyChangedError) {
          send({ t: 'hostkey', host: inner.host, port: inner.port, pinned: inner.pinned, offered: inner.offered, offeredType: inner.offeredType })
          return bail(e instanceof JumpError ? `The jump host's key has changed. ${inner.message}` : e.message)
        }
        if (e instanceof JumpError) return bail(isAuthRefusal(inner) ? `The jump host ${e.host}:${e.port} refused its saved login.` : `Could not reach the jump host ${e.host}:${e.port}.`)
        if (!isAuthRefusal(e)) return bail(terminalConnectText(e, host, port))
        tried.push(c.privateKey ? 'a saved key' : 'a saved password')
      }
    }
    if (!result) {
      const hadKey = creds.some(c => !!c.privateKey)
      if (!hadKey) return bail(terminalRefusedText(tried, false, host, port, cred.username))
      send({ t: 'error', m: terminalRefusedText(tried, true, host, port, cred.username), keyRefused: true })
      send({ t: 'status', state: 'closed' })
      return socket.close()
    }

    const { channel, client, persistent, created, session, hostKeyLearned, fingerprint } = result
    // The tab was closed while the connection was being made: nobody is left to teardown, so close it here.
    if (socket.readyState !== socket.OPEN) { try { channel.end() } catch { /* gone */ } try { client.end() } catch { /* gone */ } return }

    // Audit: who opened what, and for how long. Deliberately not the credential.
    fastify.log.info({ host, port, user: cred.username, persistent }, '[terminal] session opened')
    const who = { by: req.session!.email, role: req.session!.role, ...(req.apiToken?.name ? { token: req.apiToken.name } : {}) }
    const audited = { ...who, id, host, port, user: cred.username, startedAt: new Date(started).toISOString() }
    // Not awaited: the close and message handlers below must be attached before any await, or a tab closed meanwhile leaks the channel.
    void auditCredentialUse('deck.session.start', `host:${id}`, audited)

    send({
      t: 'status',
      state:   'ready',
      persistent,
      session: persistent ? session : undefined,
      hostKeyLearned,
      fingerprint,
    })

    // The host's character set (per-host setting, UTF-8 unless set): output decoded from it, keys encoded into it.
    const codec = codecFor(settings.charset), errCodec = codecFor(settings.charset)
    channel.on('data',  (d: Buffer) => send({ t: 'data', d: codec.decode(d) }))
    channel.stderr?.on('data', (d: Buffer) => send({ t: 'data', d: errCodec.decode(d) }))
    // The host's startup command: once, when the person opens the pane (not on an automatic reconnect), and only in a
    // shell this connect created. A reattached tmux session is already running something; typing into it is not wanted.
    if (settings.startup && q.startup === '1' && created) setTimeout(() => { try { channel.write(codec.encode(settings.startup + '\n')) } catch { /* closed already */ } }, 400)

    let ended = false
    const teardown = (why: string) => {
      fastify.log.info(
        { host, port, user: cred!.username, seconds: Math.round((Date.now() - started) / 1000), why },
        '[terminal] session closed',
      )
      if (!ended) {
        ended = true
        void auditCredentialUse('deck.session.end', `host:${id}`, { ...audited, endedAt: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 1000), why })
      }
      try { channel.end() } catch { /* already gone */ }
      try { client.end()  } catch { /* already gone */ }
      if (socket.readyState === socket.OPEN) {
        send({ t: 'status', state: 'closed', detail: why })
        socket.close()
      }
    }

    channel.on('close', () => teardown('remote closed'))
    client.on('error', (e: any) => {
      fastify.log.warn({ host, port, err: e }, '[terminal] ssh connection error')
      send({ t: 'error', m: 'Connection lost.' })
      teardown('ssh error')
    })

    socket.on('message', (raw: any) => {
      let msg: any
      try { msg = JSON.parse(raw.toString()) } catch { return }

      if (msg.t === 'data' && typeof msg.d === 'string') {
        channel.write(codec.encode(msg.d))
      } else if (msg.t === 'resize') {
        const c = Math.min(Math.max(Number(msg.cols) || cols, 20), 500)
        const r = Math.min(Math.max(Number(msg.rows) || rows, 5),  200)
        channel.setWindow(r, c, 0, 0)
      }
    })

    socket.on('close', () => teardown('browser disconnected'))
  })
}
