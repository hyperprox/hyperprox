// What a message about a failed automatic run may say. It leaves HyperProx (Discord, ntfy, mail), and the raw reason of a
// failure can hold an address, a command and its output. So the reason is never passed on or trimmed: it is matched to one
// of the phrases below (a running Proxmox task is named: what, node, guest, how long), and anything unknown points to the
// Updates page, where a signed-in person reads it whole.

import { taskNamedIn } from '../pve/tasks'

const PHRASES: [RegExp, string][] = [
  [/policy says|left alone|auto_reboot: false/i, 'your rules leave it to you'],
  [/HyperProx itself|started while HyperProx was locked/i, 'it waits for a run started while signed in'],
  [/window closed|end after the window/i, 'the window closed before its turn'],
  [/^cancelled/i, 'the run was cancelled'],
  [/the run stopped before/i, 'the run stopped before its turn'],
  [/^no reboot needed/i, 'it no longer needs a restart'],
  [/no confirmed host key|host denied|host key/i, 'its SSH identity could not be confirmed'],
  [/privateKey|authentication|key format/i, 'the scheduled login was not accepted'],
  [/refused \(another reboot|reboot lock/i, 'another restart was under way'],
  [/maint-gate|its gate/i, "the node's safety gate refused the command"],
  [/its own list of restores/i, 'HyperProx could not read its own list of restores'],
  [/its task list could not be read/i, "Proxmox's task list could not be read"],
  [/backup/i, 'a backup was running'],
  [/paused and waits|waits for you|waiting for you|waiting for somebody|needs you/i, 'an earlier run waits for you to press Resume or Cancel'],
  [/did not come back|did not return/i, 'it did not come back after its restart'],
  [/NOT running again/i, 'guests that ran on it are not running again'],
  [/could not be set back|set it by hand/i, 'a guest was stopped and could not be started again'],
  [/did not stop in time/i, 'a guest did not stop in time'],
  [/not quorate|every node is online|not online|quorum/i, 'not every node is online, or the cluster has no quorum'],
  [/noout(?! cleared)/i, "Ceph's noout flag is set"],
  [/ceph/i, 'Ceph is not healthy, or could not be read'],
  [/viewer|stream|watching/i, 'people were watching'],
  [/HyperProx (was|is|stayed) locked/i, 'HyperProx was locked'],
  [/free space|disk space/i, 'a disk is too full'],
  [/holds?\b.*pin|kernel pin|on hold/i, 'its package holds or kernel pin are not as the rules say'],
  [/policy|rules file/i, 'the update rules could not be used'],
  [/HA maintenance|could not move every guest/i, 'HA could not move its guests'],
  [/apt|dpkg|package/i, 'installing or reading packages failed'],
  [/ECONN|EHOST|ENET|ETIMEDOUT|timed? ?out|no route|did not answer|no answer|not reachable|unreachable/i, 'it did not answer'],
  [/another update run/i, 'another update run was still going'],
  [/updates check was reading|HyperProx itself was being updated/i, 'HyperProx was busy with something else'],
  [/HyperProx restarted/i, 'HyperProx restarted in the middle of it'],
  [/could not (be )?read/i, 'it could not be read'],
]
export const SEE_PAGE = 'the reason is on the Updates page'

/** The short reason for a message: one of the phrases above, never the text itself. */
export function alertReason(raw: string | null | undefined): string {
  const s = String(raw ?? '')
  return taskNamedIn(s) ?? PHRASES.find(([re]) => re.test(s))?.[1] ?? SEE_PAGE
}

const STEP_WORDS: Record<string, string> = {
  preflight: 'the checks before the run', refresh: 'reading the package lists', apt: 'updating', 'apt-packages': 'updating', 'node-upgrade': 'updating', 'node-packages': 'updating',
  'node-reboot': 'restarting', 'guest-reboot': 'restarting', self: "HyperProx's own machine", snapshot: 'the snapshot of', docker: 'updating the containers of', app: 'updating the app of', 'app-config': 'updating the app of', check: 'the health check of', ceph: 'updating Ceph on',
}
const NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/

/** "updating node-b": the step in words with the machine's name, or null for one nobody would know. */
export function alertStep(action: string, target: string): string | null {
  const w = STEP_WORDS[action]
  if (!w) return null
  return action === 'preflight' || action === 'refresh' || action === 'self' || !NAME.test(target) ? w : `${w} ${/^\d+$/.test(target) ? `guest ${target}` : target}`
}

/** Why a skipped restart is still to come (put off), as against one that is not needed or not HyperProx's to do. */
export const PUT_OFF = /reboot pending|the reboot is pending|next window|started while HyperProx was locked/i

/** A machine by name, for a message: a node's name or "guest 101"; null for anything else. */
export const alertName = (target: string): string | null => (!NAME.test(target) ? null : /^\d+$/.test(target) ? `guest ${target}` : target)

/** Which of these machines a raw reason names, whole words only: names are fine to pass on, what stands around them is not. */
export function namedIn(raw: string | null | undefined, names: string[]): string[] {
  const words = new Set(String(raw ?? '').split(/[^A-Za-z0-9-]+/))
  return names.filter(n => NAME.test(n) && words.has(n)).slice(0, 8)
}
