// The Docs site (Starlight) recipe: its checks and pinned versions, the starter project, the shot-list rules (and that the
// copy the container runs matches the one HyperProx runs), the setup steps with a made-up container, the build hook in the
// static-site engine, and the install through the wizard: steps, GitLab step, failure and cancel. All names are invented.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, mkdtempSync, rmSync, existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"
import { CATALOGUE, findRecipe, checkOptions, wizardRecipes } from "../src/lib/catalogue"
import { STARLIGHT_SCRIPT, STARLIGHT_OPTIONS, checkStarlightOptions, DOCS_NGINX } from "../src/lib/starlight/recipe"
import { NODE_VERSION, ASTRO_VERSION, STARLIGHT_VERSION, PAGEFIND_VERSION, NODE_SHA256, FONTSOURCE_VERSIONS } from "../src/lib/starlight/versions"
import { scaffoldFiles, constantScaffoldFiles, DOCS_ROOT, placeholderPng, FIRST_GUIDE, THEME_CSS, ASTRO_CONFIG } from "../src/lib/starlight/scaffold"
import {
  shotProblems, frontMatter, pageSlug, pageShots, shotKey, shotFile, shotPath, shotPolicy, shotHostProblem, isPrivateAddress, hostOf, readRelease, shotState, parseStatus, viewOf, MAX_SHOTS,
} from "../src/lib/starlight/docs"
import { DOCS_LIB_FACTORY, DOCS_STATUS_MJS, DOCS_SHOTS_MJS, DOCS_SHOTS_SH, DOCS_BUILD_SH, toolsInstallScript } from "../src/lib/starlight/tools"
import {
  STARLIGHT_SETUP_STEPS, runStarlightSetup, parsePackages, packageProblem, parseServe, serveProblem, PACKAGES_SCRIPT, SERVE_SCRIPT,
} from "../src/lib/starlight/setup"
import { STATIC_KINDS, installScript as gitInstallScript, siteDeployInstall, BUILD_KINDS, SOURCE_DIRS } from "../src/lib/static-git"
import { DETECT } from "../src/lib/catalogue-detect"
import { INFO_SOURCE } from "../src/lib/catalogue-info"
import { previewInstall, applyPreview, cancelInstall, getInstallJob, isCreating } from "../src/lib/catalogue-installer"
import { listSites } from "../src/lib/sites"
import YAML from "yaml"
import { FakePve, deps, INPUT, settled } from "./fakes/catalogue-pve"

// ── The recipe ──────────────────────────────────────────────────────────────

test("recipe: a web recipe with pinned versions in its notes, no login, never offered to the AI", () => {
  const r = findRecipe("starlight-docs")!
  assert.ok(r)
  assert.deepEqual([r.category, r.setup, r.port, r.needsDocker, r.firstRun.kind, r.wizard], ["web", "starlight", 80, false, "none", false])
  assert.ok(!wizardRecipes().some(x => x.id === "starlight-docs"), "the AI assistant does not offer it")
  assert.deepEqual(r.healthBody, { contains: ['name="generator" content="Starlight'] })
  const notes = r.notes!.join("\n")
  for (const v of [NODE_VERSION, ASTRO_VERSION, STARLIGHT_VERSION, PAGEFIND_VERSION]) assert.ok(notes.includes(v), v)
  assert.equal(CATALOGUE.filter(x => x.id === "starlight-docs").length, 1)
  assert.ok(STATIC_KINDS.has("starlight-docs") && STATIC_KINDS.has("static-site"))
  assert.ok(DETECT["starlight-docs"])
  assert.ok(INFO_SOURCE["starlight-docs"])
})

test("versions: exact (no ranges), checksums are 64 hex characters, one per architecture", () => {
  for (const v of [NODE_VERSION, ASTRO_VERSION, STARLIGHT_VERSION, PAGEFIND_VERSION, ...Object.values(FONTSOURCE_VERSIONS)]) assert.match(v, /^\d+\.\d+\.\d+$/)
  for (const a of ["x64", "arm64"] as const) assert.match(NODE_SHA256[a], /^[0-9a-f]{64}$/)
  const pkg = JSON.parse(constantScaffoldFiles()["package.json"])
  for (const [name, v] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) assert.match(String(v), /^\d+\.\d+\.\d+$/, name)
  assert.equal(pkg.dependencies["@astrojs/starlight"], STARLIGHT_VERSION)
  assert.equal(pkg.dependencies.astro, ASTRO_VERSION)
})

test("options: a title is required, the project name is checked only when GitLab is asked for, markup is refused", () => {
  const r = findRecipe("starlight-docs")!
  assert.deepEqual(checkOptions(r, { DOCS_TITLE: "Atlas" }).errors, [])
  assert.equal(checkOptions(r, {}).values.DOCS_TITLE, "Docs", "the title has a default")
  assert.match(checkOptions(r, { DOCS_TITLE: "" }).errors.join(" "), /Site title/)
  assert.match(checkOptions(r, { DOCS_TITLE: "A <b>" }).errors.join(" "), /no < or >/)
  assert.match(checkOptions(r, { DOCS_TITLE: "Atlas", DOCS_THEME: "bright" }).errors.join(" "), /pick one of/)
  assert.deepEqual(checkStarlightOptions({ DOCS_TITLE: "Atlas", DOCS_GIT: "0", DOCS_GIT_NAME: "../bad" }), [])
  assert.match(checkStarlightOptions({ DOCS_TITLE: "Atlas", DOCS_GIT: "1", DOCS_GIT_NAME: "../bad" }).join(" "), /GitLab project name/)
  assert.deepEqual(checkStarlightOptions({ DOCS_TITLE: "Atlas", DOCS_GIT: "1", DOCS_GIT_NAME: "atlas docs" }), [])
  assert.ok(STARLIGHT_OPTIONS.find(o => o.key === "DOCS_GIT_NAME")!.showWhen)
})

// ── The starter project ─────────────────────────────────────────────────────

