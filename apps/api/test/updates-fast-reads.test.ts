// Fast reads for the Updates page: machines are read in parallel but never more than a few at once on one node; a read
// younger than 15 minutes is reused (a run straight after a check, or after a cancel, goes to the machines it touches);
// stopped guests are passed over at once; and a run, however it ends, reads the machines it touched again so the lists
// are never the copy from before it. Names and numbers are invented: this repo is public.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runLimited, isFresh, FRESH_MS, PER_NODE_CAP } from '../src/lib/updates/pool'
import { readInventory } from '../src/lib/updates/inventory'
import { refreshLists } from '../src/lib/updates/refresh'
import { UpdatesRunner } from '../src/lib/updates/runner'
import { MemoryStore } from '../src/lib/updates/store'
import { parsePolicy } from '../src/lib/updates/policy'
import type { UpdatesInventory } from '../src/lib/updates/types'
import { FakeCluster, node, guest, pkg, policyLoad, FAST } from './updates-fake'

const POLICY = 'nodes:\n  default: { upgrade: upgrade, reboot: manual }\nguests:\n  default: { reboot: never }\nbatch_size: 2\n'
const policy = () => parsePolicy(POLICY)

/** Counts how many guest commands are in flight on each node at once (every call yields, so overlap is real). */
function watchConcurrency(fake: FakeCluster) {
  const cur: Record<string, number> = {}, max: Record<string, number> = {}
  let total = 0, maxTotal = 0
  const orig = fake.guestExec.bind(fake)
  fake.guestExec = async (g, ...rest) => {
    cur[g.node] = (cur[g.node] ?? 0) + 1; total++
    max[g.node] = Math.max(max[g.node] ?? 0, cur[g.node]); maxTotal = Math.max(maxTotal, total)
    await new Promise(r => setImmediate(r))
    try { return await orig(g, ...rest) } finally { cur[g.node]--; total-- }
  }
  return { max, maxTotal: () => maxTotal }
}

function bigCluster(n = 14) {
  return new FakeCluster({
    nodes: [node('node-a'), node('node-b')],
    guests: Array.from({ length: n }, (_, i) => guest(100 + i, i % 2 ? 'node-b' : 'node-a')),
  })
}

test('the pool keeps to its caps overall and per key, and returns results in input order', async () => {
  let cur = 0, max = 0
  const per: Record<string, number> = {}, perMax: Record<string, number> = {}
  const items = Array.from({ length: 30 }, (_, i) => ({ i, k: i % 3 === 0 ? 'x' : 'y' }))
  const out = await runLimited(items, { cap: 6, perKeyCap: 2, keyOf: t => t.k }, async t => {
    cur++; per[t.k] = (per[t.k] ?? 0) + 1
    max = Math.max(max, cur); perMax[t.k] = Math.max(perMax[t.k] ?? 0, per[t.k])
    await new Promise(r => setImmediate(r))
    cur--; per[t.k]--
    return t.i * 2
  })
  assert.deepEqual(out, items.map(t => t.i * 2))
  assert.ok(max <= 4, `at most 2 per key and 2 keys: saw ${max}`)
  assert.ok(perMax.x <= 2 && perMax.y <= 2)
  assert.ok(perMax.y === 2, 'it does run in parallel')
})

test('reading guests: at most four at once on one node, and more than one at a time', async () => {
  const fake = bigCluster(16)
  const w = watchConcurrency(fake)
  await readInventory(fake, policy())
  assert.ok(PER_NODE_CAP === 4)
  for (const [node, m] of Object.entries(w.max)) assert.ok(m <= PER_NODE_CAP, `${node} had ${m} at once`)
  assert.ok(Math.max(...Object.values(w.max)) >= 2, 'guests are read in parallel')
})

