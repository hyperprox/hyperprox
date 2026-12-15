// =============================================================================
//  HyperProx — create a container on a named remote cluster (the function plug-ins call)
//
//  Wraps lib/clusters/create-container.ts with what needs the registry and the request: the actor must be an admin
//  or owner, the cluster must be a remote, one create at a time per cluster with an hourly cap, the work runs inside
//  that cluster's context (its vault token and pinned certificate), and every attempt is audited without a value.
// =============================================================================

import { hasRole } from '../roles'
import type { RequestActor } from '../http/request-actor'
import { auditBy } from '../http/request-actor'
import { auditCredentialUse } from '../audit'
import { clusterRow, remoteTokenId, validClusterId } from './registry'
import { runInCluster } from './context'
import { pveFromEnv } from '../pve-env'
import {
  CreateRefusal, createContainer, createOptions, allowCommands, takeCreateSlot, noPermissionWords,
  type CreateContainerSpec, type CreateContainerResult, type CreateDeps, type CreateOptions,
} from './create-container'

export type { CreateContainerSpec, CreateContainerResult }

function target(clusterId: string, actor: RequestActor) {
  if (!hasRole(actor.role, 'admin')) throw new CreateRefusal('Creating a container on another cluster needs an admin or owner.', 'role')
  const row = validClusterId(clusterId) ? clusterRow(clusterId) : null
  if (!row) throw new CreateRefusal('No such cluster.', 'not-found')
  if (row.kind !== 'remote') throw new CreateRefusal('This is for remote clusters; the home cluster creates containers through Catalogue and Templates.', 'invalid')
  return row
}

/** The same refusal, with what to paste on the remote to allow creating (never a dead end). */
function withHelp(e: unknown, clusterId: string): unknown {
  if (!(e instanceof CreateRefusal) || e.code !== 'permission') return e
  return new CreateRefusal(e.message, e.code, { ...e.extra, ...allowCommands(remoteTokenId(clusterId)) })
}

/**
 * Create a container on a remote cluster, every step read back, and remove only what this call made if a step fails.
 * Throws CreateRefusal before anything is sent (role, permission, headroom, limit, invalid input); once the create has
 * been sent it returns { ok:false, rolledBack, words } instead. The caller owns the in-page confirmation.
 */
export async function createContainerOnCluster(clusterId: string, spec: CreateContainerSpec, actor: RequestActor, deps: { pve?: CreateDeps['pve']; sleep?: CreateDeps['sleep']; pollMs?: number; nonce?: CreateDeps['nonce'] } = {}): Promise<CreateContainerResult> {
  let out: CreateContainerResult | null = null
  let refusal: CreateRefusal | null = null
  const what = { ...auditBy(actor), node: spec?.node ?? null, hostname: String(spec?.hostname ?? '') }
  // The attempt is on record before anything is sent; the closing row says how it ended.
  await auditCredentialUse('cluster.container.create.attempt', `cluster:${clusterId}`, what)
  try {
    const row = target(clusterId, actor)
    out = await runInCluster(row.id, () => createContainer({ pve: deps.pve ?? pveFromEnv(), sleep: deps.sleep, pollMs: deps.pollMs, nonce: deps.nonce, slot: () => takeCreateSlot(row.id) }, spec, row.name))
    return out
  } catch (e) {
    const w = withHelp(e, clusterId)
    if (w instanceof CreateRefusal) refusal = w
    throw w
  } finally {
    await auditCredentialUse('cluster.container.create', `cluster:${clusterId}`, {
      ...what, node: out?.node ?? what.node, vmid: out?.vmid ?? null, ok: out?.ok ?? false, rolledBack: out?.rolledBack ?? false, refused: refusal?.code ?? null,
    })
  }
}

/** What the create form offers for a remote, and whether this remote's token may create at all. */
export async function containerOptionsForCluster(clusterId: string, actor: RequestActor, deps: { pve?: CreateDeps['pve'] } = {}): Promise<CreateOptions & { clusterName: string; help: ReturnType<typeof allowCommands> | null; watchOnly: string | null }> {
  const row = target(clusterId, actor)
  const o = await runInCluster(row.id, () => createOptions({ pve: deps.pve ?? pveFromEnv() }))
  const watchOnly = o.permission.canCreate ? null : noPermissionWords(row.name, o.permission.missing, o.permission.unreadable)
  return { ...o, clusterName: row.name, help: watchOnly ? allowCommands(remoteTokenId(row.id)) : null, watchOnly }
}