test("starter: a home page of tiles, one guide with steps and a shot list that passes the rules, a placeholder picture", () => {
  const files = scaffoldFiles({ title: "Atlas", description: "Guides", theme: "hyperprox", date: "2026-12-01", takenAt: "2026-12-16T10:00:00Z" })
  assert.match(files["src/content/docs/index.mdx"], /template: splash/)
  assert.match(files["src/content/docs/index.mdx"], /CardGrid/); assert.match(files["src/content/docs/index.mdx"], /LinkCard/)
  assert.match(files["src/content/docs/guides/first-guide.mdx"], /<Steps>/)
  assert.match(files["src/content/docs/guides/first-guide.mdx"], /assets\/shots\/guides-first-guide-home\.png/)
  const p = pageShots(FIRST_GUIDE, "guides/first-guide.mdx")
  assert.deepEqual(p.problems, []); assert.equal(p.shots.length, 1); assert.equal(p.slug, "guides-first-guide")
  assert.equal(shotFile(p.slug, p.shots[0].id), "guides-first-guide-home.png")
  assert.deepEqual(JSON.parse(files["src/data/release.json"]), { version: "1.0.0", date: "2026-12-01", base: "http://127.0.0.1", shotHosts: ["127.0.0.1"] })
  assert.deepEqual(Object.keys(JSON.parse(files["src/data/shots.json"])), ["guides-first-guide-home"])
  const png = placeholderPng()
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  assert.ok(png.length < 20_000)
})

