// =============================================================================
//  HyperProx — SSH Broker
//
//  Opens interactive SSH sessions for the Deck. Credentials are decrypted here
//  and never leave this process: no route returns one, and none is ever sent to
//  the browser.
//
//  Two rules this file exists to enforce:
//    1. Host keys are pinned on first connect and a change is refused loudly.
//       Terminal managers are notorious for accepting any key silently.
//    2. Sessions live in tmux on the target, not in the browser. Closing the
//       tab must not kill the work.
// =============================================================================

import { Client } from 'ssh2'
import type { ClientChannel, ConnectConfig, SFTPWrapper } from 'ssh2'
import { createHash } from 'crypto'
import { getCredential, setCredential, deleteCredential, listCredentialKeys } from './credentials'
import type { PinEvidence, PinSource } from './hostkey-pins'

export const CREDENTIAL_CATEGORY   = 'deck'
export const CRED_PROVIDER   = 'ssh'
const HOSTKEY_PROVIDER       = 'hostkey'

/** Credential id used when one login is shared across the fleet. */
export const SHARED_CREDENTIAL_ID = '_shared'

/**
 * Default tmux session name on the target. Stable, so a reconnect re-attaches.
 *
 * Panes pass their own name so that two panes on the SAME host get separate
 * sessions: tmux mirrors every client attached to one session and sizes it to
 * the smallest, so a shared name turns split view into two views of one shell
 * that fight over the window size.
 */
export const TMUX_SESSION = 'terminal'

/** tmux session names cannot contain '.' or ':'; keep it to something safe. */
export function sessionName(raw?: string): string {
  const cleaned = (raw ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)
  return cleaned || TMUX_SESSION
}

/** The Deck's scrollback inside tmux: at least this many lines (tmux's own default is 2000). */
export const TMUX_HISTORY = 10_000

/**
 * The command that attaches a Deck pane to its tmux session, creating it when it is not there.
 *
 * tmux draws in the terminal's alternate screen and redraws rather than streaming every line, so the browser's own
 * scrollback never holds what scrolled past: scrolling has to happen inside tmux. Turning tmux's mouse on for this
 * session (never globally) makes the wheel, the trackpad and touch enter tmux's copy mode and scroll its history, and
 * pass the wheel on to full-screen programs (vim, less) as they expect.
 *
 * The history limit is raised to TMUX_HISTORY, only when lower, and only for this session: never with -g, so the
 * person's other tmux sessions keep their own setting. tmux reads it when a pane is made, and new-session makes the
 * first pane before any option can be set on the session, so a session this connect creates is started detached,
 * given the limit, and its first window swapped for a fresh one before attaching. A session that already exists
 * keeps the history it has. `-q` keeps an older tmux without an option from refusing the whole line.
 */
export function tmuxAttachCommand(name: string, existing = false): string {
  const s = sessionName(name)
  const t = `'=${s}:'`
  if (existing) return `tmux new-session -A -s ${s} \\; set-option -q -t ${t} mouse on`
  return `tmux new-session -d -s ${s} \\; ` +
    `if-shell -F -t ${t} '#{e|<:#{history-limit},${TMUX_HISTORY}}' 'set-option -q -t =${s}: history-limit ${TMUX_HISTORY}' \\; ` +
    `new-window -d -t ${t} \\; kill-window -t '=${s}:^' \\; move-window -r -t ${t} \\; ` +
    `set-option -q -t ${t} mouse on \\; attach-session -t '=${s}'`
}

export interface TerminalCredential {
  username:    string
  port:        number
  password?:   string
  privateKey?: string
  passphrase?: string
}

export interface ConnectResult {
  /** Present only for an `sftp` connect. */
  sftp?:          SFTPWrapper
  channel:        ClientChannel
  client:         Client
  /** true when tmux was found and the session persists across disconnects. */
  persistent:     boolean
  /** true when this connect started a new shell: a plain shell, or a tmux session that did not exist yet. false when it reattached to a running tmux session. */
  created:        boolean
  /** The tmux session actually attached to, when persistent. */
  session:        string
  /** true when this connect learned the host key rather than matching a pinned one. */
  hostKeyLearned: boolean
  fingerprint:    string
}

// ---------------------------------------------------------------------------
//  Credential storage
// ---------------------------------------------------------------------------

/** Credential ids are opaque keys — keep them filesystem/url safe. */
export function credentialId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 120)
}

