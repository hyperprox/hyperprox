// The Update rules a new install gets without writing YAML: first start and install.sh write the safe defaults,
// never over an existing file; a broken file names its line; the rules card's edits round-trip; holds and pinned
// kernels read from the nodes (fixtures) become protections. Generic data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { ResetRefused, SAFE_DEFAULTS_YAML, ensurePolicyFile, detectProtections, readSeed, resetPolicy, rulesState, protectionOps } from '../src/lib/updates/policy-seed'
import { editPolicy, rulesView, PolicyEditError } from '../src/lib/updates/policy-edit'
import { loadPolicy, parsePolicy, nodePolicy, policyStatus, nodeProtectionBlock, anyProtectionBlock } from '../src/lib/updates/policy'
import { parseNodeFacts, nodeFactsProblem, NODE_FACTS_COMMAND } from '../src/lib/updates/commands'

const REPO = path.resolve(__dirname, '../../..')
const FX = path.join(__dirname, 'fixtures/updates-node-facts')
const fx = (name: string) => fs.readFileSync(path.join(FX, name), 'utf8')

function dir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'hp-seed-')) }
const backups = (d: string) => fs.readdirSync(d).filter(f => f.includes('.bak-'))

test('first start writes the safe defaults: 0644 whatever the umask, audited, and runs are allowed', async () => {
  const d = dir(), file = path.join(d, 'updates.yaml')
  const audits: string[] = []
  const old = process.umask(0o077)
  try {
    const r = await ensurePolicyFile({ file, audit: async i => { audits.push(i.path) } })
    assert.equal(r.result, 'created')
  } finally { process.umask(old) }
  assert.equal(fs.readFileSync(file, 'utf8'), SAFE_DEFAULTS_YAML)
  assert.equal(fs.statSync(file).mode & 0o777, 0o644)
  assert.deepEqual(audits, [file])
  assert.equal(readSeed(file)?.detectPending, true)

  const load = loadPolicy(file)
  assert.equal(load.loaded, true)
  const p = load.policy
  assert.deepEqual(p.allow, { nodes: true, guests: true })
  assert.equal(nodePolicy(p, 'any-node').upgrade, 'upgrade')
  assert.equal(nodePolicy(p, 'any-node').reboot, 'manual')
  assert.equal(p.guestDefault.reboot, 'never')
  assert.equal(p.guestDefault.docker, 'none')
  assert.equal(p.schedule.enabled, false)
  assert.equal(rulesState(SAFE_DEFAULTS_YAML), 'defaults')
})

test('an existing file is never overwritten, valid or not, and nothing is audited', async () => {
  for (const text of ['# mine\nschedule: { enabled: true, cron: "0 3 * * 0" }\n', 'nodes:\n  a: { upgrade: sideways }\n']) {
    const d = dir(), file = path.join(d, 'updates.yaml')
    fs.writeFileSync(file, text, { mode: 0o600 })
    let audited = 0
    const r = await ensurePolicyFile({ file, audit: async () => { audited++ } })
    assert.equal(r.result, 'exists')
    assert.equal(fs.readFileSync(file, 'utf8'), text)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(audited, 0)
    assert.equal(readSeed(file), null)
  }
})

