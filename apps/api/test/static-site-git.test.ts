// A static site served from GitLab: the deploy key (made and registered, read-only, private half only in the vault and
// the container), the webhook secret and its constant-time check, push -> deploy, a failed pull keeping the old site,
// rollback, "move this site into GitLab" with identical hashes (and the revert on a mismatch), and the polling
// fallback. site-deploy itself runs for real, against local repositories, in a scratch folder: the script's paths are
// pointed there. Names and addresses are invented.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readlinkSync, existsSync, lstatSync, readdirSync, statSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Fastify from "fastify"
import { StaticGit, generateDeployKey, secretMatches, cleanDir, cleanWebRoot, repoCloneUrl, GitSiteRefusal, type StaticGitDeps } from "../src/lib/static-git"
import type { SiteRecord } from "../src/lib/sites"
import { buildSiteRoutes } from "../src/routes/sites"
import { requiredRole, needsConfirm } from "../src/lib/roles"

const TOKEN = "test-gitlab-token-not-real"
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...a], { cwd, encoding: "utf8" }).trim()

function world(opts: { publicUrl?: string; hookArrives?: boolean } = {}) {
  const S = mkdtempSync(join(tmpdir(), "hpx-sg-"))
  const webRoot = join(S, "www", "site")
  mkdirSync(webRoot, { recursive: true })
  writeFileSync(join(webRoot, "index.html"), "<h1>old</h1>\n"); mkdirSync(join(webRoot, "css")); writeFileSync(join(webRoot, "css", "a.css"), "body{}\n")
  // The build account is a real login on a real container; these tests run the script on this machine, so that line is left out.
  const sandbox = (s: string) => s.replace(/\n  printf 'GIT_BUILD_USER=%q\\n' .*/, "").replaceAll("/etc/systemd/system", S + "/units").replaceAll("/var/lib/site", S + "/state").replaceAll("/etc/hyperprox", S + "/etc")
    .replaceAll("/usr/local/bin", S + "/bin").replaceAll("/var/www/", S + "/www/").replaceAll("systemctl", "true")
  mkdirSync(S + "/bin"); mkdirSync(S + "/units"); mkdirSync(S + "/repos")
  const calls: Array<{ method: string; path: string; body: any }> = []
  const projects = new Map<number, { path: string; bare: string }>()
  const keys = new Map<number, any>(); let nextId = 100
  const addProject = (name: string) => {
    const id = nextId++; const bare = `${S}/repos/${name}.git`
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]); projects.set(id, { path: `team/${name}`, bare }); return id
  }
  const client: any = {
    async get(path: string) {
      calls.push({ method: "GET", path, body: null })
      const m = path.match(/^\/api\/v4\/projects\/(\d+)$/)
      if (m) { const p = projects.get(Number(m[1]))!; return { id: Number(m[1]), path_with_namespace: p.path, ssh_url_to_repo: p.bare } }
      if (path.startsWith("/api/v4/projects?")) return [...projects].map(([id, p]) => ({ id, path_with_namespace: p.path, default_branch: "main" }))
      throw new Error("GitLab returned HTTP 404")
    },
    async post(path: string, body: any) {
      calls.push({ method: "POST", path, body })
      if (path === "/api/v4/projects") { const id = addProject(body.path); return { id, path_with_namespace: projects.get(id)!.path, ssh_url_to_repo: projects.get(id)!.bare } }
      if (path.endsWith("/deploy_tokens")) { const id = nextId++; keys.set(id, body); return { id, username: body.username, token: `tok-${id}-not-real` } }
      if (path.endsWith("/hooks")) return { id: 7 }
      return null
    },
    async del(path: string) { calls.push({ method: "DELETE", path, body: null }); const m = path.match(/deploy_tokens\/(\d+)$/); if (m) keys.delete(Number(m[1])) },
    async put() { return null }, async text() { return "" }, async bytes() { return { contentType: "", body: Buffer.alloc(0) } },
  }
  const sites = new Map<string, SiteRecord>()
  sites.set("s1", { id: "s1", recipeId: "static-site", name: "Docs", vmid: 501, node: "node-a", jobId: "j", owner: "o", createdAt: 1 })
  const vault = new Map<string, any>(); const audits: any[] = []; const spawned: Promise<unknown>[] = []
  let clock = 1_700_000_000_000
  const deps: StaticGitDeps = {
    gitlab: async () => ({ client, url: "https://gitlab.example.test" }),
    cloneUrl: (_base, p) => projects.size ? [...projects.values()].find(x => x.path === p)!.bare : "",
    async run(_s, script) {
      const r = spawnSync("bash", ["-c", sandbox(script)], { encoding: "utf8" })
      return { code: r.status, output: (r.stdout ?? "") + (r.stderr ?? "") }
    },
    vaultGet: async id => vault.get(id) ?? {}, vaultSet: async (id, v) => { vault.set(id, v) }, vaultClear: async id => { vault.delete(id) },
    save: async s => { sites.set(s.id, JSON.parse(JSON.stringify(s))) }, load: async id => { const s = sites.get(id); return s && JSON.parse(JSON.stringify(s)) },
    publicUrl: () => opts.publicUrl, now: () => (clock += 1000), audit: async (a, r, d) => { audits.push({ a, r, d }) },
    hookArrived: async () => opts.hookArrives ?? false, spawn: p => { spawned.push(p) },
  }
  // A source repository people push to, as GitLab's project.
  const work = join(S, "work"); mkdirSync(work)
  const push = (id: number, files: Record<string, string>, links: Record<string, string> = {}) => {
    const w = mkdtempSync(join(S, "w-")); const bare = projects.get(id)!.bare
    try { git(w, "clone", "-q", bare, ".") } catch { git(w, "init", "-q", "-b", "main"); git(w, "remote", "add", "origin", bare) }
    for (const [f, c] of Object.entries(files)) { mkdirSync(join(w, f, ".."), { recursive: true }); writeFileSync(join(w, f), c) }
    for (const [f, t] of Object.entries(links)) symlinkSync(t, join(w, f))
    git(w, "add", "-A"); git(w, "commit", "-q", "-m", "c"); git(w, "push", "-q", "origin", "HEAD:refs/heads/main")
    return git(w, "rev-parse", "HEAD")
  }
  const served = (file = "index.html") => readFileSync(join(webRoot, file), "utf8")
  return { S, webRoot, calls, projects, keys, sites, vault, audits, spawned, deps, addProject, push, served, sg: new StaticGit(deps), client }
}
const release = (w: ReturnType<typeof world>) => readlinkSync(w.webRoot)

