// Catalogue install jobs: owned like wizard jobs (ownerOf), read only by their owner, with unguessable ids.
import { test } from "node:test"
import assert from "node:assert/strict"
import Fastify from "fastify"
import { buildCatalogueRoutes } from "../src/routes/catalogue"
import { getInstallJob } from "../src/lib/catalogue-installer"
import { ProxmoxClient } from "../src/lib/proxmox-client"
import { requestContext } from "../src/lib/auth"
import { FakePve, deps, INPUT } from "./fakes/catalogue-pve"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

async function install(a: ReturnType<typeof Fastify>) {
  const pv = await a.inject({ method: "POST", url: "/wizard/preview", payload: INPUT() })
  assert.equal(pv.statusCode, 200, pv.body)
  return a.inject({ method: "POST", url: "/wizard/apply", payload: { previewId: pv.json().data.previewId } })
}

test("a catalogue job is read only by the user who started it, and its id is a UUID", async () => {
  let user = "a@example.com"
  const a = Fastify()
  a.register(buildCatalogueRoutes({ whoami: () => user, wizard: deps(new FakePve()) }))
  const res = await install(a)
  assert.equal(res.statusCode, 200, res.body)
  const { jobId } = res.json().data
  assert.match(jobId, UUID)
  assert.equal(getInstallJob(jobId)!.owner, "a@example.com")
  assert.equal((await a.inject({ method: "GET", url: `/jobs/${jobId}` })).statusCode, 200)
  user = "b@example.com"
  assert.equal((await a.inject({ method: "GET", url: `/jobs/${jobId}` })).statusCode, 404, "another user's job reads as no job")
  user = ""
  assert.equal((await a.inject({ method: "GET", url: `/jobs/${jobId}` })).statusCode, 404)
})

test("with nobody to own it, a preview and an apply are refused before anything starts", async () => {
  const f = new FakePve()
  const a = Fastify()
  a.register(buildCatalogueRoutes({ whoami: () => "", wizard: deps(f) }))
  assert.equal((await a.inject({ method: "POST", url: "/wizard/preview", payload: INPUT() })).statusCode, 401)
  assert.equal((await a.inject({ method: "POST", url: "/wizard/apply", payload: { previewId: "x" } })).statusCode, 401)
  assert.equal(f.creates.length, 0)
})

test("by default the owner is ownerOf the request: an API token by its id, not its name", async () => {
  const a = Fastify()
  // As the gate does: the rest of the request runs inside the caller's context.
  a.addHook("onRequest", (_req, _res, done) => requestContext.run({ sid: "token:abc", email: "token:deploy-bot", role: "admin" } as any, done))
  a.register(buildCatalogueRoutes({ wizard: deps(new FakePve()) }))
  const res = await install(a)
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(getInstallJob(res.json().data.jobId)!.owner, "token:abc")
})

test("running installs: the caller sees only their own running jobs; nobody sees none", async () => {
  let user = "a@example.com"
  const a = Fastify()
  a.register(buildCatalogueRoutes({ whoami: () => user, wizard: deps(new FakePve()) }))
  const res = await install(a)
  const { jobId } = res.json().data
  getInstallJob(jobId)!.status = "running"
  const mine = (await a.inject({ method: "GET", url: "/wizard/running" })).json().data.jobs
  assert.ok(mine.some((j: any) => j.jobId === jobId), "own running job listed")
  assert.ok(Array.isArray(mine[0].steps) && !("owner" in mine[0]) && !("log" in mine[0]), "steps only, no owner or log")
  user = "b@example.com"
  assert.ok(!(await a.inject({ method: "GET", url: "/wizard/running" })).json().data.jobs.some((j: any) => j.jobId === jobId), "another user's job is not listed")
  user = ""
  assert.deepEqual((await a.inject({ method: "GET", url: "/wizard/running" })).json().data.jobs, [])
  getInstallJob(jobId)!.status = "completed"
  user = "a@example.com"
  assert.ok(!(await a.inject({ method: "GET", url: "/wizard/running" })).json().data.jobs.some((j: any) => j.jobId === jobId), "a finished job drops out")
})

