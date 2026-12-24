// A git-served static site, the polish pass: the plain-http warning (and the switch to https when GitLab answers there),
// revoking the deploy token and webhook on disconnect (refused, still linked, with a Retry when GitLab will not), and
// re-check refusing with the real reason: repo unreachable, key refused, branch missing, webhook missing, not an admin.
// GitLab and the site's container are mocked; names and addresses are invented.
import { test } from "node:test"
import assert from "node:assert/strict"
import Fastify from "fastify"
import { StaticGit, GitSiteRefusal, checkFailure, plainHttpOf, type StaticGitDeps } from "../src/lib/static-git"
import type { SiteRecord } from "../src/lib/sites"
import { buildSiteRoutes } from "../src/routes/sites"
import { requiredRole, needsConfirm } from "../src/lib/roles"

type Fault = Error & { status?: number; reason?: string }
const http = (code: number, reason?: string): Fault => Object.assign(new Error(`GitLab returned HTTP ${code}`), { status: code, ...(reason ? { reason } : {}) })

function world(o: { gitlabUrl?: string; publicUrl?: string; httpsAnswers?: boolean } = {}) {
  const at = { url: o.gitlabUrl ?? "https://git.example.test" }
  const calls: Array<{ method: string; path: string; body?: any }> = []
  /** A fault per "METHOD path" (exact), thrown once per call while set. */
  const faults = new Map<string, Fault>()
  const hooks = new Set<number>([7]); const tokens = new Set<number>()
  let nextId = 300
  const client: any = {
    async get(path: string) {
      calls.push({ method: "GET", path }); const f = faults.get(`GET ${path}`); if (f) throw f
      if (/^\/api\/v4\/projects\/42$/.test(path)) return { id: 42, path_with_namespace: "team/garden-site" }
      if (/repository\/branches\//.test(path)) return { name: "main" }
      const h = path.match(/\/hooks\/(\d+)$/); if (h) { if (!hooks.has(Number(h[1]))) throw http(404); return { id: Number(h[1]) } }
      throw http(404)
    },
    async post(path: string, body: any) {
      calls.push({ method: "POST", path, body }); const f = faults.get(`POST ${path}`); if (f) throw f
      if (path.endsWith("/deploy_tokens")) { const id = nextId++; tokens.add(id); return { id, username: body.username, token: `tok-${id}-not-real` } }
      if (path.endsWith("/hooks")) { const id = nextId++; hooks.add(id); return { id } }
      return null
    },
    async del(path: string) {
      calls.push({ method: "DELETE", path }); const f = faults.get(`DELETE ${path}`); if (f) throw f
      const t = path.match(/deploy_tokens\/(\d+)$/); if (t) { if (!tokens.delete(Number(t[1]))) throw http(404) }
      const h = path.match(/hooks\/(\d+)$/); if (h) { if (!hooks.delete(Number(h[1]))) throw http(404) }
    },
    async put() { return null },
  }
  const sites = new Map<string, SiteRecord>()
  sites.set("s1", { id: "s1", recipeId: "static-site", name: "Garden", vmid: 9001, node: "node-a", ip: "10.20.0.31", jobId: "j", owner: "o", createdAt: 1 })
  const vault = new Map<string, any>(); const audits: Array<{ action: string; details: any }> = []; const scripts: string[] = []
  /** What `site-deploy check` prints; deploys print a good release. */
  const box = { check: "HPX_CHECK_OK", unreachable: false, connected: true, hookArrives: true }
  const deps: StaticGitDeps = {
    gitlab: async () => box.connected ? { client, url: at.url } : null,
    run: async (_s, script) => {
      scripts.push(script)
      if (box.unreachable) throw new Error("connect ECONNREFUSED 10.20.0.31:22")
      if (script.includes("site-deploy check")) return { code: 0, output: box.check }
      if (/site-deploy (deploy|poll)/.test(script)) return { code: 0, output: "HPX_OK 1a2b3c4d5e6f 20261201000000-1a2b3c4 1764547200\nHPX_REL 20261201000000-1a2b3c4 1a2b3c4d5e6f" }
      return { code: 0, output: "HPX_TIMER on" }
    },
    vaultGet: async id => vault.get(id) ?? {},
    vaultSet: async (id, v) => { vault.set(id, { ...v }) },
    vaultClear: async id => { vault.delete(id) },
    save: async s => { sites.set(s.id, structuredClone(s)) },
    load: async id => structuredClone(sites.get(id)),
    publicUrl: () => o.publicUrl ?? "https://hpx.example.test",
    now: () => 1_765_000_000_000,
    audit: async (action, _r, details) => { audits.push({ action, details }) },
    hookArrived: async () => box.hookArrives,
    isPrivate: async () => false,
    spawn: () => {},
    httpsAnswers: async () => o.httpsAnswers ?? false,
  }
  const sg = new StaticGit(deps)
  const connect = () => sg.connect("s1", { projectId: 42, branch: "main", dir: "", webRoot: "/var/www/site" }, "admin@example.test")
  return { sg, deps, calls, faults, hooks, tokens, sites, vault, audits, scripts, box, connect, at }
}

const refusal = async (p: Promise<unknown>): Promise<GitSiteRefusal> => {
  try { await p } catch (e) { assert.ok(e instanceof GitSiteRefusal, `expected a refusal, got ${e}`); return e }
  assert.fail("expected a refusal")
}

// ── #171: plain http ─────────────────────────────────────────────────────────

test("plain http: which secret travels unencrypted", () => {
  assert.deepEqual(plainHttpOf("http://git.example.test/team/a.git", "https://hpx.example.test"), { clone: true, webhook: false })
  assert.deepEqual(plainHttpOf("https://git.example.test/team/a.git", "http://10.20.0.5:3000"), { clone: false, webhook: true })
  assert.deepEqual(plainHttpOf("https://git.example.test/team/a.git", undefined), { clone: false, webhook: false })
})

test("connect over http: the site carries the warning, and https is offered only when GitLab answers there", async () => {
  const w = world({ gitlabUrl: "http://git.example.test", httpsAnswers: true })
  const s = await w.connect()
  assert.deepEqual(s.git!.plainHttp, { clone: true, webhook: false, httpsUrl: "https://git.example.test" })
  assert.equal(w.audits.find(a => a.action === "site.git.connect")!.details.plainHttp, true)
  const v = world({ gitlabUrl: "http://git.example.test", httpsAnswers: false })
  assert.deepEqual((await v.connect()).git!.plainHttp, { clone: true, webhook: false, httpsUrl: null })
  const u = world({ publicUrl: "http://10.20.0.5:3000" })
  assert.deepEqual((await u.connect()).git!.plainHttp, { clone: false, webhook: true, httpsUrl: null })
  const t = world()
  assert.equal((await t.connect()).git!.plainHttp, undefined, "all https: no warning")
})

test("use https: the token is tested on the https address first; success clears the warning and is audited", async () => {
  const w = world({ gitlabUrl: "http://git.example.test", httpsAnswers: true })
  await w.connect()
  const s = await w.sg.useHttps("s1", "admin@example.test")
  assert.equal(s.git!.sshUrl, "https://git.example.test/team/garden-site.git")
  assert.equal(s.git!.plainHttp, undefined)
  assert.match(w.scripts.at(-1)!, /site-deploy url 'https:\/\/git\.example\.test\/team\/garden-site\.git'\n\/usr\/local\/bin\/site-deploy check/)
  assert.deepEqual(w.audits.at(-1), { action: "site.git.https", details: { by: "admin@example.test", ok: true, to: "https://git.example.test" } })
})

test("use https: a token refused on https puts the http address back and says why", async () => {
  const w = world({ gitlabUrl: "http://git.example.test", httpsAnswers: true })
  await w.connect()
  w.box.check = "HPX_CHECK_FAIL remote: HTTP Basic: Access denied fatal: Authentication failed"
  const e = await refusal(w.sg.useHttps("s1", "a"))
  assert.equal(e.code, "key_refused"); assert.match(e.message, /stays on http\.$/)
  assert.match(w.scripts.at(-1)!, /site-deploy url 'http:\/\/git\.example\.test\/team\/garden-site\.git'$/)
  assert.equal(w.sites.get("s1")!.git!.sshUrl, "http://git.example.test/team/garden-site.git")
  assert.equal(w.audits.at(-1)!.details.ok, false)
})

test("use https: refused when GitLab does not answer there", async () => {
  const w = world({ gitlabUrl: "http://git.example.test", httpsAnswers: false })
  await w.connect()
  const e = await refusal(w.sg.useHttps("s1", "a"))
  assert.equal(e.code, "no_https"); assert.match(e.message, /does not answer on https:\/\/git\.example\.test/)
})

// ── #171: revoke on disconnect ───────────────────────────────────────────────

test("disconnect: the deploy token and webhook are revoked in GitLab, the vault cleared, the link forgotten, both audited", async () => {
  const w = world(); await w.connect()
  const g = w.sites.get("s1")!.git!
  assert.ok(g.tokenId && g.hookId)
  const s = await w.sg.disconnect("s1", "admin@example.test")
  assert.equal(s.git, undefined)
  assert.ok(w.calls.some(c => c.method === "DELETE" && c.path === `/api/v4/projects/42/deploy_tokens/${g.tokenId}`))
  assert.ok(w.calls.some(c => c.method === "DELETE" && c.path === `/api/v4/projects/42/hooks/${g.hookId}`))
  assert.equal(w.tokens.size, 0); assert.equal(w.vault.has("s1"), false)
  assert.ok(w.scripts.some(x => x.includes("site-deploy revert")))
  const rv = w.audits.find(a => a.action === "site.git.revoke")!
  assert.equal(rv.details.ok, true); assert.equal(rv.details.why, "unlink")
  assert.equal(w.audits.find(a => a.action === "site.git.unlink")!.details.ok, true)
})

test("disconnect: a webhook already removed in GitLab counts as gone", async () => {
  const w = world(); await w.connect()
  w.hooks.clear()
  const s = await w.sg.disconnect("s1", "a")
  assert.equal(s.git, undefined)
  assert.match(w.audits.find(a => a.action === "site.git.revoke")!.details.removed.join(" "), /webhook \(already gone\)/)
})

test("disconnect: GitLab refusing the revoke is said plainly, the site stays linked, and Retry finishes only what is left", async () => {
  const w = world(); await w.connect()
  const g = w.sites.get("s1")!.git!
  w.faults.set(`DELETE /api/v4/projects/42/deploy_tokens/${g.tokenId}`, http(503))
  const e = await refusal(w.sg.disconnect("s1", "admin@example.test"))
  assert.equal(e.code, "revoke_failed")
  assert.match(e.message, /could not remove the deploy token from team\/garden-site in GitLab\. GitLab is restarting or unavailable/)
  assert.match(e.message, /still linked.*Retry/)
  const kept = w.sites.get("s1")!.git!
  assert.equal(kept.tokenId, g.tokenId, "the token is still known, so it can be retried")
  assert.equal(kept.hookId, null, "the webhook went, and is not tried again")
  assert.match(kept.revokeFailed!, /deploy token/)
  assert.equal(w.vault.has("s1"), true, "the secrets stay while GitLab can still use them")
  assert.equal(w.scripts.some(x => x.includes("site-deploy revert")), false, "nothing changed in the container")
  assert.deepEqual(w.audits.filter(a => a.action.startsWith("site.git.")).slice(-2).map(a => [a.action, a.details.ok]), [["site.git.revoke", false], ["site.git.unlink", false]])
  // Retry
  w.faults.clear()
  const deletes = w.calls.filter(c => c.method === "DELETE").length
  const s = await w.sg.disconnect("s1", "admin@example.test")
  assert.equal(s.git, undefined)
  assert.deepEqual(w.calls.filter(c => c.method === "DELETE").slice(deletes).map(c => c.path), [`/api/v4/projects/42/deploy_tokens/${g.tokenId}`])
})

test("disconnect: with GitLab not connected nothing is revoked, and it says so", async () => {
  const w = world(); await w.connect()
  w.box.connected = false
  const e = await refusal(w.sg.disconnect("s1", "a"))
  assert.equal(e.code, "revoke_failed"); assert.match(e.message, /not connected in the GitLab plug-in's settings/)
  assert.ok(w.sites.get("s1")!.git)
})

test("delete: revoke for a deleted site clears its GitLab secrets once nothing can use them", async () => {
  const w = world(); await w.connect()
  const r = await w.sg.revoke(w.sites.get("s1")!, "a", "delete")
  assert.equal(r.ok, true); assert.match(r.words, /^Removed the deploy token and the webhook from team\/garden-site in GitLab\.$/)
  assert.equal(w.vault.has("s1"), false)
})

// ── #173: re-check says the real reason ──────────────────────────────────────

test("re-check: every link is fine", async () => {
  const w = world(); await w.connect()
  const s = await w.sg.checkMode("s1", true)
  assert.equal(s.git!.mode, "webhook")
  assert.ok(w.calls.some(c => c.path === "/api/v4/projects/42/repository/branches/main"))
  assert.ok(w.scripts.some(x => x.includes("/usr/local/bin/site-deploy check")))
})

test("re-check: GitLab unreachable", async () => {
  const w = world(); await w.connect()
  w.faults.set("GET /api/v4/projects/42", Object.assign(new Error("fetch failed"), {}))
  const e = await refusal(w.sg.checkMode("s1", true))
  assert.equal(e.code, "repo_unreachable"); assert.match(e.message, /^GitLab at git\.example\.test could not be reached/)
})

test("re-check: the project is gone", async () => {
  const w = world(); await w.connect()
  w.faults.set("GET /api/v4/projects/42", http(404))
  const e = await refusal(w.sg.checkMode("s1", true))
  assert.equal(e.code, "repo_unreachable"); assert.match(e.message, /no project team\/garden-site any more/)
})

test("re-check: the branch is missing", async () => {
  const w = world(); await w.connect()
  w.faults.set("GET /api/v4/projects/42/repository/branches/main", http(404))
  const e = await refusal(w.sg.checkMode("s1", true))
  assert.equal(e.code, "branch_missing"); assert.match(e.message, /^The branch main is not in team\/garden-site any more/)
})

test("re-check: the site's deploy token is refused", async () => {
  const w = world(); await w.connect()
  w.box.check = "HPX_CHECK_FAIL remote: HTTP Basic: Access denied fatal: Authentication failed for 'https://git.example.test/team/garden-site.git/'"
  const e = await refusal(w.sg.checkMode("s1", true))
  assert.equal(e.code, "key_refused"); assert.match(e.message, /^GitLab refused the site's deploy token for team\/garden-site/)
})

test("re-check: the container cannot reach GitLab", async () => {
  const w = world(); await w.connect()
  w.box.check = "HPX_CHECK_FAIL fatal: unable to access 'https://git.example.test/team/garden-site.git/': Could not resolve host: git.example.test"
  const e = await refusal(w.sg.checkMode("s1", true))
  assert.equal(e.code, "repo_unreachable"); assert.match(e.message, /^The site's container could not reach the repository at git\.example\.test/)
})

test("re-check: the container itself cannot be reached", async () => {
  const w = world(); await w.connect()
  w.box.unreachable = true
  const e = await refusal(w.sg.checkMode("s1", true))
  assert.equal(e.code, "container_unreachable"); assert.match(e.message, /ECONNREFUSED/)
})

test("re-check: a webhook removed in GitLab is added again; when that fails, it says the webhook is missing", async () => {
  const w = world(); await w.connect()
  const old = w.sites.get("s1")!.git!.hookId!
  w.hooks.delete(old)
  const s = await w.sg.checkMode("s1", true)
  assert.ok(s.git!.hookId && s.git!.hookId !== old)
  assert.ok(w.audits.some(a => a.action === "site.git.hook.readded"))
  w.hooks.clear()
  w.faults.set("POST /api/v4/projects/42/hooks", http(403))
  const e = await refusal(w.sg.checkMode("s1", true))
  assert.equal(e.code, "webhook_missing")
  assert.match(e.message, /^The webhook HyperProx added to team\/garden-site was removed in GitLab, and adding it again failed: The saved GitLab token cannot add webhooks/)
})

test("checkFailure reads site-deploy check's output", () => {
  const g = { branch: "main", repoPath: "team/a", sshUrl: "https://git.example.test/team/a.git" }
  assert.equal(checkFailure("HPX_CHECK_OK", g), null)
  assert.equal(checkFailure("HPX_CHECK_NOBRANCH", g)!.code, "branch_missing")
  assert.equal(checkFailure("HPX_CHECK_FAIL fatal: repository 'https://git.example.test/team/a.git/' not found", g)!.code, "repo_unreachable")
  assert.equal(checkFailure("HPX_CHECK_FAIL git@git.example.test: Permission denied (publickey).", g)!.code, "key_refused")
})

test("routes: re-check, disconnect and https refuse a token and a non-admin by what they are, not as a delete", async () => {
  for (const p of ["unlink", "https"]) { assert.equal(requiredRole("POST", `/api/sites/s1/git/${p}`), "admin"); assert.equal(needsConfirm("POST", `/api/sites/s1/git/${p}`), true) }
  const w = world(); await w.connect()
  const app = Fastify()
  let as: any = {}
  app.addHook("onRequest", async q => { Object.assign(q, as) })
  await app.register(buildSiteRoutes({ staticGit: () => w.sg, whoami: () => "admin@example.test" }), { prefix: "/api/sites" })
  as = { apiToken: { id: "t1" } }
  let r = await app.inject({ method: "POST", url: "/api/sites/s1/git/recheck" })
  assert.equal(r.statusCode, 403); assert.equal(r.json().error, "An API token cannot re-check a site's GitLab link. An admin has to do it, signed in.")
  as = { apiToken: undefined, session: { role: "operator", email: "op@example.test" } }
  r = await app.inject({ method: "POST", url: "/api/sites/s1/git/recheck" })
  assert.equal(r.statusCode, 403); assert.equal(r.json().error, "Only an admin can re-check a site's GitLab link. You are signed in as an operator.")
  as = { session: undefined }
  r = await app.inject({ method: "POST", url: "/api/sites/s1/git/unlink" })
  assert.equal(r.statusCode, 403); assert.equal(r.json().error, "Sign in as an admin to disconnect a site from GitLab.")
  as = { session: { role: "admin", email: "admin@example.test" } }
  w.faults.set("GET /api/v4/projects/42/repository/branches/main", http(404))
  r = await app.inject({ method: "POST", url: "/api/sites/s1/git/recheck" })
  assert.equal(r.statusCode, 409); assert.equal(r.json().code, "branch_missing")
  w.faults.clear()
  r = await app.inject({ method: "POST", url: "/api/sites/s1/git/unlink" })
  assert.equal(r.statusCode, 200); assert.equal(r.json().data.git, null)
  await app.close()
})

test("revoke: refused, nothing deleted, when the GitLab plug-in now points at another server than the site was linked to", async () => {
  const w = world(); await w.connect()
  w.at.url = "https://other-git.example.test"
  const deletes = w.calls.filter(c => c.method === "DELETE").length
  const e = await refusal(w.sg.disconnect("s1", "admin@example.test"))
  assert.equal(e.code, "revoke_failed")
  assert.match(e.message, /^HyperProx did not revoke anything: this site was linked to GitLab at git\.example\.test, but the GitLab plug-in now points at other-git\.example\.test\./)
  assert.equal(w.calls.filter(c => c.method === "DELETE").length, deletes, "no delete reached the other server")
  assert.ok(w.sites.get("s1")!.git!.tokenId, "still linked, so Retry can finish it")
  const a = w.audits.find(x => x.action === "site.git.revoke")!
  assert.deepEqual([a.details.ok, a.details.error, a.details.linked, a.details.now], [false, "host_mismatch", "git.example.test", "other-git.example.test"])
  // Back on the right server (http and https are the same host): Retry works.
  w.at.url = "http://git.example.test/"
  assert.equal((await w.sg.disconnect("s1", "a")).git, undefined)
})
