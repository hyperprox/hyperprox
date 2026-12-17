// Docs plug-in: the gate (roles, confirmation, API tokens refused), the card and page numbers, the service that reads each
// site's container and rebuilds it or takes its screenshots again (the short-lived write token, audit before action, a failed
// build or capture changing nothing), and the routes. A made-up container and GitLab stand in; names are invented.
import { test } from "node:test"
import assert from "node:assert/strict"
import Fastify from "fastify"
import { requiredRole, needsConfirm } from "../src/lib/roles"
import { tokenForbidden } from "../src/lib/api-tokens"
import { describeAction } from "../src/lib/confirm-text"
import { PLUGINS, findPlugin } from "../src/plugins"
import { tileOf, detailOf, docsPlugin } from "../src/plugins/docs"
import { DocsService, DocsRefusal, type DocsDeps } from "../src/lib/starlight/service"
import { buildDocsRoutes } from "../src/routes/docs"
import { parseStatus } from "../src/lib/starlight/docs"
import type { SiteRecord } from "../src/lib/sites"

const P = "/api/plugins/docs"
const NOW = Date.parse("2026-12-16T12:00:00Z")

const STATUS = (o: any = {}) => `HPX_DOCS ${JSON.stringify({
  v: 1, mode: "git", branch: "main", commit: "a41c9e2",
  build: { last: { status: "ok", at: 1_800_000_000, seconds: 9, commit: "a41c9e2", pages: 3, error: "" }, ok: { status: "ok", at: 1_800_000_000, seconds: 9, commit: "a41c9e2", pages: 3, error: "" } },
  site: { pages: 3, builtAt: 1_800_000_000_000 }, search: { builtAt: 1_800_000_000_000, pages: 3, version: "1.6.0" },
  links: { checked: 20, brokenCount: 1, broken: [{ page: "/guides/a/", href: "/gone/" }] }, release: { version: "2.0.0", date: "2026-12-01" },
  shots: { total: 2, fresh: 1, pages: [{ slug: "guides-a", path: "guides/a.md", title: "A", stale: true, shots: [{ id: "x", state: "stale", takenAt: "2026-10-01T00:00:00Z" }, { id: "y", state: "fresh", takenAt: "2026-12-02T00:00:00Z" }] }], problems: [] }, ...o,
})}\n`

const site = (o: Partial<SiteRecord> = {}): SiteRecord => ({
  id: "d1", recipeId: "starlight-docs", name: "Atlas handbook", vmid: 151, node: "node-a", url: "https://docs.example.com", jobId: "j", owner: "o", createdAt: 2,
  git: { repoPath: "team/handbook", projectId: 31, sshUrl: "https://git.example.com/team/handbook.git", branch: "main", dir: "", webRoot: "/var/www/site", keyId: 5, hookId: 6, mode: "webhook", modeReason: "", releases: [] },
  ...o,
})
const plain = site({ id: "d2", name: "Field notes", git: undefined })
const other: SiteRecord = { id: "w1", recipeId: "wordpress", name: "Blog", vmid: 152, node: "node-a", jobId: "j", owner: "o", createdAt: 1 }

function world(over: { sites?: SiteRecord[]; run?: (s: SiteRecord, script: string) => { code: number | null; output: string } | Error; deploy?: () => { ok: boolean; error?: string }; keyFails?: boolean } = {}) {
  const log: string[] = [], scripts: string[] = [], audits: Array<{ a: string; d: any }> = [], keys = new Map<number, any>(), deploys: string[] = []
  let nextKey = 900
  const client: any = {
    async post(path: string, body: any) { log.push(`POST ${path}`); if (over.keyFails) throw new Error("GitLab returned HTTP 403"); const id = nextKey++; keys.set(id, body); return { id, token: "glpat-example", username: String(body?.username ?? "u") } },
    async del(path: string) { log.push(`DELETE ${path}`); keys.delete(Number(path.split("/").pop())) },
    async get() { return null }, async put() { return null }, async text() { return "" }, async bytes() { return { contentType: "", body: Buffer.alloc(0) } },
  }
  const deps: DocsDeps = {
    sites: async () => over.sites ?? [site(), plain, other],
    async run(s, script) {
      scripts.push(script)
      const r = over.run ? over.run(s, script) : { code: 0, output: /docs-status/.test(script) ? STATUS() : "" }
      if (r instanceof Error) throw r
      return r
    },
    staticGit: async () => ({ deploy: async (id: string, why: string, who: string) => { deploys.push(`${id}|${why}|${who}`); return over.deploy ? over.deploy() : { ok: true } } }) as any,
    gitlab: async () => ({ client, url: "https://git.example.com/" }),
    audit: async (a, r, d) => { audits.push({ a, d: { r, ...d } }) },
    now: () => NOW,
  }
  return { svc: new DocsService(deps), log, scripts, audits, keys, deploys, deps }
}