test("starter: pagefind search, the HyperProx look with its three fonts, nothing from another address", () => {
  assert.match(ASTRO_CONFIG, /starlight\(/)
  assert.match(THEME_CSS, /Barlow Condensed/); assert.match(THEME_CSS, /IBM Plex Mono/); assert.match(THEME_CSS, /#0a111c/i); assert.match(THEME_CSS, /#2fd6e8/i)
  assert.match(THEME_CSS, /@fontsource\/barlow-condensed/)
  const all = Object.values(constantScaffoldFiles()).join("\n")
  const urls = [...all.matchAll(/https?:\/\/[^\s"'`)]+/g)].map(m => m[0]).filter(u => !/^http:\/\/127\.0\.0\.1\/?$/.test(u))
  assert.deepEqual(urls.filter(u => !/^https:\/\/(hyperprox\.dev|starlight\.astro\.build|docs\.astro\.build)/.test(u)), [], "only documentation links, never something a page loads")
  assert.doesNotMatch(all, /<(script|link)[^>]+(src|href)="https?:/)
})

test("install script: a checksum-checked Node, the starter written by a heredoc that no file can end early, every tool in place", () => {
  const s = STARLIGHT_SCRIPT
  assert.match(s, /sha256sum -c/); assert.ok(s.includes(NODE_SHA256.x64) && s.includes(NODE_SHA256.arm64))
  assert.match(s, /nginx/); assert.match(s, /docs-build/)
  const tag = /<<'(HPX_SCAFFOLD_EOF)'/.exec(s)?.[1]
  assert.ok(tag, "a quoted heredoc tag")
  for (const [path, text] of Object.entries(constantScaffoldFiles())) assert.ok(!text.split("\n").some(l => l.trim() === tag), `${path} cannot end the heredoc`)
  assert.ok(!/\bsudo\b/.test(s))
  const tools = toolsInstallScript()
  for (const t of ["docs-status", "docs-build", "docs-shots", "site-deploy"]) assert.ok((tools + s).includes(t), t)
  assert.match(DOCS_NGINX, /location \/_astro\//); assert.match(DOCS_NGINX, /immutable/)
  assert.match(DOCS_NGINX, /snippets\/site-headers\.conf/); assert.match(STARLIGHT_SCRIPT, /X-Content-Type-Options/)
})

// ── The shot list: one set of rules, in HyperProx and in the container ──────

const good = { id: "home", url: "https://docs.example.com/", viewport: { width: 1280, height: 800 }, wait: ".hero" }

test("shot rules: the strict format, one problem at a time", () => {
  assert.deepEqual(shotProblems(good), [])
  assert.deepEqual(shotProblems({ id: "a", url: "http://127.0.0.1/", selector: "main .card" }), [])
  assert.deepEqual(shotProblems({ id: "a", url: "http://127.0.0.1/", clip: { x: 0, y: 10, width: 300, height: 200 } }), [])
  assert.deepEqual(shotProblems({ id: "a", url: "/backups", file: "sub/a.webp", crop: [248, 410, 1140, 490], click: ['button:has-text("Jobs")', "#x"], mark: "#y" }), [])
  const bad: Array<[any, RegExp]> = [
    [{ ...good, url: "//evil.example/x" }, /one slash/], [{ ...good, url: "/a\\b" }, /no spaces/],
    [{ ...good, file: "../x.png" }, /file is a name inside/], [{ ...good, file: "/etc/x.png" }, /file is a name inside/], [{ ...good, file: "a/../x.png" }, /file is a name inside/],
    [{ ...good, file: "x.gif" }, /file is a name inside/], [{ ...good, file: "x" }, /file is a name inside/], [{ ...good, file: "a\\x.png" }, /file is a name inside/], [{ ...good, file: ".hidden.png" }, /file is a name inside/],
    [{ ...good, crop: [1, 2, 3] }, /crop is x, y, width, height/], [{ ...good, crop: [1, 2, 3, 0] }, /crop is x, y, width, height/], [{ ...good, crop: [1, 2, 3, 4], clip: [1, 2, 3, 4] }, /either crop or clip/],
    [{ ...good, selector: "a", crop: [0, 0, 1, 1] }, /either selector or crop/],
    [{ ...good, click: [] }, /click is one CSS/], [{ ...good, click: ["a", "b", "c", "d", "e", "f"] }, /click is one CSS/], [{ ...good, click: 5 }, /click is one CSS/],
    [{ ...good, mark: "" }, /mark is one CSS/], [{ ...good, mark: "a\nb" }, /mark is one CSS/],
    [{ ...good, id: "Home" }, /id is lower-case/], [{ ...good, id: "x".repeat(41) }, /id is lower-case/],
    [{ ...good, url: "ftp://example.com/" }, /http:\/\/ or https:\/\//], [{ ...good, url: "https://u:p@example.com/" }, /user name or password/],
    [{ ...good, url: "https://example.com/a b" }, /no spaces/], [{ ...good, url: "https://example.com/" + "a".repeat(500) }, /500/],
    [{ ...good, url: "nonsense" }, /not a web address/], [{ ...good, extra: 1 }, /"extra" is not a shot setting/],
    [{ ...good, selector: "a", clip: { x: 0, y: 0, width: 1, height: 1 } }, /either selector or crop/],
    [{ ...good, clip: { x: -1, y: 0, width: 1, height: 1 } }, /clip is x, y, width, height/], [{ ...good, clip: { x: 0, y: 0, width: 5000, height: 1 } }, /clip is x, y, width, height/],
    [{ ...good, clip: { x: 0, y: 0, width: 1, height: 1, z: 1 } }, /clip is x, y, width, height/],
    [{ ...good, viewport: { width: 100, height: 800 } }, /viewport is whole numbers/], [{ ...good, viewport: { width: 1280.5, height: 800 } }, /viewport is whole numbers/],
    [{ ...good, selector: "" }, /selector is one CSS/], [{ ...good, wait: "a".repeat(201) }, /wait is one CSS/], [{ ...good, selector: "a\nb" }, /selector is one CSS/],
    ["text", /list of settings/], [null, /list of settings/],
  ]
  for (const [s, re] of bad) assert.match(shotProblems(s).join(" "), re, JSON.stringify(s))
})

test("page lists: unknown keys are errors, ids are unique, at most twenty, bad YAML and a non-list are said, the rest still count", () => {
  const page = (shots: unknown) => `---\ntitle: Backups\nshots:\n${YAML.stringify(shots).split("\n").map(l => (l ? "  " + l : l)).join("\n")}\n---\nBody\n`
  const two = pageShots(page([good, { ...good, id: "second" }]), "guides/backups.md")
  assert.deepEqual([two.problems, two.shots.map(s => s.id), two.title, two.slug], [[], ["home", "second"], "Backups", "guides-backups"])
  const dup = pageShots(page([good, good]), "a.md"); assert.match(dup.problems.join(" "), /Shot 2: id "home" is used twice/); assert.equal(dup.shots.length, 1)
  const unknown = pageShots(page([{ ...good, release: "1.0" }]), "a.md"); assert.match(unknown.problems.join(" "), /"release" is not a shot setting/); assert.equal(unknown.shots.length, 0)
  const many = pageShots(page(Array.from({ length: MAX_SHOTS + 1 }, (_, i) => ({ ...good, id: `s${i}` }))), "a.md")
  assert.match(many.problems.join(" "), /up to 20 shots/); assert.equal(many.shots.length, MAX_SHOTS)
  assert.match(pageShots("---\nshots: nope\n---\n", "a.md").problems.join(" "), /must be a list/)
  assert.match(pageShots("---\ntitle: [unclosed\n---\n", "a.md").problems.join(" "), /not valid YAML/)
  assert.deepEqual(pageShots("No header at all\n", "a.md").problems, [])
  assert.equal(pageShots("---\nshots:\n---\n", "a.md").shots.length, 0)
})

// ── Where a capture may go ───────────────────────────────────────────────────

test("shot hosts: only the host of base and the hosts listed in shotHosts; a path needs a base; nothing else is visited", () => {
  const pol = shotPolicy({ base: "https://demo.example.com/app/", shotHosts: ["Preview.Example.com", "10.0.0.5", 7, ""] })
  assert.deepEqual([pol.base, pol.baseHost, pol.hosts, pol.explicit], ["https://demo.example.com/app", "demo.example.com", ["demo.example.com", "preview.example.com", "10.0.0.5"], ["preview.example.com", "10.0.0.5"]])
  assert.equal(shotHostProblem("/dashboard", pol), ""); assert.equal(shotHostProblem("https://demo.example.com:8443/x", pol), ""); assert.equal(shotHostProblem("https://preview.example.com/", pol), "")
  assert.match(shotHostProblem("https://evil.example.net/", pol), /evil\.example\.net.*does not name/); assert.match(shotHostProblem("http://169.254.169.254/latest/meta-data/", pol), /does not name/)
  assert.match(shotHostProblem("http://127.0.0.1:3000/", pol), /does not name/); assert.match(shotHostProblem("http://[::1]/", pol), /does not name/)
  assert.match(shotHostProblem("/x", shotPolicy({})), /no "base"/); assert.match(shotHostProblem("https://demo.example.com/", shotPolicy(null)), /does not name/)
  assert.equal(shotHostProblem("https://anything.example/", undefined), "", "with no policy only the format is checked")
  for (const bad of [{ base: "ftp://x" }, { base: "https://u:p@x.example/" }, { base: "not a url" }, { base: 5 }, "x"]) assert.equal(shotPolicy(bad as any).base, "", JSON.stringify(bad))
  assert.equal(shotPolicy({ shotHosts: Array.from({ length: 30 }, (_, i) => "h" + i + ".example.com") }).explicit.length, 20)
  assert.equal(hostOf("https://User@Demo.Example.com:99/p"), "demo.example.com"); assert.equal(hostOf("http://[::1]:80/"), "::1")
  const page = pageShots("---\nshots:\n  - id: a\n    url: /x\n  - id: b\n    url: https://evil.example.net/\n---\n", "p.md", pol)
  assert.deepEqual(page.shots.map(s => s.id), ["a"]); assert.match(page.problems.join(" "), /Shot 2: url goes to evil\.example\.net/)
  assert.equal(pageShots("---\nshots:\n  - id: a\n    url: https://evil.example.net/\n---\n", "p.md").shots.length, 1, "no policy, no host check")
})

test("private addresses: this machine, private networks, link-local and metadata, multicast, and anything unreadable", () => {
  for (const ip of ["127.0.0.1", "127.8.8.8", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.10", "169.254.169.254", "0.0.0.0", "100.64.0.1", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::5", "fd12::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "[::1]", "999.1.1.1", "not-an-ip", ""]) assert.equal(isPrivateAddress(ip), true, ip)
  for (const ip of ["8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "100.63.0.1", "203.0.113.9", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isPrivateAddress(ip), false, ip)
})

// ── The HyperProx guides' own pages (their `shots:` headers, copied as they are) ──

const REAL = join(__dirname, "fixtures", "hyperprox-docs")
const real = (n: string) => pageShots(readFileSync(join(REAL, n + ".md"), "utf8"), (n === "backups" ? "features/" : "") + n + ".md")

test("real pages: three headers from the HyperProx guides parse with no problems and the exact meaning of each setting", () => {
  const vpn = real("remote-access"), proxy = real("proxy"), backups = real("backups")
  for (const p of [vpn, proxy, backups]) assert.deepEqual(p.problems, [], p.slug)
  assert.deepEqual(vpn.shots, [{ id: "vpn", url: "/vpn", file: "vpn.webp" }])
  assert.deepEqual(proxy.shots.map(s => [s.id, s.file, s.crop, s.mark]), [
    ["proxy", "proxy.webp", undefined, undefined],
    ["dns", "dns.webp", { x: 240, y: 56, width: 1200, height: 330 }, 'button:has-text("New Record")'],
    ["dns-providers", "dns-providers.webp", { x: 240, y: 380, width: 1200, height: 340 }, "text=GoDaddy"],
  ])
  assert.equal(backups.slug, "features-backups")
  const withClick = backups.shots.filter(s => s.click)
  assert.ok(withClick.length >= 3 && backups.shots.some(s => s.selector && s.mark) && backups.shots.some(s => (s.click?.length ?? 0) > 1), "a single click, a list of clicks, a selector and a mark all appear")
  for (const s of backups.shots) assert.ok(s.file && /\.webp$/.test(s.file) && s.url.startsWith("/"), s.id)
  assert.equal(shotPath(proxy.slug, proxy.shots[1]), "dns.webp"); assert.equal(shotPath("p", { id: "x", url: "/x" }), "p-x.png")
})

test("slugs and file names: the path under the docs folder, lower-cased, the home page is index", () => {
  assert.equal(pageSlug("index.mdx"), "index"); assert.equal(pageSlug("guides/index.md"), "guides"); assert.equal(pageSlug("Guides/Add A Site.mdx"), "guides-add-a-site")
  assert.equal(pageSlug("a\\b.md"), "a-b"); assert.equal(shotKey("guides-x", "home"), "guides-x-home"); assert.equal(shotFile("guides-x", "home"), "guides-x-home.png")
})

test("freshness: older than the release, or for another version, is stale; no file or record is missing", () => {
  const rel = { version: "2.0.0", date: "2026-12-01" }
  assert.equal(shotState({ takenAt: "2026-12-01T00:00:00Z", release: "2.0.0" }, rel, true), "fresh")
  assert.equal(shotState({ takenAt: "2026-11-30T23:59:59Z", release: "2.0.0" }, rel, true), "stale")
  assert.equal(shotState({ takenAt: "2026-12-05T00:00:00Z", release: "1.9.0" }, rel, true), "stale")
  assert.equal(shotState({ takenAt: "2026-12-05T00:00:00Z", release: "2.0.0" }, rel, false), "missing")
  assert.equal(shotState(undefined, rel, true), "missing"); assert.equal(shotState({ takenAt: 5 }, rel, true), "missing")
  assert.equal(shotState({ takenAt: "2020-01-01T00:00:00Z", release: "x" }, null, true), "fresh", "with no release there is nothing to be older than")
  assert.deepEqual(readRelease({ version: "2.0.0", date: "2026-12-01" }), rel)
  for (const bad of [null, {}, { version: "", date: "2026-12-01" }, { version: "1", date: "12/01/2026" }, { version: "1", date: "2026-13-45" }, { version: "x".repeat(41), date: "2026-12-01" }]) assert.equal(readRelease(bad), null, JSON.stringify(bad))
})

test("parity: the copy the container runs gives the same answer as HyperProx's for every case above", () => {
  const lib = new Function("return (" + DOCS_LIB_FACTORY.replace(/^function makeDocsLib/, "function makeDocsLib") + ")")()
  const L = lib(YAML)
  assert.equal(typeof L.pageShots, "function")
  const shots: any[] = [good, { ...good, id: "Home" }, { ...good, url: "ftp://x/" }, { ...good, clip: { x: 1, y: 1, width: 1, height: 1 }, selector: "a" }, { ...good, extra: 1 }, { ...good, viewport: { width: 10, height: 10 } }, "x", null, { id: "a", url: "https://u:p@e.com/" }, { id: "a", url: "/p", file: "x/y.webp", crop: [1, 2, 3, 4], click: ["a", "b"], mark: "c" }, { ...good, file: "../x.png" }, { ...good, crop: [1, 2, 3], click: [] }, { ...good, clip: [1, 2, 3, 4], crop: [1, 2, 3, 4] }, { ...good, url: "//x" }]
  for (const s of shots) assert.deepEqual(L.shotProblems(s), shotProblems(s), JSON.stringify(s))
  const pols = [{ base: "https://demo.example.com/app/", shotHosts: ["10.0.0.5", "Preview.Example.com"] }, {}, null, { base: "ftp://x" }]
  for (const p of pols) assert.deepEqual(L.shotPolicy(p), shotPolicy(p))
  for (const u of ["/x", "https://demo.example.com/", "http://127.0.0.1/", "https://10.0.0.5/", "//x", "mailto:x"]) for (const p of pols) assert.equal(L.shotHostProblem(u, L.shotPolicy(p)), shotHostProblem(u, shotPolicy(p)), u)
  for (const ip of ["127.0.0.1", "8.8.8.8", "::1", "::ffff:7f00:1", "fd00::1", "2606:4700::1", "x", "169.254.169.254"]) assert.equal(L.isPrivateAddress(ip), isPrivateAddress(ip), ip)
  for (const rel of ["index.mdx", "guides/index.md", "Guides/Add A Site.mdx", "a\\b.md", "---.md"]) assert.equal(L.pageSlug(rel), pageSlug(rel), rel)
  const real3 = ["remote-access", "proxy", "backups"].map(n => readFileSync(join(REAL, n + ".md"), "utf8"))
  const pages = [...real3, FIRST_GUIDE, "---\ntitle: T\nshots:\n  - id: a\n    url: http://127.0.0.1/\n  - id: a\n    url: http://127.0.0.1/\n---\n", "---\ntitle: [x\n---\n", "plain", "---\nshots: 3\n---\n"]
  for (const t of pages) assert.deepEqual(L.pageShots(t, "g/p.md"), pageShots(t, "g/p.md"))
  const rel = { version: "2.0.0", date: "2026-12-01" }
  for (const e of [{ takenAt: "2026-12-02T00:00:00Z", release: "2.0.0" }, { takenAt: "2026-11-01T00:00:00Z", release: "2.0.0" }, { takenAt: "2026-12-02T00:00:00Z", release: "1" }, undefined]) for (const f of [true, false]) for (const r of [rel, null]) assert.equal(L.shotState(e, r, f), shotState(e, r, f))
  for (const o of [rel, null, { version: "", date: "x" }, { version: "1", date: "2026-02-30" }]) assert.deepEqual(L.readRelease(o), readRelease(o))
})

test("tools: the capture only visits web addresses, the status script uses the shared rules, the build keeps the old site on failure", () => {
  assert.match(DOCS_SHOTS_MJS, /setRequestInterception/); assert.match(DOCS_SHOTS_MJS, /http/)
  assert.match(DOCS_STATUS_MJS, /HPX_DOCS/); assert.match(DOCS_STATUS_MJS, /lib\.mjs/)
  assert.match(DOCS_BUILD_SH, /HPX_OK/); assert.match(DOCS_BUILD_SH, /still being served/)
  assert.match(DOCS_BUILD_SH, /npm ci|npm install/)
  for (const t of [DOCS_SHOTS_MJS, DOCS_STATUS_MJS, DOCS_BUILD_SH]) assert.doesNotMatch(t, /\$\{(?!\w)/, "no stray template substitution")
})

// ── status lines and the card's view ────────────────────────────────────────

const STATUS = {
  v: 1, mode: "git", branch: "main", commit: "a41c9e2",
  build: { last: { status: "ok", at: 1_800_000_000, seconds: 9, commit: "a41c9e2", pages: 3, error: "" }, ok: { status: "ok", at: 1_800_000_000, seconds: 9, commit: "a41c9e2", pages: 3, error: "" } },
  site: { pages: 3, builtAt: 1_800_000_000_000 }, search: { builtAt: 1_800_000_000_000, pages: 3, version: PAGEFIND_VERSION },
  links: { checked: 20, brokenCount: 1, broken: [{ page: "/guides/a/", href: "/gone/" }] },
  release: { version: "2.0.0", date: "2026-12-01" },
  shots: { total: 2, fresh: 1, pages: [{ slug: "guides-a", path: "guides/a.md", title: "A", stale: true, shots: [{ id: "x", state: "stale", takenAt: "2026-10-01T00:00:00Z" }, { id: "y", state: "fresh", takenAt: "2026-12-02T00:00:00Z" }] }], problems: [] },
}
const line = (o: any) => `noise\nHPX_DOCS ${JSON.stringify(o)}\n`

test("status: read field by field; the build time is in milliseconds; junk or a wrong version is no status", () => {
  const s = parseStatus(line(STATUS))!
  assert.equal(s.site.pages, 3); assert.equal(s.build.last!.at, 1_800_000_000_000); assert.equal(s.links.broken[0].href, "/gone/")
  assert.equal(parseStatus("nothing here"), null); assert.equal(parseStatus("HPX_DOCS {not json"), null); assert.equal(parseStatus(line({ ...STATUS, v: 2 })), null)
  const sloppy = parseStatus(line({ ...STATUS, build: { last: { status: "weird" } }, links: { broken: "no" }, shots: { pages: [{ slug: 5, shots: [{ state: "odd" }] }] } }))!
  assert.equal(sloppy.build.last, null); assert.deepEqual(sloppy.links.broken, []); assert.equal(sloppy.shots.pages[0].shots[0].state, "missing")
})

test("view: failed builds are bad, broken links and old screenshots warn, a clean site is good, an unreachable one says why", () => {
  const site = { id: "s1", name: "Atlas", vmid: 151, node: "node-a", url: "https://docs.example.com", git: { repoPath: "team/atlas", branch: "main", mode: "webhook" as const } }
  const v = viewOf(site, parseStatus(line(STATUS)), null, "https://git.example.com/")
  assert.equal(v.tone, "warn"); assert.deepEqual(v.git, { project: "team/atlas", branch: "main", mode: "webhook", webUrl: "https://git.example.com/team/atlas" })
  assert.equal(v.issues.length, 2); assert.equal(v.shots.stalePages.length, 1)
  const failed = { ...STATUS, build: { last: { status: "failed", at: 1_800_000_100, seconds: 4, commit: "", pages: 0, error: "bad header" }, ok: STATUS.build.ok } }
  const f = viewOf(site, parseStatus(line(failed)), null, null); assert.equal(f.tone, "bad"); assert.match(f.issues[0], /bad header.*earlier site is still being served/)
  const clean = viewOf({ ...site, git: undefined }, parseStatus(line({ ...STATUS, links: { checked: 5, brokenCount: 0, broken: [] }, shots: { total: 0, fresh: 0, pages: [], problems: [] } })), null, null)
  assert.equal(clean.tone, "good"); assert.deepEqual(clean.issues, []); assert.equal(clean.git, null)
  const down = viewOf(site, null, "no node login", null); assert.deepEqual([down.tone, down.reachable, down.issues], ["bad", false, ["no node login"]])
})

// ── The setup steps, with a made-up container ───────────────────────────────

function container(over: Partial<Record<"npm" | "pkg" | "build" | "status" | "serve", (s: string) => { code: number; output: string } | null>> = {}) {
  const ran: string[] = []
  const sh = async (script: string) => {
    ran.push(script)
    const pick = (k: keyof typeof over, def: { code: number; output: string }) => over[k] ? over[k]!(script) : def
    let r: { code: number; output: string } | null
    if (/npm install --ignore-scripts/.test(script)) r = pick("npm", { code: 0, output: "added 300 packages" })
    else if (script === PACKAGES_SCRIPT) r = pick("pkg", { code: 0, output: `HPX_PKG astro ${ASTRO_VERSION}\nHPX_PKG @astrojs/starlight ${STARLIGHT_VERSION}\nHPX_PKG pagefind ${PAGEFIND_VERSION}\nHPX_LOCK ok\n` })
    else if (/docs-build local/.test(script)) r = pick("build", { code: 0, output: "HPX_OK 3 9\n" })
    else if (/docs-status/.test(script)) r = pick("status", { code: 0, output: line({ ...STATUS, mode: "local" }) })
    else if (script === SERVE_SCRIPT) r = pick("serve", { code: 0, output: "HPX_GET home 200 text/html\nHPX_HOME starlight\nHPX_HOME search-box\nHPX_GET pagefind 200 text/javascript\nHPX_GET missing 404 text/html\nHPX_EXTERNAL \n" })
    else r = { code: 0, output: "" }
    if (!r) throw new Error("no answer")
    return r
  }
  return { sh, ran }
}
const stepper = () => { const steps = new Map<string, { status: string; detail?: string }>(); return { steps, step: (id: string) => { const s = { status: "running" } as any; steps.set(id, s); return s } } }

test("setup: each step is done only after it reads back, in order, with a detail that names what was checked", async () => {
  const c = container(), st = stepper()
  await runStarlightSetup(st.step, { sh: c.sh })
  assert.deepEqual([...st.steps.keys()], STARLIGHT_SETUP_STEPS.map(s => s.id))
  for (const s of st.steps.values()) assert.equal(s.status, "done")
  assert.match(st.steps.get("docs-scaffold")!.detail!, new RegExp(`Astro ${ASTRO_VERSION}, Starlight ${STARLIGHT_VERSION} and Pagefind ${PAGEFIND_VERSION}`))
  assert.match(st.steps.get("docs-build")!.detail!, /3 pages built in 9 seconds/)
  assert.match(st.steps.get("docs-search")!.detail!, new RegExp(`Pagefind ${PAGEFIND_VERSION}`))
  assert.match(st.steps.get("docs-serve")!.detail!, /real 404/)
})

test("setup: a failed npm, a wrong version, no lock file, a failed build, no search index and a bad nginx each stop at their own step", async () => {
  const cases: Array<[string, any, RegExp, string]> = [
    ["npm", { npm: () => ({ code: 1, output: "ERESOLVE could not resolve" }) }, /npm could not install.*ERESOLVE/, "docs-scaffold"],
    ["npm silent", { npm: () => null }, /container did not answer/, "docs-scaffold"],
    ["version", { pkg: () => ({ code: 0, output: `HPX_PKG astro 9.9.9\nHPX_PKG @astrojs/starlight ${STARLIGHT_VERSION}\nHPX_PKG pagefind ${PAGEFIND_VERSION}\nHPX_LOCK ok` }) }, /astro read back as 9\.9\.9/, "docs-scaffold"],
    ["lock", { pkg: () => ({ code: 0, output: `HPX_PKG astro ${ASTRO_VERSION}\nHPX_PKG @astrojs/starlight ${STARLIGHT_VERSION}\nHPX_PKG pagefind ${PAGEFIND_VERSION}\n` }) }, /no lock file/, "docs-scaffold"],
    ["build", { build: () => ({ code: 1, output: "HPX_ERROR The build failed, so the old site is still being served: bad page" }) }, /bad page/, "docs-build"],
    ["record", { status: () => ({ code: 0, output: line({ ...STATUS, build: { last: { ...STATUS.build.last, status: "failed" }, ok: null } }) }) }, /did not read back as a good build/, "docs-build"],
    ["one page", { status: () => ({ code: 0, output: line({ ...STATUS, site: { pages: 1, builtAt: 1 } }) }) }, /1 page, not the starter's two/, "docs-build"],
    ["no index", { status: () => ({ code: 0, output: line({ ...STATUS, search: null }) }) }, /no search index/, "docs-search"],
    ["old pagefind", { status: () => ({ code: 0, output: line({ ...STATUS, search: { builtAt: 1, pages: 3, version: "1.0.0" } }) }) }, /Pagefind 1\.0\.0, not/, "docs-search"],
    ["nginx", { serve: () => ({ code: 0, output: "HPX_GET home 502 text/html\n" }) }, /home page answered 502/, "docs-serve"],
    ["external", { serve: () => ({ code: 0, output: "HPX_GET home 200 text/html\nHPX_HOME starlight\nHPX_HOME search-box\nHPX_GET pagefind 200 text/javascript\nHPX_GET missing 404 x\nHPX_EXTERNAL /var/www/site/index.html\n" }) }, /another address/, "docs-serve"],
  ]
  for (const [name, over, re, at] of cases) {
    const st = stepper()
    await assert.rejects(() => runStarlightSetup(st.step, { sh: container(over).sh }), re, name)
    const last = [...st.steps.keys()].pop()
    assert.equal(last, at, name)
    assert.notEqual(st.steps.get(at)!.status, "done", name)
  }
})

test("read-backs: the serve and package parsers refuse what is not exactly right", () => {
  assert.equal(serveProblem(parseServe("")), "Through nginx the home page answered nothing, not 200.")
  assert.match(serveProblem(parseServe("HPX_GET home 200 text/html\nHPX_HOME starlight\nHPX_GET pagefind 200 text/html\n"))!, /not 200 as JavaScript/)
  assert.match(serveProblem(parseServe("HPX_GET home 200 text/html\n"))!, /generator tag/)
  assert.deepEqual(parsePackages("HPX_PKG a 1.0.0\nHPX_LOCK ok\nHPX_PKG b \n"), { versions: { a: "1.0.0" }, lock: true }, "a package that printed no version is not installed")
  assert.match(packageProblem({ versions: {}, lock: true })!, /not installed/)
})

// ── The build hook in the static-site engine ────────────────────────────────

test("engine: a plain static site is unchanged, a Docs site gets a build command, and the deploy script builds before it switches", () => {
  const plain = gitInstallScript({ url: "https://git.example.com/t/s.git", branch: "main", dir: "", webRoot: "/var/www/site", user: "u", token: "tok" })
  assert.doesNotMatch(plain, /printf 'GIT_BUILD/)
  assert.match(plain, /chmod 700 \/etc\/hyperprox/, "the folder with the deploy token is closed to every other account")
  const docs = gitInstallScript({ url: "https://git.example.com/t/s.git", branch: "main", dir: "", webRoot: "/var/www/site", user: "u", token: "tok", build: { command: "npm ci && npx astro build", out: "dist", user: "hpxbuild" } })
  assert.match(docs, /printf 'GIT_BUILD=%q\\n' 'npm ci && npx astro build'/); assert.match(docs, /printf 'GIT_BUILD_OUT=%q\\n' 'dist'/); assert.match(docs, /printf 'GIT_BUILD_USER=%q\\n' 'hpxbuild'/)
  const deploy = siteDeployInstall()
  assert.ok(!deploy.includes("${"), "the script holds no template substitution")
  assert.match(deploy, /record_build/); assert.match(deploy, /timeout 1200/); assert.match(deploy, /npm_config_cache/)
  assert.ok(deploy.indexOf("GIT_BUILD") < deploy.lastIndexOf("ln -sfn") || /mv -T|ln -sfn/.test(deploy))
  assert.ok(BUILD_KINDS && SOURCE_DIRS)
  assert.equal(BUILD_KINDS["starlight-docs"].user, "hpxbuild")
})

test("build isolation: the repository's own code runs as its own account, in a copy, with a clean environment, and cannot reach the deploy token", () => {
  const deploy = siteDeployInstall()
  // Run as the account, in a copy it owns, nothing of root's carried in; the output is checked inside the copy; stray processes are ended.
  assert.match(deploy, /rsync -a --exclude \.git --chown="\$GIT_BUILD_USER:\$GIT_BUILD_USER" "\$SRC\/" "\$BT\/"/)
  assert.match(deploy, /runuser -u "\$GIT_BUILD_USER" -- env -i PATH=[^ ]+ HOME="\$BH" npm_config_cache="\$BH\/npm-cache"/)
  assert.match(deploy, /pkill -u "\$GIT_BUILD_USER"/); assert.match(deploy, /CHECKROOT="\$realbt"/)
  assert.doesNotMatch(deploy.slice(deploy.indexOf("runuser"), deploy.indexOf("runuser") + 400), /deploy_token|askpass|GIT_ASKPASS/)
  // The wrapper scripts do the same for the local build and the screenshot browser, and the copy-out never follows a link.
  const shots = DOCS_SHOTS_SH, build = DOCS_BUILD_SH
  assert.match(shots, /exec runuser -u hpxbuild -- env -i /); assert.match(build, /runuser -u hpxbuild -- env -i /)
  assert.match(build, /rsync -a --no-links --delete/); assert.match(build, /\[ -L "\$SRC\/dist" \]/)
  assert.match(STARLIGHT_SCRIPT, /chmod 700 \/etc\/hyperprox/); assert.match(STARLIGHT_SCRIPT, /chown -R -h hpxbuild: \/opt\/docs\/site/)
  assert.match(DOCS_SHOTS_MJS, /--no-sandbox/); assert.doesNotMatch(DOCS_SHOTS_MJS, /args: \['--no-sandbox', '--disable-gpu'/, "the browser's own sandbox is tried first")
})

// ── The install through the wizard ──────────────────────────────────────────

const DOCS_INPUT = (o: any = {}) => INPUT({ recipeId: "starlight-docs", hostname: "docs", cores: 2, memoryMb: 2048, diskGb: 12, options: { DOCS_TITLE: "Atlas", DOCS_THEME: "hyperprox", DOCS_GIT: "0", DOCS_GIT_NAME: "docs" }, ...o })
const installOk = (o: any, scripts: string[]) => async (x: any) => {
  if (/^set -e\nexport DEBIAN_FRONTEND/.test(x.script) || /HPX_SCAFFOLD_EOF/.test(x.script)) { scripts.push(x.script); x.onData?.("Node " + NODE_VERSION + " installed\n"); return { code: 0, output: "", timedOut: false } as any }
  return { ...(await container(o).sh(x.script)), timedOut: false } as any
}

test("wizard: the steps run in order with their read-backs, the site is listed, GitLab is skipped when not asked for", async () => {
  const f = new FakePve(), scripts: string[] = []
  const d = deps(f, { exec: installOk({}, scripts) as any, probe: async () => ({ status: 200, body: '<meta name="generator" content="Starlight v' + STARLIGHT_VERSION + '"/>' }) })
  const r = await previewInstall(DOCS_INPUT(), "a@example.com", d)
  assert.deepEqual(r.errors, [])
  assert.ok(r.checks.some(c => /stays in the container/.test(c)))
  const job = await settled((await applyPreview(r.preview!.id, "a@example.com", d)).jobId)
  assert.equal(job.status, "completed", job.error)
  const ids = job.steps.map(s => s.id)
  assert.deepEqual(ids.slice(ids.indexOf("install"), ids.indexOf("install") + 5), ["install", "docs-scaffold", "docs-build", "docs-search", "docs-serve"])
  assert.equal(ids[ids.length - 1], "docs-git"); assert.equal(job.steps.find(s => s.id === "docs-git")!.status, "skipped")
  assert.equal(job.steps.find(s => s.id === "docs-serve")!.status, "done")
  const site = (await listSites()).find(s => s.jobId === job.jobId)!
  assert.equal(site.recipeId, "starlight-docs"); assert.equal(site.vault, undefined, "no login, so no vault item")
  assert.ok(scripts[0].includes("Atlas"), "the title reaches the install script")
})

test("wizard: GitLab is asked for, so it must be connected first; then the source moves there as the last step, and a refusal leaves the site standing", async () => {
  const f = new FakePve(), scripts: string[] = []
  const probe = async () => ({ status: 200, body: '<meta name="generator" content="Starlight v1"/>' })
  const none = deps(f, { exec: installOk({}, scripts) as any, probe, gitlabReady: async () => false })
  const refused = await previewInstall(DOCS_INPUT({ options: { DOCS_TITLE: "Atlas", DOCS_GIT: "1", DOCS_GIT_NAME: "atlas docs" } }), "a@example.com", none)
  assert.match(refused.errors.join(" "), /GitLab is not connected/)
  const made: string[] = []
  const d = deps(f, { exec: installOk({}, scripts) as any, probe, gitlabReady: async () => true, docsGit: async (siteId: string, name: string, by: string) => { made.push(`${name}|${by}`); assert.ok(siteId); return "team/atlas-docs" } })
  const r = await previewInstall(DOCS_INPUT({ options: { DOCS_TITLE: "Atlas", DOCS_GIT: "1", DOCS_GIT_NAME: "atlas docs" } }), "a@example.com", d)
  assert.deepEqual(r.errors, []); assert.ok(r.checks.some(c => /"atlas docs"/.test(c)))
  const job = await settled((await applyPreview(r.preview!.id, "a@example.com", d)).jobId)
  assert.equal(job.status, "completed", job.error); assert.deepEqual(made, ["atlas docs|a@example.com"])
  assert.match(job.steps.find(s => s.id === "docs-git")!.detail!, /team\/atlas-docs/)

  const f2 = new FakePve()
  const bad = deps(f2, { exec: installOk({}, scripts) as any, probe, gitlabReady: async () => true, docsGit: async () => { throw new Error("GitLab refused the project") } })
  const r2 = await previewInstall(DOCS_INPUT({ options: { DOCS_TITLE: "Atlas", DOCS_GIT: "1", DOCS_GIT_NAME: "docs" } }), "a@example.com", bad)
  const job2 = await settled((await applyPreview(r2.preview!.id, "a@example.com", bad)).jobId)
  assert.equal(job2.status, "completed", "the site is installed and answering")
  const g = job2.steps.find(s => s.id === "docs-git")!
  assert.equal(g.status, "failed"); assert.match(g.detail!, /could not be put in GitLab: GitLab refused the project.*Sites page/)
})

test("wizard: a failed build fails the job at its step with the reason, publishes nothing and offers clean-up", async () => {
  const f = new FakePve(), scripts: string[] = []
  const d = deps(f, { exec: installOk({ build: () => ({ code: 1, output: "HPX_ERROR The build failed, so the old site is still being served: src/content/docs/x.md is not valid" }) }, scripts) as any })
  const r = await previewInstall(DOCS_INPUT(), "a@example.com", d)
  const job = await settled((await applyPreview(r.preview!.id, "a@example.com", d)).jobId)
  assert.equal(job.status, "failed"); assert.match(job.error!, /x\.md is not valid/)
  assert.equal(job.steps.find(s => s.id === "docs-build")!.status, "failed")
  assert.equal(job.steps.find(s => s.id === "docs-search")!.status, "pending")
  assert.ok(job.created, "clean-up is offered")
})

test("cancel: stops at the next safe point before the Docs steps and rolls the container back", async () => {
  for (let i = 0; i < 100 && isCreating(163); i++) await new Promise(x => setTimeout(x, 10))
  const f = new FakePve()
  let release!: () => void, started = false
  const gate = new Promise<void>(res => { release = res })
  const d = deps(f, { exec: (async () => { started = true; await gate; return { code: 0, output: "", timedOut: false } }) as any })
  const r = await previewInstall(DOCS_INPUT({ vmid: 163, ip: "192.0.2.63/24" }), "a@example.com", d)
  const job = getInstallJob((await applyPreview(r.preview!.id, "a@example.com", d)).jobId)!
  for (let i = 0; i < 400 && !started; i++) await new Promise(x => setTimeout(x, 5))
  assert.match(await cancelInstall(job.jobId, "a@example.com"), /finishes the step it is on/)
  release()
  for (let i = 0; i < 400 && job.status === "running"; i++) await new Promise(x => setTimeout(x, 5))
  for (let i = 0; i < 400 && !job.removed; i++) await new Promise(x => setTimeout(x, 5))
  assert.deepEqual([job.status, job.cancelled, job.removed], ["failed", true, true], JSON.stringify([job.rollback, job.error, job.created]))
  assert.equal(job.steps.find(s => s.id === "install")!.status, "done")
  assert.equal(job.steps.find(s => s.id === "docs-scaffold")!.status, "skipped")
  assert.deepEqual(f.deletes, ["163"])
})

test("install script: node, npm and npx resolve before any step runs them, and Node's own library is installed", () => {
  const lines = STARLIGHT_SCRIPT.split("\n")
  const link = lines.findIndex(l => /ln -sfn \/opt\/node-v\$NV\/bin\/\$b \/usr\/local\/bin\/\$b/.test(l) && /for b in node npm npx/.test(l))
  assert.ok(link >= 0, "node, npm and npx are linked into /usr/local/bin")
  assert.ok(lines.slice(link, link + 3).some(l => /^export PATH=\/usr\/local\/bin:\$PATH/.test(l)), "PATH names /usr/local/bin for the later steps")
  const early = lines.slice(0, link).filter(l => !l.startsWith("#") && /(^|[\s;&|(])(node|npm|npx)\s/.test(l))
  assert.deepEqual(early, [], "nothing runs node, npm or npx before they are linked")
  assert.match(STARLIGHT_SCRIPT, /apt-get install[^\n]*\blibatomic1\b/, "the Node binary needs libatomic.so.1, which a minimal Debian lacks")
})

test("install script: the starter and its per-site files are written into a fresh container, src/data included", () => {
  // Run the part of the real script that makes the project, in a scratch folder in place of the project folder.
  const lines = STARLIGHT_SCRIPT.split("\n")
  const from = lines.findIndex(l => l.startsWith("# The starter project"))
  const to = lines.findIndex((l, i) => i > from && l === "}'")
  assert.ok(from >= 0 && to > from, "the starter and per-site part of the script is found")
  const dir = mkdtempSync(join(tmpdir(), "hpx-docs-scaffold-"))
  try {
    const root = join(dir, "site")
    const part = lines.slice(from, to + 1).join("\n").split(DOCS_ROOT).join(root)
    execFileSync("bash", ["-e", "-c", part], { env: { ...process.env, DOCS_TITLE: "Atlas docs", DOCS_DESCRIPTION: "", DOCS_THEME: "neutral" }, stdio: "pipe" })
    for (const path of Object.keys(scaffoldFiles({ title: "x", description: "", theme: "neutral", date: "2026-01-01", takenAt: "2026-01-01T00:00:00Z" }))) {
      assert.ok(existsSync(join(root, path)), `${path} is written`)
    }
    assert.deepEqual(JSON.parse(readFileSync(join(root, "src/data/site.json"), "utf8")), { title: "Atlas docs", description: "", theme: "neutral" })
    assert.ok(existsSync(join(root, "src/assets/shots/guides-first-guide-home.png")), "the placeholder picture is written")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
