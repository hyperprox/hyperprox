// VPN page: which machine is HyperProx itself. Its own VPN client is never changed from here, or HyperProx could cut itself off; and
// "could not tell" is not "not this one": a guest that may be it is refused with the reason, and the next try asks Proxmox again.

import { OwnGuestUnknown } from '../guest-resolve'
import type { Machine } from './types'

export interface OwnGuardDeps {
  /** HyperProx's own machine id; null: none of them. Throws when it cannot be told. */
  selfId?: () => Promise<string | null>
  /** What the probe of each machine found: it can mark a machine as HyperProx's own too. */
  detector?: { cached(): Map<string, { machineId: string; self?: boolean }> }
  sleep(ms: number): Promise<void>
  log?: (m: string) => void
}

const OWN_VPN = 'That is this HyperProx\'s own container: its VPN client is shown read-only and never changed from here, so HyperProx cannot cut itself off.'
const msg = (e: unknown) => (e instanceof OwnGuestUnknown ? e.why : e instanceof Error ? e.message : String(e))

export class OwnGuard {
  private known: string | null = null
  constructor(private readonly d: OwnGuardDeps) {}

  private async ask(): Promise<void> { this.known = await (this.d.selfId?.() ?? null) }

  /** Found by network identity, else as the probe marked it. */
  id(): string | null {
    if (this.known) return this.known
    for (const e of this.d.detector?.cached().values() ?? []) if (e.self) return e.machineId
    return null
  }

  /** For the page: asked until it is known. Never throws. */
  look(): void {
    if (!this.known) void this.ask().catch(e => this.d.log?.(`[remote] could not tell which guest is HyperProx: ${msg(e)}`))
  }

  /** Throws when one of these machines is HyperProx itself, or may be. */
  async refuse(ids: string[], machines: Machine[]): Promise<void> {
    let unsure: unknown = null
    for (let left = 2; ; left--) {
      try { await this.ask(); unsure = null } catch (e) { unsure = e }
      const own = this.id()
      if (own && ids.includes(own)) throw new Error(OWN_VPN)
      if (own || !unsure) return
      const e = unsure, m = machines.find(x => ids.includes(x.id) && x.vmid !== undefined && (!(e instanceof OwnGuestUnknown) || e.could(x.vmid)))
      if (!m) return
      const rename = e instanceof OwnGuestUnknown && e.rename
      if (!left || rename) throw new Error(`HyperProx could not check whether it runs in ${m.name} itself, so nothing was changed: changing its own VPN could cut HyperProx off. ${rename ? 'Give that container or this machine another name' : 'Try again in a minute'}. (${msg(e)})`)
      await this.d.sleep(2000)
    }
  }
}