// ── the gate ────────────────────────────────────────────────────────────────

test("gate: reads are operator, rebuild and screenshots are admin, every change is confirmed and refused to API tokens", () => {
  assert.equal(requiredRole("GET", `${P}/overview`), "operator"); assert.equal(requiredRole("GET", `${P}/data`), "viewer")
  assert.equal(requiredRole("POST", `${P}/open`), "operator")
  for (const r of ["rebuild", "shots"]) { assert.equal(requiredRole("POST", `${P}/${r}`), "admin", r); assert.equal(needsConfirm("POST", `${P}/${r}`), true, r) }
  assert.equal(needsConfirm("POST", `${P}/open`), true)
  for (const r of ["overview", "detail", "open", "rebuild", "shots"]) assert.equal(tokenForbidden(r === "overview" || r === "detail" ? "GET" : "POST", `${P}/${r}`), true, r)
  assert.equal(tokenForbidden("GET", `${P}/data`), false)
  assert.match(describeAction("POST", `${P}/rebuild`, `${P}/rebuild`, {}, {}), /^Rebuild this docs site now\?.*earlier site|^Rebuild this docs site now\?.*keeps being served/)
  assert.match(describeAction("POST", `${P}/shots`, `${P}/shots`, {}, {}), /every page that lists some.*short-lived write token/)
  assert.match(describeAction("POST", `${P}/shots`, `${P}/shots`, {}, { page: "guides-a" }), /of the page guides-a/)
  assert.doesNotMatch(describeAction("POST", `${P}/shots`, `${P}/shots`, {}, { page: "x; rm -rf /" }), /rm -rf/)
  assert.match(describeAction("POST", `${P}/open`, `${P}/open`, {}, { target: "gitlab" }), /GitLab project/)
})

// ── the card and the page's numbers ─────────────────────────────────────────

test("plug-in: no address or login of its own, listed once, the card sums every site", async () => {
  assert.equal(PLUGINS.filter(p => p.manifest.id === "docs").length, 1); assert.equal(findPlugin("docs"), docsPlugin)
  assert.deepEqual([docsPlugin.manifest.coreTransport, docsPlugin.manifest.settings, docsPlugin.manifest.auth], [true, [], { kind: "none" }])
  const w = world({ run: (s) => ({ code: 0, output: s.id === "d1" ? STATUS() : STATUS({ links: { checked: 4, brokenCount: 0, broken: [] }, shots: { total: 0, fresh: 0, pages: [], problems: [] } }) }) })
  const o = await w.svc.overview()
  assert.deepEqual(o.sites.map(s => s.id), ["d1", "d2"], "only Docs sites, the WordPress site is left alone")
  const t = tileOf(o)
  assert.equal(t.tone, "warn"); assert.match(t.headline, /2 docs sites, a few things to fix/)
  assert.deepEqual(t.rows!.map(r => [r.label, r.value]), [["Pages", "6"], ["Failed builds", "0"], ["Broken links", "1"], ["Old screenshots", "1 page"]])
  assert.equal(detailOf(o).stats![2].value, "1"); assert.match(detailOf(o).readings![0], /Atlas handbook: 3 pages/)
})

test("overview: an unreachable container is said, not hidden; a bad answer is not a status; reads are kept for a few seconds", async () => {
  const w = world({ run: s => s.id === "d1" ? new Error("no node login stored for node-a") : { code: 0, output: "nothing useful" } })
  const o = await w.svc.overview()
  assert.equal(o.sites[0].reachable, false); assert.match(o.sites[0].error!, /no node login/)
  assert.match(o.sites[1].error!, /not with a status: nothing useful/); assert.equal(tileOf(o).tone, "bad")
  const n = w.scripts.length; await w.svc.overview(); assert.equal(w.scripts.length, n, "the second read comes from the short-lived copy")
  await w.svc.overview(true); assert.ok(w.scripts.length > n, "a refresh asks again")
  const missing = world({ run: () => ({ code: 127, output: "bash: /usr/local/bin/docs-status: No such file or directory" }) })
  assert.match((await missing.svc.overview()).sites[0].error!, /docs tools are missing/)
  const huge = world({ run: () => ({ code: -2, output: "" }) }); assert.match((await huge.svc.overview()).sites[0].error!, /far more than a status/)
})

