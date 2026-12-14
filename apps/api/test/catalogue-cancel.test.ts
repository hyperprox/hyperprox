// Cancel and roll back an install: it stops only at a safe point, undoes only what its journal says it made,
// reports exactly what a failed roll-back step left, and the deploy busy marker clears when it ends.
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  previewInstall, applyPreview, cancelInstall, startRollback, rollBackJob, runningInstallLabels, isCreating, getInstallJob,
  type InstallJob,
} from "../src/lib/catalogue-installer"
import { requiredRole, needsReconfirm } from "../src/lib/roles"
import { describeAction } from "../src/lib/confirm-text"
import { FakePve, deps, INPUT, settled } from "./fakes/catalogue-pve"

const OWNER = "a@example.com"
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const until = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await wait(5); assert.ok(f(), "condition not reached") }

/** A public-name toolkit that records every call, so a test can see what was and was not touched. */
function publishFake(opts: { failHost?: () => boolean; certs?: string[]; users?: Array<{ hostKind: string; id: string; certificateId: string | null }> } = {}) {
  const calls: string[] = []
  let certs = opts.certs ?? ["55", "60"]
  const records = [{ type: "A", name: "app", data: "192.0.2.9" }, { type: "A", name: "other", data: "192.0.2.99" }]
  const publish = {
    dns: async () => ({
      getDomains: async () => [], createRecord: async () => {},
      getRecords: async () => records,
      deleteRecord: async (_z: string, _t: string, name: string) => { calls.push(`dns-delete ${name}`) },
    }),
    proxy: {
      deleteHost: async (_i: string, host: string) => { if (opts.failHost?.()) throw new Error("proxy unreachable"); calls.push(`host-delete ${host}`) },
      certificateIds: async () => certs,
      certificateUsers: async () => opts.users ?? [],
      deleteCertificate: async (_i: string, id: string) => { calls.push(`cert-delete ${id}`); certs = certs.filter(c => c !== id) },
    },
  } as any
  return { publish, calls }
}

async function failedInstall(f: FakePve, over: Record<string, any> = {}) {
  const d = deps(f, { exec: async () => ({ code: 3, output: "boom", timedOut: false }) as any, ...over })
  const { preview } = await previewInstall(INPUT(), OWNER, d)
  const job = await settled((await applyPreview(preview!.id, OWNER, d)).jobId)
  assert.equal(job.status, "failed")
  for (let i = 0; i < 50 && isCreating(102); i++) await wait(10)
  return { job, d }
}

test("cancel: it waits for the step it is on, stops before the next, rolls back, and clears the busy marker", async () => {
  const f = new FakePve()
  let release!: () => void
  let started = false
  const gate = new Promise<void>(r => { release = r })
  const d = deps(f, { exec: (async () => { started = true; await gate; return { code: 0, output: "", timedOut: false } }) as any })
  const { preview } = await previewInstall(INPUT(), OWNER, d)
  const job = getInstallJob((await applyPreview(preview!.id, OWNER, d)).jobId)!
  await until(() => started)
  assert.match(await cancelInstall(job.jobId, OWNER), /finishes the step it is on/)
  assert.equal(job.status, "running", "the job stays running, so a deploy keeps waiting")
  assert.ok(runningInstallLabels().length > 0)
  assert.deepEqual(f.deletes, [], "nothing is removed while the step is still going")
  release()
  await until(() => job.status !== "running")
  assert.equal(job.steps.find(s => s.id === "install")!.status, "done", "the step it was on was finished, not cut short")
  assert.equal(job.steps.find(s => s.id === "verify")!.status, "skipped", "the next step never started")
  assert.deepEqual([job.status, job.cancelled, job.removed], ["failed", true, true])
  assert.deepEqual(f.deletes, ["102"])
  assert.equal(job.rollback!.status, "done")
  assert.equal(job.rollback!.summary, "Rolled back: removed CT 102.")
  assert.deepEqual(job.rollback!.steps.map(s => [s.id, s.status]), [["check", "done"], ["container", "done"]])
  assert.deepEqual(runningInstallLabels(), [], "the busy marker is released")
  assert.equal(isCreating(102), false)
})