test('install.sh writes config/updates.defaults.yaml (the same text) once, 0644 under umask 077, and never replaces a file', () => {
  assert.equal(fs.readFileSync(path.join(REPO, 'config/updates.defaults.yaml'), 'utf8'), SAFE_DEFAULTS_YAML)
  const src = fs.readFileSync(path.join(REPO, 'install.sh'), 'utf8')
  const fn = /\nwrite_update_rules\(\) \{[\s\S]*?\n\}\n/.exec(src)?.[0]
  assert.ok(fn, 'install.sh defines write_update_rules')
  assert.match(src, /\n  write_update_rules\n/, 'main() calls it')
  const d = dir()
  fs.mkdirSync(path.join(d, 'config'))
  fs.copyFileSync(path.join(REPO, 'config/updates.defaults.yaml'), path.join(d, 'config/updates.defaults.yaml'))
  const run = () => execFileSync('bash', ['-c', `umask 077; ok() { echo "OK $1"; }; info() { echo "INFO $1"; }; warn() { echo "WARN $1"; }; HYPERPROX_DIR="$1"; ${fn}\nwrite_update_rules`, 'x', d], { encoding: 'utf8' })
  assert.match(run(), /OK Update rules: safe defaults written/)
  const dst = path.join(d, 'config/updates.yaml')
  assert.equal(fs.readFileSync(dst, 'utf8'), SAFE_DEFAULTS_YAML)
  assert.equal(fs.statSync(dst).mode & 0o777, 0o644)
  fs.writeFileSync(dst, '# changed by a person\n')
  assert.match(run(), /INFO Update rules: keeping/)
  assert.equal(fs.readFileSync(dst, 'utf8'), '# changed by a person\n')
})

test('a file install.sh wrote is picked up for detection on first start', async () => {
  const d = dir(), file = path.join(d, 'updates.yaml')
  fs.writeFileSync(file, SAFE_DEFAULTS_YAML, { mode: 0o644 })
  assert.equal((await ensurePolicyFile({ file })).result, 'exists')
  assert.equal(readSeed(file)?.detectPending, true)
})

test('an invalid file says which line is wrong, refuses runs, and Reset fixes it with a backup', async () => {
  const d = dir(), file = path.join(d, 'updates.yaml')
  const bad = '# notes\nallow:\n  nodes: true\nnodes:\n  default:\n    upgrade: sideways\n'
  fs.writeFileSync(file, bad)
  const load = loadPolicy(file)
  assert.equal(load.loaded, false)
  assert.equal(load.errorLine, 6)
  assert.match(load.error!, /line 6.*nodes\.default\.upgrade/)
  assert.equal(policyStatus(load).errorLine, 6)

  const v = rulesView(file, rulesState, false)
  assert.equal(v.state, 'error')
  assert.equal(v.error?.line, 6)
  assert.equal(v.etag, undefined)
  assert.equal(v.text, bad)

  // YAML that does not parse at all points at its line too.
  fs.writeFileSync(file, 'allow:\n  nodes: true\n guests: [\n')
  assert.ok(rulesView(file, rulesState, false).error?.line)

  // An unknown key is placed on its own line.
  fs.writeFileSync(file, 'allow:\n  nodes: true\nnodes:\n  pve.lan:\n    requre_pin: 1\n')
  assert.equal(loadPolicy(file).errorLine, 5)

  fs.writeFileSync(file, bad)
  const audits: unknown[] = []
  await resetPolicy({ file, by: 'admin@example.test', audit: async i => { audits.push(i) } })
  assert.equal(fs.readFileSync(file, 'utf8'), SAFE_DEFAULTS_YAML)
  assert.equal(backups(d).length, 1)
  assert.equal(fs.readFileSync(path.join(d, backups(d)[0]), 'utf8'), bad)
  assert.equal(audits.length, 1)
  assert.equal(loadPolicy(file).loaded, true)
  assert.equal(readSeed(file)?.detectPending, true)
})

test('Reset keeps every node protection the old file named', async () => {
  const d = dir(), file = path.join(d, 'updates.yaml')
  fs.writeFileSync(file, 'schedule: { enabled: true }\nnodes:\n  gpu-node:\n    require_holds: [kernel-meta]\n    require_pin: 6.8.12-4-pve\n  other: { upgrade: dist-upgrade }\n', { mode: 0o600 })
  const r = await resetPolicy({ file })
  assert.deepEqual(r.kept, ['gpu-node'])
  const p = parsePolicy(fs.readFileSync(file, 'utf8'))
  assert.equal(p.schedule.enabled, false)
  assert.deepEqual(p.nodes['gpu-node'], { requireHolds: ['kernel-meta'], requirePin: '6.8.12-4-pve', protected: true })
  assert.equal(p.nodes.other, undefined)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'an existing file keeps its mode')
  assert.equal(rulesState(fs.readFileSync(file, 'utf8')), 'defaults')
})

