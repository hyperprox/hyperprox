// Demo fixtures for a guest's History timeline and its disk-resize wizard. All invented; applying either is refused like any change.
import type { FixtureRoute } from './types'
import { NODES, GUESTS, GiB, iso, MIN, HOUR, DAY, guestByVmid } from './data'

const ok = (data: unknown) => ({ success: true, data })
type Cat = 'power' | 'moves' | 'backups' | 'config' | 'hyperprox'
interface Ev { id: string; at: string; category: Cat; source: 'task' | 'audit' | 'config'; words: string; actor: string | null; node: string | null; outcome: 'ok' | 'failed' | 'running' | null
  problem?: string; upid?: string; ha?: 'rebalance' | 'recovery'; from?: string; size?: string
  config?: { id: string; kind: string; tag: string | null; changes: Array<{ key: string; words: string }>; problems: string[] } }

function timeline(vmid: number): Ev[] {
  const g = guestByVmid(vmid) ?? GUESTS[0]
  const other = NODES.find(n => n.node !== g.node)!.node
  const e = (id: string, ago: number, category: Cat, source: Ev['source'], words: string, o: Partial<Ev> = {}): Ev =>
    ({ id: `${vmid}-${id}`, at: iso(ago), category, source, words, actor: null, node: g.node, outcome: 'ok', ...o })
  const upid = (n: number) => `UPID:${g.node}:0000${n}A1:00B0${n}2:6A0F0000:vzdump:${vmid}:root@pam:`
  return [
    e('t1', 25 * MIN, 'hyperprox', 'audit', 'Made disk rootfs 8 GB bigger', { actor: 'demo@example.com', source: 'audit' }),
    e('t2', 3 * HOUR, 'backups', 'task', 'Backup finished', { size: `${(1.2 + (vmid % 7) / 10).toFixed(1)} GB`, upid: upid(1), actor: 'root@pam' }),
    e('t3', 5 * HOUR, 'moves', 'task', `Moved from ${other} to ${g.node}`, { from: other, ha: 'rebalance', upid: upid(2) }),
    e('t4', 9 * HOUR, 'config', 'config', 'Changed memory', { source: 'config', actor: 'demo@example.com', node: null, config: { id: `cfg-${vmid}-a`, kind: 'edit', tag: null, changes: [{ key: 'memory', words: 'Memory 1024 MB → 2048 MB' }], problems: [] } }),
    e('t5', 1 * DAY + 2 * HOUR, 'power', 'task', 'Started', { actor: 'root@pam', upid: upid(3) }),
    e('t6', 1 * DAY + 2 * HOUR + 4 * MIN, 'power', 'task', 'Stopped', { actor: 'root@pam', upid: upid(4) }),
    e('t7', 1 * DAY + 5 * HOUR, 'backups', 'task', 'Backup failed', { outcome: 'failed', problem: 'The backup storage was busy. It ran again an hour later.', upid: upid(5), actor: 'root@pam' }),
    e('t8', 2 * DAY + 3 * HOUR, 'moves', 'task', `Recovered on ${g.node} after ${other} went offline`, { from: other, ha: 'recovery', upid: upid(6) }),
    e('t9', 2 * DAY + 11 * HOUR, 'config', 'config', 'Added a network device and a mount point', { source: 'config', actor: 'demo@example.com', node: null, config: { id: `cfg-${vmid}-b`, kind: 'edit', tag: null, changes: [{ key: 'net1', words: 'Added network device net1 (vmbr0)' }, { key: 'mp0', words: 'Added mount point mp0 → /srv/data' }], problems: [] } }),
    e('t10', 3 * DAY + 1 * HOUR, 'backups', 'task', 'Backup finished', { size: `${(1.1 + (vmid % 5) / 10).toFixed(1)} GB`, upid: upid(7), actor: 'root@pam' }),
    e('t11', 4 * DAY, 'hyperprox', 'audit', 'Took snapshot pre-update', { source: 'audit', actor: 'demo@example.com' }),
    e('t12', 6 * DAY, 'power', 'task', 'Started', { actor: 'root@pam', upid: upid(8) }),
  ]
}

export function guestDisks(vmid: number) {
  const g = guestByVmid(vmid) ?? GUESTS[0]
  const lxc = g.type === 'lxc'
  const bytes = g.diskGiB * GiB
  const rows = [{ key: lxc ? 'rootfs' : 'scsi0', storage: 'vm-pool', bytes, blocked: null as string | null, freeBytes: 1900 * GiB, usedBytes: Math.round(g.diskUse * bytes) }]
  if (lxc && g.vmid % 2 === 0) rows.push({ key: 'mp0', storage: 'local-lvm', bytes: 20 * GiB, blocked: 'A mount point can only be grown, not shrunk, from here.', freeBytes: 120 * GiB, usedBytes: 6 * GiB })
  return {
    disks: rows, after: lxc ? 'The disk is bigger. Nothing inside needs changing.' : 'The disk is bigger. Grow its partition and file system inside the VM to use the space.',
    shrinkWhy: lxc ? null : 'A VM cannot be shrunk from here: its disk has to be made smaller inside its operating system first.', keptJob: null, unresolved: [],
  }
}

export const GUEST_EXTRA_ROUTES: FixtureRoute[] = [
  { path: '/api/infra/guest-config/guests/:node/:type/:vmid/timeline', get: p => {
    const all = timeline(Number(p.vmid))
    const counts: Record<string, number> = { all: all.length, power: 0, moves: 0, backups: 0, config: 0, hyperprox: 0 }
    for (const x of all) counts[x.category]++
    return { success: true, redacted: false, data: { events: all, counts, nextBefore: null } }
  } },
  { path: '/api/infra/guest-disk/:node/:type/:vmid', get: p => ok(guestDisks(Number(p.vmid))) },
]