test("the deploy key is a real OpenSSH ed25519 key", () => {
  const k = generateDeployKey("hyperprox-site-x")
  const d = mkdtempSync(join(tmpdir(), "hpx-key-")); writeFileSync(join(d, "k"), k.privateKey, { mode: 0o600 })
  const out = spawnSync("ssh-keygen", ["-y", "-f", join(d, "k")], { encoding: "utf8" })
  if (out.error) return // no ssh-keygen here
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stdout.trim().split(" ").slice(0, 2).join(" "), k.publicKey.split(" ").slice(0, 2).join(" "))
  rmSync(d, { recursive: true })
})

test("connect: a read-only token and a hook are registered, the token is in the vault and the container only", async () => {
  const w = world({ publicUrl: "https://hpx.example.test", hookArrives: true })
  const id = w.addProject("docs"); w.push(id, { "public/index.html": "<h1>new</h1>\n" })
  const site = await w.sg.connect("s1", { projectId: id, branch: "main", dir: "public", webRoot: "/var/www/site" }, "admin@example.test")
  const tokReq = w.calls.find(c => c.path.endsWith("/deploy_tokens"))!.body
  assert.deepEqual(tokReq.scopes, ["read_repository"]); assert.ok(!w.calls.some(c => c.path.endsWith("/deploy_keys")))
  const hook = w.calls.find(c => c.path.endsWith(`/projects/${id}/hooks`))!.body
  assert.equal(hook.url, "https://hpx.example.test/api/sites/s1/git/hook"); assert.equal(hook.push_events_branch_filter, "main")
  const v = w.vault.get("s1"); assert.equal(hook.token, v.webhook_secret); assert.match(v.deploy_token, /^tok-\d+-not-real$/)
  assert.equal((statSync(w.S + "/etc/deploy_token").mode & 0o777), 0o600); assert.ok(!existsSync(w.S + "/etc/deploy_key"))
  assert.equal(readFileSync(w.S + "/etc/deploy_token", "utf8").trim(), v.deploy_token)
  assert.ok(!JSON.stringify(site).includes(v.deploy_token) && !JSON.stringify(site).includes(v.webhook_secret))
  assert.ok(!readFileSync(w.S + "/etc/site-git.env", "utf8").includes(v.deploy_token) && !readFileSync(w.S + "/etc/site-git.env", "utf8").includes(TOKEN))
  assert.equal(w.served(), "<h1>new</h1>\n"); assert.ok(lstatSync(w.webRoot).isSymbolicLink())
  assert.equal(site.git!.mode, "webhook"); assert.ok(!existsSync(w.S + "/units/site-deploy-poll.timer"))
  assert.equal(w.audits[0].a, "site.git.connect")
})