test("running installs: the gate class is the wizard's (a signed-in read, no confirmation)", async () => {
  const { requiredRole, needsConfirm, needsReconfirm } = await import("../src/lib/roles")
  const role = requiredRole("GET", "/api/catalogue/wizard/running")
  assert.equal(role, requiredRole("GET", "/api/catalogue/wizard/jobs"))
  assert.equal(needsConfirm("GET", "/api/catalogue/wizard/running"), false)
  assert.equal(needsReconfirm("GET", "/api/catalogue/wizard/running"), false)
})

test("while a job runs its poll carries no full log (the running step's tail is enough); once it ends, the log is sent", async () => {
  const job: any = { jobId: "0b4d7c1e-1111-4a2b-9c3d-000000000009", owner: "a@example.com", recipeId: "gitea", status: "running", log: "line\n".repeat(4000),
    steps: [{ id: "install", label: "Install Gitea", status: "running", progress: { kind: "working", stage: "line", tail: ["line"] } }] }
  const a = Fastify()
  a.register(buildCatalogueRoutes({ whoami: () => "a@example.com", job: () => job }))
  const running = (await a.inject({ method: "GET", url: `/jobs/${job.jobId}` })).json().data
  assert.equal(running.log, "")
  assert.deepEqual(running.steps[0].progress.tail, ["line"])
  assert.equal(job.log.length, 20000, "the job itself keeps its log")
  job.status = "failed"
  assert.equal((await a.inject({ method: "GET", url: `/jobs/${job.jobId}` })).json().data.log.length, 20000)
})

function withRole(role: string) {
  return (req: any, _res: any, done: () => void) => { req.session = { role, email: `${role}@example.com`, sid: "s" }; done() }
}

test("an unexpected wizard failure never sends its own text; a bad vmid rule still says why (R-004)", async () => {
  const a = Fastify()
  a.register(buildCatalogueRoutes({ whoami: () => "a@example.com", wizard: deps(new FakePve(), { readRule: async () => { throw new Error("ssh root@10.9.8.7: /var/lib/secret unreadable") }, saveRule: async () => { throw new Error("pg 10.9.8.7:5432 refused") } }) }))
  const r = await a.inject({ method: "GET", url: "/wizard/settings" })
  assert.equal(r.statusCode, 500)
  assert.ok(!/10\.9\.8\.7|secret/.test(r.body), r.body)
  const bad = await a.inject({ method: "PUT", url: "/wizard/settings", payload: { vmidRule: { kind: "nonsense" } } })
  assert.equal(bad.statusCode, 400)
  assert.match(bad.json().error, /next-free/)
  const lost = await a.inject({ method: "PUT", url: "/wizard/settings", payload: { vmidRule: { kind: "next-free" } } })
  assert.equal(lost.statusCode, 500)
  assert.ok(!/10\.9\.8\.7/.test(lost.body), lost.body)
})

test("GET / gives a viewer the recipes but no node addresses, logins or configured addresses; an admin gets all (R-006)", async (t) => {
  t.mock.method(ProxmoxClient.prototype, "getNodes", async () => [{ node: "node-a", status: "online" }] as any)
  t.mock.method(ProxmoxClient.prototype, "fetchNode", async () => [{ type: "node", name: "node-a", ip: "10.9.8.7" }] as any)
  const mk = (role: string) => {
    const a = Fastify()
    a.addHook("onRequest", withRole(role))
    a.register(buildCatalogueRoutes({ whoami: () => "a@example.com", wizard: deps(new FakePve()) }))
    return a
  }
  const v = (await mk("viewer").inject({ method: "GET", url: "/" })).json().data
  assert.ok(v.recipes.length > 0)
  assert.deepEqual(v.nodes, [])
  assert.ok(!JSON.stringify(v).includes("10.9.8.7"))
  assert.ok(v.recipes.every((r: any) => r.installedAt === null || r.installedAt === "configured"))
  assert.equal(typeof v.canInstall, "boolean")
  const ad = (await mk("admin").inject({ method: "GET", url: "/" })).json().data
  assert.ok(ad.nodes.length > 0 && ad.nodes.every((n: any) => "address" in n && "hasLogin" in n))
  assert.equal(ad.canInstall, v.canInstall)
})