// ── rebuild ─────────────────────────────────────────────────────────────────

test("rebuild: audited first; a GitLab site goes through the deploy engine, a local one builds in place, and a failure says the old site stays", async () => {
  const g = world({ run: () => ({ code: 0, output: STATUS() }) })
  const r = await g.svc.rebuild("d1", "admin@example.com")
  assert.deepEqual(g.deploys, ["d1|manual|admin@example.com"]); assert.match(r.message, /Atlas handbook was built again: 3 pages/)
  assert.deepEqual([g.audits[0].a, g.audits[0].d.via], ["docs.rebuild", "gitlab"])
  const bad = world({ deploy: () => ({ ok: false, error: "The build failed, so the old site is still being served: bad header" }) })
  await assert.rejects(() => bad.svc.rebuild("d1", "a@example.com"), (e: any) => e instanceof DocsRefusal && e.code === "build_failed" && /still being served/.test(e.message))
  assert.equal(bad.audits.length, 1, "audited even when it failed")
  const local = world({ run: (_s, script) => /docs-build local/.test(script) ? { code: 0, output: "HPX_OK 3 9\n" } : { code: 0, output: STATUS({ mode: "local" }) } })
  await local.svc.rebuild("d2", "a@example.com")
  assert.ok(local.scripts.some(s => /docs-build local/.test(s))); assert.equal(local.deploys.length, 0)
  const busy = world({ run: () => ({ code: 0, output: "HPX_BUSY\n" }) })
  await assert.rejects(() => busy.svc.rebuild("d2", "a@example.com"), /already running/)
  const err = world({ run: () => ({ code: 1, output: "HPX_ERROR The build failed, so the old site is still being served: x\n" }) })
  await assert.rejects(() => err.svc.rebuild("d2", "a@example.com"), /x$/)
  await assert.rejects(() => g.svc.rebuild("w1", "a@example.com"), /not one of your docs sites/)
  await assert.rejects(() => g.svc.rebuild("nope", "a@example.com"), (e: any) => e.status === 404)
})

// ── screenshots ─────────────────────────────────────────────────────────────

const CAPTURED = "HPX_SHOT ok guides-a-x\nHPX_SHOT ok guides-a-y\nHPX_SHOT fail guides-b-z the page did not load\nHPX_CAPTURED 2\n"

test("screenshots, GitLab site: capture, a write token made and removed around one push, the commit audited, then a deploy", async () => {
  const w = world({ run: (_s, script) => /docs-shots capture/.test(script) ? { code: 0, output: CAPTURED } : /git push/.test(script) ? { code: 0, output: "HPX_PUSHED abc1234\n" } : { code: 0, output: STATUS() } })
  const r = await w.svc.retake("d1", undefined, "admin@example.com")
  assert.equal(r.ok, 2); assert.deepEqual(r.failed, [{ key: "guides-b-z", why: "the page did not load" }])
  assert.match(r.message, /2 screenshots taken again and committed.*1 could not be taken \(guides-b-z\)/)
  assert.deepEqual(w.log, ["POST /api/v4/projects/31/deploy_tokens", "DELETE /api/v4/projects/31/deploy_tokens/900"])
  assert.equal(w.keys.size, 0, "no token is left")
  assert.deepEqual([w.audits[0].a, w.audits[0].d.page, w.audits[1].a], ["docs.shots.retake", "all", "docs.shots.commit"])
  assert.deepEqual(w.deploys, ["d1|manual|admin@example.com"])
  const push = w.scripts.find(s => /git push/.test(s))!
  assert.match(push, /git clone -q --depth 1 -b 'main' 'https:\/\/git\.example\.com\/team\/handbook\.git'/); assert.match(push, /docs-shots merge "\$W\/repo"/)
  assert.match(push, /GIT_ASKPASS=/); assert.ok(!/ssh -i|deploy_key/.test(push)); assert.match(push, /push -q origin HEAD:refs\/heads\/main/)
  assert.match(w.scripts.find(s => /docs-shots capture/.test(s))!, /docs-shots capture ''$/)
})