test("cancel: refused for an install that is not running, and for one that already reached its last safe point", async () => {
  const f = new FakePve()
  const { job } = await failedInstall(f)
  await assert.rejects(cancelInstall(job.jobId, OWNER), /not running/)
  await assert.rejects(cancelInstall(job.jobId, "someone-else@example.com"), /No such install job/)
  Object.assign(job, { status: "running", settling: true })
  try { await assert.rejects(cancelInstall(job.jobId, OWNER), /can no longer be cancelled/) } finally { job.status = "failed" }
})

test("roll back: removes only what the journal lists; a reused record, an older vault item and the other guests stay", async () => {
  const f = new FakePve()
  const { publish, calls } = publishFake()
  const { job, d } = await failedInstall(f, { publish })
  // The journal: a proxy host and the "app" record this install made, and a vault item that existed before it.
  job.ledger = { proxyHost: { instanceId: "npm-1", hostId: "77" }, dnsRecord: { zone: "example.test", type: "A", name: "app", data: "192.0.2.9" } }
  job.vaultItem = { category: "apps", provider: "kuma-102", createdByJob: false }
  const removed: string[] = []
  const rb = await startRollback(job.jobId, OWNER, { ...d, publish, deleteSecrets: async (_c: string, p: string) => { removed.push(p) } })
  await until(() => rb.status !== "running" && job.rollback!.status !== "running")
  assert.equal(job.rollback!.status, "done")
  assert.deepEqual(calls, ["dns-delete app", "host-delete 77"], "the 'other' record was never touched")
  assert.deepEqual(f.deletes, ["102"])
  assert.deepEqual(f.guests.map(g => g.vmid), [100, 101], "the other guests are untouched")
  assert.deepEqual(removed, [], "a vault item that existed before the install is kept")
  assert.equal(job.rollback!.summary, "Rolled back: removed its proxy host, its DNS record and CT 102.")
  await assert.rejects(startRollback(job.jobId, OWNER, d), /already rolled back/)
})

