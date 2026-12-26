// =============================================================================
//  HyperProx — what is left of a disk shrink an older HyperProx did
//
//  Making a container's disk smaller was taken out: Proxmox can only do it by deleting the container and restoring a
//  backup, and the API cannot prove beforehand that this backup is complete. HyperProx 0.10 to 0.12 did it, and kept
//  the backup of the original. This only reads the file those versions wrote and tells the person which backup is
//  still there and what to do. It never writes, deletes or restores anything.
// =============================================================================

import fs from 'node:fs'
import path from 'node:path'

export interface Leftover { vmid: number; node: string; interrupted: boolean; backups: Array<{ storage: string; volid: string }>; words: string }

const dataDir = () => process.env.HYPERPROX_DATA_DIR || path.resolve(__dirname, '..', '..', '..', '..', 'data')

/** Every shrink that was not closed. No file: none. A file that cannot be read is an error, never "none". */
export function shrinkLeftovers(dir = dataDir()): Leftover[] {
  const file = path.join(dir, 'guest-shrink-jobs.json')
  let text: string
  try { text = fs.readFileSync(file, 'utf8') } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw new Error(`The list of old disk shrinks (${file}) could not be read: ${(e as Error).message}`) }
  let rows: unknown
  try { rows = JSON.parse(text) } catch { rows = null }
  if (!Array.isArray(rows)) throw new Error(`The list of old disk shrinks (${file}) is damaged. A kept backup may be in it: look for protected backups in Backups.`)
  return rows.flatMap((j): Leftover[] => {
    const vmid = Number(j?.guest?.vmid), state = String(j?.state ?? '')
    if (!Number.isInteger(vmid) || state === 'accepted') return []
    const backups = [j.backup, ...(Array.isArray(j.safety) ? j.safety : [j.safetyBackup])].filter(b => typeof b?.volid === 'string').map(b => ({ storage: String(b.storage), volid: String(b.volid) }))
    const cut = state === 'running', interrupted = cut || (j.down === true && j.resolved !== true), failed = state === 'failed' || state === 'rolled_back'
    if (!interrupted && !backups.length) return []
    const kept = backups.length ? ` ${backups.length > 1 ? 'These backups are' : 'This backup is'} kept and protected: ${backups.map(b => b.volid).join(', ')}. When you no longer need ${backups.length > 1 ? 'them' : 'it'}, delete ${backups.length > 1 ? 'them' : 'it'} in Backups.` : ''
    const words = interrupted ? `${cut ? `An older HyperProx was making the disk of container ${vmid} smaller when it was restarted.` : `An older HyperProx could not start container ${vmid} again after making its disk smaller.`} HyperProx does nothing more to it. Check in Proxmox that the container is there, runs and has its data.${kept}`
      : `${failed ? 'Making this container’s disk smaller did not work.' : 'An older HyperProx made this container’s disk smaller.'}${kept}`
    return [{ vmid, node: String(j.guest.node ?? ''), interrupted, backups, words }]
  })
}
