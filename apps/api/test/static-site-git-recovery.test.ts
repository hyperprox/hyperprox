// A site served from GitLab, after trouble: a failed pull that ends when GitLab is back (with nothing new to publish), one
// failure while GitLab restarts shown quietly and three in a row as an error, and the webhook GitLab refuses because
// HyperProx's address is local. The container's own script runs for real against a git server that answers 502.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { spawnSync } from "node:child_process"
import Fastify from "fastify"
import { gitView, hookFailure, LOCAL_HOOK_HINT, LOCAL_HOOK_NOTE } from "../src/lib/static-git"
import { gitlabHttpError } from "../src/lib/gitlab/client"
import { buildSiteRoutes } from "../src/routes/sites"
import { MemoryWizardStore, setWizardStore, wizardStore } from "../src/lib/catalogue-store"
import type { GitSite } from "../src/lib/sites"
import { gitServer, world } from "./fakes/static-site-world"

const notLocal = async () => false, local = async () => true
/** GitLab 19's real answer to a hook on a local address: the word "blocked" is only in its own log. */
const REFUSED = JSON.stringify({ error: "Invalid url given" })
const OLD_WORDS = "The webhook could not be set up (GitLab did not accept the request (HTTP 422). A project with that name may already exist.). Checking every 5 minutes instead."

async function served() {
  const w = world(); const srv = await gitServer(w)
  const id = w.addProject("docs"); w.push(id, { "index.html": "one\n" })
  w.deps.cloneUrl = () => `${srv.url}/docs.git`
  await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  /** What the container's own timer does. */
  const poll = () => spawnSync("bash", [`${w.S}/bin/site-deploy`, "poll"], { encoding: "utf8" })
  const card = async () => gitView((await w.sg.refresh("s1")).git!, notLocal)
  return { w, srv, id, poll, card }
}

test("a failed pull is over once GitLab is back, though there was nothing new to publish", async () => {
  const { w, srv, poll, card } = await served()
  try {
    srv.down(true)
    for (let i = 0; i < 4; i++) assert.match(poll().stdout, /HPX_ERROR .*502/)
    const bad = await card()
    assert.match(bad.lastError!, /returned error: 502/); assert.equal(bad.failCount, 4); assert.equal(bad.waiting, false, "still failing: an error")
    const before = bad.lastGoodAt!
    srv.down(false)
    writeFileSync(`${w.S}/state/last-good`, "1000\n")
    assert.match(poll().stdout, /^HPX_UNCHANGED$/m)
    const good = await card()
    assert.equal(good.lastError, null); assert.equal(good.failCount, undefined); assert.equal(good.waiting, false)
    assert.ok(good.lastGoodAt! >= before, "the last good check is this one")
    assert.equal(w.served(), "one\n")
  } finally { srv.stop() }
})

test("one or two failures while GitLab restarts are quiet; the third in a row is an error; a good check starts the count again", async () => {
  const { srv, poll, card } = await served()
  try {
    srv.down(true); poll()
    assert.deepEqual([(await card()).waiting, (await card()).failCount], [true, 1])
    poll(); assert.equal((await card()).waiting, true)
    poll(); assert.equal((await card()).waiting, false)
    srv.down(false); poll(); srv.down(true); poll()
    assert.equal((await card()).waiting, true)
  } finally { srv.stop() }
})

test("quiet is only for a restarting GitLab and a site that will try again by itself", async () => {
  const g = { mode: "polling", modeReason: "x", failCount: 1, lastError: "fatal: The requested URL returned error: 503" } as unknown as GitSite
  assert.equal((await gitView(g, notLocal)).waiting, true)
  assert.equal((await gitView({ ...g, mode: "webhook" }, notLocal)).waiting, false, "nothing tries again before the next push")
  assert.equal((await gitView({ ...g, lastError: "fatal: Authentication failed" }, notLocal)).waiting, false)
  assert.equal((await gitView({ ...g, lastError: "The build failed, so the old site is still being served" }, notLocal)).waiting, false)
  assert.equal((await gitView({ ...g, failCount: undefined }, notLocal)).waiting, false, "an older script does not count")
})

test("a failed build stays visible: neither a poll nor a re-check that reads the branch hides it", async () => {
  const { w, srv, id, poll, card } = await served()
  try {
    const env = `${w.S}/etc/site-git.env`
    writeFileSync(env, readFileSync(env, "utf8") + "GIT_BUILD=false\n")
    w.push(id, { "index.html": "two\n" })
    poll(); poll()
    assert.match((await card()).lastError!, /The build failed/)
    await w.sg.checkMode("s1")
    spawnSync("bash", [`${w.S}/bin/site-deploy`, "check"])
    assert.match((await card()).lastError!, /The build failed/); assert.equal((await card()).waiting, false)
  } finally { srv.stop() }
})