export async function saveCredential(id: string, cred: TerminalCredential): Promise<void> {
  await setCredential(CREDENTIAL_CATEGORY, CRED_PROVIDER, credentialId(id), JSON.stringify(cred), true)
}

export async function removeCredential(id: string): Promise<void> {
  await deleteCredential(CREDENTIAL_CATEGORY, CRED_PROVIDER, credentialId(id))
}

export async function listCredentials(): Promise<Array<{ id: string; updatedAt: Date }>> {
  const rows = await listCredentialKeys(CREDENTIAL_CATEGORY, CRED_PROVIDER)
  return rows.map(r => ({ id: r.key, updatedAt: r.updatedAt }))
}

/** A one-off command refused because the host's key is not pinned, or changed. Its message says what to do. */
export class HostKeyRefusedError extends Error {
  constructor(message: string) { super(message); this.name = 'HostKeyRefusedError' }
}

/** Thrown for an id the Terminal must never use: a node login (node-<name>) or the shared login itself. */
export class CredentialIdRefused extends Error {
  constructor(message: string) { super(message); this.name = 'CredentialIdRefused' }
}

/**
 * Resolve the credential for a host: its own first, then (for a cluster guest only) the shared one.
 * Returns null when neither exists, so the caller can prompt.
 *
 * Node logins share this store (hyperprox:deck/ssh, `node-<name>`) but are never returned here: they are
 * HyperProx's root logins to the hypervisors (lib/node-exec.ts nodeCredential reads them), and an operator who
 * may open a guest pane must not be able to open one with a node's login. The shared login is for the shelf
 * of guests it was saved for, not for a hand-added host or a plug-in's device.
 */
export async function loadCredentials(id: string): Promise<TerminalCredential[]> {
  const key = credentialId(id)
  if (key.toLowerCase().startsWith('node-')) throw new CredentialIdRefused('Node logins are not available in the Terminal.')
  if (key === SHARED_CREDENTIAL_ID) throw new CredentialIdRefused('The shared login is used only through a guest\'s own id.')
  const candidates = /^(lxc|qemu)-\d{1,9}$/.test(key) ? [key, SHARED_CREDENTIAL_ID] : [key]
  const found: TerminalCredential[] = []
  for (const candidate of candidates) {
    const raw = await getCredential(CREDENTIAL_CATEGORY, CRED_PROVIDER, candidate)
    if (raw) {
      try { found.push(JSON.parse(raw) as TerminalCredential) }
      catch { throw new Error(`Stored credential "${candidate}" is not readable JSON`) }
    }
  }
  // Keys before passwords (stable otherwise: a host's own login before the shared one). A saved password must
  // never shadow a key that would have worked, and root logins by password are often switched off.
  return [...found.filter(c => !!c.privateKey), ...found.filter(c => !c.privateKey)]
}

/** True when the server turned a login away (as opposed to a network or host-key failure). */
export function isAuthRefusal(e: any): boolean {
  return /authentication|permission denied/i.test(`${e?.message ?? ''} ${e?.level ?? ''}`)
}

export async function loadCredential(id: string): Promise<TerminalCredential | null> {
  return (await loadCredentials(id))[0] ?? null
}

// ---------------------------------------------------------------------------
//  Host key pinning
// ---------------------------------------------------------------------------

/** OpenSSH-style fingerprint, so it can be compared against ssh-keygen -lf output. */
export function fingerprintOf(key: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
}

export async function listHostKeys(): Promise<Array<{ host: string; updatedAt: Date }>> {
  const rows = await listCredentialKeys(CREDENTIAL_CATEGORY, HOSTKEY_PROVIDER)
  return rows.map(r => ({ host: r.key, updatedAt: r.updatedAt }))
}

export async function forgetHostKey(host: string): Promise<void> {
  await deleteCredential(CREDENTIAL_CATEGORY, HOSTKEY_PROVIDER, credentialId(host))
  await deleteCredential(CREDENTIAL_CATEGORY, 'hostkey-source', credentialId(host)).catch(() => undefined)
  await deleteCredential(CREDENTIAL_CATEGORY, 'hostkey-evidence', credentialId(host)).catch(() => undefined)
}

/**
 * Replace the pin for host:port with exactly `fingerprint`, recording how (and, for a verified one, with what).
 * Only lib/terminal-hostkey.ts calls this, after it checked the new key with Proxmox or a person accepted it.
 */