test("connect: no reachable webhook means polling every 5 minutes, and the card says why", async () => {
  const noUrl = world(); const id = noUrl.addProject("docs"); noUrl.push(id, { "index.html": "x" })
  const a = await noUrl.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  assert.equal(a.git!.mode, "polling"); assert.match(a.git!.modeReason, /no public address/i); assert.match(a.git!.modeReason, /5 minutes/)
  assert.match(readFileSync(noUrl.S + "/units/site-deploy-poll.timer", "utf8"), /OnUnitActiveSec=5min/)
  // The timer starts a unit of the same name: without the .service, systemd says "unit to trigger not loaded".
  assert.match(readFileSync(noUrl.S + "/units/site-deploy-poll.service", "utf8"), /ExecStart=.*site-deploy poll/)
  const silent = world({ publicUrl: "https://hpx.example.test", hookArrives: false }); const id2 = silent.addProject("docs"); silent.push(id2, { "index.html": "x" })
  const b = await silent.sg.connect("s1", { projectId: id2, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  assert.equal(b.git!.mode, "polling"); assert.match(b.git!.modeReason, /could not deliver/)
})

test("polling: a push the container's timer deploys shows on the card after a refresh, and nothing changed deploys nothing", async () => {
  const w = world(); const id = w.addProject("docs"); const c1 = w.push(id, { "index.html": "one\n" })
  await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  const before = release(w)
  const unchanged = spawnSync("bash", ["-c", `${w.S}/bin/site-deploy poll`], { encoding: "utf8" })
  assert.match(unchanged.stdout, /HPX_UNCHANGED/); assert.equal(release(w), before)
  const c2 = w.push(id, { "index.html": "two\n" })
  const ran = spawnSync("bash", ["-c", `${w.S}/bin/site-deploy poll`], { encoding: "utf8" })
  assert.match(ran.stdout, /HPX_OK /); assert.equal(w.served(), "two\n")
  assert.equal((await w.sg.refresh("s1")).git!.lastCommit, c2); assert.notEqual(c1, c2)
})

test("webhook: the secret is checked, other branches are ignored, a push deploys", async () => {
  const w = world({ publicUrl: "https://hpx.example.test", hookArrives: true })
  const id = w.addProject("docs"); w.push(id, { "index.html": "one\n" })
  await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  const secret = w.vault.get("s1").webhook_secret
  assert.equal(secretMatches(secret, secret), true); assert.equal(secretMatches("nope", secret), false); assert.equal(secretMatches(undefined, secret), false); assert.equal(secretMatches(secret + "x", secret), false)
  const bad = await w.sg.hook("s1", "wrong", "Push Hook", { ref: "refs/heads/main" })
  const unknown = await w.sg.hook("zzz", secret, "Push Hook", { ref: "refs/heads/main" })
  assert.equal(bad.status, 401); assert.deepEqual(unknown, bad)
  assert.equal(w.spawned.length, 0)
  assert.equal((await w.sg.hook("s1", secret, "Push Hook", { ref: "refs/heads/other" })).status, 200); assert.equal(w.spawned.length, 0)
  const sha = w.push(id, { "index.html": "two\n" })
  const ok = await w.sg.hook("s1", secret, "Push Hook", { ref: "refs/heads/main" })
  assert.equal(ok.status, 202); await Promise.all(w.spawned)
  assert.equal(w.served(), "two\n"); assert.equal(w.sites.get("s1")!.git!.lastCommit, sha); assert.ok(w.sites.get("s1")!.git!.lastHookAt)
})

test("webhook route: no session needed, the headers are read, a wrong secret is 401", async () => {
  assert.equal(requiredRole("POST", "/api/sites/s1/git/hook"), null)
  assert.equal(requiredRole("GET", "/api/sites/s1/git/hook"), "admin")
  for (const p of ["connect", "deploy", "rollback", "adopt", "recheck"]) assert.equal(requiredRole("POST", `/api/sites/s1/git/${p}`), "admin")
  for (const p of ["connect", "rollback", "adopt"]) assert.equal(needsConfirm("POST", `/api/sites/s1/git/${p}`), true)
  const w = world({ publicUrl: "https://hpx.example.test", hookArrives: true })
  const id = w.addProject("docs"); w.push(id, { "index.html": "one\n" })
  await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  const app = Fastify(); await app.register(buildSiteRoutes({ staticGit: () => w.sg }), { prefix: "/api/sites" })
  const secret = w.vault.get("s1").webhook_secret
  const no = await app.inject({ method: "POST", url: "/api/sites/s1/git/hook", headers: { "x-gitlab-token": "bad", "x-gitlab-event": "Push Hook" }, payload: { ref: "refs/heads/main" } })
  assert.equal(no.statusCode, 401)
  w.push(id, { "index.html": "two\n" })
  const yes = await app.inject({ method: "POST", url: "/api/sites/s1/git/hook", headers: { "x-gitlab-token": secret, "x-gitlab-event": "Push Hook" }, payload: { ref: "refs/heads/main" } })
  assert.equal(yes.statusCode, 202); await Promise.all(w.spawned); assert.equal(w.served(), "two\n")
  // Everything else on the route is a person's, not a session-less call or a token's.
  assert.equal((await app.inject({ method: "POST", url: "/api/sites/s1/git/deploy" })).statusCode, 403)
  await app.close()
})

test("a failed pull keeps the old site serving and says so plainly", async () => {
  const w = world(); const id = w.addProject("docs"); w.push(id, { "index.html": "one\n" })
  await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  const rel = release(w)
  execFileSync("mv", [w.projects.get(id)!.bare, w.projects.get(id)!.bare + ".gone"])
  const r = await w.sg.deploy("s1", "manual", "a")
  assert.equal(r.ok, false); assert.match(r.error!, /old site is still being served/)
  assert.equal(release(w), rel); assert.equal(w.served(), "one\n")
  assert.match(w.sites.get("s1")!.git!.lastError!, /pull failed/)
  // A folder the branch lacks is the same: refused, old site kept.
  execFileSync("mv", [w.projects.get(id)!.bare + ".gone", w.projects.get(id)!.bare])
  const env = readFileSync(w.S + "/etc/site-git.env", "utf8").replace(/GIT_DIR_SERVED=.*/, "GIT_DIR_SERVED=nope")
  writeFileSync(w.S + "/etc/site-git.env", env)
  const r2 = await w.sg.deploy("s1", "manual", "a"); assert.equal(r2.ok, false); assert.match(r2.error!, /no folder called nope/); assert.equal(w.served(), "one\n")
  // And a good pull afterwards clears the error.
  writeFileSync(w.S + "/etc/site-git.env", env.replace("GIT_DIR_SERVED=nope", "GIT_DIR_SERVED=''"))
  w.push(id, { "index.html": "two\n" })
  assert.equal((await w.sg.deploy("s1", "manual", "a")).ok, true); assert.equal(w.sites.get("s1")!.git!.lastError, null)
})

test("releases: the last three are kept and a roll back switches to the previous one", async () => {
  const w = world(); const id = w.addProject("docs"); w.push(id, { "index.html": "v1\n" })
  await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  await assert.rejects(() => w.sg.rollback("s1", "a").then(r => { if (!r.ok) throw new Error(r.error) }), /no earlier release/)
  for (const n of [2, 3, 4, 5]) { w.push(id, { "index.html": `v${n}\n` }); await new Promise(r => setTimeout(r, 1100)); assert.equal((await w.sg.deploy("s1", "manual", "a")).ok, true) }
  assert.equal(readdirSync(w.S + "/state/releases").length, 3); assert.equal(w.served(), "v5\n")
  const r = await w.sg.rollback("s1", "admin@example.test")
  assert.equal(r.ok, true); assert.equal(w.served(), "v4\n"); assert.equal(w.sites.get("s1")!.git!.lastCommit, r.commit)
  assert.equal((await w.sg.rollback("s1", "a")).ok, true); assert.equal(w.served(), "v3\n")
  assert.equal((await w.sg.rollback("s1", "a")).ok, false)
  assert.ok(w.audits.some(a => a.a === "site.git.rollback" && a.d.by === "admin@example.test"))
})

test("adopt: the folder becomes the first commit, the served files are byte-identical, and the temporary write token is gone", async () => {
  const w = world({ publicUrl: "https://hpx.example.test", hookArrives: true })
  const hashBefore = execFileSync("bash", ["-c", `cd ${w.webRoot} && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1`], { encoding: "utf8" }).trim()
  const r = await w.sg.adopt("s1", { name: "Docs Site", webRoot: "/var/www/site" }, "admin@example.test")
  assert.equal(r.hash, hashBefore)
  const created = w.calls.find(c => c.path === "/api/v4/projects" && c.method === "POST")!.body
  assert.equal(created.visibility, "private"); assert.equal(created.name, "Docs Site")
  const scopes = w.calls.filter(c => c.path.endsWith("/deploy_tokens")).map(c => c.body.scopes.join(","))
  assert.deepEqual(scopes, ["read_repository,write_repository", "read_repository"]); assert.equal(w.keys.size, 1, "only the read-only token stays")
  assert.deepEqual([...w.keys.values()][0].scopes, ["read_repository"])
  assert.ok(lstatSync(w.webRoot).isSymbolicLink()); assert.equal(w.served(), "<h1>old</h1>\n"); assert.equal(w.served("css/a.css"), "body{}\n")
  assert.ok(existsSync(w.webRoot + ".pre-git/index.html"), "the old folder is kept beside it")
  assert.equal(r.site.git!.dir, ""); assert.equal(r.site.git!.mode, "webhook")
  assert.ok(w.audits.some(a => a.a === "site.git.adopt" && a.d.ok === true))
})

test("adopt: a mismatch puts the old folder back and leaves nothing of git mode behind", async () => {
  const w = world({ publicUrl: "https://hpx.example.test", hookArrives: true })
  // Someone pushes another commit between the first push and the first deploy: the served tree then differs, and the hash must catch it.
  const run = w.deps.run
  w.deps.run = async (s, script) => {
    const r = await run(s, script)
    if (script.includes("HPX_PUSHED")) w.push([...w.projects.keys()].at(-1)!, { "index.html": "<h1>changed meanwhile</h1>\n" })
    return r
  }
  await assert.rejects(() => new StaticGit(w.deps).adopt("s1", { name: "Docs Site", webRoot: "/var/www/site" }, "a"), (e: any) => e.code === "hash_mismatch")
  assert.ok(!lstatSync(w.webRoot).isSymbolicLink()); assert.equal(w.served(), "<h1>old</h1>\n"); assert.ok(!existsSync(w.webRoot + ".pre-git"))
  assert.equal(w.sites.get("s1")!.git, undefined); assert.equal(w.vault.has("s1"), false); assert.equal(w.keys.size, 0)
  assert.ok(w.calls.some(c => c.method === "DELETE" && c.path.includes("/hooks/")))
  assert.ok(w.audits.some(a => a.a === "site.git.adopt" && a.d.reverted === true))
})

test("adopt: a failed first push deletes the project this call just made, so a retry with the same name works", async () => {
  const w = world({ publicUrl: "https://hpx.example.test", hookArrives: true })
  const existing = w.addProject("other")   // a project that was already there is never touched
  const run = w.deps.run
  w.deps.run = async (s, script) => script.includes("HPX_PUSHED") ? { code: 1, output: "fatal: could not push" } : run(s, script)
  await assert.rejects(() => new StaticGit(w.deps).adopt("s1", { name: "Docs Site", webRoot: "/var/www/site" }, "a"), (e: any) => e.code === "push_failed")
  const created = [...w.projects.keys()].filter(id => id !== existing).at(-1)!
  const deleted = w.calls.filter(c => c.method === "DELETE" && /^\/api\/v4\/projects\/\d+$/.test(c.path)).map(c => c.path)
  assert.deepEqual(deleted, [`/api/v4/projects/${created}`])
})

test("inputs: branch, folder and web root are checked", () => {
  assert.equal(cleanDir("/public/"), "public"); assert.equal(cleanDir("/"), ""); assert.equal(cleanDir(""), "")
  for (const bad of ["../x", "a/../b", "a b", ".git", "a;b"]) assert.throws(() => cleanDir(bad), bad)
})

test("symlinks: a folder that links out of the repository, and a file link to the deploy token, publish nothing", async () => {
  const w = world(); const id = w.addProject("docs"); w.push(id, { "index.html": "one\n" })
  await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  const rel = release(w)
  w.push(id, { "index.html": "two\n" }, { public: "/etc", key: w.S + "/etc/deploy_token", up: "../../../../etc/passwd" })
  // The whole repository, with a link to the deploy key beside the page: the link is dropped, the page is served.
  assert.equal((await w.sg.deploy("s1", "manual", "a")).ok, true)
  assert.equal(w.served(), "two\n"); assert.ok(!existsSync(join(w.webRoot, "key")) && !existsSync(join(w.webRoot, "up")) && !existsSync(join(w.webRoot, "public")))
  const everything = execFileSync("bash", ["-c", `find -L ${w.S}/state/releases -type f | xargs grep -l "tok-" || true`], { encoding: "utf8" })
  assert.equal(everything.trim(), "", "the deploy token is in no release")
  // Serving the linked folder is refused and the old release stays.
  const cur = release(w)
  writeFileSync(w.S + "/etc/site-git.env", readFileSync(w.S + "/etc/site-git.env", "utf8").replace(/GIT_DIR_SERVED=.*/, "GIT_DIR_SERVED=public"))
  const r = await w.sg.deploy("s1", "manual", "a")
  assert.equal(r.ok, false); assert.match(r.error!, /outside the repository/); assert.equal(release(w), cur); assert.notEqual(rel, "")
})

test("web root: only a folder under /var/www/, and the container script refuses anything else", async () => {
  for (const ok of ["/var/www/site", "/var/www/a.b/c"]) assert.equal(cleanWebRoot(ok), ok)
  for (const bad of ["/var/www", "/var/www/", "/var/www/..", "/var/www/a/../../etc", "/var/www//x", "/var/wwwx/site", "/etc", "/var/www/a b", "/var/www/site/"]) assert.throws(() => cleanWebRoot(bad), bad)
  const w = world(); const id = w.addProject("docs"); w.push(id, { "index.html": "one\n" })
  await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  const outside = w.S + "/outside"; mkdirSync(outside); writeFileSync(outside + "/keep", "x")
  writeFileSync(w.S + "/etc/site-git.env", readFileSync(w.S + "/etc/site-git.env", "utf8").replace(/WEB_ROOT=.*/, `WEB_ROOT=${outside}`))
  for (const cmd of ["deploy", "revert"]) {
    const r = spawnSync("bash", ["-c", `${w.S}/bin/site-deploy ${cmd}`], { encoding: "utf8" })
    assert.match(r.stdout, /HPX_ERROR .*not under/); assert.equal(r.status, 1)
  }
  assert.ok(existsSync(outside + "/keep") && !existsSync(outside + ".pre-git"))
})

test("webhook: a locked vault answers 401 like a wrong secret, never 503", async () => {
  const w = world({ publicUrl: "https://hpx.example.test", hookArrives: true })
  const id = w.addProject("docs"); w.push(id, { "index.html": "one\n" })
  await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  const secret = w.vault.get("s1").webhook_secret
  const wrong = await w.sg.hook("s1", "wrong", "Push Hook", { ref: "refs/heads/main" })
  const locked = new StaticGit({ ...w.deps, vaultGet: async () => { throw Object.assign(new Error("locked"), { name: "VaultLockedError" }) } })
  const r = await locked.hook("s1", secret, "Push Hook", { ref: "refs/heads/main" })
  assert.deepEqual(r, wrong); assert.equal(r.status, 401)
  const app = Fastify(); await app.register(buildSiteRoutes({ staticGit: () => { throw Object.assign(new Error("locked"), { name: "VaultLockedError" }) } }), { prefix: "/api/sites" })
  assert.equal((await app.inject({ method: "POST", url: "/api/sites/s1/git/hook", headers: { "x-gitlab-token": secret }, payload: {} })).statusCode, 401)
  await app.close()
})

test("connect: if the vault write fails after the token is registered, the token is removed from GitLab again", async () => {
  const w = world(); const id = w.addProject("docs"); w.push(id, { "index.html": "one\n" })
  const sg = new StaticGit({ ...w.deps, vaultSet: async () => { throw new Error("vault write failed") } })
  await assert.rejects(() => sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a"), /vault write failed/)
  assert.equal(w.keys.size, 0); assert.ok(w.calls.some(c => c.method === "DELETE" && c.path.includes("/deploy_tokens/")))
  assert.equal(w.sites.get("s1")!.git, undefined)
})

test("the clone address is the plug-in's saved GitLab address, never the project's own ssh address", async () => {
  assert.equal(repoCloneUrl("http://gl.example.test", "team/docs"), "http://gl.example.test/team/docs.git")
  assert.equal(repoCloneUrl("https://gl.example.test/", "team/docs"), "https://gl.example.test/team/docs.git")
  assert.equal(repoCloneUrl("https://gl.example.test:8443/sub/", "a/b/c"), "https://gl.example.test:8443/sub/a/b/c.git")
  assert.equal(repoCloneUrl("gl.example.test", "t/d"), "https://gl.example.test/t/d.git", "a saved address without a scheme still works")
  assert.throws(() => repoCloneUrl("https://gl.example.test", "t/../x"), GitSiteRefusal)
  assert.throws(() => repoCloneUrl("https://gl.example.test", "t/d'; rm"), GitSiteRefusal)
  // Through connect, with no override: the address the container is given starts with the saved one, and carries no credentials.
  const w = world(); const id = w.addProject("docs"); w.push(id, { "index.html": "one\n" })
  const seen: string[] = []
  const sg = new StaticGit({ ...w.deps, cloneUrl: undefined, run: async (s, script) => { seen.push(script); return { code: 1, output: "" } } })
  await assert.rejects(() => sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a"))
  assert.match(seen[0], /GIT_URL=%q\\n' 'https:\/\/gitlab\.example\.test\/team\/docs\.git'/)
  assert.ok(!/ssh_url|git@/.test(seen[0]) && !/https:\/\/[^/\s]*@/.test(seen[0]))
})

test("connect: a pull that GitLab refuses shows git's own words and the address used, and leaves no token behind", async () => {
  const w = world(); const id = w.addProject("docs"); w.push(id, { "index.html": "one\n" })
  const sg = new StaticGit({ ...w.deps, cloneUrl: () => w.S + "/repos/missing.git" })
  await assert.rejects(() => sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a"),
    (e: any) => e.code === "first_pull_failed" && /pull failed/.test(e.message) && /Could not read from remote repository/.test(e.message) && e.message.includes("missing.git"))
  assert.equal(w.keys.size, 0, "the token is removed again"); assert.equal(w.vault.has("s1"), false)
})

test("repair: recheck on a site connected by an older release installs the missing service unit; a dead timer is an error", async () => {
  const w = world(); const id = w.addProject("docs"); w.push(id, { "index.html": "x" })
  await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  // Today's broken state: the old script, a timer, no service.
  rmSync(w.S + "/units/site-deploy-poll.service"); writeFileSync(w.S + "/bin/site-deploy", "#!/bin/sh\nexit 0\n")
  await w.sg.checkMode("s1")
  assert.match(readFileSync(w.S + "/units/site-deploy-poll.service", "utf8"), /ExecStart=.*site-deploy poll/)
  assert.match(readFileSync(w.S + "/bin/site-deploy", "utf8"), /timer on\|off/)
  // A container that cannot run the timer is reported, not footnoted.
  const run = w.deps.run; w.deps.run = async (s, script) => /timer (on|off)/.test(script) ? { code: 1, output: "HPX_ERROR The poll timer is not active, so pushes will not publish." } : run(s, script)
  await assert.rejects(w.sg.checkMode("s1"), (e: any) => e instanceof GitSiteRefusal && e.code === "timer_failed" && /not active/.test(e.message))
  assert.match(w.sites.get("s1")!.git!.modeReason, /timer could not be changed/)
})

// ── A site with a build step (the Docs site): the container builds the checkout and serves the output ───────────────

test("build: the checkout is built in the container and the output is served; the record has the time, commit and pages", async () => {
  const w = world(); w.sites.set("s1", { ...w.sites.get("s1")!, recipeId: "starlight-docs" })
  // The container's build tool, standing in for docs-build: copies the page into dist, or fails when told to.
  writeFileSync(join(w.S, "bin", "docs-build"), `#!/bin/bash\n[ -f BROKEN ] && { echo "page two has a bad header"; exit 1; }\nmkdir -p dist && sed 's/^/built: /' index.html > dist/index.html && cp index.html dist/second.html\n`, { mode: 0o755 })
  const id = w.addProject("docs"); w.push(id, { "index.html": "hello\n", "package.json": "{}\n" })
  await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  assert.equal(w.served(), "built: hello\n")
  const ok = JSON.parse(readFileSync(w.S + "/state/build-ok.json", "utf8"))
  assert.deepEqual([ok.status, ok.pages, ok.error], ["ok", 2, ""]); assert.match(ok.commit, /^[0-9a-f]{40}$/); assert.ok(ok.seconds >= 0)
  assert.equal(/GIT_BUILD=\S*docs-build/.test(readFileSync(w.S + "/etc/site-git.env", "utf8")), true)
  assert.ok(!existsSync(join(w.webRoot, "package.json")), "the source is not published, only the build")
})

test("build: a failed build keeps the old site serving, records why, and the next good push replaces it", async () => {
  const w = world(); w.sites.set("s1", { ...w.sites.get("s1")!, recipeId: "starlight-docs" })
  writeFileSync(join(w.S, "bin", "docs-build"), `#!/bin/bash\ngrep -q bad index.html && { echo "page two has a bad header"; exit 1; }\nmkdir -p dist && sed 's/^/built: /' index.html > dist/index.html\n`, { mode: 0o755 })
  const id = w.addProject("docs"); w.push(id, { "index.html": "v1\n", "package.json": "{}\n" })
  await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  const before = readlinkSync(w.webRoot)
  w.push(id, { "index.html": "bad v2\n" })
  const bad = await w.sg.deploy("s1", "manual", "a")
  assert.equal(bad.ok, false); assert.match(bad.error!, /The build failed, so the old site is still being served: page two has a bad header/)
  assert.equal(w.served(), "built: v1\n"); assert.equal(readlinkSync(w.webRoot), before)
  assert.match(w.sites.get("s1")!.git!.lastError!, /bad header/)
  const last = JSON.parse(readFileSync(w.S + "/state/build.json", "utf8")), good = JSON.parse(readFileSync(w.S + "/state/build-ok.json", "utf8"))
  assert.equal(last.status, "failed"); assert.match(last.error, /bad header/); assert.equal(good.status, "ok", "the last good build is kept beside the failure")
  w.push(id, { "index.html": "v3\n" });
  const fixed = await w.sg.deploy("s1", "manual", "a")
  assert.equal(fixed.ok, true, fixed.error); assert.ok(existsSync(w.S + "/state/build.json"))
})

test("build: a build with no output folder, or one pointing out of the checkout, publishes nothing", async () => {
  const w = world(); w.sites.set("s1", { ...w.sites.get("s1")!, recipeId: "starlight-docs" })
  writeFileSync(join(w.S, "bin", "docs-build"), `#!/bin/bash\n[ -f OUT ] && ln -s /etc dist\nexit 0\n`, { mode: 0o755 })
  const id = w.addProject("docs"); w.push(id, { "index.html": "v1\n", "OUT": "1\n" })
  const r = await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a").catch((e: any) => e)
  assert.match(String(r?.message ?? ""), /made no dist folder inside the repository, so the old site is still being served/)
  assert.equal(JSON.parse(readFileSync(w.S + "/state/build.json", "utf8")).status, "failed")
  assert.equal(readFileSync(join(w.webRoot, "index.html"), "utf8"), "<h1>old</h1>\n", "the folder that was served is untouched")
})

test("webhook refused with 422 for a local address: a neutral every-5-minutes note, the how-to folded away, never 'a project may exist'", async () => {
  const { gitlabHttpError } = await import("../src/lib/gitlab/client")
  const w = world({ publicUrl: "https://hpx.example.test", hookArrives: false })
  const post = w.client.post
  w.client.post = async (path: string, body: any) => {
    if (path.endsWith("/hooks")) throw gitlabHttpError(422, JSON.stringify({ message: { url: ["is blocked: Requests to the local network are not allowed"] } }))
    return post(path, body)
  }
  const id = w.addProject("docs"); w.push(id, { "index.html": "x" })
  const s = await w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a")
  assert.equal(s.git!.mode, "polling")
  // Polling is the expected state here: a calm note, and the admin setting only as a folded hint.
  assert.equal(s.git!.modeReason, "Checks GitLab for changes every 5 minutes.")
  assert.match(s.git!.modeHint!, /blocks webhooks to local addresses/); assert.match(s.git!.modeHint!, /Admin > Settings > Network > Outbound requests/)
  assert.doesNotMatch(s.git!.modeReason + s.git!.modeHint, /project with that name/)
  // Any other 422 shows GitLab's own reason.
  const { hookFailure } = await import("../src/lib/static-git")
  assert.equal(hookFailure(gitlabHttpError(422, JSON.stringify({ message: { push_events_branch_filter: ["is invalid"] } }))), "GitLab would not add the webhook: push_events_branch_filter is invalid.")
  assert.match(hookFailure(gitlabHttpError(503, "<html>")), /restarting or unavailable/)
})

test("GitLab answering 502/503 (restarting): the project search and Connect say so, not 'details are in the log'", async () => {
  const { gitlabHttpError } = await import("../src/lib/gitlab/client")
  const { GITLAB_UNAVAILABLE } = await import("../src/lib/static-git")
  for (const status of [502, 503]) {
    const w = world()
    const id = w.addProject("docs")
    w.client.get = async () => { throw gitlabHttpError(status, "<html>502 Whoops, GitLab is taking too much time to respond.</html>") }
    await assert.rejects(() => w.sg.projects(""), (e: any) => e instanceof GitSiteRefusal && e.status === 503 && e.message === GITLAB_UNAVAILABLE)
    await assert.rejects(() => w.sg.connect("s1", { projectId: id, branch: "main", dir: "", webRoot: "/var/www/site" }, "a"), (e: any) => e instanceof GitSiteRefusal && e.message === GITLAB_UNAVAILABLE)
    assert.equal(GITLAB_UNAVAILABLE, "GitLab is restarting or unavailable. Try again in a minute.")
  }
})

test("the GitLab client keeps GitLab's reason for a refusal, flattened to one line, and keeps the HTTP status in the message", async () => {
  const { makeClient, gitlabReason } = await import("../src/lib/gitlab/client")
  const c = makeClient("https://gitlab.example.test", TOKEN, (async () => ({ ok: false, status: 422, text: async () => JSON.stringify({ message: { url: ["is blocked: Requests to the local network are not allowed"] } }), buffer: async () => Buffer.alloc(0) })) as any)
  await assert.rejects(() => c.post("/api/v4/projects/1/hooks", {}), (e: any) => e.message === "GitLab returned HTTP 422" && e.status === 422 && e.reason === "url is blocked: Requests to the local network are not allowed")
  assert.equal(gitlabReason(JSON.stringify({ error: "Invalid url given" })), "Invalid url given")
  assert.equal(gitlabReason(JSON.stringify({ message: { base: ["Name has already been taken"] } })), "Name has already been taken")
  assert.equal(gitlabReason("<html>not json</html>"), "")
})
