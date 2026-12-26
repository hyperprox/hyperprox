// =============================================================================
//  HyperProx — Backups and restores (cluster-wide): the service wired to the home cluster, its vault and database
// =============================================================================

import dns from 'node:dns/promises'
import { HOME_ID } from '../clusters/registry'
import { pveFromEnv } from '../pve-env'
import { auditCredentialUse } from '../audit'
import { readSavedNaming, firstCandidate, takenAddresses } from '../naming'
import { backupsService, overEnv } from '../pbs/guest-backups'
import { backupJobStore } from '../pbs/guest-backups/jobstore'
import type { Pve } from '../pbs/guest-backups/context'
import { BackupsArea } from './service'

let svc: BackupsArea | null = null

/** The home cluster's client, resolved on every call (the token can change under a running server). */
export const homePve: Pve = { fetchStrict: (path, method, body, timeoutMs) => pveFromEnv().fetchStrict(path, method, body, timeoutMs) as any }

export function backupsArea(prisma?: unknown): BackupsArea {
  if (svc) return svc
  backupsService(prisma)   // starts the shared job store on the database
  svc = new BackupsArea({
    pve: homePve,
    env: overEnv(HOME_ID),
    jobs: backupJobStore(),
    audit: auditCredentialUse,
    resolve: h => dns.resolve4(h),
    async suggest(l, node) {
      const s = await readSavedNaming()
      if (!s) return null
      const taken = takenAddresses({ configs: [...l.configs.values()].map(config => ({ config })) })
      const pick = firstCandidate(s, { node, usedIds: l.guests.map(g => g.vmid), taken })
      return pick ? { vmid: pick.vmid, ip: pick.ip, note: `From your naming rule (${s.rangeStart}-${s.rangeEnd}).` } : null
    },
  })
  return svc
}
export function setBackupsArea(s: BackupsArea | null): void { svc = s }
