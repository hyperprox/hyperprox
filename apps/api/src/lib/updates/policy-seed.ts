// =============================================================================
//  HyperProx — Updates: the rules file nobody has to write by hand
//
//  A new install has no config/updates.yaml. Instead of refusing every run until someone copies the example and
//  edits YAML, HyperProx writes the safe defaults itself (install.sh writes the same text from
//  config/updates.defaults.yaml; a test keeps the two identical):
//    - nodes get `apt-get upgrade` only, never full/dist-upgrade, and are never rebooted on their own,
//    - nodes are always updated one at a time; guests are updated, never rebooted, no Docker pulls,
//    - no schedule.
//  Then, once HyperProx can reach the nodes, it reads each node's apt holds and pinned kernel and writes them into
//  the rules as that node's protections (require_holds, require_pin, protected), so a run stops before it would
//  disturb them. Detection only ever adds protections; it never removes or loosens one.
//
//  An existing file is never overwritten here. "Reset to safe defaults" (resetPolicy) replaces it on purpose, after
//  a backup, keeping every protection the old file named.
// =============================================================================

import fs from 'node:fs'
import { parseDocument } from 'yaml'
import { parsePolicy, policyPath, policyProblem, type Policy } from './policy'
import { applyOp, recordEdit, withPolicyWrite, writePolicyText, type PolicyOp } from './policy-edit'
import { NODE_FACTS_COMMAND, parseNodeFacts, type NodeFacts } from './commands'
import type { UpdatesExecutor } from './executor'

/** The safe defaults, byte for byte the same as config/updates.defaults.yaml. */
export const SAFE_DEFAULTS_YAML = `# HyperProx update rules.
#
# HyperProx wrote this file with the safe defaults. Change the rules on the Updates page
# (Advanced, Update rules); every key is described in config/updates.example.yaml.

# What Updates may touch. Nodes are always updated one at a time.
allow:
  nodes: true
  guests: true

nodes:
  # Every node: a plain upgrade (never full-upgrade or dist-upgrade), and no reboot on its own.
  default:
    upgrade: upgrade
    reboot: manual

guests:
  # Every guest: apt upgrade, never rebooted by Updates, no Docker image pulls.
  default:
    apt: true
    docker: none
    reboot: never

# No scheduled runs until someone turns them on.
schedule:
  enabled: false
`

/** What HyperProx itself did to the file: when it wrote it and whether the nodes' holds and pins have been read in. */
export interface SeedState {
  createdAt?: string
  /** True until each node's holds and pinned kernel have been read and written in as protections. */
  detectPending: boolean
  detectedAt?: string
  /** What the last detection found, by node. */
  detected?: Record<string, { holds: string[]; pin: string | null }>
}

const seedPath = (file: string) => `${file}.seed.json`

export function readSeed(file = policyPath()): SeedState | null {
  try { const j = JSON.parse(fs.readFileSync(seedPath(file), 'utf8')); return j && typeof j === 'object' ? { detectPending: Boolean(j.detectPending), ...j } : null }
  catch { return null }
}

function writeSeed(file: string, s: SeedState): void {
  writeReadable(seedPath(file), JSON.stringify(s, null, 2) + '\n')
}

