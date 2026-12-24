// =============================================================================
//  HyperProx — Updates: refreshing package lists (`apt update`)
//
//  The one place that refreshes lists, for a run and for the daily check. Nodes go in parallel (each is a Proxmox
//  task on its own machine); guests go through the bounded pool, at most four at once on one node. A machine whose
//  lists were refreshed less than 15 minutes ago is not refreshed again, and a stopped guest, or one not running
//  Linux with apt, is passed over at once. Each machine reports as it finishes, so a page can follow along.
//  `apt update` installs nothing.
// =============================================================================

import type { UpdatesInventory } from '@hyperprox/types'
import type { GuestListing, UpdatesExecutor } from './executor'
import { GUEST_REFRESH_SCRIPT } from './commands'
import { FRESH_MS, PER_NODE_CAP, TOTAL_CAP, isFresh, runLimited } from './pool'

export interface RefreshOptions {
  /** Nodes to refresh (online ones only are asked). Empty: none. */
  nodes: string[]
  /** Guests to refresh, as the cluster lists them: only running ones are asked. */
  guests: GuestListing[]
  /** The read the stamps live on: `listsAt` is set on every machine whose lists were refreshed now. */
  inv: UpdatesInventory | null | undefined
  maxAgeMs?: number
  perNodeCap?: number
  /** A deliberate pause between machines: when set, one machine at a time (the unattended daily check goes gently). */
  gap?: () => Promise<void>
  /** Called before a machine starts, and when it is done. `skipped`: lists were refreshed a moment ago, or the machine is not running. */
  onMachine?: (e: { key: string; name: string; state: 'doing' | 'done' | 'failed' | 'skipped'; reason?: string; ms?: number }) => void
  /** True when the caller wants to stop (cancel): machines not yet started are left alone. */
  stop?: () => boolean | Promise<boolean>
  /** Runs the guest's `apt update`; the executor by default. Lets the daily check wrap it in its skip signal. */
  guarded?: <T>(key: string, work: Promise<T>) => Promise<T | undefined>
}

export interface RefreshResult { refreshed: string[]; skipped: string[]; failed: { key: string; reason: string }[] }

export async function refreshLists(exec: UpdatesExecutor, opts: RefreshOptions): Promise<RefreshResult> {
  const out: RefreshResult = { refreshed: [], skipped: [], failed: [] }
  const maxAge = opts.maxAgeMs ?? FRESH_MS
  const stamp = () => new Date(exec.now()).toISOString()
  const nodeRows = new Map((opts.inv?.nodes ?? []).map(n => [n.node, n]))
  const guestRows = new Map((opts.inv?.guests ?? []).map(g => [g.vmid, g]))
  const guard = opts.guarded ?? (<T>(_k: string, w: Promise<T>) => w)

  const doNode = async (name: string) => {
    const key = `node:${name}`
    if (await opts.stop?.()) return
    if (isFresh(nodeRows.get(name)?.listsAt, exec.now(), maxAge)) { out.skipped.push(key); opts.onMachine?.({ key, name, state: 'skipped', reason: 'refreshed a moment ago' }); return }
    const t0 = exec.now()
    opts.onMachine?.({ key, name, state: 'doing' })
    try {
      await guard(key, exec.nodeAptRefresh(name))
      const row = nodeRows.get(name); if (row) row.listsAt = stamp()
      out.refreshed.push(key)
      opts.onMachine?.({ key, name, state: 'done', ms: exec.now() - t0 })
    } catch (e: any) {
      out.failed.push({ key, reason: String(e?.message ?? e) })
      opts.onMachine?.({ key, name, state: 'failed', reason: String(e?.message ?? e), ms: exec.now() - t0 })
    }
  }

  const running = opts.guests.filter(g => {
    if (g.running && !g.template) return true
    // A stopped guest has no lists to refresh: said once, without going near it.
    out.skipped.push(`guest:${g.vmid}`)
    opts.onMachine?.({ key: `guest:${g.vmid}`, name: g.name || String(g.vmid), state: 'skipped', reason: 'not running' })
    return false
  })
  const doGuest = async (g: GuestListing) => {
    const key = `guest:${g.vmid}`
    const name = g.name || String(g.vmid)
    if (await opts.stop?.()) return
    if (isFresh(guestRows.get(g.vmid)?.listsAt, exec.now(), maxAge)) { out.skipped.push(key); opts.onMachine?.({ key, name, state: 'skipped', reason: 'refreshed a moment ago' }); return }
    const t0 = exec.now()
    opts.onMachine?.({ key, name, state: 'doing' })
    // A guest whose lists did not refresh is still read, from its older lists, and says so.
    const r = await guard(key, exec.guestExec(g, GUEST_REFRESH_SCRIPT, undefined, 10 * 60_000).catch(e => ({ code: -1, output: String(e?.message ?? e), timedOut: false })))
    if (!r) { out.skipped.push(key); opts.onMachine?.({ key, name, state: 'skipped', reason: 'skipped by you' }); return }
    if (r.code !== 0) {
      const reason = `apt update failed (${r.output.trim().split('\n').slice(-1)[0]?.slice(0, 160) ?? 'no output'})`
      out.failed.push({ key, reason }); opts.onMachine?.({ key, name, state: 'failed', reason, ms: exec.now() - t0 }); return
    }
    const row = guestRows.get(g.vmid); if (row) row.listsAt = stamp()
    out.refreshed.push(key)
    opts.onMachine?.({ key, name, state: 'done', ms: exec.now() - t0 })
  }

  if (opts.gap) {
    // Gentle: nodes one by one, then guests one by one, with the pause between each.
    for (const n of opts.nodes) { await doNode(n); await opts.gap() }
    await runLimited(running, { cap: 1, perKeyCap: 1, keyOf: g => g.node, gap: opts.gap }, doGuest)
    return out
  }
  await Promise.all([
    Promise.all(opts.nodes.map(doNode)),
    runLimited(running, { cap: TOTAL_CAP, perKeyCap: opts.perNodeCap ?? PER_NODE_CAP, keyOf: g => g.node }, doGuest),
  ])
  return out
}