export async function repinHostKey(host: string, port: number, fingerprint: string, source: PinSource, evidence: PinEvidence | null): Promise<void> {
  if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) throw new Error('That is not an SSH SHA256 fingerprint.')
  const id = credentialId(`${host}:${port}`)
  await setCredential(CREDENTIAL_CATEGORY, HOSTKEY_PROVIDER, id, fingerprint, false)
  await setCredential(CREDENTIAL_CATEGORY, 'hostkey-source', id, source, false)
  if (evidence) await setCredential(CREDENTIAL_CATEGORY, 'hostkey-evidence', id, JSON.stringify(evidence), false)
  else await deleteCredential(CREDENTIAL_CATEGORY, 'hostkey-evidence', id).catch(() => undefined)
}

/** The key type written inside an SSH public key blob ("ssh-ed25519"), or "unknown". */
export function keyTypeOf(key: Buffer): string {
  if (key.length < 4) return 'unknown'
  const len = key.readUInt32BE(0)
  if (len <= 0 || len > 64 || 4 + len > key.length) return 'unknown'
  return key.subarray(4, 4 + len).toString('latin1')
}

/** A pinned key that differs from the one offered. The Deck turns this into a check with Proxmox. */
/** A failure on the jump host, not the target: its key changed, its login was refused, or it could not be reached. */
export class JumpError extends Error {
  constructor(readonly inner: Error, readonly host: string, readonly port: number) {
    super(`Jump host ${host}:${port}: ${inner.message}`)
    this.name = 'JumpError'
  }
}

export class HostKeyChangedError extends Error {
  constructor(readonly host: string, readonly port: number, readonly pinned: string, readonly offered: string, readonly offeredType: string) {
    super(
      `Host key for ${host}:${port} has changed.\r\n` +
      `  pinned:   ${pinned}\r\n` +
      `  offered:  ${offered}\r\n` +
      `Refusing to connect.`,
    )
    this.name = 'HostKeyChangedError'
  }
}

// ---------------------------------------------------------------------------
//  Connect
// ---------------------------------------------------------------------------

export interface ConnectOptions {
  host:    string
  port:    number
  cred:    TerminalCredential
  cols:    number
  rows:    number
  /** Set false to get a plain login shell instead of attaching to tmux. */
  useTmux?: boolean
  /** tmux session to attach to or create. Defaults to TMUX_SESSION. */
  session?: string
  /**
   * Run this one command in the pane's pty instead of a login shell (a guest on a remote server is entered through
   * its node: `pct enter 101`). It is HyperProx's own text, never the browser's, and it implies no tmux.
   */
  command?: string
  /**
   * Replaces the pin check: called with the offered key's fingerprint, it resolves to accept and throws to refuse
   * (the error reaches the caller). A remote server's pins are kept per server and only confirmed ones count.
   */
  strictPin?: (fingerprint: string) => Promise<void>
  /** Open an SFTP subsystem instead of a shell: same login, same host key pin, no pty. The result has `sftp`, not a usable `channel`. */
  sftp?: boolean
  /**
   * With `sftp`: speak SFTP to this command's stdin and stdout instead of the server's sftp subsystem. A container on a
   * remote server is reached through its node, so its files come from an sftp-server started inside it
   * (`pct exec 101 -- …`), and every path resolves in the container, never on the node. HyperProx's own fixed text.
   */
  sftpCommand?: string
  /** Reach the host through this one (a bastion): its own saved login and pinned key. One hop only. */
  jump?: { host: string; port: number; cred: TerminalCredential }
}

/**
 * Open a session and return the live channel.
 *
 * Rejects rather than prompting when the host key has changed — a silent accept
 * is the whole reason this kind of tool gets people compromised.
 */