test('the rules card round-trip: each toggle writes the file, keeps comments, reads back, and toggling back is defaults again', async () => {
  const d = dir(), file = path.join(d, 'updates.yaml')
  await ensurePolicyFile({ file })
  const audits: string[] = []
  const edit = async (op: any, typed?: string) => {
    const r = await editPolicy({ op, etag: rulesView(file, rulesState, false).etag!, typed, by: 'admin@example.test', file, audit: async i => { audits.push(i.summary) } })
    return r
  }
  await edit({ kind: 'rules', allowGuests: false })
  await edit({ kind: 'rules', nodeReboot: 'auto' })
  await edit({ kind: 'rules', guestReboot: 'if-required' })
  let v = rulesView(file, rulesState, false)
  assert.equal(v.state, 'customised')
  assert.deepEqual({ ...v.rules, protectedNodes: undefined }, { allowNodes: true, allowGuests: false, nodeUpgrade: 'upgrade', nodeReboot: 'auto', guestReboot: 'if-required', dockerPulls: false, scheduleEnabled: false, protectedNodes: undefined })
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /# HyperProx wrote this file with the safe defaults/)
  assert.equal(fs.statSync(file).mode & 0o777, 0o644)
  assert.equal(audits.length, 3)
  assert.match(audits[0], /guests not updated/)

  // dist-upgrade for every node is a typed confirmation.
  await assert.rejects(edit({ kind: 'rules', nodeUpgrade: 'dist-upgrade' }), (e: any) => e instanceof PolicyEditError && e.code === 'typed')
  await edit({ kind: 'rules', nodeUpgrade: 'dist-upgrade' }, 'dist-upgrade')
  assert.equal(rulesView(file, rulesState, false).rules?.nodeUpgrade, 'dist-upgrade')

  await edit({ kind: 'rules', allowGuests: true, nodeReboot: 'manual', guestReboot: 'never', nodeUpgrade: 'upgrade' })
  v = rulesView(file, rulesState, false)
  assert.equal(v.state, 'defaults')
  // A stale etag is refused, never written over.
  await assert.rejects(editPolicy({ op: { kind: 'rules', allowNodes: false }, etag: 'stale', by: 'x', file }), (e: any) => e.code === 'stale')
})

test('a notification webhook address is hidden in "View as file"', () => {
  const d = dir(), file = path.join(d, 'updates.yaml')
  fs.writeFileSync(file, 'notify:\n  webhook_url: https://hooks.example.test/secret-token\n')
  const v = rulesView(file, rulesState, false)
  assert.doesNotMatch(v.text!, /secret-token/)
  assert.match(v.text!, /webhook_url: \(hidden\)/)
})

function fakeExec(out: Record<string, string | null>) {
  const calls: string[] = []
  return {
    calls,
    async clusterStatus() { return { quorate: true, nodes: Object.keys(out).map(name => ({ name, online: out[name] !== null })) } as any },
    async nodeExec(node: string, cmd: string) { calls.push(`${node}:${cmd.slice(0, 20)}`); return { code: 0, output: out[node] ?? '' } as any },
  }
}