test("roll back: a guest that does not carry this install's mark is not touched, and nothing else is removed either", async () => {
  const f = new FakePve()
  const { publish, calls } = publishFake()
  const { job, d } = await failedInstall(f, { publish })
  f.configs[102] = { description: "someone else's container" }
  job.ledger = { proxyHost: { instanceId: "npm-1", hostId: "77" } }
  await startRollback(job.jobId, OWNER, { ...d, publish })
  await until(() => job.rollback!.status !== "running")
  assert.equal(job.rollback!.status, "failed")
  assert.deepEqual(f.deletes, [])
  assert.deepEqual(calls, [])
  assert.match(job.rollback!.summary!, /does not carry this install's mark/)
  assert.match(job.rollback!.summary!, /Nothing else was removed/)
})

test("roll back: a failing step is reported with exactly what it left, the rest still runs, and a retry finishes it", async () => {
  const f = new FakePve()
  let down = true
  const { publish, calls } = publishFake({ failHost: () => down })
  const vaultGone: string[] = []
  const { job, d } = await failedInstall(f, { publish })
  job.ledger = { proxyHost: { instanceId: "npm-1", hostId: "77" }, dnsRecord: { zone: "example.test", type: "A", name: "app", data: "192.0.2.9" } }
  job.vaultItem = { category: "apps", provider: "kuma-102", createdByJob: true }
  const over = { ...d, publish, deleteSecrets: async (_c: string, p: string) => { vaultGone.push(p) } }
  await startRollback(job.jobId, OWNER, over)
  await until(() => job.rollback!.status !== "running")
  assert.equal(job.rollback!.status, "failed")
  assert.deepEqual(f.deletes, ["102"], "the container step still ran")
  assert.deepEqual(vaultGone, ["kuma-102"], "and so did the vault step")
  assert.deepEqual(calls, ["dns-delete app"])
  assert.equal(job.removed, undefined, "not marked removed while something is left")
  assert.match(job.rollback!.left![0], /proxy host was kept: proxy unreachable/)
  assert.match(job.rollback!.summary!, /^Rolled back part of it: removed its DNS record, CT 102 and its generated login\. Still there: .*proxy host.*Retry/)
  assert.equal(job.rollback!.steps.find(s => s.id === "published")!.status, "failed")
  // The retry works from what the journal still lists: only the proxy host.
  down = false
  await startRollback(job.jobId, OWNER, over)
  await until(() => job.rollback!.status !== "running")
  assert.equal(job.rollback!.status, "done")
  assert.deepEqual(calls, ["dns-delete app", "host-delete 77"])
  assert.deepEqual(f.deletes, ["102"], "the container was not removed twice")
  assert.equal(job.rollback!.summary, "Rolled back: removed its proxy host.")
})

test("roll back: the busy marker is held while it runs and released when it ends", async () => {
  const f = new FakePve()
  const { job, d } = await failedInstall(f)
  assert.deepEqual(runningInstallLabels(), [])
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const slow = { ...d, client: { ...f.client, waitForTask: async () => { await gate } } }
  await startRollback(job.jobId, OWNER, slow)
  assert.equal(job.rollback!.status, "running")
  assert.deepEqual(runningInstallLabels(), ["a roll-back of uptime-kuma"])
  release()
  await until(() => job.rollback!.status !== "running")
  assert.deepEqual(runningInstallLabels(), [])
})

test("roll back: an install that made nothing says so, and rollBackJob is safe to call on it", async () => {
  const job = { jobId: "j", owner: OWNER, recipeId: "x", status: "failed", log: "", steps: [], startedAt: Date.now() } as unknown as InstallJob
  const rb = await rollBackJob(job, deps(new FakePve()) as any)
  assert.deepEqual([rb.status, rb.summary], ["done", "Rolled back: this install had made nothing that needed removing."])
})

test("the cancel and roll-back routes are admin, need the on-page confirm (not the master password), and say what they do", () => {
  for (const [name, words] of [["cancel", /Cancel this install\?.*only what this install made/i], ["rollback", /Roll back this install\?.*only what this install made/i]] as const) {
    const p = `/api/catalogue/wizard/jobs/0a1b2c3d-0000-4000-8000-000000000000/${name}`
    assert.equal(requiredRole("POST", p), "admin")
    assert.equal(needsReconfirm("POST", p), true)
    assert.match(describeAction("POST", p, p, {}, {}), words)
  }
})

test("roll back: the certificate this install requested is removed, but never one another host uses, and never another certificate", async () => {
  const f = new FakePve()
  const mine = publishFake({ certs: ["55", "60"] })
  const a = await failedInstall(f, { publish: mine.publish })
  a.job.ledger = { proxyHost: { instanceId: "npm-1", hostId: "77" }, certificate: { instanceId: "npm-1", id: "55" } }
  await startRollback(a.job.jobId, OWNER, { ...a.d, publish: mine.publish })
  await until(() => a.job.rollback!.status !== "running")
  assert.equal(a.job.rollback!.status, "done")
  assert.deepEqual(mine.calls, ["host-delete 77", "cert-delete 55"], "the host goes first, then only its own certificate (60 stays)")
  assert.match(a.job.rollback!.summary!, /its proxy host, its certificate and CT 102/)

  const g = new FakePve()
  const shared = publishFake({ certs: ["55"], users: [{ hostKind: "proxy", id: "9", certificateId: "55" }] })
  const b = await failedInstall(g, { publish: shared.publish })
  b.job.ledger = { proxyHost: { instanceId: "npm-1", hostId: "77" }, certificate: { instanceId: "npm-1", id: "55" } }
  await startRollback(b.job.jobId, OWNER, { ...b.d, publish: shared.publish })
  await until(() => b.job.rollback!.status !== "running")
  assert.deepEqual(shared.calls, ["host-delete 77"], "a certificate another host uses is kept")
  assert.match(b.job.rollback!.steps.find(s => s.id === "published")!.detail!, /1 other host use it/)
})