test('a read younger than 15 minutes is reused; nodes are always read; a forced or old one is read again', async () => {
  const fake = bigCluster(6)
  const first = (await readInventory(fake, policy())).inventory
  assert.ok(first.guests.every(g => g.checkedAt))
  const reads = (vmid?: number) => fake.calls.filter(c => c.cmd === 'guest:pending' && (vmid === undefined || c.where === String(vmid))).length
  const before = reads()
  const second = (await readInventory(fake, policy(), { reuse: { inv: first } })).inventory
  assert.equal(reads(), before, 'no guest was asked again')
  assert.deepEqual(second.guests.map(g => g.checkedAt), first.guests.map(g => g.checkedAt), 'the old rows, as they were')
  const nodeCalls = fake.calls.filter(c => c.where === 'node-a').length
  assert.ok(nodeCalls > 0)
  // Forced: only that guest.
  await readInventory(fake, policy(), { reuse: { inv: first, force: new Set([101]) } })
  assert.equal(reads(), before + 1)
  assert.equal(reads(101), 2)
  // Older than 15 minutes: everything again.
  fake.t += FRESH_MS + 1000
  await readInventory(fake, policy(), { reuse: { inv: first } })
  assert.equal(reads(), before + 1 + 6)
})

test('refreshing lists: stopped guests are passed over, fresh lists are not refreshed again, the rest in parallel', async () => {
  const fake = bigCluster(10)
  fake.guests[3].running = false
  const w = watchConcurrency(fake)
  const inv = (await readInventory(fake, policy())).inventory
  const listing = await fake.listGuests()
  const seen: Record<string, string> = {}
  const r1 = await refreshLists(fake, { nodes: ['node-a', 'node-b'], guests: listing, inv, onMachine: e => { if (e.state !== 'doing') seen[e.key] = e.state } })
  assert.equal(seen['guest:103'], 'skipped', 'the stopped guest was passed over')
  assert.ok(!fake.calls.some(c => c.where === '103' && c.cmd === 'guest:refresh'))
  assert.equal(r1.refreshed.filter(k => k.startsWith('guest:')).length, 9)
  assert.ok(Math.max(...Object.values(w.max)) <= PER_NODE_CAP)
  // A second pass a moment later refreshes nothing: every machine's lists are fresh.
  const refreshCalls = () => fake.calls.filter(c => c.cmd === 'guest:refresh' || c.cmd === 'POST apt/update').length
  const n1 = refreshCalls()
  const r2 = await refreshLists(fake, { nodes: ['node-a', 'node-b'], guests: listing, inv })
  assert.equal(refreshCalls(), n1)
  assert.equal(r2.refreshed.length, 0)
  // Past 15 minutes it refreshes again.
  fake.t += FRESH_MS + 1000
  const r3 = await refreshLists(fake, { nodes: ['node-a', 'node-b'], guests: listing, inv })
  assert.equal(r3.refreshed.length, 2 + 9)
})

test('isFresh: a missing or future stamp is not fresh', () => {
  assert.equal(isFresh(undefined, 1000), false)
  assert.equal(isFresh('nonsense', 1000), false)
  assert.equal(isFresh(new Date(5000).toISOString(), 1000), false)
  assert.equal(isFresh(new Date(1000).toISOString(), 1000 + FRESH_MS - 1), true)
  assert.equal(isFresh(new Date(1000).toISOString(), 1000 + FRESH_MS), false)
})

// --- A run: resume after a cancel goes straight to what is left -----------------------------------------------------

function runnerWith(fake: FakeCluster, cache: { inv: UpdatesInventory | null }, merged: UpdatesInventory[] = []) {
  const store = new MemoryStore()
  const runner = new UpdatesRunner({
    store, exec: fake, loadPolicy: policyLoad(POLICY), timing: FAST, hostname: 'not-a-guest',
    cachedInventory: () => cache.inv, onInventory: r => { cache.inv = r.inventory },
    onMachines: inv => {
      merged.push(inv)
      if (!cache.inv) return
      const guests = new Map(cache.inv.guests.map(g => [g.vmid, g]))
      for (const g of inv.guests) guests.set(g.vmid, g)
      const nodes = new Map(cache.inv.nodes.map(n => [n.node, n]))
      for (const n of inv.nodes) nodes.set(n.node, n)
      cache.inv = { ...cache.inv, refreshedAt: inv.refreshedAt, guests: [...guests.values()], nodes: [...nodes.values()] }
    },
  })
  return { runner, store }
}
const settle = async (r: UpdatesRunner) => { await r.idle(); await r.idle(); await new Promise(res => setTimeout(res, 20)) }

