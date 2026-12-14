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
import { NODE_SERVICES_COMMAND } from '../updates/commands'
import { authorizedKeyLine, installGateCommand } from './gate'
import { onUnlock } from '../vault/state'
import {
  openBundle, provisionSchedulerCredential, refreshSealedPlex, runAsScheduler, runsWhileLockedSetting, type SchedulerBundle,
} from './index'

const plexCopy = async () => {
  const s = await getSettings('plex').catch(() => ({} as Record<string, string>))
  return s.plex_url && s.plex_token ? { url: s.plex_url, token: s.plex_token } : undefined
}

export async function authorizeOnNodes(exec: ReturnType<typeof productionExecutor>, pub: string): Promise<void> {
  const st = await exec.clusterStatus()
  const online = st.nodes.filter(x => x.online)
  // Phase 1: the gate and its allow-list on every node, before any key can reach them.
  for (const n of online) {
    const r = await exec.nodeExec(n.name, installGateCommand(), undefined, 60_000)
    if (r.code !== 0 || !/hp-gate-installed/.test(r.output)) throw new Error(`could not install the maintenance gate on ${n.name}: ${r.output.slice(0, 200)}`)
  }
  // Phase 2: the key, from the address the node sees HyperProx at (detected now, never configured or hard-coded).
  const seen = await exec.nodeExec(online[0].name, 'echo "${SSH_CONNECTION%% *}"', undefined, 30_000)
  const from = seen.output.trim().split(/\s+/).pop() ?? ''
  const line = authorizedKeyLine(pub, from)   // throws unless it is an address
  for (const n of online) {
    const r = await exec.nodeExec(n.name, `mkdir -p /root/.ssh && touch /root/.ssh/authorized_keys && { grep -qF '${pub.split(' ')[1]}' /root/.ssh/authorized_keys || printf '%s\\n' '${line}' >> /root/.ssh/authorized_keys; }`, undefined, 60_000)
    if (r.code !== 0) throw new Error(`could not authorise the scheduler key on ${n.name}: ${r.output.slice(0, 200)}`)
  }
}

export async function setUpSchedulerCredential(log: (m: string) => void = () => undefined): Promise<SchedulerBundle> {
  const exec = productionExecutor()
  const pve = homePve()
  const b = await provisionSchedulerCredential({
    admin: pve, host: process.env.PROXMOX_HOST ?? '', port: Number(process.env.PROXMOX_PORT ?? 8006), log, plex: plexCopy,
    authorizeKey: pub => authorizeOnNodes(exec, pub),
  })
  // Prove the key works, from the scheduler context, before anyone relies on it.
  const st = await exec.clusterStatus()
  await runAsScheduler(b, async () => {
    for (const n of st.nodes.filter(x => x.online)) {
      const r = await exec.nodeExec(n.name, NODE_SERVICES_COMMAND, undefined, 30_000)   // an allowed, read-only command
      if (r.code === 126 || !/active|inactive|failed/.test(r.output)) throw new Error(`the scheduler key does not work on ${n.name}`)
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