test("screenshots, GitLab site: a refused or failed push still removes the key, and nothing is published", async () => {
  const pushFail = world({ run: (_s, script) => /docs-shots capture/.test(script) ? { code: 0, output: CAPTURED } : /git push/.test(script) ? { code: 1, output: "remote: you are not allowed to push" } : { code: 0, output: STATUS() } })
  await assert.rejects(() => pushFail.svc.retake("d1", "guides-a", "a@example.com"), (e: any) => e.code === "push_failed" && /write token was removed/.test(e.message))
  assert.equal(pushFail.keys.size, 0); assert.deepEqual(pushFail.deploys, []); assert.match(pushFail.scripts.find(s => /docs-shots capture/.test(s))!, /capture 'guides-a'$/)
  const thrown = world({ run: (_s, script) => /docs-shots capture/.test(script) ? { code: 0, output: CAPTURED } : /git push/.test(script) ? new Error("the container stopped") : { code: 0, output: STATUS() } })
  await assert.rejects(() => thrown.svc.retake("d1", undefined, "a@example.com"), /container stopped/)
  assert.equal(thrown.keys.size, 0, "removed even when the push threw")
  const refused = world({ keyFails: true, run: (_s, script) => /docs-shots capture/.test(script) ? { code: 0, output: CAPTURED } : { code: 0, output: STATUS() } })
  await assert.rejects(() => refused.svc.retake("d1", undefined, "a@example.com"), (e: any) => e.code === "gitlab_refused" && /not saved/.test(e.message))
  const same = world({ run: (_s, script) => /docs-shots capture/.test(script) ? { code: 0, output: CAPTURED } : /git push/.test(script) ? { code: 0, output: "HPX_NOCHANGE\n" } : { code: 0, output: STATUS() } })
  await same.svc.retake("d1", undefined, "a@example.com"); assert.equal(same.keys.size, 0)
})

test("screenshots: no picture taken changes nothing, no key is made, and the reason is the container's", async () => {
  const w = world({ run: () => ({ code: 1, output: "HPX_ERROR No page lists any screenshots.\n" }) })
  await assert.rejects(() => w.svc.retake("d1", undefined, "a@example.com"), (e: any) => e.code === "capture_failed" && /No page lists any screenshots\. Nothing was changed/.test(e.message))
  assert.deepEqual(w.log, [], "no GitLab key was made"); assert.equal(w.audits.length, 1)
  const allFail = world({ run: () => ({ code: 0, output: "HPX_SHOT fail a-x the page did not load\n" }) })
  await assert.rejects(() => allFail.svc.retake("d1", undefined, "a@example.com"), /the page did not load\. Nothing was changed/)
  for (const bad of ["../x", "A", "a b", "x".repeat(101), 5, {}]) await assert.rejects(() => w.svc.retake("d1", bad, "a@example.com"), (e: any) => e.code === "bad_page", String(bad))
})

test("screenshots, a site not in GitLab: the pictures are folded into the project and the site is built; a failed build keeps the old one", async () => {
  const w = world({ run: (_s, script) => /docs-shots capture/.test(script) ? { code: 0, output: CAPTURED } : /docs-shots merge/.test(script) ? { code: 0, output: "HPX_OK 3 8\n" } : { code: 0, output: STATUS({ mode: "local" }) } })
  const r = await w.svc.retake("d2", undefined, "a@example.com")
  assert.match(r.message, /and the site rebuilt/); assert.deepEqual(w.log, [], "no GitLab involved")
  assert.ok(w.scripts.some(s => /docs-shots merge '\/opt\/docs\/site'\n\/usr\/local\/bin\/docs-build local/.test(s)))
  const bad = world({ run: (_s, script) => /docs-shots capture/.test(script) ? { code: 0, output: CAPTURED } : /docs-shots merge/.test(script) ? { code: 1, output: "HPX_ERROR The build failed, so the old site is still being served: boom\n" } : { code: 0, output: STATUS() } })
  await assert.rejects(() => bad.svc.retake("d2", undefined, "a@example.com"), /earlier site is still being served/)
})

