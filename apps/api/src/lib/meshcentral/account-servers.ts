// =============================================================================
//  HyperProx — where MeshCentral runs, for "Connect automatically" (lib/meshcentral/account.ts)
//
//  The same detection the Updates page uses (the MeshCentral app-update provider): through each running guest's node
//  login, look for a process or unit running node_modules/meshcentral, then read its config. A guest tagged
//  hyperprox-ignore, or on Remote access's "never look inside" list, is not looked into (guestExec refuses it too).
// =============================================================================

import type { AppContext } from '../plugin-host'
import { meshcentralProvider, ciGet, type MeshFacts } from '../../plugins/meshcentral'
import { productionExecutor, type GuestRef, type UpdatesExecutor } from '../updates/executor'
import { isSafeAbsPath } from '../app-updates/versions'
import { serviceUser, type MeshServerTarget } from './account'

export interface MeshServer {
  guest:  GuestRef
  target: MeshServerTarget
}

const READ_MS = 20_000
const AT_ONCE = 4

function targetOf(f: MeshFacts): MeshServerTarget {
  const tlsOffload = ciGet(ciGet(f.config, 'settings'), 'tlsoffload')
  const nodeBin = f.npm.nodeBin && isSafeAbsPath(f.npm.nodeBin) ? f.npm.nodeBin : 'node'
  return { dir: f.npm.dir, dataDir: f.dataDir, user: serviceUser(f.npm), port: f.port, tls: !tlsOffload, nodeBin }
}

/** Every running guest with MeshCentral in it (only `vmid` when given). A guest that cannot be read is skipped. */
export async function findMeshServers(vmid?: number, exec: UpdatesExecutor = productionExecutor()): Promise<MeshServer[]> {
  const guests = (await exec.listGuests())
    .filter(g => g.running && !g.template && !(g.tags ?? []).includes('hyperprox-ignore') && (vmid === undefined || g.vmid === vmid))
  const found: MeshServer[] = []
  for (let i = 0; i < guests.length; i += AT_ONCE) {
    await Promise.all(guests.slice(i, i + AT_ONCE).map(async g => {
      const guest: GuestRef = { vmid: g.vmid, type: g.type, node: g.node, name: g.name }
      const ctx = {
        guest,
        run: (script: string, o?: { timeoutMs?: number }) => exec.guestExec(guest, script, undefined, Math.min(o?.timeoutMs ?? READ_MS, READ_MS)),
        option: () => undefined,
        log: () => {},
      } as unknown as AppContext
      try {
        for (const install of await meshcentralProvider.detect(ctx)) {
          try { found.push({ guest, target: targetOf(install.facts as unknown as MeshFacts) }) }
          catch (e) { if (vmid !== undefined) throw e } // a root-run MeshCentral is reported when it is the one asked for
        }
      } catch (e) { if (vmid !== undefined) throw e }
    }))
  }
  return found.sort((a, b) => a.guest.vmid - b.guest.vmid)
}
