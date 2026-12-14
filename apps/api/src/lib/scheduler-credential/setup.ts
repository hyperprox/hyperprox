// =============================================================================
//  HyperProx — scheduler credential: setup and the one-time migration
//
//  Runs with the signed-in admin's access (the vault is unlocked): creates the role, user and token, authorises the
//  scheduler's own SSH key on the nodes, seals the lot (index.ts). `migrateOnUnlock` is the existing-install path:
//  the next time an admin unlocks, if the setting is on and nothing is sealed yet. A fresh install gets the same call
//  on its first unlock (setup ends in one).
// =============================================================================

import { homePve } from '../pve-env'
import { productionExecutor } from '../updates/executor'
import { getSettings } from '../plugin-host'
import { onUnlock } from '../vault/state'
import {
  openBundle, provisionSchedulerCredential, refreshSealedPlex, runAsScheduler, runsWhileLockedSetting, type SchedulerBundle,
} from './index'

const plexCopy = async () => {
  const s = await getSettings('plex').catch(() => ({} as Record<string, string>))
  return s.plex_url && s.plex_token ? { url: s.plex_url, token: s.plex_token } : undefined
}

/** The line authorised on each node: forwarding off, nothing else granted. */
export function authorizedKeyLine(publicKey: string): string {
  return `no-agent-forwarding,no-port-forwarding,no-X11-forwarding ${publicKey}`
}

export async function setUpSchedulerCredential(log: (m: string) => void = () => undefined): Promise<SchedulerBundle> {
  const exec = productionExecutor()
  const pve = homePve()
  const b = await provisionSchedulerCredential({
    admin: pve, host: process.env.PROXMOX_HOST ?? '', port: Number(process.env.PROXMOX_PORT ?? 8006), log, plex: plexCopy,
    async authorizeKey(pub) {
      const line = authorizedKeyLine(pub).replace(/'/g, '')
      const st = await exec.clusterStatus()
      for (const n of st.nodes.filter(x => x.online)) {
        const r = await exec.nodeExec(n.name, `mkdir -p /root/.ssh && touch /root/.ssh/authorized_keys && { grep -qF '${pub.split(' ')[1]}' /root/.ssh/authorized_keys || printf '%s\\n' '${line}' >> /root/.ssh/authorized_keys; }`, undefined, 60_000)
        if (r.code !== 0) throw new Error(`could not authorise the scheduler key on ${n.name}: ${r.output.slice(0, 200)}`)
      }
    },
  })
  // Prove the key works, from the scheduler context, before anyone relies on it.
  const st = await exec.clusterStatus()
  await runAsScheduler(b, async () => {
    for (const n of st.nodes.filter(x => x.online)) {
      const r = await exec.nodeExec(n.name, 'echo hp-scheduler-ok', undefined, 30_000)
      if (!/hp-scheduler-ok/.test(r.output)) throw new Error(`the scheduler key does not work on ${n.name}`)
    }
  })
  return b
}

let migrating = false
/** Existing installs: on an unlock, set it up once if it is on and nothing is sealed; otherwise keep the Plex copy fresh. */
export function migrateOnUnlock(log: (m: string, level?: 'warn' | 'error') => void): void {
  onUnlock(() => {
    if (migrating || !runsWhileLockedSetting()) return
    migrating = true
    void (async () => {
      try {
        if (openBundle()) await refreshSealedPlex(plexCopy)
        else await setUpSchedulerCredential(m => log(m))
      } catch (e: any) { log(`[scheduler] could not set up the scheduler credential: ${e?.message ?? e}`, 'warn') }
      finally { migrating = false }
    })()
  })
}