export function connect(opts: ConnectOptions): Promise<ConnectResult> {
  const { host, port, cred, cols, rows } = opts
  const useTmux = opts.useTmux !== false && !opts.command
  const tmuxName = sessionName(opts.session)
  const pinKey  = credentialId(`${host}:${port}`)

  return new Promise<ConnectResult>((resolve, reject) => {
    const client = new Client()

    let fingerprint    = ''
    let hostKeyLearned = false
    let settled        = false
    let hop: Client | null = null

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      try { client.end() } catch { /* already gone */ }
      try { hop?.end() } catch { /* already gone */ }
      reject(err)
    }

    client.on('error', err => fail(err as Error))
    client.on('close', () => { if (!settled) fail(new Error('Connection closed before a shell opened')) })

    client.on('ready', () => {
      if (opts.sftp) {
        if (opts.sftpCommand) {
          // ssh2 opens an SFTP channel and then asks for the "sftp" subsystem; for this one channel the request is an
          // exec of the command instead. Restored at once, so nothing else on this client is affected.
          const proto = (client as any)._protocol
          const subsystem = proto.subsystem
          proto.subsystem = function (chan: number, _name: string, wantReply: boolean) {
            proto.subsystem = subsystem
            return proto.exec(chan, opts.sftpCommand, wantReply)
          }
        }
        client.sftp((err, sftp) => {
          if (err) return fail(err)
          settled = true
          resolve({ channel: undefined as unknown as ClientChannel, sftp, client, persistent: false, created: true, session: '', hostKeyLearned, fingerprint })
        })
        return
      }
      // tmux is what makes a pane survive a closed browser. Probe rather than
      // assume — plenty of containers ship without it, and a missing binary
      // must degrade to a plain shell, not to a hang.
      const openShell = (persistent: boolean, existing = false) => {
        const done = (err: Error | undefined, channel: ClientChannel) => {
          if (err) return fail(err)
          settled = true
          resolve({ channel, client, persistent, created: !(persistent && existing), session: tmuxName, hostKeyLearned, fingerprint })
        }

        const pty = { term: 'xterm-256color', cols, rows }

        if (opts.command) {
          client.exec(opts.command, { pty }, done)
        } else if (persistent) {
          // Attach to the session, creating it when the probe found none; see tmuxAttachCommand for the scrolling.
          client.exec(tmuxAttachCommand(tmuxName, existing), { pty }, done)
        } else {
          client.shell(pty, done)
        }
      }

      if (!useTmux) return openShell(false)

      // Any output at all used to count as "tmux is here", which is wrong twice
      // over: a shell prints "not found" to stdout on some systems, and an
      // appliance CLI answers an unknown command with a syntax error. Require a
      // zero exit AND something that looks like a path to a binary named tmux.
      // The same probe says whether the named session is already running, so the caller knows if this attach created it.
      client.exec(`command -v tmux && { tmux has-session -t ${tmuxName} 2>/dev/null && echo hpx-existing-session; true; }`, (err, probe) => {
        if (err) return openShell(false)
        let out = ''
        let exitCode: number | null = null
        probe.on('data', (d: Buffer) => { out += d.toString() })
        probe.on('exit', (code: number) => { exitCode = code })
        probe.on('close', () => openShell(exitCode === 0 && /^\/\S*\/tmux\s*$/m.test(out), /^hpx-existing-session\s*$/m.test(out)))
      })
    })

    // Checks a host's key against its pin, learning it on first sight. Used for the target and for a jump host.
    const verifier = (h: string, pt: number, pinK: string, onFp: (fp: string) => void, onLearned: () => void,
      strict?: (fingerprint: string) => Promise<void>, failer: (e: Error) => void = fail) => (key: Buffer, verified: (ok: boolean) => void) => {
      const fp = fingerprintOf(key)
      onFp(fp)
      if (strict) {
        strict(fp).then(() => verified(true)).catch(e => { failer(e as Error); verified(false) })
        return
      }
      getCredential(CREDENTIAL_CATEGORY, HOSTKEY_PROVIDER, pinK)
        .then(async pinned => {
          if (!pinned) {
            // Learned on first connection. The Terminal shows it, but nobody has accepted it, so it is NOT a
            // confirmed pin: requirePin callers refuse it until an admin confirms it (Setup checklist).
            await setCredential(CREDENTIAL_CATEGORY, HOSTKEY_PROVIDER, pinK, fp, false)
            await setCredential(CREDENTIAL_CATEGORY, 'hostkey-source', pinK, 'terminal-auto', false)
            onLearned()
            return verified(true)
          }
          if (pinned !== fp) {
            failer(new HostKeyChangedError(h, pt, pinned, fp, keyTypeOf(key)))
            return verified(false)
          }
          verified(true)
        })
        .catch(e => { failer(e as Error); verified(false) })
    }

    const config: ConnectConfig = {
      host,
      port,
      username:         cred.username,
      readyTimeout:     15_000,
      keepaliveInterval: 20_000,
      hostVerifier: verifier(host, port, pinKey, fp => { fingerprint = fp }, () => { hostKeyLearned = true }, opts.strictPin),
    }

    if (cred.privateKey) {
      config.privateKey = cred.privateKey
      if (cred.passphrase) config.passphrase = cred.passphrase
    } else if (cred.password) {
      config.password = cred.password
    } else {
      return fail(new Error('Credential has neither a password nor a private key'))
    }

    if (opts.jump) {
      // One hop: sign in to the jump host first (its own login and pin), then open the target through it.
      const j = opts.jump
      const h = new Client()
      hop = h
      const failHop = (e: Error) => fail(e instanceof JumpError ? e : new JumpError(e, j.host, j.port))
      const jumpConfig: ConnectConfig = {
        host: j.host, port: j.port, username: j.cred.username, readyTimeout: 15_000, keepaliveInterval: 20_000,
        hostVerifier: verifier(j.host, j.port, credentialId(`${j.host}:${j.port}`), () => {}, () => {}, undefined, failHop),
      }
      if (j.cred.privateKey) { jumpConfig.privateKey = j.cred.privateKey; if (j.cred.passphrase) jumpConfig.passphrase = j.cred.passphrase }
      else if (j.cred.password) jumpConfig.password = j.cred.password
      else return fail(new Error('The jump host login has neither a password nor a private key'))
      h.on('error', err => failHop(err as Error))
      client.on('close', () => { try { h.end() } catch { /* already gone */ } })
      h.on('ready', () => {
        h.forwardOut('127.0.0.1', 0, host, port, (err, stream) => {
          if (err) return fail(err)
          config.sock = stream
          try { client.connect(config) } catch (e: any) { fail(e) }
        })
      })
      try { h.connect(jumpConfig) } catch (e: any) { fail(e) }
      return
    }
    try { client.connect(config) }
    catch (e: any) { fail(e) }
  })
}