// ── open ────────────────────────────────────────────────────────────────────

test("open: the site's own address or its GitLab project, audited; nothing else", async () => {
  const w = world()
  assert.deepEqual(await w.svc.open("d1", "site", "a@example.com"), { url: "https://docs.example.com" })
  assert.deepEqual(await w.svc.open("d1", "gitlab", "a@example.com"), { url: "https://git.example.com/team/handbook" })
  assert.deepEqual(w.audits.map(a => [a.a, a.d.target]), [["docs.open", "site"], ["docs.open", "gitlab"]])
  await assert.rejects(() => w.svc.open("d2", "gitlab", "a@example.com"), (e: any) => e.code === "not_git")
  await assert.rejects(() => w.svc.open("d1", "elsewhere", "a@example.com"), (e: any) => e.code === "bad_target")
  await assert.rejects(() => world({ sites: [site({ url: "javascript:alert(1)" })] }).svc.open("d1", "site", "a@example.com"), (e: any) => e.code === "no_address")
})

// ── the routes ──────────────────────────────────────────────────────────────

async function app(role: "viewer" | "operator" | "admin", svc: DocsService, token = false) {
  const f = Fastify()
  f.addHook("preHandler", async (req: any) => { req.session = { role, email: `${role}@example.com` }; if (token) req.apiToken = { id: "t" } })
  await f.register(buildDocsRoutes({ service: () => svc }), { prefix: P })
  return f
}

test("routes: a viewer is refused, an operator reads and opens but cannot change, an admin acts, a token is refused, bad input is a 400", async () => {
  const w = world({ run: (_s, script) => /docs-shots capture/.test(script) ? { code: 0, output: CAPTURED } : /git push/.test(script) ? { code: 0, output: "HPX_PUSHED a\n" } : { code: 0, output: STATUS() } })
  const v = await app("viewer", w.svc); assert.equal((await v.inject({ method: "GET", url: `${P}/overview` })).statusCode, 403)
  const op = await app("operator", w.svc)
  const ov = await op.inject({ method: "GET", url: `${P}/overview` }); assert.equal(ov.statusCode, 200); assert.equal(ov.json().data.sites.length, 2)
  assert.equal((await op.inject({ method: "POST", url: `${P}/open`, payload: { site: "d1", target: "site" } })).json().data.url, "https://docs.example.com")
  assert.equal((await op.inject({ method: "POST", url: `${P}/rebuild`, payload: { site: "d1" } })).statusCode, 403)
  assert.equal((await op.inject({ method: "POST", url: `${P}/shots`, payload: { site: "d1" } })).statusCode, 403)
  const ad = await app("admin", w.svc)
  const rb = await ad.inject({ method: "POST", url: `${P}/rebuild`, payload: { site: "d1" } }); assert.equal(rb.statusCode, 200); assert.match(rb.json().data.message, /built again/)
  const sh = await ad.inject({ method: "POST", url: `${P}/shots`, payload: { site: "d1", page: "guides-a" } }); assert.equal(sh.statusCode, 200); assert.equal(sh.json().data.ok, 2)
  assert.equal((await ad.inject({ method: "POST", url: `${P}/rebuild`, payload: { site: "../etc" } })).statusCode, 400)
  assert.equal((await ad.inject({ method: "POST", url: `${P}/rebuild`, payload: {} })).statusCode, 400)
  const missing = await ad.inject({ method: "POST", url: `${P}/rebuild`, payload: { site: "w1" } }); assert.equal(missing.statusCode, 404)
  assert.equal((await ad.inject({ method: "POST", url: `${P}/shots`, payload: { site: "d1", page: "BAD PAGE" } })).statusCode, 400)
  const tk = await app("admin", w.svc, true)
  for (const [m, u] of [["GET", "overview"], ["POST", "rebuild"], ["POST", "shots"], ["POST", "open"]] as const) assert.equal((await tk.inject({ method: m, url: `${P}/${u}`, payload: { site: "d1" } })).statusCode, 403, u)
})

test("status line: what the container prints is what HyperProx reads (the page-list rules are the same in both)", () => {
  const s = parseStatus(STATUS())!
  assert.equal(s.shots.pages[0].stale, true); assert.equal(s.release!.version, "2.0.0")
})
