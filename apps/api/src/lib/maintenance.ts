// =============================================================================
//  HyperProx is updating itself: the flag deploy.sh holds from the moment it has checked that nothing is running
//  until the new release has answered its health check (or the deploy failed or rolled back).
//
//  While it is set, the API starts nothing new: every change request except signing in is answered with a plain
//  "try again in a minute" (HTTP 503, code `updating`), and an Updates run does not start. This closes the window
//  between "nothing is running" and the restart, in which a job started by a person or by a schedule would be cut
//  off by the restart. A flag nobody removed (a deploy killed hard) expires on its own.
// =============================================================================

import fs from 'node:fs'

export const UPDATING_CODE = 'updating'
export const UPDATING_MESSAGE = 'HyperProx is updating itself. Start this again in a minute.'
/** A flag older than this is a leftover of a deploy that died, not an update in progress. */
export const FLAG_MAX_AGE_MS = 45 * 60_000

export const deployFlagPath = (): string => process.env.HYPERPROX_DEPLOY_FLAG || '/run/hyperprox-deploying'

/** True while deploy.sh holds the flag (and it is fresh). A missing or unreadable flag is "not updating". */
export function isUpdatingItself(now = Date.now()): boolean {
  try {
    const st = fs.statSync(deployFlagPath())
    return now - st.mtimeMs < FLAG_MAX_AGE_MS
  } catch { return false }
}

/** Requests that change something and are refused while updating: everything under /api except signing in. */
export function refusedWhileUpdating(method: string, url: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false
  const path = url.split('?')[0]
  if (!path.startsWith('/api/')) return false
  return !path.startsWith('/api/auth/')
}

// --- A deploy that is still running (building, or waiting to build) ----------------------------------------------
//
// The flag above covers the last moments of a deploy. The build before it takes minutes, and an Updates run started
// then made the deploy refuse at the switch. deploy.sh therefore also writes a small file for as long as it runs
// ("<pid> waiting" before the build, "<pid> building" from the build on), beside its lock file. While it is there no
// new Updates run starts, and from the build on none is resumed either. It counts only while that process is alive.

export const DEPLOY_RUNNING_MESSAGE = 'HyperProx itself is being updated right now, and the restart at the end would cut this run off. Nothing was started. Try again when that has finished, usually within 15 minutes.'

export type DeployPhase = 'waiting' | 'building'

export const deployRunningPath = (): string => (process.env.HYPERPROX_DEPLOY_LOCK || '/run/lock/hyperprox-deploy.lock').replace(/\.lock$/, '') + '.running'

/** A deploy.sh that is running now, and how far it is; null when none is. A file left by one that was killed is not one. */
export function deployRunning(now = Date.now()): DeployPhase | null {
  try {
    const file = deployRunningPath()
    const m = /^(\d+) (waiting|building)\s*$/.exec(fs.readFileSync(file, 'utf8'))
    // The age limit is only for a process number that was used again after a hard kill.
    if (!m || now - fs.statSync(file).mtimeMs > 12 * 3_600_000) return null
    try { process.kill(Number(m[1]), 0) } catch (e: any) { if (e?.code !== 'EPERM') return null }
    return m[2] as DeployPhase
  } catch { return null }
}
