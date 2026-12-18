// =============================================================================
//  The Proxmox console of a container or VM, opened by HyperProx's API and relayed to noVNC in the Deck.
//
//    1. In the guest's own cluster (home, or a connected remote through its pinned connection): find its node, ask
//       for a console (POST …/vncproxy websocket=1). Proxmox answers with a port, a ticket and a one-time password.
//    2. Open Proxmox's console websocket (…/vncwebsocket?port=&vncticket=) with HyperProx's API token.
//    3. Complete the VNC handshake with the one-time password (lib/pve-console/rfb.ts).
//  The ticket and password live only in this function's memory for those few seconds; the browser never sees them,
//  and never needs a Proxmox login of its own.
// =============================================================================

import { openMeshSocket, MeshSocketError, type MeshSocket } from '../meshcentral/socket'
import { pveFromEnv } from '../pve-env'
import type { ProxmoxClient } from '../proxmox-client'
import { inTargetCluster, type MachineTarget } from '../machine-target'
import { ByteQueue, RfbError, clientHandshake } from './rfb'

export type GuestTarget = Extract<MachineTarget, { kind: 'lxc' | 'qemu' }>

export class ConsoleError extends Error {
  constructor(readonly kind: 'not-found' | 'stopped' | 'refused' | 'unreachable' | 'protocol', message: string) { super(message); this.name = 'ConsoleError' }
}

export interface ConsoleLink {
  /** Send ClientInit (shared), once the browser's own handshake is done: Proxmox answers it with ServerInit. */
  start(): void
  /** Bytes for Proxmox (already filtered by the caller). */
  send(data: Buffer): void
  close(): void
}

export interface ConsoleHandlers {
  /** Bytes from Proxmox after its handshake (ServerInit onwards), unchanged. */
  onData: (data: Buffer) => void
  onClose: (why: string) => void
}

type Pve = Pick<ProxmoxClient, 'fetchStrict' | 'websocketTarget'>

export interface ConsoleDeps {
  pve: () => Pve
  open: typeof openMeshSocket
}

const realDeps: ConsoleDeps = { pve: () => pveFromEnv(), open: openMeshSocket }

/** The guest's name and node, read from its cluster now. */
export async function findGuest(pve: Pve, t: GuestTarget): Promise<{ name: string; node: string; running: boolean; tags: string }> {
  const g = ((await pve.fetchStrict<any[]>('/cluster/resources?type=vm')) ?? []).find(r => r?.type === t.kind && Number(r?.vmid) === t.vmid)
  if (!g) throw new ConsoleError('not-found', `There is no ${t.kind === 'lxc' ? 'container' : 'VM'} ${t.vmid} on that cluster.`)
  return { name: String(g.name ?? t.vmid), node: String(g.node), running: g.status === 'running', tags: String(g.tags ?? '') }
}

/** Open the console. Resolves once Proxmox accepted HyperProx's VNC sign-in; ServerInit then follows ClientInit. */
export function openPveConsole(t: GuestTarget, h: ConsoleHandlers, d: ConsoleDeps = realDeps, opts: { timeoutMs?: number } = {}): Promise<ConsoleLink> {
  return inTargetCluster(t, async () => {
    const pve = d.pve()
    const g = await findGuest(pve, t)
    if (!g.running) throw new ConsoleError('stopped', `${g.name} is not running, so it has no console. Start it first.`)
    const base = `/nodes/${encodeURIComponent(g.node)}/${t.kind}/${t.vmid}`
    let proxy: any
    try { proxy = await pve.fetchStrict<any>(`${base}/vncproxy`, 'POST', 'websocket=1', 20_000) }
    catch (e: any) {
      throw new ConsoleError('refused', /403|permission/i.test(String(e?.message)) ? 'Proxmox refused: HyperProx\'s API token needs the VM.Console permission on this guest.' : 'Proxmox did not open a console for this guest.')
    }
    const port = Number(proxy?.port), ticket = String(proxy?.ticket ?? '')
    if (!Number.isInteger(port) || port <= 0 || !ticket) throw new ConsoleError('protocol', 'Proxmox answered the console request without a port or ticket.')
    // websocket=1 puts a one-time VNC password before the ticket ("<password>:PVEVNC:..."); newer versions also return it.
    const password = typeof proxy?.password === 'string' && proxy.password ? proxy.password : ticket.includes(':PVEVNC:') ? ticket.split(':')[0] : ticket
    const w = pve.websocketTarget(`${base}/vncwebsocket?${new URLSearchParams({ port: String(port), vncticket: ticket })}`)
    w.url.protocol = 'https:'

    const q = new ByteQueue()
    let sock: MeshSocket | null = null
    let ready = false, ended = false
    const end = (why: string) => {
      if (ended) return
      ended = true
      q.fail(new RfbError(why))
      try { sock?.close() } catch { /* gone */ }
      if (ready) h.onClose(why)
    }
    try {
      sock = await d.open(w.url, { ...w.headers, 'Sec-WebSocket-Protocol': 'binary' }, {
        onBinary: data => { if (ready) h.onData(data); else q.push(data) },
        onText: text => { if (ready) h.onData(Buffer.from(text, 'latin1')); else q.push(Buffer.from(text, 'latin1')) },
        onClose: why => end(`the console closed (${why})`),
      }, { agent: w.agent, timeoutMs: opts.timeoutMs ?? 20_000 })
    } catch (e) {
      throw new ConsoleError(e instanceof MeshSocketError && e.kind === 'auth' ? 'refused' : 'unreachable',
        e instanceof MeshSocketError && e.kind === 'auth' ? 'Proxmox refused HyperProx\'s access to the console.' : 'HyperProx could not reach the console.')
    }
    const s = sock
    // A console that never finishes the handshake fails the queue, which ends the wait below.
    const timer = setTimeout(() => q.fail(new RfbError('The console did not answer in time.')), opts.timeoutMs ?? 20_000)
    try {
      await clientHandshake(q, b => s.sendBinary(b), password)
    } catch (e) {
      end('handshake failed')
      throw new ConsoleError('protocol', e instanceof RfbError ? e.message : 'The console did not answer as expected.')
    } finally { clearTimeout(timer) }
    ready = true
    const rest = q.rest()
    if (rest.length) setImmediate(() => h.onData(rest))
    return {
      // ClientInit, shared: someone already on this console in Proxmox stays connected.
      start: () => { if (!ended) s.sendBinary(Buffer.from([1])) },
      send: (data: Buffer) => { if (!ended) s.sendBinary(data) },
      close: () => end('closed by HyperProx'),
    }
  })
}