test("webhook mode: a re-check that reads the branch does not hide a commit the failed pull missed; it does once that commit is served", async () => {
  const { w, srv, id, card } = await served()
  try {
    const check = () => spawnSync("bash", [`${w.S}/bin/site-deploy`, "check"], { encoding: "utf8" }).stdout
    w.push(id, { "index.html": "two\n" })
    srv.down(true); await w.sg.deploy("s1", "webhook", "GitLab webhook"); srv.down(false)
    assert.match(check(), /^HPX_CHECK_OK$/m)
    assert.match((await card()).lastError!, /502/, "the pushed commit is still not live"); assert.equal(w.served(), "one\n")
    await w.sg.deploy("s1", "manual", "a"); srv.down(true); await w.sg.deploy("s1", "manual", "a"); srv.down(false)
    assert.match((await card()).lastError!, /502/); check()
    assert.equal((await card()).lastError, null, "the branch is at the commit being served")
  } finally { srv.stop() }
})

test("a container set up by an older release gets the new script when its card is read, and its old error ends at the next check", async () => {
  const { w, srv, poll, card } = await served()
  try {
    writeFileSync(`${w.S}/state/last-error`, "The pull failed, so the old site is still being served: The requested URL returned error: 502\n")
    rmSync(`${w.S}/state/last-good`); writeFileSync(`${w.S}/bin/site-deploy`, "#!/bin/bash\necho old\n")
    assert.match((await card()).lastError!, /502/, "not hidden before a good check")
    poll()
    assert.equal((await card()).lastError, null); assert.ok((await card()).lastGoodAt)
    assert.deepEqual(readdirSync(`${w.S}/bin`).filter(f => f.startsWith("site-deploy.")), [])
  } finally { srv.stop() }
})

test("while a deploy runs, the card keeps what it knew", async () => {
  const { w, srv, poll } = await served()
  try {
    srv.down(true); poll(); await w.sg.refresh("s1")
    const run = w.deps.run
    w.deps.run = async () => ({ code: 0, output: "HPX_BUSY\n" })
    assert.match((await w.sg.refresh("s1")).git!.lastError!, /502/)
    w.deps.run = run
  } finally { srv.stop() }
})

// ── the webhook ──────────────────────────────────────────────────────────────

const connected = async (o: { publicUrl: string; privateUrl: boolean }) => {
  const w = world({ ...o, hookArrives: false }), post = w.client.post; let asked = 0
  w.client.post = async (path: string, body: any) => { if (path.endsWith("/hooks")) { asked++; throw gitlabHttpError(422, REFUSED) } return post(path, body) }
  const id = w.addProject("docs"); w.push(id, { "index.html": "x" })
  await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  return { w, git: () => w.sites.get("s1")!.git!, asked: () => asked }
}

test("a local public address: said without asking GitLab, in calm words; a re-check asks, and reads GitLab's real 422 right", async () => {
  const c = await connected({ publicUrl: "http://10.20.0.5:3000", privateUrl: true })
  assert.equal(c.asked(), 0)
  assert.deepEqual([c.git().mode, c.git().modeReason, c.git().modeHint], ["polling", LOCAL_HOOK_NOTE, LOCAL_HOOK_HINT])
  assert.equal(c.git().plainHttp, undefined, "no push is sent, so no warning about one")
  c.w.client.get = async (p: string) => /\/projects\/\d+$/.test(p) ? { path_with_namespace: "team/docs" } : { name: "main" }
  await c.w.sg.checkMode("s1", true)
  assert.equal(c.asked(), 1, "an admin may have allowed local addresses since")
  assert.deepEqual([c.git().modeReason, c.git().modeHint], [LOCAL_HOOK_NOTE, LOCAL_HOOK_HINT])
})

test("the same 422 for an address that is not local blames the address, never a project's name", async () => {
  const c = await connected({ publicUrl: "https://hpx.example.test", privateUrl: false })
  assert.equal(c.asked(), 1)
  assert.match(c.git().modeReason, /^GitLab would not use HyperProx's public address for the webhook\./)
  assert.doesNotMatch(c.git().modeReason, /project/); assert.equal(c.git().modeHint, undefined)
  assert.equal(hookFailure(gitlabHttpError(422, REFUSED), true), LOCAL_HOOK_NOTE)
})

test("the old wrong words already stored on a card are put right when it is read", async () => {
  const site: any = { id: "old", recipeId: "static-site", name: "Docs", vmid: 501, node: "node-a", jobId: "j", owner: "o", createdAt: 1,
    git: { repoPath: "team/docs", projectId: 1, sshUrl: "https://git.example.test/team/docs.git", branch: "main", dir: "", webRoot: "/var/www/site", keyId: null, hookId: null, mode: "polling", modeReason: OLD_WORDS, releases: [], plainHttp: { clone: false, webhook: true, httpsUrl: null } } }
  setWizardStore(new MemoryWizardStore())
  await wizardStore().put({ id: "site:old", kind: "site", owner: "o", data: site, expiresAt: null })
  const app = Fastify(); await app.register(buildSiteRoutes({ guestIds: async () => null, guestNames: async () => null, localPublicUrl: local }), { prefix: "/api/sites" })
  try {
    const git = (await app.inject({ url: "/api/sites" })).json().data.sites.find((s: any) => s.id === "old").git
    assert.deepEqual([git.modeReason, git.modeHint, git.plainHttp], [LOCAL_HOOK_NOTE, LOCAL_HOOK_HINT, undefined])
  } finally { await app.close() }
  const elsewhere = await gitView(site.git, notLocal)
  assert.doesNotMatch(elsewhere.modeReason, /project with that name/); assert.match(elsewhere.modeReason, /did not accept the webhook/)
})