/** Write a file readable like the other config files (0644), whatever the process umask is. */
function writeReadable(file: string, text: string, flag: 'w' | 'wx' = 'w'): void {
  const tmp = flag === 'wx' ? file : `${file}.tmp-${process.pid}`
  const fd = fs.openSync(tmp, flag, 0o644)
  try { fs.fchmodSync(fd, 0o644); fs.writeFileSync(fd, text); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  if (tmp !== file) fs.renameSync(tmp, file)
}

export type EnsureResult = { result: 'created' } | { result: 'exists' } | { result: 'failed'; error: string }

/**
 * First start (and every start): write the safe defaults when there is no rules file. Never touches a file that is
 * there, valid or not. `audit` is told about a file it wrote.
 */
export async function ensurePolicyFile(opts: { file?: string; now?: () => Date; audit?: (info: { path: string }) => Promise<void> } = {}): Promise<EnsureResult> {
  const file = opts.file ?? policyPath()
  if (fs.existsSync(file)) {
    // install.sh wrote the defaults (config/updates.defaults.yaml) and nobody has changed them: the nodes' holds and
    // pins are still to be read in.
    try { if (!readSeed(file) && fs.readFileSync(file, 'utf8') === SAFE_DEFAULTS_YAML) writeSeed(file, { detectPending: true }) } catch { /* left as is */ }
    return { result: 'exists' }
  }
  try {
    // O_EXCL: a file that appeared since the check (install.sh, a person) is left alone.
    writeReadable(file, SAFE_DEFAULTS_YAML, 'wx')
  } catch (e: any) {
    if (e?.code === 'EEXIST') return { result: 'exists' }
    return { result: 'failed', error: `Cannot write ${file}: ${e?.message ?? e}` }
  }
  try { writeSeed(file, { createdAt: (opts.now ?? (() => new Date()))().toISOString(), detectPending: true }) } catch { /* detection then waits for a reset */ }
  await opts.audit?.({ path: file }).catch(() => undefined)
  return { result: 'created' }
}

// --- How the rules read -------------------------------------------------------------------------------------------

export type RulesState = 'defaults' | 'customised' | 'error'

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().filter(k => (v as any)[k] !== undefined).map(k => `${JSON.stringify(k)}:${stable((v as any)[k])}`).join(',')}}`
  return JSON.stringify(v)
}

/** The policy without node protections (holds, pins, the protected flag): what is left is what a person chose. */
function withoutProtections(p: Policy): unknown {
  const nodes: Record<string, unknown> = {}
  for (const [name, n] of Object.entries(p.nodes)) {
    const { requireHolds: _h, requirePin: _p, protected: _x, ...rest } = n
    if (Object.keys(rest).some(k => (rest as any)[k] !== undefined)) nodes[name] = rest
  }
  return { ...p, nodes }
}

/** Safe defaults (protections detected on the nodes count as defaults), customised, or a file that does not load. */
export function rulesState(text: string): RulesState {
  if (policyProblem(text)) return 'error'
  return stable(withoutProtections(parsePolicy(text))) === stable(withoutProtections(parsePolicy(SAFE_DEFAULTS_YAML))) ? 'defaults' : 'customised'
}

// --- Holds and pins ------------------------------------------------------------------------------------------------

/** The edits that write a node's holds and pinned kernel in as protections. Only additions. */
export function protectionOps(before: Policy, facts: Record<string, Pick<NodeFacts, 'holds' | 'pinned'>>): PolicyOp[] {
  const ops: PolicyOp[] = []
  for (const node of Object.keys(facts).sort()) {
    const f = facts[node]
    if (node === 'default' || (!f.holds.length && !f.pinned)) continue
    const own = before.nodes[node] ?? {}
    const have = own.requireHolds ?? []
    for (const h of [...new Set(f.holds)].sort()) if (!have.includes(h)) ops.push({ kind: 'node', node, addHold: h })
    // A pin the file already requires is kept: detection never changes what a person wrote.
    if (f.pinned && !own.requirePin) ops.push({ kind: 'node', node, requirePin: f.pinned })
    if (!own.protected) ops.push({ kind: 'node', node, protected: true })
  }
  return ops
}

/** Merge detected protections into the file. Returns the nodes that changed. Nothing is written when there is nothing new. */
export async function writeProtections(facts: Record<string, Pick<NodeFacts, 'holds' | 'pinned'>>, opts: {
  file?: string; now?: () => Date; audit?: (info: { nodes: string[]; detected: SeedState['detected'] }) => Promise<void>
} = {}): Promise<string[]> {
  const file = opts.file ?? policyPath()
  return withPolicyWrite(async () => {
    const text = fs.readFileSync(file, 'utf8')
    const before = parsePolicy(text)
    const ops = protectionOps(before, facts)
    const detected = Object.fromEntries(Object.entries(facts).map(([n, f]) => [n, { holds: [...f.holds].sort(), pin: f.pinned }]))
    const seed = readSeed(file) ?? { detectPending: false }
    const stamp = (opts.now ?? (() => new Date()))().toISOString()
    if (!ops.length) { writeSeed(file, { ...seed, detectPending: false, detectedAt: stamp, detected }); return [] }
    const doc = parseDocument(text)
    for (const op of ops) applyOp(doc, op)
    const out = doc.toString()
    parsePolicy(out)
    const nodes = [...new Set(ops.map(o => (o as { node: string }).node))]
    await opts.audit?.({ nodes, detected })
    writePolicyText(file, text, out, opts.now)
    recordEdit(file, { by: 'HyperProx', at: stamp, summary: `holds and pinned kernels read from ${nodes.join(', ')} and protected` })
    writeSeed(file, { ...seed, detectPending: false, detectedAt: stamp, detected })
    return nodes
  })
}

/**
 * Read every online node's holds and pinned kernel (the same read-only command the runner's gates use) and write
 * them in. A node that cannot be read is left out and detection stays pending, so it is tried again next time.
 */
export async function detectProtections(exec: Pick<UpdatesExecutor, 'clusterStatus' | 'nodeExec'>, opts: {
  file?: string; now?: () => Date; log?: (m: string, level?: 'warn' | 'error') => void
  audit?: (info: { nodes: string[]; detected: SeedState['detected'] }) => Promise<void>
} = {}): Promise<{ nodes: string[]; unread: string[] }> {
  const file = opts.file ?? policyPath()
  const status = await exec.clusterStatus()
  const facts: Record<string, Pick<NodeFacts, 'holds' | 'pinned'>> = {}
  const unread: string[] = []
  for (const n of status.nodes) {
    if (!n.online) { unread.push(n.name); continue }
    try {
      const r = await exec.nodeExec(n.name, NODE_FACTS_COMMAND, undefined, 60_000)
      const f = r.code === 0 ? parseNodeFacts(r.output) : null
      if (f) facts[n.name] = { holds: f.holds, pinned: f.pinned }; else unread.push(n.name)
    } catch { unread.push(n.name) }
  }
  const nodes = await writeProtections(facts, opts)
  if (unread.length) {
    const seed = readSeed(file)
    if (seed) writeSeed(file, { ...seed, detectPending: true })
    opts.log?.(`[updates] holds and pins not read yet on ${unread.join(', ')}; trying again later`, 'warn')
  }
  return { nodes, unread }
}

// --- Reset ---------------------------------------------------------------------------------------------------------

/**
 * Replace the rules with the safe defaults, keeping every protection the old file named (when it loads), then read
 * the nodes' holds and pins again. The old file is backed up beside it first.
 */
export async function resetPolicy(opts: { file?: string; by?: string; now?: () => Date; audit?: (info: { kept: string[] }) => Promise<void> } = {}): Promise<{ kept: string[] }> {
  const file = opts.file ?? policyPath()
  return withPolicyWrite(async () => {
    let old = ''
    try { old = fs.readFileSync(file, 'utf8') } catch { /* no file: nothing to keep */ }
    const doc = parseDocument(SAFE_DEFAULTS_YAML)
    const kept: string[] = []
    if (old && !policyProblem(old)) {
      const p = parsePolicy(old)
      for (const [node, n] of Object.entries(p.nodes)) {
        const ops: PolicyOp[] = [
          ...(n.requireHolds ?? []).map(h => ({ kind: 'node', node, addHold: h }) as PolicyOp),
          ...(n.requirePin ? [{ kind: 'node', node, requirePin: n.requirePin } as PolicyOp] : []),
          ...(n.protected || n.requirePin || n.requireHolds?.length ? [{ kind: 'node', node, protected: true } as PolicyOp] : []),
        ]
        if (ops.length) { kept.push(node); for (const op of ops) applyOp(doc, op) }
      }
    }
    const out = doc.toString()
    parsePolicy(out)
    await opts.audit?.({ kept })
    writePolicyText(file, old || null, out, opts.now)
    recordEdit(file, { by: opts.by ?? 'an admin', at: (opts.now ?? (() => new Date()))().toISOString(), summary: `reset to safe defaults${kept.length ? `, protections kept on ${kept.join(', ')}` : ''}` })
    const seed = readSeed(file) ?? { detectPending: true }
    writeSeed(file, { ...seed, detectPending: true })
    return { kept }
  })
}