/**
 * The exit code of a finished command. A channel that closed with no exit status (killed by a signal, the
 * session dropped mid-run) is a failure: code -1, never 0.
 */
export function exitStatus(code: number | null | undefined, signal?: string | null): { code: number; note: string } {
  if (typeof code === 'number') return { code, note: '' }
  return { code: -1, note: signal ? `\n[command ended by signal ${signal}]` : '\n[connection closed before the command reported an exit status]' }
}

/**
 * Run one command and collect its output. Used for setup tasks that are not a
 * session — installing tmux, probing what a host has — so they do not have to
 * be typed into a pane by hand.
 */
export function runCommand(
  opts: Omit<ConnectOptions, 'cols' | 'rows' | 'useTmux'> & { command: string; timeoutMs?: number },
): Promise<{ code: number; output: string }> {
  const { host, port, cred, command } = opts
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000

  return new Promise((resolve, reject) => {
    const client = new Client()
    let out = ''
    let settled = false
    let refusal: Error | null = null

    const fail = (e: Error) => { if (!settled) { settled = true; clearTimeout(timer); try { client.end() } catch {} ; reject(refusal ?? e) } }
    // readyTimeout covers the handshake only; this ends a command that hangs or waits for input after login.
    const timer = setTimeout(() => fail(new Error(`The command did not finish within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs)

    client.on('error', e => fail(e as Error))
    client.on('ready', () => {
      client.exec(command, { pty: true }, (err, stream) => {
        if (err) return fail(err)
        let exit: { code?: number | null; signal?: string | null } = {}
        stream.on('data', (d: Buffer) => { out += d.toString() })
        stream.stderr?.on('data', (d: Buffer) => { out += d.toString() })
        stream.on('exit', (code: number | null, signal?: string | null) => { exit = { code, signal } })
        stream.on('close', (code?: number | null, signal?: string | null) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          try { client.end() } catch { /* already gone */ }
          const r = exitStatus(exit.code ?? code, exit.signal ?? signal)
          resolve({ code: r.code, output: out + r.note })
        })
      })
    })

    const config: ConnectConfig = {
      host, port, username: cred.username, readyTimeout: 15_000,
      // The host key must already be pinned (a Terminal pane pins it on first connect, and shows it). A host
      // with no pin is refused before any login is sent: this runs a command as that login, unattended.
      hostVerifier: (key: Buffer, verified: (ok: boolean) => void) => {
        const fp = fingerprintOf(key)
        // The pin at this cluster's own id (hostkey-pins pinId), the same one unattendedPinTrusted reads.
        import('./hostkey-pins').then(m => m.pinnedKey(host, port))
          .then(async pinned => {
            if (!pinned) refusal = new HostKeyRefusedError(`${host}:${port} has no pinned host key yet (it presents ${fp}). Open it in a Terminal pane first, check the key it shows, then try again.`)
            else if (pinned !== fp) refusal = new HostKeyRefusedError(`Host key for ${host}:${port} has changed (pinned ${pinned}, offered ${fp}). Refusing to connect.`)
            if (pinned && pinned === fp) {
              // A key learned on first sight and never confirmed is not trusted for an unattended command, unless it was
              // already pinned before this check existed.
              const { unattendedPinTrusted } = await import('./hostkey-pins')
              if (!(await unattendedPinTrusted(host, port))) {
                refusal = new HostKeyRefusedError(`${host}:${port} has a host key nobody has confirmed yet (${fp}). Confirm it under the host's key check, then try again.`)
                return verified(false)
              }
            }
            verified(!!pinned && pinned === fp)
          })
          .catch(() => verified(false))
      },
    }
    if (cred.privateKey) {
      config.privateKey = cred.privateKey
      if (cred.passphrase) config.passphrase = cred.passphrase
    } else if (cred.password) {
      config.password = cred.password
    } else {
      return fail(new Error('Credential has neither a password nor a private key'))
    }

    try { client.connect(config) } catch (e: any) { fail(e) }
  })
}