test('holds and pinned kernels read from the nodes (fixtures) become protections; plain nodes stay plain', async () => {
  const d = dir(), file = path.join(d, 'updates.yaml')
  await ensurePolicyFile({ file })
  const audits: any[] = []
  const exec = fakeExec({ 'node-a': fx('held-and-pinned.txt'), 'node-b': fx('plain.txt'), 'node-c': fx('hold-only.txt') })
  const r = await detectProtections(exec, { file, audit: async i => { audits.push(i) } })
  assert.deepEqual(r, { nodes: ['node-a', 'node-c'], unread: [] })
  const p = parsePolicy(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(p.nodes['node-a'], { requireHolds: ['proxmox-default-kernel', 'proxmox-headers-6.8', 'proxmox-kernel-6.8'], requirePin: '6.8.12-4-pve', protected: true })
  assert.deepEqual(p.nodes['node-c'], { requireHolds: ['zfsutils-linux'], protected: true })
  assert.equal(p.nodes['node-b'], undefined)
  assert.equal(nodePolicy(p, 'node-a').upgrade, 'upgrade')
  assert.equal(audits.length, 1)
  assert.equal(readSeed(file)?.detectPending, false)
  assert.deepEqual(readSeed(file)?.detected?.['node-a'].pin, '6.8.12-4-pve')
  // Protections found on the nodes still read as the safe defaults.
  assert.equal(rulesState(fs.readFileSync(file, 'utf8')), 'defaults')
  assert.deepEqual(rulesView(file, rulesState, false).rules?.protectedNodes.map(n => n.node), ['node-a', 'node-c'])

  // Reading again finds nothing new: no write, no backup, no audit.
  const before = backups(d).length
  const again = await detectProtections(exec, { file, audit: async i => { audits.push(i) } })
  assert.deepEqual(again.nodes, [])
  assert.equal(backups(d).length, before)
  assert.equal(audits.length, 1)
})

test('detection never changes a pin a person wrote, and a node that cannot be read keeps detection pending', async () => {
  const d = dir(), file = path.join(d, 'updates.yaml')
  await ensurePolicyFile({ file })
  fs.appendFileSync(file, '')
  const text = fs.readFileSync(file, 'utf8').replace('nodes:\n', 'nodes:\n  node-a:\n    require_pin: 6.8.12-1-pve\n')
  fs.writeFileSync(file, text)
  const ops = protectionOps(parsePolicy(text), { 'node-a': { holds: [], pinned: '6.8.12-4-pve' } })
  assert.deepEqual(ops, [{ kind: 'node', node: 'node-a', protected: true }])

  const exec = fakeExec({ 'node-a': fx('held-and-pinned.txt'), 'node-b': fx('garbled.txt'), 'node-c': null })
  const r = await detectProtections(exec, { file })
  assert.deepEqual(r.unread.sort(), ['node-b', 'node-c'])
  const p = parsePolicy(fs.readFileSync(file, 'utf8'))
  assert.equal(p.nodes['node-a'].requirePin, '6.8.12-1-pve')
  assert.equal(p.nodes['node-b'], undefined)
  assert.equal(readSeed(file)?.detectPending, true)
  assert.ok(!exec.calls.some(c => c.startsWith('node-c:')), 'an offline node is not asked')
})

test('review: no node is treated as unprotected until its holds and pin were read', async () => {
  const d = dir(), file = path.join(d, 'updates.yaml')
  await ensurePolicyFile({ file })
  let p = loadPolicy(file).policy
  assert.match(nodePolicy(p, 'node-a') && nodeProtectionBlock(p, 'node-a')!, /^Checking protected packages on node-a/)
  assert.ok(anyProtectionBlock(p))
  await detectProtections(fakeExec({ 'node-a': fx('held-and-pinned.txt'), 'node-b': fx('garbled.txt') }), { file })
  p = loadPolicy(file).policy
  assert.equal(nodeProtectionBlock(p, 'node-a'), null)
  assert.match(nodeProtectionBlock(p, 'node-b')!, /^Couldn't read protected packages on node-b: the answer was incomplete/)
  assert.match(nodeProtectionBlock(p, 'node-new')!, /^Checking protected packages on node-new/)
  assert.deepEqual(rulesView(file, rulesState, readSeed(file)).protection, [{ node: 'node-a', state: 'read' }, { node: 'node-b', state: 'failed', reason: 'the answer was incomplete' }])
  // Retry succeeds: nothing blocked any more.
  await detectProtections(fakeExec({ 'node-a': fx('held-and-pinned.txt'), 'node-b': fx('plain.txt') }), { file })
  p = loadPolicy(file).policy
  assert.equal(anyProtectionBlock(p), null)
  // A file a person wrote (no seed) is not gated.
  const d2 = dir(), f2 = path.join(d2, 'updates.yaml'); fs.writeFileSync(f2, 'schedule: { enabled: false }\n')
  assert.equal(nodeProtectionBlock(loadPolicy(f2).policy, 'x'), null)
})

test('review: a failed holds or pin read is unread, never "nothing held"', () => {
  assert.doesNotMatch(NODE_FACTS_COMMAND, /showhold[^;]*\|\| true|kernel list[^;]*\|\| true/)
  const ok = fx('plain.txt').replace('HP_HOLDS_END', 'HP_HOLDS_END\nHP_HOLDS_RC 0').replace('HP_PIN_END', 'HP_PIN_END\nHP_PIN_RC 0')
  assert.ok(parseNodeFacts(ok))
  const holdsFail = ok.replace('HP_HOLDS_RC 0', 'HP_HOLDS_RC 100')
  assert.equal(parseNodeFacts(holdsFail), null)
  assert.equal(nodeFactsProblem(holdsFail), 'apt-mark showhold exited 100')
  assert.equal(nodeFactsProblem(ok.replace('HP_PIN_RC 0', 'HP_PIN_RC 2')), 'proxmox-boot-tool kernel list exited 2')
})

test('review: Reset on a file with an error rescues its holds and pins; on non-YAML it is refused and nothing changes', async () => {
  const d = dir(), file = path.join(d, 'updates.yaml')
  const bad = 'nodes:\n  default: { upgrade: sideways }\n  gpu-node:\n    require_holds: [kernel-meta]\n    require_pin: 6.8.12-4-pve\n    requre_typo: 1\n'
  fs.writeFileSync(file, bad)
  const r = await resetPolicy({ file })
  assert.deepEqual(r.kept, ['gpu-node'])
  assert.deepEqual(parsePolicy(fs.readFileSync(file, 'utf8')).nodes['gpu-node'], { requireHolds: ['kernel-meta'], requirePin: '6.8.12-4-pve', protected: true })
  assert.equal(readSeed(file)?.detectPending, true)
  assert.ok(nodeProtectionBlock(loadPolicy(file).policy, 'gpu-node'), 'every node is read again before it is updated')

  const notYaml = 'nodes:\n  gpu-node:\n    require_pin: [6.8\n'
  fs.writeFileSync(file, notYaml)
  await assert.rejects(resetPolicy({ file }), (e: any) => e instanceof ResetRefused && /not valid YAML/.test(e.message))
  assert.equal(fs.readFileSync(file, 'utf8'), notYaml)
})

test('review: first start links a whole file into place and leaves no temp file', async () => {
  const d = dir(), file = path.join(d, 'updates.yaml')
  await ensurePolicyFile({ file })
  assert.deepEqual(fs.readdirSync(d).filter(f => f.includes('.tmp-')), [])
  fs.writeFileSync(file, '# raced\n')
  assert.equal((await ensurePolicyFile({ file })).result, 'exists')
  assert.equal(fs.readFileSync(file, 'utf8'), '# raced\n')
})

test('review: a rules file holding a webhook address is written 0640', async () => {
  const d = dir(), file = path.join(d, 'updates.yaml')
  fs.writeFileSync(file, 'notify:\n  webhook_url: https://hooks.example.test/x\nschedule: { enabled: false }\n', { mode: 0o644 })
  fs.chmodSync(file, 0o644)
  await editPolicy({ op: { kind: 'rules', allowGuests: false }, etag: rulesView(file, rulesState, false).etag!, by: 'a', file })
  assert.equal(fs.statSync(file).mode & 0o777, 0o640)
})
