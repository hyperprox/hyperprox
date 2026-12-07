// =============================================================================
//  HyperProx — what a container's memory really holds
//
//  Proxmox reports a container's `mem` without shared memory (tmpfs, SysV and memfd segments), so an app that
//  loads a model into shared memory shows a fraction of what its container holds. Shared memory cannot be
//  reclaimed, so it is real use. The container's own cgroup has the whole picture: anon (apps), shmem (shared)
//  and file (page cache, which includes shmem). Proxmox's API has no field for it, so one read-only command
//  per node reads every running container's memory.stat.
// =============================================================================

export interface MemParts {
  /** Memory the programs themselves hold (anon). */
  apps: number
  /** Shared memory (shmem): cannot be reclaimed. */
  shared: number
  /** Reclaimable file cache, with the shared part taken out of it. */
  cache: number
}

/** Prints one `HPXMEM <vmid> <anon> <shmem> <file>` line per container cgroup. Read-only. */
export const MEM_SCRIPT = `for d in /sys/fs/cgroup/lxc/[0-9]*; do [ -r "$d/memory.stat" ] || continue; awk -v id="\${d##*/}" '$1=="anon"{a=$2} $1=="shmem"{s=$2} $1=="file"{f=$2} END{print "HPXMEM", id, a+0, s+0, f+0}' "$d/memory.stat"; done`

/** The probe's output as parts by VMID. Lines that do not parse are skipped. */
export function parseMemory(output: string): Map<number, MemParts> {
  const out = new Map<number, MemParts>()
  for (const line of output.split('\n')) {
    const m = /^HPXMEM (\d+) (\d+) (\d+) (\d+)\s*$/.exec(line.trim())
    if (!m) continue
    const [anon, shmem, file] = [Number(m[2]), Number(m[3]), Number(m[4])]
    out.set(Number(m[1]), { apps: anon, shared: shmem, cache: Math.max(0, file - shmem) })
  }
  return out
}

/** What the list shows as "used" for a container: apps plus shared. Cache is reclaimable and stays out. */
export function usedOf(p: MemParts): number { return p.apps + p.shared }