test('a run straight after a check does not read or refresh every machine again', async () => {
  const fake = bigCluster(8)
  const cache = { inv: (await readInventory(fake, policy())).inventory as UpdatesInventory | null }
  // Everything was read and refreshed a moment ago.
  await refreshLists(fake, { nodes: ['node-a', 'node-b'], guests: await fake.listGuests(), inv: cache.inv })
  const before = fake.calls.length
  const { runner } = runnerWith(fake, cache)
  await runner.start('run', 'schedule'); await settle(runner)
  const all = fake.calls.slice(before)
  // Before the first guest is updated: that is the preflight and the refresh.
  const firstApt = all.findIndex(c => c.cmd === 'guest:apt')
  assert.ok(firstApt > 0)
  const after = all
  assert.equal(all.slice(0, firstApt).filter(c => c.cmd === 'guest:pending' && Number(c.where) >= 100).length, 0, 'no guest was read again for the preflight or after the refresh')
  assert.equal(after.filter(c => c.cmd === 'guest:refresh').length, 0, 'no guest lists were refreshed again')
  assert.equal(after.filter(c => c.cmd === 'POST apt/update').length, 0, 'no node lists were refreshed again')
  assert.ok(after.some(c => c.cmd === 'guest:apt'), 'the run itself still updated the guests')
})

test('without a recent read, the same run reads and refreshes everything (the old behaviour)', async () => {
  const fake = bigCluster(8)
  const cache = { inv: null as UpdatesInventory | null }
  const { runner } = runnerWith(fake, cache)
  await runner.start('run', 'schedule'); await settle(runner)
  assert.ok(fake.calls.filter(c => c.cmd === 'guest:refresh').length >= 8)
  assert.ok(fake.calls.filter(c => c.cmd === 'POST apt/update').length >= 2)
})

test('after a cancelled run the lists are current: the machines it touched are read again and merged', async () => {
  const fake = bigCluster(6)
  const cache = { inv: (await readInventory(fake, policy())).inventory as UpdatesInventory | null }
  assert.ok(cache.inv!.guests.every(g => g.pending.length > 0), 'all behind before the run')
  const merged: UpdatesInventory[] = []
  const { runner, store } = runnerWith(fake, cache, merged)
  const job = await runner.start('run', 'manual')
  await settle(runner)
  // The plan awaits confirmation; confirm it and cancel while the first guest is being updated. The upgrades
  // wait on a gate until the cancel is in, so a fast machine cannot finish the whole run first.
  let open!: () => void
  fake.aptGate = new Promise<void>(r => { open = r })
  await runner.confirm(job.id)
  const t0 = Date.now()
  while (Date.now() - t0 < 5000 && !fake.calls.some(c => c.cmd === 'guest:apt')) await new Promise(r => setTimeout(r, 2))
  await runner.cancel(job.id)
  fake.aptGate = null
  open()
  await settle(runner)
  assert.equal((await store.getJob(job.id))!.status, 'cancelled')
  assert.ok(merged.length > 0, 'the touched machines were read again')
  const updated = fake.calls.filter(c => c.cmd === 'guest:apt').map(c => Number(c.where))
  assert.ok(updated.length > 0)
  for (const vmid of updated) {
    const row = cache.inv!.guests.find(g => g.vmid === vmid)!
    assert.equal(row.pending.length, 0, `guest ${vmid} shows what is true now, not the read from before the run`)
  }
  // And one that it never reached still shows its updates, with its old stamp.
  const untouched = cache.inv!.guests.filter(g => !updated.includes(g.vmid))
  assert.ok(untouched.every(g => g.pending.length > 0))
})