/** Why a sign-in test stopped short of a verdict on the login itself. */
export class LoginCheckSkipped extends Error {
  constructor(message: string, readonly kind: 'unpinned' | 'changed') { super(message); this.name = 'LoginCheckSkipped' }
}

/**
 * Sign in and sign straight out: the login is offered and nothing else happens. No shell, no command, no
 * subsystem, no pty. Used by the Deck's login status check (lib/terminal-login-check.ts).
 *
 * The host key must already be pinned and must match: an unpinned or changed key is refused before any login is
 * sent (LoginCheckSkipped), and nothing is learned or pinned here. Resolves on success; rejects with the server's
 * refusal (isAuthRefusal), a network error, or a timeout.
 */
export function checkLogin(opts: { host: string; port: number; cred: TerminalCredential; timeoutMs?: number }): Promise<void> {
  const { host, port, cred } = opts
  const timeoutMs = opts.timeoutMs ?? 6_000
  return new Promise((resolve, reject) => {
    const client = new Client()
    let settled = false
    let skipped: Error | null = null
    const finish = (e: Error | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { client.end() } catch { /* already gone */ }
      if (e) reject(skipped ?? e); else resolve()
    }
    // readyTimeout covers the handshake; this covers a host that accepts the TCP connection and then says nothing.
    const timer = setTimeout(() => finish(new Error(`Timed out after ${timeoutMs} ms`)), timeoutMs + 500)
    client.on('error', e => finish(e as Error))
    client.on('ready', () => finish(null))
    client.on('close', () => finish(new Error('The connection closed before sign-in finished')))
    const config: ConnectConfig = {
      host, port, username: cred.username, readyTimeout: timeoutMs,
      hostVerifier: (key: Buffer, verified: (ok: boolean) => void) => {
        const fp = fingerprintOf(key)
        getCredential(CREDENTIAL_CATEGORY, HOSTKEY_PROVIDER, credentialId(`${host}:${port}`))
          .then(pinned => {
            if (!pinned) skipped = new LoginCheckSkipped('Its host key is not pinned yet: open it once to check the key.', 'unpinned')
            else if (pinned !== fp) skipped = new LoginCheckSkipped('Its host key has changed: open it to review the new key.', 'changed')
            verified(!!pinned && pinned === fp)
          })
          .catch(() => verified(false))
      },
    }
    if (cred.privateKey) {
      config.privateKey = cred.privateKey
      if (cred.passphrase) config.passphrase = cred.passphrase
    } else if (cred.password) {
      config.password = cred.password
    } else {
      return finish(new Error('Credential has neither a password nor a private key'))
    }
    try { client.connect(config) } catch (e: any) { finish(e) }
  })
}
